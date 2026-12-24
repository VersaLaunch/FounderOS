package portal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/rhl/businessos-backend/internal/founderos/fakes"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// None of these tests needs a database: the client runs against local test
// servers and the fake.

const testKey = "test-portal-agent-key-0123456789abcdef"

// typed is a fresh typed answer for each route.
var typed = map[string]func() any{
	"/health":          func() any { return &One[Health]{} },
	"/clients":         func() any { return &List[ClientSummary]{} },
	"/clients/:id":     func() any { return &One[ClientDetail]{} },
	"/projects":        func() any { return &List[ProjectSummary]{} },
	"/projects/:id":    func() any { return &One[ProjectDetail]{} },
	"/tickets":         func() any { return &List[Ticket]{} },
	"/tickets/:id":     func() any { return &One[TicketDetail]{} },
	"/leads":           func() any { return &List[Lead]{} },
	"/leads/:id":       func() any { return &One[LeadDetail]{} },
	"/billing/summary": func() any { return &One[BillingSummary]{} },
	"/activity":        func() any { return &List[ActivityEntry]{} },
}

func example(t *testing.T, route string) []byte {
	t.Helper()
	b, err := Example(Examples[route])
	if err != nil {
		t.Fatalf("%s: %v", route, err)
	}
	return b
}

// sameJSON fails unless a and b are the same JSON value (order of keys aside).
func sameJSON(t *testing.T, what string, a, b []byte) {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	if !reflect.DeepEqual(x, y) {
		t.Fatalf("%s: the JSON differs\nwant %s\n got %s", what, a, b)
	}
}

// TestTypesRoundTrip: every example answer decodes into its typed answer with
// no field the types don't have, and re-encodes to the same JSON: no field
// dropped, renamed or turned from null into a zero value.
func TestTypesRoundTrip(t *testing.T) {
	files, err := fs.Glob(examples, "testdata/agent-api/*.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 11 || len(Examples) != 11 || len(typed) != 11 {
		t.Fatalf("%d example files, %d routes, %d types: want one per route of the contract's 11", len(files), len(Examples), len(typed))
	}
	listed := map[string]bool{}
	for _, f := range Examples {
		listed["testdata/agent-api/"+f] = true
	}
	for _, f := range files {
		if !listed[f] {
			t.Errorf("%s is an example no route serves", f)
		}
	}
	for route, mk := range typed {
		raw := example(t, route)
		v := mk()
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(v); err != nil {
			t.Errorf("%s: the types miss a field: %v", route, err)
			continue
		}
		out, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		sameJSON(t, route, raw, out)
	}
}

// recorder is a test Portal: it serves the examples by route, as the
// contract's server would, and keeps every request.
type recorder struct {
	mu   sync.Mutex
	reqs []*http.Request
	srv  *httptest.Server
	// override answers one path (without the query) with a status and body.
	override map[string]struct {
		status int
		body   string
	}
}

func newRecorder(t *testing.T) *recorder {
	t.Helper()
	r := &recorder{override: map[string]struct {
		status int
		body   string
	}{}}
	ids := NewFake() // for the one id each item example holds
	r.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		r.mu.Lock()
		r.reqs = append(r.reqs, req.Clone(context.Background()))
		o, overridden := r.override[req.URL.Path]
		r.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if overridden {
			w.WriteHeader(o.status)
			_, _ = w.Write([]byte(o.body))
			return
		}
		if req.Header.Get("Authorization") != "Bearer "+testKey {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		route, id := matchRoute(strings.TrimPrefix(req.URL.Path, APIPath))
		if route == "" || !strings.HasPrefix(req.URL.Path, APIPath) || (id != "" && id != ids.ExampleID(route)) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		b, _ := Example(Examples[route])
		_, _ = w.Write(b)
	}))
	t.Cleanup(r.srv.Close)
	return r
}

func (r *recorder) set(path string, status int, body string) {
	r.mu.Lock()
	r.override[path] = struct {
		status int
		body   string
	}{status, body}
	r.mu.Unlock()
}

func (r *recorder) last(t *testing.T) *http.Request {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.reqs) == 0 {
		t.Fatal("the Portal got no request")
	}
	return r.reqs[len(r.reqs)-1]
}

func (r *recorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.reqs)
}

func (r *recorder) api(t *testing.T) *API {
	t.Helper()
	a, err := New(r.srv.URL, testKey, &http.Client{Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// TestEveryRoute calls each route's method against a test Portal: the path,
// the query (the contract's parameter names), GET, the bearer key, and the
// answer, which must be the example exactly.
func TestEveryRoute(t *testing.T) {
	r := newRecorder(t)
	a := r.api(t)
	ctx := context.Background()
	now := time.Now().UTC().Format("2006-01-02")
	cases := []struct {
		route, wantPath, wantQuery string
		call                       func() (any, error)
	}{
		{"/health", "/api/agent/v1/health", "", func() (any, error) { return a.Health(ctx) }},
		{"/clients", "/api/agent/v1/clients", "limit=2&offset=4", func() (any, error) { return a.ListClients(ctx, PageQuery{Limit: 2, Offset: 4}) }},
		{"/clients/:id", "/api/agent/v1/clients/user_ada", "", func() (any, error) { return a.GetClient(ctx, " user_ada ") }},
		{"/projects", "/api/agent/v1/projects", "clientId=user_ada&stage=building", func() (any, error) {
			return a.ListProjects(ctx, ProjectQuery{Stage: "Building", ClientID: "user_ada"})
		}},
		{"/projects/:id", "/api/agent/v1/projects/proj_bakery", "", func() (any, error) { return a.GetProject(ctx, "proj_bakery") }},
		{"/tickets", "/api/agent/v1/tickets", "clientId=user_ben&limit=50&projectId=proj_cafe&since=" + now + "&status=awaiting_client", func() (any, error) {
			return a.ListTickets(ctx, TicketQuery{PageQuery: PageQuery{Limit: 50}, Status: "AWAITING_CLIENT", ProjectID: "proj_cafe", ClientID: "user_ben", Since: now})
		}},
		{"/tickets/:id", "/api/agent/v1/tickets/tkt_1", "messages=3", func() (any, error) { return a.GetTicket(ctx, "tkt_1", 3) }},
		{"/leads", "/api/agent/v1/leads", "since=2026-12-01T05%3A00%3A00Z&stage=stage_proposal&status=contacted", func() (any, error) {
			return a.ListLeads(ctx, LeadQuery{Status: "contacted", Stage: "stage_proposal", Since: "2026-12-01T05:00:00Z"})
		}},
		{"/leads/:id", "/api/agent/v1/leads/lead_mila", "", func() (any, error) { return a.GetLead(ctx, "lead_mila") }},
		{"/billing/summary", "/api/agent/v1/billing/summary", "", func() (any, error) { return a.BillingSummary(ctx) }},
		{"/activity", "/api/agent/v1/activity", "projectId=proj_cafe", func() (any, error) { return a.Activity(ctx, ActivityQuery{ProjectID: "proj_cafe"}) }},
	}
	if len(cases) != len(Examples) {
		t.Fatalf("%d cases for %d routes", len(cases), len(Examples))
	}
	for _, c := range cases {
		got, err := c.call()
		if err != nil {
			t.Fatalf("%s: %v", c.route, err)
		}
		req := r.last(t)
		if req.Method != http.MethodGet || req.URL.Path != c.wantPath || req.URL.RawQuery != c.wantQuery {
			t.Errorf("%s: sent %s %s?%s, want GET %s?%s", c.route, req.Method, req.URL.Path, req.URL.RawQuery, c.wantPath, c.wantQuery)
		}
		if h := req.Header.Get("Authorization"); h != "Bearer "+testKey {
			t.Errorf("%s: Authorization %q", c.route, h)
		}
		if req.Header.Get("Accept") != "application/json" {
			t.Errorf("%s: Accept %q", c.route, req.Header.Get("Accept"))
		}
		out, _ := json.Marshal(got)
		sameJSON(t, c.route, example(t, c.route), out)
	}
	// Spot checks that the decoded values are the Portal's, outside text and all.
	cl, _ := a.ListClients(ctx, PageQuery{})
	if len(cl.Data) != 2 || *cl.Data[1].Name != `Ben "Benny" O'Brien <b>` || cl.Page.NextOffset == nil || *cl.Page.NextOffset != 2 {
		t.Fatalf("clients: %+v", cl)
	}
	if r.last(t).URL.RawQuery != "" {
		t.Fatalf("a zero page sent %q; the Portal's defaults apply", r.last(t).URL.RawQuery)
	}
	tk, _ := a.GetTicket(ctx, "tkt_1", 0)
	if r.last(t).URL.RawQuery != "" || len(tk.Data.Messages) != 3 || !tk.Data.Messages[2].Truncated || !tk.Data.MessagesHasMore {
		t.Fatalf("ticket: %q %+v", r.last(t).URL.RawQuery, tk.Data)
	}
	act, _ := a.Activity(ctx, ActivityQuery{})
	if act.Data[0].Channels.Meetings == nil || *act.Data[0].Channels.Meetings.NextScheduledAt != "2026-12-22T16:00:00.000Z" || act.Data[0].ProjectID != nil {
		t.Fatalf("activity: %+v", act.Data[0])
	}
}

// TestErrors: each failure the contract names, and the client's own, comes
// back as its own Kind with its own plain words.
func TestErrors(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name   string
		status int
		body   string
		hdr    http.Header
		call   func(a *API) error
		kind   Kind
		words  string
	}{
		{"off", 404, `{"error":"not_found"}`, nil, func(a *API) error { _, err := a.ListClients(ctx, PageQuery{}); return err }, KindOff, "PORTAL_AGENT_API_KEY"},
		{"wrong key", 401, `{"error":"unauthorized"}`, nil, func(a *API) error { _, err := a.ListTickets(ctx, TicketQuery{}); return err }, KindUnauthorized, "refused the key"},
		{"bad request", 400, `{"error":"bad_request","message":"limit must be 1 to 100"}`, nil, func(a *API) error { _, err := a.ListLeads(ctx, LeadQuery{}); return err }, KindBadRequest, "limit must be 1 to 100"},
		{"rate limited", 429, `{"error":"rate_limited"}`, http.Header{"Retry-After": {"7"}}, func(a *API) error { _, err := a.BillingSummary(ctx); return err }, KindRateLimited, "Try again in 7 s"},
		{"rate limited, RateLimit header", 429, `{"error":"rate_limited"}`, http.Header{"Ratelimit": {"limit=120, remaining=0, reset=12"}}, func(a *API) error { _, err := a.BillingSummary(ctx); return err }, KindRateLimited, "Try again in 12 s"},
		{"server error", 500, `{"error":"server_error"}`, nil, func(a *API) error { _, err := a.Activity(ctx, ActivityQuery{}); return err }, KindServer, "server error (HTTP 500)"},
		{"bad gateway", 502, `<html>`, nil, func(a *API) error { _, err := a.Activity(ctx, ActivityQuery{}); return err }, KindServer, "HTTP 502"},
		{"other status", 418, `{}`, nil, func(a *API) error { _, err := a.Health(ctx); return err }, KindRefused, "HTTP 418"},
		{"not JSON", 200, `<html>ok</html>`, nil, func(a *API) error { _, err := a.Health(ctx); return err }, KindBadAnswer, "not in the shape"},
		{"no asOf", 200, `{"data":{"ok":true}}`, nil, func(a *API) error { _, err := a.Health(ctx); return err }, KindBadAnswer, "not in the shape"},
		{"list as object", 200, `{"data":{},"page":{"limit":1,"offset":0,"nextOffset":null},"asOf":"x"}`, nil, func(a *API) error { _, err := a.ListClients(ctx, PageQuery{}); return err }, KindBadAnswer, "not in the shape"},
		{"list without page", 200, `{"data":[],"asOf":"x"}`, nil, func(a *API) error { _, err := a.ListClients(ctx, PageQuery{}); return err }, KindBadAnswer, "not in the shape"},
		{"wrong type", 200, `{"data":{"ok":"yes"},"asOf":"x"}`, nil, func(a *API) error { _, err := a.Health(ctx); return err }, KindBadAnswer, "not in the shape"},
	}
	seen := map[Kind]string{}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for k, v := range c.hdr {
					w.Header()[k] = v
				}
				w.WriteHeader(c.status)
				_, _ = w.Write([]byte(c.body))
			}))
			defer srv.Close()
			a, err := New(srv.URL, testKey, nil)
			if err != nil {
				t.Fatal(err)
			}
			err = c.call(a)
			var pe *Error
			if !errors.As(err, &pe) || pe.Kind != c.kind || !strings.Contains(pe.Message, c.words) {
				t.Fatalf("got %#v, want %s with %q", err, c.kind, c.words)
			}
			if pe.Status != c.status {
				t.Fatalf("status %d, want %d", pe.Status, c.status)
			}
			if strings.Contains(pe.Message, testKey) {
				t.Fatal("the key is in the error")
			}
			if prev, dup := seen[c.kind]; dup && prev != pe.Message && c.kind != KindBadAnswer && c.kind != KindServer && c.kind != KindRateLimited {
				t.Fatalf("%s has two wordings: %q and %q", c.kind, prev, pe.Message)
			}
			seen[c.kind] = pe.Message
		})
	}
	// Each of the contract's errors reads differently.
	words := map[string]Kind{}
	for k, m := range seen {
		if other, dup := words[m]; dup {
			t.Fatalf("%s and %s share the words %q", k, other, m)
		}
		words[m] = k
	}
	if seen[KindRateLimited] == "" || seen[KindOff] == seen[KindUnauthorized] {
		t.Fatal("kinds missing")
	}
}

// TestNotFoundOrOff: an item's 404 asks health. The API answering means no
// such id; health off too means the API is off; any other health failure is
// that failure.
func TestNotFoundOrOff(t *testing.T) {
	ctx := context.Background()
	r := newRecorder(t)
	a := r.api(t)
	if _, err := a.GetClient(ctx, "user_nobody"); KindOf(err) != KindNotFound || !strings.Contains(err.Error(), "no client with id user_nobody") {
		t.Fatalf("unknown id: %v", err)
	}
	if got := r.last(t).URL.Path; got != "/api/agent/v1/health" {
		t.Fatalf("the 404 wasn't checked against health: last request %s", got)
	}
	r.set("/api/agent/v1/health", 404, `{"error":"not_found"}`)
	if _, err := a.GetLead(ctx, "lead_nobody"); KindOf(err) != KindOff {
		t.Fatalf("off: %v", err)
	}
	r.set("/api/agent/v1/health", 401, `{"error":"unauthorized"}`)
	if _, err := a.GetProject(ctx, "proj_nobody"); KindOf(err) != KindUnauthorized {
		t.Fatalf("health refused the key: %v", err)
	}
	// A list's 404 is the API off: no second request.
	n := r.count()
	r.set("/api/agent/v1/tickets", 404, `{"error":"not_found"}`)
	if _, err := a.ListTickets(ctx, TicketQuery{}); KindOf(err) != KindOff || r.count() != n+1 {
		t.Fatalf("list 404: %v (%d requests)", err, r.count()-n)
	}
}

// TestTimeoutAndUnreachable: a Portal that doesn't answer in time, and one
// that isn't there.
func TestTimeoutAndUnreachable(t *testing.T) {
	block := make(chan struct{})
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-block:
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()
	defer close(block)
	a, err := New(slow.URL, testKey, &http.Client{Timeout: 150 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.Health(context.Background()); KindOf(err) != KindTimeout {
		t.Fatalf("client timeout: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	b, _ := New(slow.URL, testKey, &http.Client{Timeout: 5 * time.Second})
	if _, err := b.Health(ctx); KindOf(err) != KindTimeout {
		t.Fatalf("context deadline: %v", err)
	}
	gone := httptest.NewServer(http.NotFoundHandler())
	addr := gone.URL
	gone.Close()
	c, _ := New(addr, testKey, &http.Client{Timeout: 2 * time.Second})
	if _, err := c.Health(context.Background()); KindOf(err) != KindUnreachable || strings.Contains(err.Error(), testKey) {
		t.Fatalf("unreachable: %v", err)
	}
}

// countingTransport counts round trips; it never touches the network.
type countingTransport struct{ n int }

func (c *countingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	c.n++
	return nil, errors.New("no network in this test")
}

// TestAddressRules: https, or plain http only to loopback; no user name,
// password, query or fragment; the API's own address is the Portal's. A
// refused address never reaches the transport.
func TestAddressRules(t *testing.T) {
	ok := map[string]string{
		"https://portal.example.com":                     "https://portal.example.com",
		" https://portal.example.com/ ":                  "https://portal.example.com",
		"HTTPS://portal.example.com/client":              "https://portal.example.com/client",
		"https://portal.example.com/api/agent/v1":        "https://portal.example.com",
		"https://portal.example.com/api/agent/v1/":       "https://portal.example.com",
		"https://portal.example.com:8443/x/api/agent/v1": "https://portal.example.com:8443/x",
		"http://127.0.0.1:3000":                          "http://127.0.0.1:3000",
		"http://localhost:3000/":                         "http://localhost:3000",
		"http://[::1]:3000":                              "http://[::1]:3000",
		"http://portal.localhost":                        "http://portal.localhost",
	}
	for in, want := range ok {
		got, err := ParseAddress(in)
		if err != nil || got != want {
			t.Errorf("%q: %q %v, want %q", in, got, err, want)
		}
	}
	bad := map[string]Kind{
		"":                                   KindBadAddress,
		"portal.example.com":                 KindBadAddress,
		"http://portal.example.com":          KindInsecure,
		"http://localhost.evil.example":      KindInsecure,
		"http://10.0.0.5":                    KindInsecure,
		"ftp://portal.example.com":           KindBadAddress,
		"https://user:pw@portal.example.com": KindBadAddress,
		"https://portal.example.com/?a=1":    KindBadAddress,
		"https://portal.example.com/#top":    KindBadAddress,
		"https://":                           KindBadAddress,
	}
	for in, kind := range bad {
		rt := &countingTransport{}
		_, err := New(in, testKey, &http.Client{Transport: rt})
		if KindOf(err) != kind {
			t.Errorf("%q: %v, want %s", in, err, kind)
		}
		if rt.n != 0 {
			t.Errorf("%q: a refused address was called", in)
		}
	}
	if _, err := New("https://portal.example.com", "  ", nil); KindOf(err) != KindNoKey {
		t.Fatalf("no key: %v", err)
	}
	if _, err := New("https://portal.example.com", "has a space inside it 0123456789", nil); KindOf(err) != KindBadKey {
		t.Fatalf("a key with a space: %v", err)
	}
	if _, err := New("https://portal.example.com", "line\nbreak-0123456789-0123456789-0123", nil); KindOf(err) != KindBadKey {
		t.Fatalf("a key with a line break: %v", err)
	}
}

// TestNeverFollowsRedirects: a Portal that redirects gets one request; the
// address it points at gets none, so the key never reaches it.
func TestNeverFollowsRedirects(t *testing.T) {
	var elsewhere int
	var mu sync.Mutex
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		elsewhere++
		mu.Unlock()
		_, _ = w.Write(example(t, "/health"))
	}))
	defer other.Close()
	for _, code := range []int{301, 302, 303, 307, 308} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, other.URL+r.URL.Path, code)
		}))
		// A caller's client that would follow: New must override it.
		follow := &http.Client{Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return nil }}
		a, err := New(srv.URL, testKey, follow)
		if err != nil {
			t.Fatal(err)
		}
		_, err = a.Health(context.Background())
		srv.Close()
		if KindOf(err) != KindRedirect || strings.Contains(err.Error(), testKey) || !strings.Contains(err.Error(), "doesn't follow redirects") {
			t.Fatalf("%d: %v", code, err)
		}
		if follow.CheckRedirect(nil, nil) != nil {
			t.Fatal("New changed the caller's own client")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if elsewhere != 0 {
		t.Fatalf("the redirect target got %d requests", elsewhere)
	}
}

// TestAnswerSizeCap: an answer at the cap is read; one byte over is refused.
func TestAnswerSizeCap(t *testing.T) {
	head := `{"data":[],"page":{"limit":50,"offset":0,"nextOffset":null},"asOf":"2026-12-20T15:00:00.000Z"}`
	for _, c := range []struct {
		size int
		kind Kind
	}{{MaxAnswerBytes, ""}, {MaxAnswerBytes + 1, KindTooLarge}} {
		body := head + strings.Repeat(" ", c.size-len(head))
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
		a, _ := New(srv.URL, testKey, nil)
		_, err := a.ListClients(context.Background(), PageQuery{})
		srv.Close()
		if KindOf(err) != c.kind || (c.kind == "" && err != nil) {
			t.Fatalf("%d bytes: %v, want %q", c.size, err, c.kind)
		}
	}
}

// TestPagingAndParameterBounds: out-of-range paging and bad parameters are
// refused before any request; the bounds themselves are sent.
func TestPagingAndParameterBounds(t *testing.T) {
	r := newRecorder(t)
	a := r.api(t)
	ctx := context.Background()
	refused := map[string]func() error{
		"limit 101":       func() error { _, err := a.ListClients(ctx, PageQuery{Limit: 101}); return err },
		"limit -1":        func() error { _, err := a.ListProjects(ctx, ProjectQuery{PageQuery: PageQuery{Limit: -1}}); return err },
		"offset -1":       func() error { _, err := a.ListTickets(ctx, TicketQuery{PageQuery: PageQuery{Offset: -1}}); return err },
		"offset 50001":    func() error { _, err := a.ListLeads(ctx, LeadQuery{PageQuery: PageQuery{Offset: 50001}}); return err },
		"messages 51":     func() error { _, err := a.GetTicket(ctx, "tkt_1", 51); return err },
		"messages -1":     func() error { _, err := a.GetTicket(ctx, "tkt_1", -1); return err },
		"stage":           func() error { _, err := a.ListProjects(ctx, ProjectQuery{Stage: "done"}); return err },
		"status":          func() error { _, err := a.ListTickets(ctx, TicketQuery{Status: "open,closed"}); return err },
		"lead status":     func() error { _, err := a.ListLeads(ctx, LeadQuery{Status: "hot"}); return err },
		"id with a slash": func() error { _, err := a.GetClient(ctx, "../admin"); return err },
		"id too long":     func() error { _, err := a.GetLead(ctx, strings.Repeat("a", 65)); return err },
		"no id":           func() error { _, err := a.GetProject(ctx, " "); return err },
		"since no zone":   func() error { _, err := a.ListTickets(ctx, TicketQuery{Since: "2026-12-01T05:00:00"}); return err },
		"since 1999":      func() error { _, err := a.ListLeads(ctx, LeadQuery{Since: "1999-12-31"}); return err },
		"since tomorrow": func() error {
			_, err := a.ListTickets(ctx, TicketQuery{Since: time.Now().Add(48 * time.Hour).Format("2006-01-02")})
			return err
		},
		"since words": func() error { _, err := a.ListLeads(ctx, LeadQuery{Since: "last week"}); return err },
		"both ids": func() error {
			_, err := a.Activity(ctx, ActivityQuery{ClientID: "user_ada", ProjectID: "proj_cafe"})
			return err
		},
		"bad client id":  func() error { _, err := a.ListProjects(ctx, ProjectQuery{ClientID: "a b"}); return err },
		"bad deal stage": func() error { _, err := a.ListLeads(ctx, LeadQuery{Stage: "stage won"}); return err },
		"bad project id": func() error { _, err := a.Activity(ctx, ActivityQuery{ProjectID: "p?x=1"}); return err },
	}
	for name, call := range refused {
		if err := call(); KindOf(err) != KindInvalid {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
	if r.count() != 0 {
		t.Fatalf("%d requests went out for refused parameters", r.count())
	}
	if _, err := a.ListClients(ctx, PageQuery{Limit: MaxLimit, Offset: MaxOffset}); err != nil || r.last(t).URL.RawQuery != "limit=100&offset=50000" {
		t.Fatalf("the bounds: %v %q", err, r.last(t).URL.RawQuery)
	}
	if _, err := a.GetTicket(ctx, "tkt_1", MaxMessages); err != nil || r.last(t).URL.RawQuery != "messages=50" {
		t.Fatalf("messages 50: %v %q", err, r.last(t).URL.RawQuery)
	}
	if _, err := a.ListTickets(ctx, TicketQuery{Since: "2026-12-01T00:00:00-05:00"}); err != nil || r.last(t).URL.Query().Get("since") != "2026-12-01T00:00:00-05:00" {
		t.Fatalf("since with an offset: %v %q", err, r.last(t).URL.RawQuery)
	}
}

// TestFakeServesEveryExample: the fake answers each route with its example,
// through the real client, and checks what a Portal checks.
func TestFakeServesEveryExample(t *testing.T) {
	f := NewFake()
	a := f.API()
	ctx := context.Background()
	calls := map[string]func() (any, error){
		"/health":          func() (any, error) { return a.Health(ctx) },
		"/clients":         func() (any, error) { return a.ListClients(ctx, PageQuery{Limit: 2}) },
		"/clients/:id":     func() (any, error) { return a.GetClient(ctx, f.ExampleID("/clients/:id")) },
		"/projects":        func() (any, error) { return a.ListProjects(ctx, ProjectQuery{Stage: "live"}) },
		"/projects/:id":    func() (any, error) { return a.GetProject(ctx, f.ExampleID("/projects/:id")) },
		"/tickets":         func() (any, error) { return a.ListTickets(ctx, TicketQuery{Status: "all"}) },
		"/tickets/:id":     func() (any, error) { return a.GetTicket(ctx, f.ExampleID("/tickets/:id"), 20) },
		"/leads":           func() (any, error) { return a.ListLeads(ctx, LeadQuery{Stage: "stage_proposal"}) },
		"/leads/:id":       func() (any, error) { return a.GetLead(ctx, f.ExampleID("/leads/:id")) },
		"/billing/summary": func() (any, error) { return a.BillingSummary(ctx) },
		"/activity":        func() (any, error) { return a.Activity(ctx, ActivityQuery{ClientID: "user_ada"}) },
	}
	routes := make([]string, 0, len(calls))
	for r := range calls {
		routes = append(routes, r)
	}
	sort.Strings(routes)
	for _, route := range routes {
		got, err := calls[route]()
		if err != nil {
			t.Fatalf("%s: %v", route, err)
		}
		out, _ := json.Marshal(got)
		sameJSON(t, route, example(t, route), out)
	}
	if n := len(f.Requests()); n != len(calls) {
		t.Fatalf("the fake saw %d requests for %d calls", n, len(calls))
	}
	if want := "GET /api/agent/v1/tickets/tkt_1?messages=20"; !contains(f.Requests(), want) {
		t.Fatalf("requests %v lack %q", f.Requests(), want)
	}
	// An id the fake has no example for: not found, the API answering.
	if _, err := a.GetClient(ctx, "user_ben"); KindOf(err) != KindNotFound {
		t.Fatalf("unknown id: %v", err)
	}
	// A wrong key, as the Portal would.
	wrong, _ := New(FakeAddress, "not-the-fake-key-000000000000000000", platform.InProcessClient(handlerTransport{h: f}, Timeout))
	if _, err := wrong.Health(ctx); KindOf(err) != KindUnauthorized {
		t.Fatalf("wrong key: %v", err)
	}
	// A parameter the route doesn't take, and one sent twice.
	for q, words := range map[string]string{"limit=1&bogus=2": "unknown parameter: bogus", "limit=1&limit=2": "parameter sent twice: limit"} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, APIPath+"/clients?"+q, nil)
		req.Header.Set("Authorization", "Bearer "+FakeKey)
		f.ServeHTTP(w, req)
		if w.Code != 400 || !strings.Contains(w.Body.String(), words) {
			t.Fatalf("%s: %d %s", q, w.Code, w.Body.String())
		}
	}
	// Not GET: 404, as the contract says.
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, APIPath+"/clients", nil)
	req.Header.Set("Authorization", "Bearer "+FakeKey)
	f.ServeHTTP(w, req)
	if w.Code != 404 {
		t.Fatalf("POST: %d", w.Code)
	}
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// TestFakeScenarios: the shared switch, through the real client, and a
// health line that never reads Live.
func TestFakeScenarios(t *testing.T) {
	f := NewFake()
	a := f.API()
	ctx := context.Background()
	for sc, kind := range map[fakes.Scenario]Kind{
		fakes.ScenarioError:         KindServer,
		fakes.ScenarioNotConfigured: KindOff,
		fakes.ScenarioRateLimited:   KindRateLimited,
	} {
		f.Set(sc)
		_, err := a.ListClients(ctx, PageQuery{})
		if KindOf(err) != kind {
			t.Fatalf("%s: %v, want %s", sc, err, kind)
		}
		if sc == fakes.ScenarioRateLimited {
			var pe *Error
			errors.As(err, &pe)
			if pe.RetryAfter != 30 {
				t.Fatalf("retry after %d", pe.RetryAfter)
			}
		}
		if f.Configured() != (sc != fakes.ScenarioNotConfigured) {
			t.Fatalf("%s: configured %v", sc, f.Configured())
		}
	}
	f.Set(fakes.ScenarioSlow)
	f.SlowDelay = time.Second
	tctx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err := a.Health(tctx); KindOf(err) != KindTimeout {
		t.Fatalf("slow: %v", err)
	}
	for _, sc := range []fakes.Scenario{fakes.ScenarioOK, fakes.ScenarioSlow, fakes.ScenarioError, fakes.ScenarioNotConfigured, fakes.ScenarioRateLimited} {
		f.Set(sc)
		for _, key := range []bool{true, false} {
			if h := f.Health(key); h.State == platform.StateLive || !h.Fake {
				t.Fatalf("%s: the fake reported %+v", sc, h)
			}
		}
	}
	f.Set(fakes.ScenarioOK)
	big := []byte(`{"data":{"ok":true,"version":"v1","routes":[]},"asOf":"2026-12-23T00:00:00.000Z"}`)
	f.SetAnswer("/health", big)
	if h, err := a.Health(ctx); err != nil || len(h.Data.Routes) != 0 {
		t.Fatalf("SetAnswer: %v %+v", err, h)
	}
}

// TestAttach: the slug is registered with its fake; a demo scope always
// resolves to it; the health line exists only with FOS_FAKES=portal.
func TestAttach(t *testing.T) {
	for _, on := range []bool{false, true} {
		cfg := platform.ConfigFrom(func(k string) string {
			if k == "FOS_FAKES" && on {
				return "portal"
			}
			return ""
		})
		d := platform.NewDeps(cfg, nil, nil, nil)
		f := Attach(d)
		if got, _ := d.Clients.FakeOf(Slug).(*Fake); got != f {
			t.Fatalf("FakeOf is %T", d.Clients.FakeOf(Slug))
		}
		demo := platform.WithScope(context.Background(), platform.Scope{WorkspaceID: uuid.New(), Actor: platform.ActorUser, UserID: "u", Demo: true})
		if got, _ := d.Clients.Resolve(demo, Slug).(*Fake); got != f || !d.Clients.UseFake(demo, Slug) {
			t.Fatal("a demo scope doesn't get the fake")
		}
		if d.Clients.UseFake(context.Background(), Slug) != on {
			t.Fatalf("FOS_FAKES=%v: UseFake %v", on, !on)
		}
		found := false
		for _, h := range d.Services.Check(context.Background(), true) {
			if h.Service == Slug {
				found = true
				if !h.Fake || h.State == platform.StateLive {
					t.Fatalf("health %+v", h)
				}
			}
		}
		if found != on {
			t.Fatalf("FOS_FAKES=%v: a health line %v", on, found)
		}
	}
}
