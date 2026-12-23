package agents_test

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/rhl/businessos-backend/internal/founderos/agents"
	"github.com/rhl/businessos-backend/internal/founderos/llm"
)

// searcher is a model provider that has web search, as Claude does: it keeps
// each turn and, when a turn may search, reports one search.
type searcher struct {
	mu    sync.Mutex
	turns []llm.Turn
}

func (*searcher) Name() string            { return "anthropic" }
func (*searcher) Live() bool              { return false }
func (*searcher) SupportsWebSearch() bool { return true }
func (s *searcher) Complete(_ context.Context, t llm.Turn, onText func(string)) (llm.TurnResult, error) {
	s.mu.Lock()
	s.turns = append(s.turns, t)
	s.mu.Unlock()
	res := llm.TurnResult{Message: llm.Message{Role: "assistant", Content: []llm.Block{{Type: llm.BlockText, Text: "It opens at 7."}}}, Stop: llm.StopEndTurn, Model: t.Model}
	if t.WebSearch != nil {
		res.ServerTools = []llm.ServerToolUse{{ID: "srvtoolu_t1", Name: "web_search", Query: "harbour bakery hours", Summary: "2 results: A; B"}}
		res.Usage.WebSearches = 1
	}
	if onText != nil {
		onText("It opens at 7.")
	}
	return res, nil
}

func (s *searcher) last() llm.Turn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.turns[len(s.turns)-1]
}

// TestWebSearchIsAGrantNotADefault: web search is opt-in. A new agent doesn't
// have it; with the grant the model call may search, the turn's prompt says
// so, the search is never offered as one of our own tools, and each search
// lands in the run as a tool step. A provider without web search ignores it.
func TestWebSearchIsAGrantNotADefault(t *testing.T) {
	e := newEnv(t)
	tn := e.tenant("websearch")
	p := &searcher{}
	e.llm.UseProvider(p)
	a := e.agent(tn, "Researcher", "Looks things up", "")

	var granted int
	if err := e.pool.QueryRow(t.Context(), `SELECT count(*) FROM fos_agent_tools WHERE agent_id = $1 AND tool_name = $2`, a.ID, agents.WebSearchTool).Scan(&granted); err != nil {
		t.Fatal(err)
	}
	if granted != 0 {
		t.Fatal("a new agent starts with web search; it must be granted")
	}
	th := e.direct(tn, tn.member, a.ID, "")
	out := e.post(tn, tn.member, th.ID, "When does Harbour Bakery open?")
	if st := e.waitRun(*out.RunID); st != agents.RunDone {
		t.Fatalf("run without the grant: %s", st)
	}
	if turn := p.last(); turn.WebSearch != nil || strings.Contains(turn.System, "You can search the web") {
		t.Fatalf("without the grant the turn can search: %+v", turn.WebSearch)
	}

	e.grant(tn, a.ID, agents.GrantInput{ToolName: agents.WebSearchTool})
	out = e.post(tn, tn.member, th.ID, "Check again, please.")
	if st := e.waitRun(*out.RunID); st != agents.RunDone {
		t.Fatalf("run with the grant: %s", st)
	}
	turn := p.last()
	if turn.WebSearch == nil || !strings.Contains(turn.System, "You can search the web") {
		t.Fatalf("with the grant the turn can't search (system prompt ends %q)", turn.System[max(0, len(turn.System)-80):])
	}
	for _, ts := range turn.Tools {
		if ts.Name == agents.WebSearchTool || ts.Name == "web_search" {
			t.Fatalf("web search was sent to the model as one of our tools: %s", ts.Name)
		}
	}
	var status, summary, args string
	err := e.pool.QueryRow(t.Context(), `SELECT status, coalesce(result_summary, ''), coalesce(args::text, '') FROM fos_run_steps WHERE run_id = $1 AND kind = 'tool' AND tool_name = $2`, *out.RunID, agents.WebSearchTool).Scan(&status, &summary, &args)
	if err != nil {
		t.Fatalf("no tool step for the search: %v", err)
	}
	if status != agents.StepOK || summary != "2 results: A; B" || !strings.Contains(args, "harbour bakery hours") {
		t.Fatalf("search step: %s %q %s", status, summary, args)
	}

	// The stub model has no web search: the grant changes nothing there.
	rec := &recorder{}
	e.llm.UseProvider(rec)
	out = e.post(tn, tn.member, th.ID, "And once more.")
	e.waitRun(*out.RunID)
	if got := rec.turns[len(rec.turns)-1]; got.WebSearch != nil {
		t.Fatal("a provider without web search was asked to search")
	}
}
