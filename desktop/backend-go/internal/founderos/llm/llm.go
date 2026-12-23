package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2"
	"github.com/google/uuid"
	"github.com/rhl/businessos-backend/internal/founderos/fakes"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
	"github.com/rhl/businessos-backend/internal/founderos/usage"
	"golang.org/x/sync/singleflight"
)

// DefaultMaxSteps caps the tool loop (§6.9).
const DefaultMaxSteps = 8

// DefaultMaxTokens is the per-call output cap.
const DefaultMaxTokens = 16000

// Choice is a workspace's override of the install's provider and models
// (Settings, §6.9 "overridable per workspace").
type Choice struct {
	Provider   string // anthropic | openai_compat | stub; empty keeps the install's
	GatewayURL string // openai_compat from a workspace secret
	GatewayKey string
	Models     map[Role]string
}

// Resolver returns the workspace's Choice (ok false: use the install's).
type Resolver func(ctx context.Context) (Choice, bool, error)

// Workspace is the model credentials in effect for one workspace, as its
// Connections entry holds them (M10 §5.2): a key the workspace saved wins over
// the install's, and is the only provider where the install has none.
type Workspace struct {
	AnthropicKey string
	GatewayURL   string
	GatewayKey   string
	// State is Connections' honest state of those credentials, from its own
	// free check. Empty reads as key_saved.
	State platform.ServiceState
}

// WorkspaceSource returns ctx's Workspace; the zero value means it has none.
type WorkspaceSource func(ctx context.Context) (Workspace, error)

// Service is the llm layer.
type Service struct {
	d         *platform.Deps
	cfg       platform.LLMConfig
	providers map[string]Provider
	def       string // the install's provider; "" when none is set up
	fake      *fakes.Switch
	whyNot    string // why no provider is set up

	mu        sync.RWMutex
	resolver  Resolver
	workspace WorkspaceSource
	scripted  Provider // the demo workspace's scripted model (W12 §3.11, D25)

	// newAnthropic builds the provider for a workspace's own key (tests point
	// it at a recorded server).
	newAnthropic func(key string) Provider

	// What each workspace holds in Connections, kept for ownTTL: ProviderFor
	// is asked many times a request (once per agent in a list), and each read
	// is a database round trip.
	ownMu    sync.Mutex
	ownCache map[uuid.UUID]ownEntry
	ownLoad  singleflight.Group
}

type ownEntry struct {
	w  Workspace
	at time.Time
}

// ownTTL bounds how long a workspace's credentials are trusted without a
// reread. ForgetWorkspace drops them at once when Connections changes them on
// this server; the TTL covers a change made on another one.
const ownTTL = 5 * time.Second

// New builds the layer from the install config (SPEC Q4):
// FOS_FAKES=llm or LLM_PROVIDER=stub selects the stub; else LLM_PROVIDER
// names the provider; else anthropic when ANTHROPIC_API_KEY is set, else
// openai_compat when LLM_GATEWAY_URL and LLM_GATEWAY_KEY are set, else Not
// set up.
func New(d *platform.Deps) *Service {
	cfg := d.Config.LLM
	s := &Service{d: d, cfg: cfg, providers: map[string]Provider{"stub": Stub{}}}
	if cfg.AnthropicKey != "" {
		s.providers["anthropic"] = NewAnthropic(cfg.AnthropicKey, "", nil)
	}
	if cfg.GatewayURL != "" && cfg.GatewayKey != "" {
		s.providers["openai_compat"] = NewOpenAICompat(cfg.GatewayURL, cfg.GatewayKey, nil)
	}
	want := strings.ToLower(strings.TrimSpace(cfg.Provider))
	d.Clients.MustRegister("llm", platform.ClientSpec{Real: func() any { return s }, Fake: func() any { return Stub{} }})
	switch {
	case d.Clients.InstallFake("llm") || want == "stub":
		s.def = "stub"
		s.fake = fakes.NewSwitch(fakes.ScenarioFor(nil, "llm"))
	case want == "anthropic":
		if _, ok := s.providers["anthropic"]; ok {
			s.def = want
		} else {
			s.whyNot = "LLM_PROVIDER is anthropic but ANTHROPIC_API_KEY is not set."
		}
	case want == "openai_compat":
		if _, ok := s.providers["openai_compat"]; ok {
			s.def = want
		} else {
			s.whyNot = "LLM_PROVIDER is openai_compat but LLM_GATEWAY_URL or LLM_GATEWAY_KEY is not set."
		}
	case want != "":
		s.whyNot = fmt.Sprintf("LLM_PROVIDER %q is not one of anthropic, openai_compat or stub.", cfg.Provider)
	case s.providers["anthropic"] != nil:
		s.def = "anthropic"
	case s.providers["openai_compat"] != nil:
		s.def = "openai_compat"
	default:
		s.whyNot = "No model provider is set up (ANTHROPIC_API_KEY, or LLM_GATEWAY_URL and LLM_GATEWAY_KEY)."
	}
	return s
}

// UseProvider installs a provider under its name and makes it the install's
// default (tests: a recorded Anthropic or gateway server).
func (s *Service) UseProvider(p Provider) {
	s.providers[p.Name()] = p
	s.def = p.Name()
	s.fake = nil
}

// SetResolver installs the workspace override (Settings).
func (s *Service) SetResolver(r Resolver) {
	s.mu.Lock()
	s.resolver = r
	s.mu.Unlock()
}

// SetWorkspaceSource installs the source of a workspace's own model
// credentials (Connections).
func (s *Service) SetWorkspaceSource(src WorkspaceSource) {
	s.mu.Lock()
	s.workspace = src
	s.mu.Unlock()
	s.ownMu.Lock()
	s.ownCache = nil
	s.ownMu.Unlock()
}

// ForgetWorkspace drops what is kept of a workspace's Connections
// credentials, so the next call rereads them (they just changed).
func (s *Service) ForgetWorkspace(id uuid.UUID) {
	s.ownMu.Lock()
	delete(s.ownCache, id)
	s.ownMu.Unlock()
}

// own is what ctx's workspace holds in Connections. The install stub and a
// demo workspace never read it (fakes stay fakes, D25), and a call with no
// workspace has none.
func (s *Service) own(ctx context.Context) Workspace {
	s.mu.RLock()
	src := s.workspace
	s.mu.RUnlock()
	if src == nil || s.Fake() || s.d.InDemo(ctx) {
		return Workspace{}
	}
	sc, ok := platform.ScopeFrom(ctx)
	if !ok {
		return Workspace{}
	}
	id := sc.WorkspaceID
	s.ownMu.Lock()
	e, hit := s.ownCache[id]
	s.ownMu.Unlock()
	if hit && time.Since(e.at) < ownTTL {
		return e.w
	}
	// One read per workspace at a time: callers that arrive together share it.
	v, err, _ := s.ownLoad.Do(id.String(), func() (any, error) {
		w, err := src(ctx)
		if err != nil {
			return Workspace{}, err
		}
		now := time.Now()
		s.ownMu.Lock()
		if s.ownCache == nil {
			s.ownCache = map[uuid.UUID]ownEntry{}
		}
		for k, old := range s.ownCache {
			if now.Sub(old.at) >= ownTTL {
				delete(s.ownCache, k) // keys aren't kept past their use
			}
		}
		s.ownCache[id] = ownEntry{w: w, at: now}
		s.ownMu.Unlock()
		return w, nil
	})
	if err != nil {
		return Workspace{}
	}
	return v.(Workspace)
}

// supplies reports whether w's credentials stand in for the install's
// provider of that name: they exist and aren't simply the install's own.
func (s *Service) supplies(name string, w Workspace) bool {
	switch name {
	case "anthropic":
		return w.AnthropicKey != "" && w.AnthropicKey != s.cfg.AnthropicKey
	case "openai_compat":
		return w.GatewayURL != "" && w.GatewayKey != "" && (w.GatewayURL != s.cfg.GatewayURL || w.GatewayKey != s.cfg.GatewayKey)
	}
	return false
}

// ownName is the provider w's credentials name when nothing else chose one,
// in New's order: anthropic, then the gateway.
func ownName(w Workspace) string {
	switch {
	case w.AnthropicKey != "":
		return "anthropic"
	case w.GatewayURL != "" && w.GatewayKey != "":
		return "openai_compat"
	}
	return ""
}

// ownProvider builds provider name from w's credentials (supplies is true).
func (s *Service) ownProvider(name string, w Workspace) Provider {
	if name == "openai_compat" {
		return NewOpenAICompat(w.GatewayURL, w.GatewayKey, nil)
	}
	if s.newAnthropic != nil {
		return s.newAnthropic(w.AnthropicKey)
	}
	return NewAnthropic(w.AnthropicKey, "", nil)
}

// OwnState is the honest state of the provider ctx's calls use when the
// workspace's own credentials supply it. ok is false when the install's
// provider answers instead: read the shared health check then (Health is one
// answer for the whole install, so it can't speak for one workspace's key).
func (s *Service) OwnState(ctx context.Context) (platform.ServiceState, bool) {
	w := s.own(ctx)
	name := s.def
	if name == "" {
		name = ownName(w)
	}
	if !s.supplies(name, w) {
		return "", false
	}
	if w.State == "" || w.State == platform.StateNotSetUp {
		return platform.StateKeySaved, true // the credentials exist; they just have no check yet
	}
	return w.State, true
}

// Fake reports whether the stub is the install's provider.
func (s *Service) Fake() bool { return s.def == "stub" }

// SetScripted installs the provider a demo workspace's calls go to (the
// scripted model, W12 §3.11). Without one they go to the stub.
func (s *Service) SetScripted(p Provider) {
	s.mu.Lock()
	s.scripted = p
	s.mu.Unlock()
}

// StubFor reports whether ctx's calls cost nothing and reach no provider:
// a demo workspace (always, whatever keys exist: D25) or the install stub.
func (s *Service) StubFor(ctx context.Context) bool {
	return s.def == "stub" || s.d.InDemo(ctx)
}

// ShowsFake reports whether ctx should see the "fake model" state: the
// install stub, outside a demo workspace (which never says so, W12 §3.13).
func (s *Service) ShowsFake(ctx context.Context) bool {
	return s.def == "stub" && !s.d.InDemo(ctx)
}

// ProviderFor is the provider ctx shows: in a demo workspace the one the
// agents look set up with (anthropic), never "" or stub. Where the install
// has none, it is the one the workspace's own Connections credentials name.
func (s *Service) ProviderFor(ctx context.Context) string {
	if s.d.InDemo(ctx) {
		return "anthropic"
	}
	if s.def != "" {
		return s.def
	}
	return ownName(s.own(ctx))
}

// Provider returns the install's provider name ("" when not set up).
func (s *Service) Provider() string { return s.def }

// Models is the role table (§6.9).
func (s *Service) Models() map[Role]string {
	return map[Role]string{
		RoleAgent: s.cfg.ModelAgent, RoleRouter: s.cfg.ModelRouter,
		RoleDeep: s.cfg.ModelDeep, RoleCheap: s.cfg.ModelCheap,
	}
}

type ctxKey struct{}

// Attach puts the layer on d and registers its health check.
func Attach(d *platform.Deps, s *Service) {
	d.Provide(ctxKey{}, s)
	d.Services.Register("llm", "Models", s.Health)
}

// From returns the layer Attach put on d (nil before Attach).
func From(d *platform.Deps) *Service {
	if d == nil {
		return nil
	}
	v, _ := d.Lookup(ctxKey{})
	s, _ := v.(*Service)
	return s
}

// Health is the honest state of the install's provider. Anthropic is
// verified with the free models endpoint, a gateway with GET /models.
func (s *Service) Health(ctx context.Context) platform.ServiceHealth {
	realKey := s.cfg.AnthropicKey != "" || (s.cfg.GatewayURL != "" && s.cfg.GatewayKey != "")
	switch s.def {
	case "stub":
		sw := s.fake
		if sw == nil {
			sw = fakes.NewSwitch(fakes.ScenarioOK)
		}
		return sw.Health(realKey)
	case "":
		return platform.ServiceHealth{State: platform.StateNotSetUp, Detail: s.whyNot}
	case "anthropic":
		a, ok := s.providers["anthropic"].(*Anthropic)
		if !ok {
			return platform.ServiceHealth{State: platform.StateKeySaved, Detail: "Anthropic provider (not verified)."}
		}
		if _, err := a.client.Models.Get(ctx, s.cfg.ModelAgent, anthropic.ModelGetParams{}); err != nil {
			return platform.ServiceHealth{State: platform.StateError, Detail: "Claude: " + err.Error()}
		}
		return platform.ServiceHealth{State: platform.StateLive, Detail: "Claude answered for " + s.cfg.ModelAgent + "."}
	case "openai_compat":
		o, ok := s.providers["openai_compat"].(*OpenAICompat)
		if !ok {
			return platform.ServiceHealth{State: platform.StateKeySaved}
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, o.baseURL+"/models", nil)
		req.Header.Set("Authorization", "Bearer "+o.key)
		resp, err := o.hc.Do(req)
		if err != nil {
			return platform.ServiceHealth{State: platform.StateError, Detail: "Model gateway: " + err.Error()}
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return platform.ServiceHealth{State: platform.StateError, Detail: fmt.Sprintf("Model gateway answered HTTP %d.", resp.StatusCode)}
		}
		return platform.ServiceHealth{State: platform.StateLive, Detail: "The model gateway answered."}
	}
	return platform.ServiceHealth{State: platform.StateKeySaved}
}

// pick resolves the provider and model for one Run.
func (s *Service) pick(ctx context.Context, req Request) (Provider, string, error) {
	name := s.def
	models := s.Models()
	var p Provider
	s.mu.RLock()
	r := s.resolver
	scripted := s.scripted
	s.mu.RUnlock()
	if s.d.InDemo(ctx) {
		// A demo workspace: never a real provider, whatever keys exist, and
		// no workspace override can choose one (D25). FOS_FAKES=llm already
		// made the stub the install's provider in New.
		r = nil
		name = "stub"
		if scripted != nil {
			p = scripted
		}
	}
	if r != nil && !s.Fake() {
		c, ok, err := r(ctx)
		if err != nil {
			return nil, "", err
		}
		if ok {
			if c.Provider != "" {
				name = c.Provider
			}
			if c.Provider == "openai_compat" && c.GatewayURL != "" && c.GatewayKey != "" {
				p = NewOpenAICompat(c.GatewayURL, c.GatewayKey, nil)
			}
			for k, v := range c.Models {
				if v != "" {
					models[k] = v
				}
			}
		}
	}
	// The workspace's own credentials (Connections, M10 §5.2) come before the
	// install's: a saved key wins, and it is the provider where the install
	// has none. own is empty for the install stub and in a demo workspace.
	if p == nil {
		if w := s.own(ctx); w != (Workspace{}) {
			if name == "" {
				name = ownName(w)
			}
			if s.supplies(name, w) {
				p = s.ownProvider(name, w)
			}
		}
	}
	if p == nil {
		p = s.providers[name]
	}
	if p == nil {
		why := s.whyNot
		if name != "" {
			why = "The " + name + " model provider is not set up."
		}
		return nil, "", platform.NotConfigured("The model provider", "/connections#llm").WithDetail(map[string]string{"reason": why})
	}
	model := req.Model
	if model == "" {
		role := req.Role
		if role == "" {
			role = RoleAgent
		}
		model = models[role]
		if model == "" {
			return nil, "", fmt.Errorf("llm: no model for role %q", role)
		}
	}
	return p, model, nil
}

// Run drives the tool loop: at most MaxSteps model calls, each preceded by
// the spend gate and followed by one fos_usage_events row. Tool calls run
// through Gate; without a Gate only read tools run (write, spend, send and
// destroy tools need approval, §6.10). On an error the Result holds what
// completed so far.
func (s *Service) Run(ctx context.Context, req Request) (Result, error) {
	var res Result
	sc, ok := platform.ScopeFrom(ctx)
	if !ok {
		return res, platform.ErrNoScope
	}
	p, model, err := s.pick(ctx, req)
	if err != nil {
		return res, err
	}
	res.Provider, res.Model = p.Name(), model
	if req.MaxSteps <= 0 {
		req.MaxSteps = DefaultMaxSteps
	}
	if req.MaxTokens <= 0 {
		req.MaxTokens = DefaultMaxTokens
	}
	if req.Source.UserID == "" && sc.Actor == platform.ActorUser {
		req.Source.UserID = sc.UserID
	}
	emit := func(e Event) {
		if req.OnEvent != nil {
			req.OnEvent(e)
		}
	}
	tools := map[string]Tool{}
	var specs []ToolSpec
	for _, t := range req.Tools {
		tools[t.Name] = t
		specs = append(specs, ToolSpec{Name: t.Name, Description: t.Description, Schema: t.Schema})
	}
	// Images and PDFs load once, within the request's media budget.
	history := s.prepareMedia(ctx, append([]Message(nil), req.Messages...))
	var total float64
	known := true

	for step := 1; step <= req.MaxSteps; step++ {
		turn := Turn{Model: model, System: req.System, Messages: history, Tools: specs, MaxTokens: req.MaxTokens}
		if ws, ok := p.(WebSearcher); ok && req.WebSearch != nil && ws.SupportsWebSearch() {
			w := *req.WebSearch
			if w.MaxUses <= 0 {
				w.MaxUses = DefaultWebSearchUses
			}
			turn.WebSearch = &w
		}

		// The spend gate runs before every call (§6.9).
		est := s.estimate(p, turn)
		statement := "This model call costs money."
		if est != nil {
			statement = fmt.Sprintf("This model call costs up to about %s.", platform.Money(*est))
		}
		resv, err := s.d.Spend.Reserve(ctx, platform.SpendRequest{
			Scope: platform.SpendScope{
				Kind: platform.UsageLLM, Module: req.Source.Module, AgentID: req.Source.AgentID,
				ComputerID: req.Source.ComputerID, UserID: req.Source.UserID, JobID: req.Source.JobID,
			},
			EstimateCents: est, Statement: statement, Confirmed: req.Confirmed, Live: p.Live(),
			TTL: 30 * time.Minute,
		})
		if err != nil {
			return s.finish(res, history, req, total, known), err
		}

		if s.fake != nil && p.Name() == "stub" {
			if err := s.fake.Apply(ctx, "The model"); err != nil {
				_ = s.d.Spend.Release(ctx, resv)
				return s.finish(res, history, req, total, known), err
			}
		}
		tr, err := p.Complete(ctx, turn, func(t string) { emit(Event{Type: EventText, Step: step, Text: t}) })
		if err != nil {
			_ = s.d.Spend.Release(context.WithoutCancel(ctx), resv)
			return s.finish(res, history, req, total, known), err
		}
		if tr.Model == "" {
			tr.Model = model
		}
		res.Model = tr.Model

		// Meter the call: one row, cost from prices.go (stub: 0; unpriced: null).
		var cost *float64
		if !p.Live() {
			zero := 0.0
			cost = &zero
		} else if c, ok := CostCents(tr.Model, tr.Usage); ok {
			cost = &c
		}
		if cost == nil {
			known = false
		} else {
			total += *cost
		}
		in, out, cached := tr.Usage.In, tr.Usage.Out, tr.Usage.CacheRead
		mctx := context.WithoutCancel(ctx)
		evID, err := s.record(mctx, platform.UsageEvent{
			Kind: platform.UsageLLM, Quantity: float64(in + out + cached), Unit: "token", CostCents: cost,
			AgentID: req.Source.AgentID, ComputerID: req.Source.ComputerID, Module: req.Source.Module,
			UserID: req.Source.UserID, JobID: req.Source.JobID, Reservation: &resv.ID,
			Provider: p.Name(), ProviderRef: tr.Ref, Model: tr.Model,
			TokensIn: &in, TokensOut: &out, TokensCached: &cached,
		})
		if err != nil {
			_ = s.d.Spend.Release(mctx, resv)
			return s.finish(res, history, req, total, known), fmt.Errorf("llm: meter: %w", err)
		}
		res.UsageEventIDs = append(res.UsageEventIDs, evID)
		if err := s.d.Spend.Settle(mctx, resv, cost, &evID); err != nil {
			return s.finish(res, history, req, total, known), fmt.Errorf("llm: settle: %w", err)
		}
		res.Usage.add(tr.Usage)
		res.Steps = step
		history = append(history, tr.Message)
		u := tr.Usage
		emit(Event{Type: EventStep, Step: step, Usage: &u, CostCents: cost, Model: tr.Model, Stop: tr.Stop})
		for _, st := range tr.ServerTools {
			in, _ := json.Marshal(map[string]string{"query": st.Query})
			emit(Event{Type: EventServerTool, Step: step, Text: st.Summary, Stop: serverToolStatus(st),
				Block: &Block{Type: BlockToolUse, ToolUseID: st.ID, Name: st.Name, Input: in}})
		}
		if tr.Stop == StopPause {
			// The provider paused a long search turn: the assistant message is
			// already in history, and sending it back continues the turn.
			if step == req.MaxSteps {
				res.Stop = StopMaxSteps
				return s.finish(res, history, req, total, known), nil
			}
			continue
		}

		calls := tr.Message.ToolCalls()
		if tr.Stop != StopToolUse || len(calls) == 0 {
			res.Stop = tr.Stop
			if res.Stop == StopToolUse {
				res.Stop = StopEndTurn
			}
			return s.finish(res, history, req, total, known), nil
		}
		if step == req.MaxSteps {
			// The model wants tools but no call is left to read their
			// results: stop without running them.
			res.Stop = StopMaxSteps
			return s.finish(res, history, req, total, known), nil
		}
		results := make([]Block, 0, len(calls))
		for _, call := range calls {
			c := call
			emit(Event{Type: EventToolCall, Step: step, Block: &c})
			r := s.runTool(ctx, req, tools, call)
			emit(Event{Type: EventToolResult, Step: step, Block: &r})
			results = append(results, r)
		}
		history = append(history, Message{Role: "user", Content: results})
	}
	res.Stop = StopMaxSteps
	return s.finish(res, history, req, total, known), nil
}

func (s *Service) runTool(ctx context.Context, req Request, tools map[string]Tool, call Block) Block {
	out := Block{Type: BlockToolResult, ToolUseID: call.ToolUseID}
	t, ok := tools[call.Name]
	if !ok {
		out.Text, out.IsError = fmt.Sprintf("There is no tool named %q.", call.Name), true
		return out
	}
	if !json.Valid(call.Input) {
		out.Text, out.IsError = "INVALID_JSON: the tool input is not valid JSON; send it again.", true
		return out
	}
	class := t.Class
	if class == "" {
		class = platform.ClassWrite
	}
	if req.Gate != nil {
		allow, msg, err := req.Gate(ctx, call, t)
		if err != nil {
			out.Text, out.IsError = err.Error(), true
			return out
		}
		if !allow {
			out.Text, out.IsError = msg, true
			if out.Text == "" {
				out.Text = "This tool call was not allowed."
			}
			return out
		}
	} else if class != platform.ClassRead {
		out.Text, out.IsError = fmt.Sprintf("%s is a %s tool and needs approval; no approval gate is set for this run.", t.Name, class), true
		return out
	}
	if t.Run == nil {
		out.Text, out.IsError = "This tool has no handler.", true
		return out
	}
	text, err := t.Run(ctx, call.Input)
	if err != nil {
		out.Text, out.IsError = err.Error(), true
		return out
	}
	out.Text = text
	return out
}

func (s *Service) finish(res Result, history []Message, req Request, total float64, known bool) Result {
	res.Messages = history[len(req.Messages):]
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Role == "assistant" {
			res.Text = history[i].Text()
			break
		}
	}
	if known && res.Steps > 0 {
		t := total
		res.CostCents = &t
	}
	if req.OnEvent != nil {
		req.OnEvent(Event{Type: EventDone, Step: res.Steps, Stop: res.Stop, Usage: &res.Usage, CostCents: res.CostCents, Model: res.Model})
	}
	return res
}

// estimate is the gate's base estimate for one call: the prompt at about 4
// characters a token, each image and PDF at its token ceiling (media.go),
// plus the full output cap, priced from prices.go. The
// stub costs 0; an unpriced model is unknown (nil). Calibration (platform
// Spend) learns how far the real calls fall below this ceiling.
func (s *Service) estimate(p Provider, t Turn) *float64 {
	if !p.Live() {
		zero := 0.0
		return &zero
	}
	chars := len(t.System)
	var media int64
	for _, m := range t.Messages {
		for _, b := range m.Content {
			chars += len(b.Text) + len(b.Input)
			media += mediaTokens(b)
		}
	}
	for _, ts := range t.Tools {
		b, _ := json.Marshal(ts.Schema)
		chars += len(ts.Name) + len(ts.Description) + len(b)
	}
	u := Usage{In: int64(chars/4+1) + media, Out: int64(t.MaxTokens)}
	if t.WebSearch != nil {
		// The ceiling: every allowed search runs. Their results are input
		// tokens the estimate can't see, as with any tool result.
		u.WebSearches = int64(t.WebSearch.MaxUses)
	}
	c, ok := CostCents(t.Model, u)
	if !ok {
		return nil
	}
	return &c
}

// record writes the call's ledger row through usage.Record, the one writer
// (M11 §6.2), or the platform writer before M11 is attached.
func (s *Service) record(ctx context.Context, e platform.UsageEvent) (uuid.UUID, error) {
	if u := usage.From(s.d); u != nil {
		return u.Record(ctx, e)
	}
	return s.d.Spend.Record(ctx, e)
}

// serverToolStatus is "ok" or "error" for an EventServerTool's Stop field.
func serverToolStatus(st ServerToolUse) string {
	if st.Failed {
		return "error"
	}
	return "ok"
}
