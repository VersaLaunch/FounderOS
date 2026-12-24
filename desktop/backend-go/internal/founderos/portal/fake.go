package portal

import (
	"context"
	"embed"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/rhl/businessos-backend/internal/founderos/fakes"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// examples are the Portal's own example answers, one per route, copied byte
// for byte from the Portal's tests/fixtures/agent-api (its tests prove its
// code makes exactly these). The fake serves them as they are.
//
//go:embed testdata/agent-api/*.json
var examples embed.FS

// Examples maps each route to its example answer's file.
var Examples = map[string]string{
	"/health":          "health.json",
	"/clients":         "clients.json",
	"/clients/:id":     "client.json",
	"/projects":        "projects.json",
	"/projects/:id":    "project.json",
	"/tickets":         "tickets.json",
	"/tickets/:id":     "ticket.json",
	"/leads":           "leads.json",
	"/leads/:id":       "lead.json",
	"/billing/summary": "billing-summary.json",
	"/activity":        "activity.json",
}

// params is each route's parameters (the contract's list): the fake refuses
// any other, as the Portal does, so a client that sends a wrong name fails
// against the fake too.
var params = map[string][]string{
	"/health":          nil,
	"/clients":         {"limit", "offset"},
	"/clients/:id":     nil,
	"/projects":        {"limit", "offset", "stage", "clientId"},
	"/projects/:id":    nil,
	"/tickets":         {"limit", "offset", "status", "projectId", "clientId", "since"},
	"/tickets/:id":     {"messages"},
	"/leads":           {"limit", "offset", "status", "stage", "since"},
	"/leads/:id":       nil,
	"/billing/summary": nil,
	"/activity":        {"limit", "offset", "clientId", "projectId"},
}

// Example is the named example answer's bytes.
func Example(file string) ([]byte, error) {
	return examples.ReadFile(path.Join("testdata/agent-api", file))
}

// The fake's own client uses an https name that never resolves (its transport
// answers in this process) and a key the fake checks.
const (
	FakeAddress = "https://portal.fake.invalid"
	FakeKey     = "fos-fake-portal-agent-key-000000000000"
)

// Fake is the Portal fake (FOS_FAKES=portal; always in a demo workspace). It
// answers the agent API from the example answers through the real client
// code, with the shared scenario switch: slow waits, error answers 500,
// not_configured answers 404 for everything (the Portal with no key set),
// rate_limited answers 429. Its health line never reads Live.
type Fake struct {
	*fakes.Switch
	ids map[string]string // item route -> the one id its example holds

	mu       sync.Mutex
	answers  map[string][]byte // route -> the answer it serves (the example)
	requests []string
}

// NewFake builds the fake with the scenario from env
// (FOS_FAKE_SCENARIO_PORTAL, then FOS_FAKE_SCENARIO).
func NewFake() *Fake {
	f := &Fake{Switch: fakes.NewSwitch(fakes.ScenarioFor(nil, Slug)), answers: map[string][]byte{}, ids: map[string]string{}}
	for route, file := range Examples {
		b, err := Example(file)
		if err != nil {
			panic("portal: example answer " + file + ": " + err.Error())
		}
		f.answers[route] = b
		if strings.HasSuffix(route, "/:id") {
			var one struct {
				Data struct {
					ID string `json:"id"`
				} `json:"data"`
			}
			if json.Unmarshal(b, &one) != nil || one.Data.ID == "" {
				panic("portal: example answer " + file + " has no data.id")
			}
			f.ids[route] = one.Data.ID
		}
	}
	return f
}

// ExampleID is the id the example answer for an item route holds (the only
// id the fake has for that route).
func (f *Fake) ExampleID(route string) string { return f.ids[route] }

// Configured is false in the not_configured scenario.
func (f *Fake) Configured() bool { return f.Get() != fakes.ScenarioNotConfigured }

// SetAnswer makes route (a key of Examples) answer body instead of its
// example, as a 200. Tests use it for answers no example has (the largest the
// contract allows); nothing else calls it.
func (f *Fake) SetAnswer(route string, body []byte) {
	f.mu.Lock()
	f.answers[route] = append([]byte(nil), body...)
	f.mu.Unlock()
}

// Requests lists what the fake was asked, "GET <path>?<query>", in order.
func (f *Fake) Requests() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.requests...)
}

// API is a client on the fake: the same client code a real Portal gets.
func (f *Fake) API() *API {
	a, err := New(FakeAddress, FakeKey, platform.InProcessClient(handlerTransport{h: f}, Timeout))
	if err != nil {
		panic("portal: the fake's own client: " + err.Error())
	}
	return a
}

// ServeHTTP answers one request as the Portal would.
func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	line := r.Method + " " + r.URL.Path
	if r.URL.RawQuery != "" {
		line += "?" + r.URL.RawQuery
	}
	f.requests = append(f.requests, line)
	f.mu.Unlock()
	reply := func(status int, body string) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}
	switch f.Get() {
	case fakes.ScenarioSlow:
		d := f.SlowDelay
		if d <= 0 {
			d = 2 * time.Second
		}
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-t.C:
		}
	case fakes.ScenarioError:
		reply(http.StatusInternalServerError, `{"error":"server_error"}`)
		return
	case fakes.ScenarioNotConfigured:
		reply(http.StatusNotFound, `{"error":"not_found"}`)
		return
	case fakes.ScenarioRateLimited:
		w.Header().Set("Retry-After", "30")
		reply(http.StatusTooManyRequests, `{"error":"rate_limited"}`)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, APIPath)
	if !ok || r.Method != http.MethodGet {
		reply(http.StatusNotFound, `{"error":"not_found"}`)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+FakeKey {
		reply(http.StatusUnauthorized, `{"error":"unauthorized"}`)
		return
	}
	route, id := matchRoute(rest)
	if route == "" {
		reply(http.StatusNotFound, `{"error":"not_found"}`)
		return
	}
	allowed := map[string]bool{}
	for _, p := range params[route] {
		allowed[p] = true
	}
	q := r.URL.Query()
	names := make([]string, 0, len(q))
	for k := range q {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, k := range names {
		if !allowed[k] {
			reply(http.StatusBadRequest, `{"error":"bad_request","message":"`+jsonText("unknown parameter: "+k)+`"}`)
			return
		}
		if len(q[k]) > 1 {
			reply(http.StatusBadRequest, `{"error":"bad_request","message":"`+jsonText("parameter sent twice: "+k)+`"}`)
			return
		}
	}
	if id != "" && id != f.ids[route] {
		reply(http.StatusNotFound, `{"error":"not_found"}`)
		return
	}
	f.mu.Lock()
	body := f.answers[route]
	f.mu.Unlock()
	reply(http.StatusOK, string(body))
}

// matchRoute maps a path under APIPath to its contract route and the id in it.
func matchRoute(p string) (route, id string) {
	if _, ok := Examples[p]; ok && !strings.Contains(p, ":") {
		return p, ""
	}
	for _, base := range []string{"/clients/", "/projects/", "/tickets/", "/leads/"} {
		if rest, ok := strings.CutPrefix(p, base); ok && rest != "" && !strings.Contains(rest, "/") {
			return base + ":id", rest
		}
	}
	return "", ""
}

func jsonText(s string) string {
	b, _ := json.Marshal(s)
	return strings.Trim(string(b), `"`)
}

// handlerTransport answers requests from an http.Handler in this process.
type handlerTransport struct{ h http.Handler }

func (t handlerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		t.h.ServeHTTP(rec, r)
	}()
	select {
	case <-done:
		res := rec.Result()
		res.Request = r
		return res, nil
	case <-r.Context().Done():
		return nil, r.Context().Err()
	}
}

// Attach registers the window's outbound service with its fake (W12 §3.2:
// every outbound service has one, and a demo scope always gets it). The real
// client needs a workspace's saved key, so the tools build it per call. With
// FOS_FAKES=portal the fake also gets its honest health line.
func Attach(d *platform.Deps) *Fake {
	f := NewFake()
	d.Clients.MustRegister(Slug, platform.ClientSpec{Fake: func() any { return f }})
	if d.Clients.InstallFake(Slug) {
		d.Services.Register(Slug, Name, func(context.Context) platform.ServiceHealth {
			return f.Health(strings.TrimSpace(os.Getenv(FieldKey)) != "")
		})
	}
	return f
}
