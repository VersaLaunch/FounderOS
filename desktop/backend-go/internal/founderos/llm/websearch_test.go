package llm

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/anthropics/anthropic-sdk-go/v2/option"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// One search, two results, a cited answer: the stream Claude sends for a
// direct web search (docs, "Web search tool", Response and Streaming).
const anthropicSearchStream = `event: message_start
data: {"type":"message_start","message":{"id":"msg_ws1","type":"message","role":"assistant","model":"claude-sonnet-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":300,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_01","name":"web_search","input":{},"caller":{"type":"direct"}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"harbour bakery opening hours\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_01","caller":{"type":"direct"},"content":[{"type":"web_search_result","url":"https://bakery.example/hours","title":"Harbour Bakery: hours","encrypted_content":"enc1","page_age":"1 May 2026"},{"type":"web_search_result","url":"https://guide.example/bakeries","title":"Bakeries [guide]","encrypted_content":"enc2","page_age":null}]}}

event: content_block_stop
data: {"type":"content_block_stop","index":1}

event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":"","citations":[]}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location","url":"https://bakery.example/hours","title":"Harbour Bakery: hours","encrypted_index":"idx1","cited_text":"Open 7 to 3."}}}

event: content_block_delta
data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"It opens at 7."}}

event: content_block_stop
data: {"type":"content_block_stop","index":2}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":20,"server_tool_use":{"web_search_requests":1,"web_fetch_requests":0}}}

event: message_stop
data: {"type":"message_stop"}

`

// A paused search turn: the search ran, the answer is still to come.
const anthropicPauseStream = `event: message_start
data: {"type":"message_start","message":{"id":"msg_ws2","type":"message","role":"assistant","model":"claude-sonnet-5-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":300,"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_02","name":"web_search","input":{},"caller":{"type":"direct"}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"slow search\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"pause_turn","stop_sequence":null},"usage":{"output_tokens":5,"server_tool_use":{"web_search_requests":1,"web_fetch_requests":0}}}

event: message_stop
data: {"type":"message_stop"}

`

// searchServer stands in for Claude: it replays streams in order and keeps
// each request's body.
type searchServer struct {
	*httptest.Server
	mu      sync.Mutex
	bodies  []map[string]any
	streams []string
}

func newSearchServer(t *testing.T, streams ...string) *searchServer {
	t.Helper()
	ss := &searchServer{streams: streams}
	ss.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		ss.mu.Lock()
		n := len(ss.bodies)
		ss.bodies = append(ss.bodies, body)
		ss.mu.Unlock()
		if n >= len(ss.streams) {
			http.Error(w, "no more streams", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, ss.streams[n])
	}))
	t.Cleanup(ss.Close)
	return ss
}

func searchTool(body map[string]any) map[string]any {
	tools, _ := body["tools"].([]any)
	for _, x := range tools {
		if m, _ := x.(map[string]any); m["name"] == "web_search" {
			return m
		}
	}
	return nil
}

// TestWebSearchRunsThroughClaude: a Run with WebSearch sends Claude's own
// search tool, capped and called directly; the searches come back as server
// tool events, the cited pages go under the answer, and each search is
// billed on top of the tokens.
func TestWebSearchRunsThroughClaude(t *testing.T) {
	srv := newSearchServer(t, anthropicSearchStream)
	e := newTenv(t, nil)
	e.d.Spend = platform.NewSpend(e.pool, e.d.Activity, nil, true, 5)
	s := New(e.d)
	s.UseProvider(NewAnthropic("k", srv.URL, nil, option.WithMaxRetries(0)))

	var events []Event
	var streamed strings.Builder
	res, err := s.Run(e.ctx, Request{Messages: []Message{UserText("When does Harbour Bakery open?")}, MaxTokens: 256, WebSearch: &WebSearch{},
		OnEvent: func(ev Event) {
			switch ev.Type {
			case EventServerTool:
				events = append(events, ev)
			case EventText:
				streamed.WriteString(ev.Text)
			}
		}})
	if err != nil {
		t.Fatal(err)
	}
	tool := searchTool(srv.bodies[0])
	if tool == nil || tool["type"] != "web_search_20260318" || tool["max_uses"] != float64(DefaultWebSearchUses) {
		t.Fatalf("search tool in the request: %v", tool)
	}
	if c, _ := tool["allowed_callers"].([]any); len(c) != 1 || c[0] != "direct" {
		t.Fatalf("allowed_callers %v, want [direct]", tool["allowed_callers"])
	}
	want := "It opens at 7.\n\nSources:\n- [Harbour Bakery: hours](https://bakery.example/hours)\n"
	if res.Text != want || streamed.String() != want {
		t.Fatalf("text %q\nstreamed %q\nwant %q", res.Text, streamed.String(), want)
	}
	if len(events) != 1 || events[0].Block == nil || events[0].Block.Name != "web_search" || events[0].Stop != "ok" ||
		string(events[0].Block.Input) != `{"query":"harbour bakery opening hours"}` ||
		events[0].Text != "2 results: Harbour Bakery: hours; Bakeries [guide]" {
		t.Fatalf("server tool events %+v", events)
	}
	if res.Usage.WebSearches != 1 {
		t.Fatalf("searches counted %d", res.Usage.WebSearches)
	}
	tokens, _ := CostCents("claude-sonnet-5-5", Usage{In: 300, Out: 20})
	rows := e.usage(t)
	if len(rows) != 1 || rows[0].cost == nil || math.Abs(*rows[0].cost-(tokens+WebSearchCents)) > 1e-9 {
		t.Fatalf("metered cost %v, want tokens %v plus one search", rows[0].cost, tokens)
	}
}

// TestWebSearchContinuesAPausedTurn: pause_turn is not the end of the turn.
// The paused assistant message goes back unchanged and the answer follows.
func TestWebSearchContinuesAPausedTurn(t *testing.T) {
	srv := newSearchServer(t, anthropicPauseStream, anthropicTextStream)
	e := newTenv(t, nil)
	e.d.Spend = platform.NewSpend(e.pool, e.d.Activity, nil, true, 5)
	s := New(e.d)
	s.UseProvider(NewAnthropic("k", srv.URL, nil, option.WithMaxRetries(0)))
	res, err := s.Run(e.ctx, Request{Messages: []Message{UserText("look it up")}, MaxTokens: 256, WebSearch: &WebSearch{MaxUses: 2}})
	if err != nil {
		t.Fatal(err)
	}
	if len(srv.bodies) != 2 || res.Steps != 2 || res.Stop != StopEndTurn || res.Text != "Revenue is 42." {
		t.Fatalf("calls %d, result %+v", len(srv.bodies), res)
	}
	msgs, _ := srv.bodies[1]["messages"].([]any)
	if len(msgs) != 2 {
		t.Fatalf("the continuation sent %d messages, want the user's and the paused assistant's", len(msgs))
	}
	paused, _ := msgs[1].(map[string]any)
	blocks, _ := paused["content"].([]any)
	first, _ := blocks[0].(map[string]any)
	if paused["role"] != "assistant" || len(blocks) != 1 || first["type"] != "server_tool_use" || first["id"] != "srvtoolu_02" {
		t.Fatalf("paused message sent back as %v", paused)
	}
	if searchTool(srv.bodies[1])["max_uses"] != float64(2) {
		t.Fatalf("the continuation dropped the search tool: %v", srv.bodies[1]["tools"])
	}
	// A pause on the last allowed step stops the loop instead of spinning.
	srv2 := newSearchServer(t, anthropicPauseStream)
	s.UseProvider(NewAnthropic("k", srv2.URL, nil, option.WithMaxRetries(0)))
	res, err = s.Run(e.ctx, Request{Messages: []Message{UserText("look it up")}, MaxTokens: 256, MaxSteps: 1, WebSearch: &WebSearch{}})
	if err != nil || res.Stop != StopMaxSteps || len(srv2.bodies) != 1 {
		t.Fatalf("paused on the last step: stop %q, calls %d, err %v", res.Stop, len(srv2.bodies), err)
	}
}

// TestWebSearchOnlyWhereTheProviderHasIt: the stub and a gateway have no
// search tool, so the request carries none; and the spend estimate of a
// searching call covers every search it may make.
func TestWebSearchOnlyWhereTheProviderHasIt(t *testing.T) {
	e := newTenv(t, map[string]string{"FOS_FAKES": "llm"})
	s := New(e.d)
	res, err := s.Run(e.ctx, Request{Messages: []Message{UserText("hi")}, WebSearch: &WebSearch{}})
	if err != nil || res.Provider != "stub" || res.Usage.WebSearches != 0 {
		t.Fatalf("stub with web search asked for: %+v %v", res, err)
	}
	live := &pricedLive{}
	plain := s.estimate(live, Turn{Model: "claude-sonnet-5-5", MaxTokens: 100})
	searching := s.estimate(live, Turn{Model: "claude-sonnet-5-5", MaxTokens: 100, WebSearch: &WebSearch{MaxUses: 3}})
	if plain == nil || searching == nil || math.Abs(*searching-*plain-3*WebSearchCents) > 1e-9 {
		t.Fatalf("estimate with 3 searches %v, without %v", searching, plain)
	}
	if c, ok := CostCents("claude-sonnet-5-5", Usage{WebSearches: 4}); !ok || c != 4*WebSearchCents {
		t.Fatalf("four searches cost %v", c)
	}
	_ = context.Background
}
