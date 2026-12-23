package llm

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2/option"
	"github.com/google/uuid"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// keyServer stands in for Claude: it answers every Messages call with a short
// text stream and records the key each call carried.
type keyServer struct {
	*httptest.Server
	mu   sync.Mutex
	keys []string
}

func newKeyServer(t *testing.T) *keyServer {
	t.Helper()
	ks := &keyServer{}
	ks.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("X-Api-Key")
		if key == "" {
			key = strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		}
		ks.mu.Lock()
		ks.keys = append(ks.keys, key)
		ks.mu.Unlock()
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, anthropicTextStream)
	}))
	t.Cleanup(ks.Close)
	return ks
}

func (ks *keyServer) seen() []string {
	ks.mu.Lock()
	defer ks.mu.Unlock()
	return append([]string(nil), ks.keys...)
}

func (ks *keyServer) anthropic(key string) Provider {
	return NewAnthropic(key, ks.URL, nil, option.WithMaxRetries(0))
}

// sourceFor answers w for one workspace and nothing for any other, counting
// its calls.
func sourceFor(ws uuid.UUID, w Workspace, calls *int) WorkspaceSource {
	return func(ctx context.Context) (Workspace, error) {
		*calls++
		if sc, _ := platform.ScopeFrom(ctx); sc.WorkspaceID != ws {
			return Workspace{}, nil
		}
		return w, nil
	}
}

// TestWorkspaceKeySuppliesTheProvider: on an install with no model provider,
// the key a workspace saved in Connections is its provider (M10 §5.2). Before,
// Connections read Live for that key while every model call answered
// not_configured.
func TestWorkspaceKeySuppliesTheProvider(t *testing.T) {
	ks := newKeyServer(t)
	e := newTenv(t, nil)
	e.d.Spend = platform.NewSpend(e.pool, e.d.Activity, nil, true, 5)
	s := New(e.d)
	s.newAnthropic = ks.anthropic
	if got := s.ProviderFor(e.ctx); got != "" {
		t.Fatalf("no key anywhere: provider %q", got)
	}

	var calls int
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{AnthropicKey: "ws-key", State: platform.StateLive}, &calls))
	if got := s.ProviderFor(e.ctx); got != "anthropic" {
		t.Fatalf("with the workspace's key: provider %q, want anthropic", got)
	}
	if st, own := s.OwnState(e.ctx); !own || st != platform.StateLive {
		t.Fatalf("own state %q %v, want live true", st, own)
	}
	res, err := s.Run(e.ctx, Request{Messages: []Message{UserText("hi")}, MaxTokens: 64})
	if err != nil {
		t.Fatal(err)
	}
	if res.Provider != "anthropic" || res.Text == "" {
		t.Fatalf("result %+v", res)
	}
	if got := ks.seen(); len(got) != 1 || got[0] != "ws-key" {
		t.Fatalf("keys sent %v, want the workspace's", got)
	}
	if rows := e.usage(t); len(rows) != 1 || rows[0].provider != "anthropic" {
		t.Fatalf("usage rows %+v", rows)
	}

	// Another workspace, and a call with no workspace, have no provider: the
	// key is this workspace's alone.
	other := platform.WithScope(context.Background(), platform.Scope{WorkspaceID: uuid.New(), Actor: platform.ActorUser, UserID: "someone-else", Role: platform.RoleOwner})
	if got := s.ProviderFor(other); got != "" {
		t.Fatalf("another workspace: provider %q", got)
	}
	if _, own := s.OwnState(other); own {
		t.Fatal("another workspace reads this one's state")
	}
	if got := s.ProviderFor(context.Background()); got != "" {
		t.Fatalf("no workspace: provider %q", got)
	}
	// The install's health is still the install's: nothing set up.
	if h := s.Health(context.Background()); h.State != platform.StateNotSetUp {
		t.Fatalf("install health %+v", h)
	}
	// Credentials with no check yet read Key saved, never Not set up.
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{AnthropicKey: "ws-key", State: platform.StateNotSetUp}, &calls))
	if st, own := s.OwnState(e.ctx); !own || st != platform.StateKeySaved {
		t.Fatalf("unchecked own state %q %v, want key_saved true", st, own)
	}
}

// TestWorkspaceKeyWinsOverTheInstalls: with an install key too, the
// workspace's own key is the one sent; credentials that only repeat the
// install's leave the install's provider and its health in charge.
func TestWorkspaceKeyWinsOverTheInstalls(t *testing.T) {
	ks := newKeyServer(t)
	e := newTenv(t, map[string]string{"ANTHROPIC_API_KEY": "install-key"})
	e.d.Spend = platform.NewSpend(e.pool, e.d.Activity, nil, true, 5)
	s := New(e.d)
	s.providers["anthropic"] = ks.anthropic("install-key")
	s.newAnthropic = ks.anthropic

	var calls int
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{AnthropicKey: "install-key", State: platform.StateLive}, &calls))
	if _, own := s.OwnState(e.ctx); own {
		t.Fatal("the install's own key read as the workspace's")
	}
	if _, err := s.Run(e.ctx, Request{Messages: []Message{UserText("hi")}, MaxTokens: 64}); err != nil {
		t.Fatal(err)
	}

	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{AnthropicKey: "ws-key", State: platform.StateError}, &calls))
	if st, own := s.OwnState(e.ctx); !own || st != platform.StateError {
		t.Fatalf("own state %q %v, want error true", st, own)
	}
	if _, err := s.Run(e.ctx, Request{Messages: []Message{UserText("hi")}, MaxTokens: 64}); err != nil {
		t.Fatal(err)
	}
	if got := ks.seen(); len(got) != 2 || got[0] != "install-key" || got[1] != "ws-key" {
		t.Fatalf("keys sent %v, want the install's then the workspace's", got)
	}
	if got := s.ProviderFor(e.ctx); got != "anthropic" {
		t.Fatalf("provider %q", got)
	}
}

// TestWorkspaceKeyKeepsFakesAndTheSpendGate: a saved key changes neither rule.
// With the install stub on, the stub answers and the key is never read (fakes
// stay fakes). With live spend off, the call is refused before it is made.
func TestWorkspaceKeyKeepsFakesAndTheSpendGate(t *testing.T) {
	ks := newKeyServer(t)

	stub := newTenv(t, map[string]string{"FOS_FAKES": "llm"})
	s := New(stub.d)
	s.newAnthropic = ks.anthropic
	var calls int
	s.SetWorkspaceSource(sourceFor(stub.ws, Workspace{AnthropicKey: "ws-key"}, &calls))
	if got := s.ProviderFor(stub.ctx); got != "stub" {
		t.Fatalf("install stub: provider %q", got)
	}
	res, err := s.Run(stub.ctx, Request{Messages: []Message{UserText("hi")}})
	if err != nil || res.Provider != "stub" {
		t.Fatalf("install stub: result %+v err %v", res, err)
	}
	if _, own := s.OwnState(stub.ctx); own || calls != 0 || len(ks.seen()) != 0 {
		t.Fatalf("install stub: own %v, source calls %d, keys sent %v", own, calls, ks.seen())
	}

	// The default install guard: live spend off.
	e := newTenv(t, nil)
	s = New(e.d)
	s.newAnthropic = ks.anthropic
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{AnthropicKey: "ws-key"}, &calls))
	_, err = s.Run(e.ctx, Request{Messages: []Message{UserText("hi")}})
	var fe *platform.Error
	if !errors.As(err, &fe) || fe.Code != "live_spend_off" {
		t.Fatalf("live spend off: err %v", err)
	}
	if got := ks.seen(); len(got) != 0 {
		t.Fatalf("live spend off, but a call went out: %v", got)
	}
}

// TestWorkspaceGatewaySuppliesTheProvider: the same for an OpenAI-compatible
// gateway the workspace saved, where the install has no provider.
func TestWorkspaceGatewaySuppliesTheProvider(t *testing.T) {
	e := newTenv(t, nil)
	s := New(e.d)
	var calls int
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{GatewayURL: "http://127.0.0.1:9/v1", GatewayKey: "gw-key"}, &calls))
	if got := s.ProviderFor(e.ctx); got != "openai_compat" {
		t.Fatalf("provider %q, want openai_compat", got)
	}
	p, _, err := s.pick(e.ctx, Request{})
	if err != nil || p.Name() != "openai_compat" {
		t.Fatalf("pick %v %v", p, err)
	}
	// A URL without its key is no provider.
	s.SetWorkspaceSource(sourceFor(e.ws, Workspace{GatewayURL: "http://127.0.0.1:9/v1"}, &calls))
	if got := s.ProviderFor(e.ctx); got != "" {
		t.Fatalf("a gateway URL alone: provider %q", got)
	}
}
