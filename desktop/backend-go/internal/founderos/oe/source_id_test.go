package oe

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The engine's id for a document ingested with a source_id
// (Intake.context_id_for_source): SHA-256 of workspace, NUL, source id, cut
// to 32 hex characters. The expected values were made with sha256sum, not
// with this code.
func TestSourceContextIDIsTheEnginesID(t *testing.T) {
	cases := []struct{ ws, sid, want string }{
		{"default:fos-a", "text:obsidian:Vault/a.md", "b9b81e90ab6148860fbeb8d513678ef9"},
		{"default:fos-b", "text:obsidian:Vault/a.md", "74e1e7a9c1adc7a7b3cde4e70dbd22c8"},
	}
	for _, c := range cases {
		if got := SourceContextID(c.ws, c.sid); got != c.want {
			t.Fatalf("SourceContextID(%q, %q) = %q, want %q", c.ws, c.sid, got, c.want)
		}
	}
}

// The client sends source_id to /api/ingest as given, beside the workspace,
// and leaves the field out when it is empty (the engine then makes a new
// document, as before).
func TestIngestRequestCarriesSourceID(t *testing.T) {
	var bodies []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/ingest" || r.Header.Get("Authorization") != "Bearer oe_test_key" {
			http.Error(w, "unexpected request", http.StatusTeapot)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		bodies = append(bodies, m)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"signal_id":"abc","genre":"note","type":"signal"}`)
	}))
	defer srv.Close()
	c := New(srv.URL, "oe_test_key", nil)
	ctx := context.Background()
	if _, err := c.Ingest(ctx, "default:fos-a", IngestInput{Text: "hello", Title: "Note", SourceID: "text:obsidian:Vault/a.md"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Ingest(ctx, "default:fos-a", IngestInput{Text: "hello", Title: "Note"}); err != nil {
		t.Fatal(err)
	}
	if len(bodies) != 2 {
		t.Fatalf("%d requests", len(bodies))
	}
	if bodies[0]["source_id"] != "text:obsidian:Vault/a.md" || bodies[0]["workspace"] != "default:fos-a" || bodies[0]["text"] != "hello" {
		t.Fatalf("with a source id: %v", bodies[0])
	}
	if _, ok := bodies[1]["source_id"]; ok {
		t.Fatalf("an empty source id was sent: %v", bodies[1])
	}
}

// The fake replaces a document by source id the way the engine does: the
// same source id in the same workspace is one document with the newest text
// (its id never changes), another source id or another workspace is another
// document, and an ingest without one is always new.
func TestFakeReplacesADocumentBySourceID(t *testing.T) {
	f := NewFake()
	install := f.Client()
	ctx := context.Background()
	scoped := func(slug string) (API, string) {
		t.Helper()
		ws, err := install.CreateWorkspace(ctx, CreateWorkspaceInput{Slug: slug, Name: slug, ExternalID: slug})
		if err != nil {
			t.Fatal(err)
		}
		k, err := install.MintKey(ctx, MintKeyInput{Name: slug, WorkspaceScope: []string{ws.ID}})
		if err != nil {
			t.Fatal(err)
		}
		return install.WithKey(k.Key), ws.ID
	}
	a, wsA := scoped("fos-a")
	b, wsB := scoped("fos-b")
	ingest := func(api API, ws string, in IngestInput) string {
		t.Helper()
		r, err := api.Ingest(ctx, ws, in)
		if err != nil || !r.OK {
			t.Fatalf("ingest %+v: %+v %v", in, r, err)
		}
		return r.SignalID
	}
	hits := func(api API, ws, q string) []Hit {
		t.Helper()
		res, err := api.Search(ctx, ws, SearchQuery{Q: q, Limit: 50})
		if err != nil {
			t.Fatal(err)
		}
		return res.Results
	}

	first := ingest(a, wsA, IngestInput{Text: "The retainer is 4,000 a month.", Title: "Pricing", SourceID: "text:notes/pricing.md"})
	if first != SourceContextID(wsA, "text:notes/pricing.md") {
		t.Fatalf("signal id %q is not the engine's id for the source id", first)
	}
	again := ingest(a, wsA, IngestInput{Text: "The retainer is 5,000 a month.", Title: "Pricing, updated", SourceID: "text:notes/pricing.md"})
	if again != first {
		t.Fatalf("the same source id answered another id: %q then %q", first, again)
	}
	if h := hits(a, wsA, "4,000 a month"); len(h) != 0 {
		t.Fatalf("the replaced text is still found: %+v", h)
	}
	if h := hits(a, wsA, "a month"); len(h) != 1 || h[0].ID != first || h[0].Title != "Pricing, updated" || !strings.Contains(h[0].Content, "5,000") {
		t.Fatalf("after the edit: %+v", h)
	}

	// The same text under another source id is another document.
	other := ingest(a, wsA, IngestInput{Text: "The retainer is 5,000 a month.", Title: "Copy", SourceID: "text:notes/copy.md"})
	if other == first || len(hits(a, wsA, "5,000 a month")) != 2 {
		t.Fatalf("two source ids with the same text: %q %q, %d hits", first, other, len(hits(a, wsA, "5,000 a month")))
	}

	// Another workspace with the same source id has its own document, and
	// neither workspace's ingest touches the other's.
	inB := ingest(b, wsB, IngestInput{Text: "B's own retainer is 9,000 a month.", Title: "Pricing", SourceID: "text:notes/pricing.md"})
	if inB == first || inB != SourceContextID(wsB, "text:notes/pricing.md") {
		t.Fatalf("workspace B's id %q (A's %q)", inB, first)
	}
	if h := hits(a, wsA, "a month"); len(h) != 2 {
		t.Fatalf("workspace A after B's ingest: %+v", h)
	}
	if h := hits(b, wsB, "a month"); len(h) != 1 || h[0].ID != inB {
		t.Fatalf("workspace B: %+v", h)
	}

	// A new node moves the document; it is still one.
	ingest(a, wsA, IngestInput{Text: "The retainer is 6,000 a month.", Title: "Pricing", Node: "sales", SourceID: "text:notes/pricing.md"})
	if h := hits(a, wsA, "6,000"); len(h) != 1 || h[0].ID != first || h[0].Node != "sales" || !strings.Contains(h[0].URI, "/sales/") {
		t.Fatalf("after a node change: %+v", h)
	}

	// Without a source id every ingest is new, as before.
	n1 := ingest(a, wsA, IngestInput{Text: "Pasted twice.", Title: "Paste"})
	n2 := ingest(a, wsA, IngestInput{Text: "Pasted twice.", Title: "Paste"})
	if n1 == n2 || len(hits(a, wsA, "pasted twice")) != 2 {
		t.Fatalf("ingests without a source id: %q %q", n1, n2)
	}
}
