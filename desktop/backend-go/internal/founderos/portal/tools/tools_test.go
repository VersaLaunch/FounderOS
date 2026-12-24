package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/rhl/businessos-backend/internal/founderos/agents"
	"github.com/rhl/businessos-backend/internal/founderos/fakes"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
	"github.com/rhl/businessos-backend/internal/founderos/portal"
)

// These tests need no database: the tools run on Deps with no pool, against
// the fake (FOS_FAKES=portal) or a demo scope. The saved-key path needs
// Connections and a database: see window_db_test.go.

func deps(t *testing.T, fakeOn bool) (*platform.Deps, *portal.Fake) {
	t.Helper()
	cfg := platform.ConfigFrom(func(k string) string {
		if k == "FOS_FAKES" && fakeOn {
			return "portal"
		}
		return ""
	})
	d := platform.NewDeps(cfg, nil, nil, nil)
	f := portal.Attach(d)
	Register(d)
	return d, f
}

func tool(t *testing.T, d *platform.Deps, name string) agents.Tool {
	t.Helper()
	tl, ok := agents.LookupTool(d, name)
	if !ok {
		t.Fatalf("%s isn't registered", name)
	}
	return tl
}

func call(t *testing.T, d *platform.Deps, ctx context.Context, name, args string) (agents.ToolResult, error) {
	t.Helper()
	return tool(t, d, name).Run(agents.ToolCtx{Ctx: ctx, Deps: d}, json.RawMessage(args))
}

func exampleData(t *testing.T, route string) any {
	t.Helper()
	b, err := portal.Example(portal.Examples[route])
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Data any `json:"data"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v.Data
}

func asJSON(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestToolsAreReadOptInAndOutsideText: every window tool is registered as
// read, opt-in, tied to the Client Portal connection, and listed as outside
// text (agents/egress.go), so a turn that used one asks before egress.
func TestToolsAreReadOptInAndOutsideText(t *testing.T) {
	d, _ := deps(t, false)
	var mine []string
	for _, tl := range agents.Tools(d) {
		if strings.HasPrefix(tl.Name, Module+"_") {
			mine = append(mine, tl.Name)
		}
	}
	want := append([]string(nil), Names...)
	if strings.Join(sorted(mine), ",") != strings.Join(sorted(want), ",") {
		t.Fatalf("registered %v, want %v", mine, want)
	}
	for _, name := range Names {
		tl := tool(t, d, name)
		if err := tl.Validate(); err != nil {
			t.Errorf("%v", err)
		}
		if tl.Class != platform.ClassRead || tl.Gated() || !tl.OptIn || tl.Connection != portal.Slug || tl.Module != Module || tl.Configured == nil {
			t.Errorf("%s: class %s gated %v opt-in %v connection %q module %q", name, tl.Class, tl.Gated(), tl.OptIn, tl.Connection, tl.Module)
		}
		if !tl.IsUntrusted() {
			t.Errorf("%s returns text written outside FounderOS but isn't in the outside-text table", name)
		}
		if tl.HasEgress() || tl.DefaultAutoApprove || tl.Server {
			t.Errorf("%s: egress %v, auto %v, server %v", name, tl.EgressArgs(), tl.DefaultAutoApprove, tl.Server)
		}
		if strings.ContainsAny(tl.Description, "\u2014\u2013") {
			t.Errorf("%s: a dash in the description", name)
		}
		if props, _ := tl.Schema()["properties"].(map[string]any); props == nil {
			t.Errorf("%s: no schema properties", name)
		}
	}
	found := false
	for _, ti := range d.Tools.All() {
		if ti.Name == "portal_get_ticket" {
			found = ti.Module == Module && ti.Class == platform.ClassRead
		}
	}
	if !found {
		t.Fatal("portal_get_ticket isn't in the platform's tool index as portal/read")
	}
}

func sorted(s []string) []string {
	out := append([]string(nil), s...)
	for i := range out {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out
}

// TestEveryToolReadsTheExamples: each tool, on the fake, gives the model the
// Portal's answer unchanged and a short summary of it.
func TestEveryToolReadsTheExamples(t *testing.T) {
	d, f := deps(t, true)
	ctx := context.Background()
	cases := []struct {
		name, args, route, key string
		summary                []string
	}{
		{"portal_list_clients", `{}`, "/clients", "clients", []string{"2 clients", "1 ticket waiting on your team", "more from offset 2"}},
		{"portal_get_client", `{"id":"user_ada"}`, "/clients/:id", "client", []string{"Ada Lovelace (Bright Bakery)", "2 projects", "2 open tickets (1 your team's turn)", "0 failed payments", "Last contact 1 day ago"}},
		{"portal_list_projects", `{"stage":"live"}`, "/projects", "projects", []string{"2 projects at live"}},
		{"portal_get_project", `{"id":"proj_bakery"}`, "/projects/:id", "project", []string{"Bright Bakery site for Ada Lovelace", "live", "billing active", "2 open tasks (1 blocked)", "1 open ticket"}},
		{"portal_list_tickets", `{}`, "/tickets", "tickets", []string{"3 tickets (open)", "1 your team's turn", "that is the last page"}},
		{"portal_get_ticket", `{"id":"tkt_1"}`, "/tickets/:id", "ticket", []string{"The menu page shows last week's specials", "your team's turn", "waiting 10 days", "3 messages shown", "older ones not shown"}},
		{"portal_list_leads", `{}`, "/leads", "leads", []string{"2 leads", "1 with an overdue next step"}},
		{"portal_get_lead", `{"id":"lead_mila"}`, "/leads/:id", "lead", []string{"Mila Watrel (Mila's Flowers", "contacted", "last touch 2 days ago", "2 open tasks (1 overdue)", "2 deals"}},
		{"portal_billing_summary", `{}`, "/billing/summary", "billing", []string{"248.00 USD from 2 subscriptions", "2 failed invoices open, 148.00 USD due", "1 project at risk"}},
		{"portal_last_contact", `{}`, "/activity", "entries", []string{"2 entries", "0 with no contact in 30 days"}},
	}
	if len(cases) != len(Names) {
		t.Fatalf("%d cases for %d tools", len(cases), len(Names))
	}
	for _, c := range cases {
		res, err := call(t, d, ctx, c.name, c.args)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		for _, w := range c.summary {
			if !strings.Contains(res.Summary, w) {
				t.Errorf("%s: summary %q lacks %q", c.name, res.Summary, w)
			}
		}
		data, _ := res.Data.(map[string]any)
		if !reflect.DeepEqual(asJSON(t, data[c.key]), exampleData(t, c.route)) {
			t.Errorf("%s: the data isn't the Portal's answer:\n%s", c.name, mustJSON(data[c.key]))
		}
		if data["asOf"] != "2026-12-20T15:00:00.000Z" {
			t.Errorf("%s: asOf %v", c.name, data["asOf"])
		}
		if _, cut := data["trimmed"]; cut {
			t.Errorf("%s: an example answer was cut", c.name)
		}
		if b, _ := json.Marshal(res.Data); len(b) > MaxDataBytes {
			t.Errorf("%s: %d bytes", c.name, len(b))
		}
	}
	// One client's contact, in words (the Portal answers one entry for a
	// client id; the fake's example has two, so it gets the first alone).
	var act portal.List[portal.ActivityEntry]
	b, _ := portal.Example(portal.Examples["/activity"])
	if err := json.Unmarshal(b, &act); err != nil {
		t.Fatal(err)
	}
	act.Data = act.Data[:1]
	f.SetAnswer("/activity", []byte(mustJSON(act)))
	res, err := call(t, d, ctx, "portal_last_contact", `{"client_id":"user_ada"}`)
	if err != nil || !strings.Contains(res.Summary, "Ada Lovelace: last contact 1 day ago; they last wrote 3 days ago, your team last reached out 1 day ago.") {
		t.Fatalf("one client: %v %q", err, res.Summary)
	}
	if len(f.Requests()) == 0 {
		t.Fatal("nothing reached the fake")
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func errCode(err error) string {
	var pe *platform.Error
	if errors.As(err, &pe) {
		return pe.Code
	}
	return ""
}

// TestToolArguments: every argument is checked before any request (a bad
// call never reaches the Portal), and a good one is sent under the
// contract's own names.
func TestToolArguments(t *testing.T) {
	d, f := deps(t, true)
	ctx := context.Background()
	future := time.Now().Add(72 * time.Hour).Format("2006-01-02")
	bad := map[string][]string{
		"portal_list_clients":    {`{"bogus":1}`, `{"limit":"20"}`, `{"limit":51}`, `{"limit":-1}`, `{"offset":-1}`, `{"offset":50001}`, `[1]`, `{"limit":1}{"limit":2}`},
		"portal_get_client":      {`{}`, `{"id":""}`, `{"id":"../x"}`, `{"id":"` + strings.Repeat("a", 65) + `"}`, `{"id":7}`, `{"id":"user_ada","x":1}`},
		"portal_list_projects":   {`{"stage":"done"}`, `{"client_id":"a b"}`, `{"clientId":"user_ada"}`, `{"limit":100}`},
		"portal_get_project":     {`{}`, `{"id":"p/1"}`},
		"portal_list_tickets":    {`{"status":"bogus"}`, `{"since":"yesterday"}`, `{"since":"` + future + `"}`, `{"since":"1999-01-01"}`, `{"project_id":"x y"}`, `{"client_id":"x?y"}`},
		"portal_get_ticket":      {`{}`, `{"id":"tkt_1","messages":51}`, `{"id":"tkt_1","messages":-2}`, `{"id":"tkt 1"}`},
		"portal_list_leads":      {`{"status":"warm"}`, `{"stage":"stage won"}`, `{"since":"2026-13-01"}`},
		"portal_get_lead":        {`{}`, `{"id":"lead_mila/x"}`},
		"portal_billing_summary": {`{"limit":1}`},
		"portal_last_contact":    {`{"client_id":"user_ada","project_id":"proj_cafe"}`, `{"client_id":"a/b"}`, `{"offset":-5}`},
	}
	for name, list := range bad {
		for _, args := range list {
			before := len(f.Requests())
			_, err := call(t, d, ctx, name, args)
			if errCode(err) != "invalid_args" {
				t.Errorf("%s %s: %v, want invalid_args", name, args, err)
			}
			if len(f.Requests()) != before {
				t.Errorf("%s %s: a refused call reached the Portal", name, args)
			}
		}
	}
	good := map[string]struct{ args, want string }{
		"portal_list_clients":  {`{"limit":5,"offset":10}`, "GET /api/agent/v1/clients?limit=5&offset=10"},
		"portal_list_projects": {`{"stage":"BUILDING","client_id":" user_ada "}`, "GET /api/agent/v1/projects?clientId=user_ada&limit=20&stage=building"},
		"portal_list_tickets":  {`{"status":"All","project_id":"proj_cafe","client_id":"user_ben","since":"2026-12-01","limit":50}`, "GET /api/agent/v1/tickets?clientId=user_ben&limit=50&projectId=proj_cafe&since=2026-12-01&status=all"},
		"portal_get_ticket":    {`{"id":"tkt_1"}`, "GET /api/agent/v1/tickets/tkt_1?messages=10"},
		"portal_list_leads":    {`{"status":"qualified","stage":"stage_proposal","since":"2026-12-01T05:00:00Z"}`, "GET /api/agent/v1/leads?limit=20&since=2026-12-01T05%3A00%3A00Z&stage=stage_proposal&status=qualified"},
		"portal_last_contact":  {`{"project_id":"proj_cafe"}`, "GET /api/agent/v1/activity?limit=20&projectId=proj_cafe"},
	}
	for name, c := range good {
		if _, err := call(t, d, ctx, name, c.args); err != nil {
			t.Fatalf("%s %s: %v", name, c.args, err)
		}
		reqs := f.Requests()
		if got := reqs[len(reqs)-1]; got != c.want {
			t.Errorf("%s: sent %q, want %q", name, got, c.want)
		}
	}
	// No arguments at all is the same as {}.
	if _, err := call(t, d, ctx, "portal_billing_summary", ``); err != nil {
		t.Fatalf("empty args: %v", err)
	}
}

// TestNotSetUp: with no fake and no usable key the tools read Not set up with
// the Set up link, and a call says so instead of reaching anything.
func TestNotSetUp(t *testing.T) {
	d, f := deps(t, false)
	ctx := context.Background() // no workspace: Connections has nothing usable
	for _, name := range Names {
		tl := tool(t, d, name)
		ok, href := tl.Configured(agents.ToolCtx{Ctx: ctx, Deps: d})
		if ok || href != "/connections#portal" {
			t.Fatalf("%s: configured %v %q", name, ok, href)
		}
	}
	_, err := call(t, d, ctx, "portal_list_clients", `{}`)
	var pe *platform.Error
	if !errors.As(err, &pe) || pe.Code != "not_configured" || pe.Setup != "/connections#portal" || !strings.Contains(pe.Message, "Connections") {
		t.Fatalf("run without a key: %v", err)
	}
	if len(f.Requests()) != 0 {
		t.Fatal("the fake was called for a real workspace")
	}
	// The fake in its not_configured scenario is Not set up too.
	d2, f2 := deps(t, true)
	f2.Set(fakes.ScenarioNotConfigured)
	if ok, href := tool(t, d2, "portal_get_ticket").Configured(agents.ToolCtx{Ctx: ctx, Deps: d2}); ok || href != "/connections#portal" {
		t.Fatalf("not_configured fake: %v %q", ok, href)
	}
	if _, err := call(t, d2, ctx, "portal_get_ticket", `{"id":"tkt_1"}`); errCode(err) != "not_configured" {
		t.Fatalf("not_configured fake run: %v", err)
	}
}

// TestDemoScopeGetsTheFake: a demo workspace always reads the fake, with no
// FOS_FAKES and no key.
func TestDemoScopeGetsTheFake(t *testing.T) {
	d, f := deps(t, false)
	ctx := platform.WithScope(context.Background(), platform.Scope{WorkspaceID: uuid.New(), Actor: platform.ActorUser, UserID: "demo-owner", Demo: true})
	if ok, _ := tool(t, d, "portal_list_leads").Configured(agents.ToolCtx{Ctx: ctx, Deps: d}); !ok {
		t.Fatal("a demo workspace's tools aren't configured")
	}
	res, err := call(t, d, ctx, "portal_list_leads", `{}`)
	if err != nil || !strings.Contains(res.Summary, "2 leads") || len(f.Requests()) != 1 {
		t.Fatalf("demo: %v %q %v", err, res.Summary, f.Requests())
	}
}

// TestToolErrors: the window's failures reach the model as the platform's
// errors with the window's words, and a fake's failures go through the same
// mapping.
func TestToolErrors(t *testing.T) {
	cases := map[portal.Kind]struct {
		status int
		code   string
		setup  bool
	}{
		portal.KindInvalid:      {400, "invalid_args", false},
		portal.KindNotFound:     {404, "not_found", false},
		portal.KindBadRequest:   {400, "portal_bad_request", false},
		portal.KindOff:          {503, "portal_api_off", true},
		portal.KindUnauthorized: {502, "portal_key_refused", true},
		portal.KindBadAddress:   {503, "not_configured", true},
		portal.KindInsecure:     {503, "not_configured", true},
		portal.KindNoKey:        {503, "not_configured", true},
		portal.KindBadKey:       {503, "not_configured", true},
		portal.KindRateLimited:  {429, "rate_limited", false},
		portal.KindServer:       {502, "upstream_failed", false},
		portal.KindTimeout:      {502, "upstream_failed", false},
		portal.KindUnreachable:  {502, "upstream_failed", false},
		portal.KindRedirect:     {502, "upstream_failed", false},
		portal.KindTooLarge:     {502, "upstream_failed", false},
		portal.KindBadAnswer:    {502, "upstream_failed", false},
		portal.KindRefused:      {502, "upstream_failed", false},
	}
	for kind, want := range cases {
		msg := "words for " + string(kind)
		err := toolError(&portal.Error{Kind: kind, Status: 418, Message: msg, RetryAfter: 9})
		var pe *platform.Error
		if !errors.As(err, &pe) || pe.Status != want.status || pe.Code != want.code || pe.Message != msg || (pe.Setup != "") != want.setup {
			t.Errorf("%s: %+v, want %+v", kind, pe, want)
		}
	}
	if other := errors.New("plain"); toolError(other) != other {
		t.Fatal("a foreign error was rewrapped")
	}
	d, f := deps(t, true)
	ctx := context.Background()
	f.Set(fakes.ScenarioError)
	if _, err := call(t, d, ctx, "portal_list_clients", `{}`); errCode(err) != "upstream_failed" || !strings.Contains(err.Error(), "server error") {
		t.Fatalf("error scenario: %v", err)
	}
	f.Set(fakes.ScenarioRateLimited)
	_, err := call(t, d, ctx, "portal_billing_summary", `{}`)
	var pe *platform.Error
	if !errors.As(err, &pe) || pe.Status != http.StatusTooManyRequests || pe.Detail.(map[string]any)["retry_after"] != 30 {
		t.Fatalf("rate limited: %v", err)
	}
	f.Set(fakes.ScenarioOK)
	if _, err := call(t, d, ctx, "portal_get_client", `{"id":"user_nobody"}`); errCode(err) != "not_found" || !strings.Contains(err.Error(), "no client with id user_nobody") {
		t.Fatalf("unknown id: %v", err)
	}
}

// TestResultsFitTheBound: the largest answers the contract allows are cut,
// list by list, to fit one tool result, keep their order (newest first), and
// say what was cut; a cut list page carries on from the last item shown.
func TestResultsFitTheBound(t *testing.T) {
	d, f := deps(t, true)
	ctx := context.Background()
	long := strings.Repeat("x", 100)
	s := func(v string) *string { return &v }

	var bill portal.One[portal.BillingSummary]
	bill.AsOf = "2026-12-23T00:00:00.000Z"
	bill.Data.MRR.Available = true
	cents, n := int64(123456), 1000
	bill.Data.MRR.TotalCents, bill.Data.MRR.SubscriptionsCounted, bill.Data.MRR.Currency = &cents, &n, s("usd")
	for i := 0; i < 1000; i++ {
		bill.Data.MRR.Subscriptions = append(bill.Data.MRR.Subscriptions, portal.Subscription{SubscriptionID: s(fmt.Sprintf("sub_%04d", i)), ProjectName: s(long), CountedInMRR: true})
	}
	for i := 0; i < 200; i++ {
		bill.Data.FailedPayments.Items = append(bill.Data.FailedPayments.Items, portal.FailedInvoice{InvoiceID: s(fmt.Sprintf("in_%03d", i)), FailedPayment: portal.FailedPayment{ProjectName: s(long)}})
	}
	for i := 0; i < 500; i++ {
		bill.Data.AtRiskProjects = append(bill.Data.AtRiskProjects, portal.AtRiskProject{ProjectID: s(fmt.Sprintf("p_%03d", i)), ProjectName: s(long)})
	}
	bill.Data.FailedPayments.OpenInvoiceCount = 200
	f.SetAnswer("/billing/summary", []byte(mustJSON(bill)))
	res, err := call(t, d, ctx, "portal_billing_summary", `{}`)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(res.Data)
	got := res.Data.(map[string]any)["billing"].(*portal.BillingSummary)
	if len(b) > MaxDataBytes+1024 || !got.MRR.SubscriptionsHasMore || !got.FailedPayments.ItemsHasMore || !got.AtRiskProjectsHasMore {
		t.Fatalf("billing: %d bytes, has more %v %v %v", len(b), got.MRR.SubscriptionsHasMore, got.FailedPayments.ItemsHasMore, got.AtRiskProjectsHasMore)
	}
	if *got.MRR.Subscriptions[0].SubscriptionID != "sub_0000" || *got.MRR.TotalCents != 123456 || got.FailedPayments.OpenInvoiceCount != 200 {
		t.Fatal("the cut lost the first items or a total")
	}
	if !strings.Contains(res.Summary, "Cut to fit") || !strings.Contains(res.Summary, "subscriptions") || !strings.Contains(res.Summary, "1,234.56 USD") {
		t.Fatalf("summary %q", res.Summary)
	}

	var tk portal.One[portal.TicketDetail]
	tk.AsOf, tk.Data.ID = "2026-12-23T00:00:00.000Z", "tkt_1"
	for i := 0; i < 50; i++ {
		tk.Data.Messages = append(tk.Data.Messages, portal.TicketMessage{ID: fmt.Sprintf("msg_%02d", i), Text: s(strings.Repeat("m", 2000))})
	}
	f.SetAnswer("/tickets/:id", []byte(mustJSON(tk)))
	res, err = call(t, d, ctx, "portal_get_ticket", `{"id":"tkt_1","messages":50}`)
	if err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(res.Data)
	gt := res.Data.(map[string]any)["ticket"].(*portal.TicketDetail)
	if len(b) > MaxDataBytes+1024 || len(gt.Messages) == 0 || len(gt.Messages) >= 50 || gt.Messages[0].ID != "msg_00" || !gt.MessagesHasMore {
		t.Fatalf("ticket: %d bytes, %d messages, has more %v", len(b), len(gt.Messages), gt.MessagesHasMore)
	}
	if tr := res.Data.(map[string]any)["trimmed"].(map[string]Trim); tr["messages"].Of != 50 || tr["messages"].Shown != len(gt.Messages) {
		t.Fatalf("trimmed %+v", tr)
	}

	var cl portal.List[portal.ClientSummary]
	cl.AsOf, cl.Page = "2026-12-23T00:00:00.000Z", portal.Page{Limit: 50, Offset: 100}
	for i := 0; i < 50; i++ {
		c := portal.ClientSummary{ID: fmt.Sprintf("user_%02d", i), Name: s(long)}
		for j := 0; j < 10; j++ {
			c.Projects = append(c.Projects, portal.Project{ID: fmt.Sprintf("p_%02d_%d", i, j), Name: s(long), SiteURL: s("https://" + long + ".example")})
		}
		cl.Data = append(cl.Data, c)
	}
	f.SetAnswer("/clients", []byte(mustJSON(cl)))
	res, err = call(t, d, ctx, "portal_list_clients", `{"limit":50,"offset":100}`)
	if err != nil {
		t.Fatal(err)
	}
	b, _ = json.Marshal(res.Data)
	items := res.Data.(map[string]any)["clients"].([]portal.ClientSummary)
	page := res.Data.(map[string]any)["page"].(portal.Page)
	if len(b) > MaxDataBytes+1024 || len(items) == 0 || len(items) >= 50 || items[0].ID != "user_00" {
		t.Fatalf("clients: %d bytes, %d items", len(b), len(items))
	}
	if page.NextOffset == nil || *page.NextOffset != 100+len(items) {
		t.Fatalf("next offset %v after %d items from 100", page.NextOffset, len(items))
	}
	if !strings.Contains(res.Summary, fmt.Sprintf("more from offset %d", 100+len(items))) {
		t.Fatalf("summary %q", res.Summary)
	}
}

// TestFit: the cut stops as soon as the value fits, never goes under a list's
// floor, and leaves a value that already fits alone.
func TestFit(t *testing.T) {
	v := struct {
		A []string `json:"a"`
		B []string `json:"b"`
	}{}
	for i := 0; i < 400; i++ {
		v.A = append(v.A, strings.Repeat("a", 40))
	}
	for i := 0; i < 10; i++ {
		v.B = append(v.B, strings.Repeat("b", 40))
	}
	more := false
	tr := fit(&v, 4096, sliceCut("a", &v.A, &more), cut{name: "b", n: func() int { return len(v.B) }, keep: func(k int) { v.B = v.B[:k] }, min: 10})
	b, _ := json.Marshal(v)
	if len(b) > 4096 || !more || len(v.B) != 10 || tr["a"].Of != 400 || tr["a"].Shown != len(v.A) {
		t.Fatalf("%d bytes, more %v, b %d, trim %+v", len(b), more, len(v.B), tr)
	}
	// Not much under the bound: a quarter at a time.
	if len(b) < 4096*3/4-200 {
		t.Fatalf("cut far below the bound: %d bytes", len(b))
	}
	small := struct {
		A []string `json:"a"`
	}{A: []string{"x"}}
	if tr := fit(&small, 4096, sliceCut("a", &small.A, nil)); len(tr) != 0 || len(small.A) != 1 {
		t.Fatalf("a small value was cut: %+v", tr)
	}
	if trimNote(nil) != "" || !strings.Contains(trimNote(map[string]Trim{"a": {Shown: 3, Of: 9}}), "a 3 of 9") {
		t.Fatal("trim note")
	}
}

// TestWords: the summary helpers.
func TestWords(t *testing.T) {
	c := int64(123456789)
	if got := money(&c, nil); got != "1,234,567.89 USD" {
		t.Fatalf("money %q", got)
	}
	neg, eur := int64(-5), "eur"
	if got := money(&neg, &eur); got != "-0.05 EUR" {
		t.Fatalf("money %q", got)
	}
	if money(nil, nil) != "an unknown amount" || count(1, "entry") != "1 entry" || count(2, "entry") != "2 entries" || count(0, "deal") != "0 deals" {
		t.Fatal("words")
	}
	zero, one, five := 0, 1, 5
	if daysAgo(nil) != "never" || daysAgo(&zero) != "today" || daysAgo(&one) != "1 day ago" || daysAgo(&five) != "5 days ago" {
		t.Fatal("days ago")
	}
	if who(nil, nil, "id_1") != "id_1" || clip(strings.Repeat("é", 100), 10) != strings.Repeat("é", 7)+"..." {
		t.Fatal("who or clip")
	}
}
