package brain_test

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/rhl/businessos-backend/internal/founderos/brain"
	"github.com/rhl/businessos-backend/internal/founderos/oe"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// The source_id rule (no database): absent, null or empty is none; otherwise
// 1 to 1,024 characters with no control characters, no U+FFFD and no white
// space at either end, kept exactly as sent (no normalisation, so the NFC and
// NFD spellings of one name are two ids). The engine gets it as text:<id>.
func TestSourceIDRule(t *testing.T) {
	str := func(s string) *string { return &s }
	for _, in := range []*string{nil, str("")} {
		if got, err := brain.CheckSourceID(in); got != "" || err != nil {
			t.Fatalf("no source_id: %q %v", got, err)
		}
	}
	ok := []string{
		"a",
		"obsidian:Versa Launch Brain/03 Projects/Offer.md",
		"obsidian:Vault/Caf\u00e9.md", "obsidian:Vault/Cafe\u0301.md",
		"obsidian:Vault/\U0001F469\u200D\U0001F4BB dev log.md",
		"two  spaces inside",
		strings.Repeat("x", brain.SourceIDMax),
		strings.Repeat("\u00e9", brain.SourceIDMax),
	}
	for _, s := range ok {
		got, err := brain.CheckSourceID(&s)
		if err != nil || got != s {
			t.Fatalf("%q refused or changed: %q %v", s, got, err)
		}
	}
	bad := []string{
		strings.Repeat("x", brain.SourceIDMax+1),
		strings.Repeat("\u00e9", brain.SourceIDMax+1),
		" lead", "trail ", "\tlead", "trail\n", "trail\u00a0", "   ",
		"line\nbreak", "nul\x00inside", "del\x7finside", "c1\u0085inside",
		"replacement\ufffdinside",
	}
	for _, s := range bad {
		_, err := brain.CheckSourceID(&s)
		if pe := platform.AsError(err); err == nil || pe.Status != http.StatusBadRequest || pe.Code != "invalid_source_id" {
			t.Fatalf("%q: want 400 invalid_source_id, got %v", s, err)
		}
	}
	if brain.EngineSourceID("") != "" || brain.EngineSourceID("obsidian:Vault/a.md") != "text:obsidian:Vault/a.md" {
		t.Fatalf("engine source ids %q %q", brain.EngineSourceID(""), brain.EngineSourceID("obsidian:Vault/a.md"))
	}
}

// A text ingest with a source_id replaces the document sent before under the
// same source_id: one document with the new text, under the same signal id,
// and the old text is no longer found. Another source_id is another document;
// without one every send is a new document, as before. Each send is still its
// own row in the ingest log.
func TestIngestTextSourceIDReplaces(t *testing.T) {
	e := newEnv(t)
	tn := e.tenant("source-id")
	ws := e.oeWS(tn)
	var sent []map[string]any
	e.fake.SetObserver(func(r *http.Request, body []byte) {
		if r.URL.Path == "/api/ingest" {
			var m map[string]any
			_ = json.Unmarshal(body, &m)
			sent = append(sent, m)
		}
	})
	post := func(body map[string]any) ingestBody {
		t.Helper()
		r := e.do(http.MethodPost, api+"/brain/ingest/text", &tn.member, tn.ws, body)
		want(t, r, http.StatusCreated)
		var b ingestBody
		r.json(t, &b)
		if b.Kind != "text" || b.Status != "indexed" || b.OESignalID == nil || *b.OESignalID == "" {
			t.Fatalf("ingest %+v", b)
		}
		return b
	}
	hits := func(q string) int {
		t.Helper()
		r, sb := e.search(tn, q, "")
		want(t, r, http.StatusOK)
		return len(sb.Results)
	}
	sid := "obsidian:Versa Launch Brain/03 Projects/Offer.md"
	first := post(map[string]any{"title": "03 Projects/Offer", "text": "The retainer is 4,000 a month.", "source_id": sid})
	if wantID := oe.SourceContextID(ws, "text:"+sid); *first.OESignalID != wantID {
		t.Fatalf("signal id %s, want the engine's id for text:%s (%s)", *first.OESignalID, sid, wantID)
	}
	second := post(map[string]any{"title": "03 Projects/Offer", "text": "The retainer is 5,000 a month.", "source_id": sid})
	if second.ID == first.ID || *second.OESignalID != *first.OESignalID {
		t.Fatalf("edited note: rows %s and %s, signal ids %s and %s", first.ID, second.ID, *first.OESignalID, *second.OESignalID)
	}
	if n := hits("4,000 a month"); n != 0 {
		t.Fatalf("the replaced text is still found (%d hits)", n)
	}
	if n := hits("5,000 a month"); n != 1 {
		t.Fatalf("%d hits for the edited note, want 1", n)
	}
	copied := post(map[string]any{"title": "Copy", "text": "The retainer is 5,000 a month.", "source_id": sid + " copy"})
	if *copied.OESignalID == *first.OESignalID || hits("5,000 a month") != 2 {
		t.Fatalf("the same text under another source_id: %s, %d hits", *copied.OESignalID, hits("5,000 a month"))
	}
	p1 := post(map[string]any{"title": "Paste", "text": "Pasted twice."})
	p2 := post(map[string]any{"title": "Paste", "text": "Pasted twice."})
	if *p1.OESignalID == *p2.OESignalID || hits("pasted twice") != 2 {
		t.Fatalf("without a source_id: %s %s, %d hits", *p1.OESignalID, *p2.OESignalID, hits("pasted twice"))
	}
	if len(sent) != 5 || sent[0]["source_id"] != "text:"+sid || sent[1]["source_id"] != "text:"+sid || sent[2]["source_id"] != "text:"+sid+" copy" {
		t.Fatalf("what the engine got: %v", sent)
	}
	for _, m := range sent[3:] {
		if _, ok := m["source_id"]; ok {
			t.Fatalf("a send without a source_id carried one: %v", m)
		}
	}
	if n := e.count(`SELECT count(*) FROM fos_brain_ingests WHERE workspace_id = $1 AND kind = 'text'`, tn.ws); n != 5 {
		t.Fatalf("%d ingest rows, want one per send (5)", n)
	}
}

// source_id's limits and scope: the 1,024 character limit at and past it
// (refused before anything is stored or sent), null and empty as none, one
// workspace never replaces another's document, a text never replaces a file
// upload of the same name, and a Retry sends the same source_id again.
func TestIngestTextSourceIDLimitsScopeAndRetry(t *testing.T) {
	e := newEnv(t)
	a := e.tenant("sid-a")
	b := e.tenant("sid-b")
	post := func(tn tenant, body map[string]any) resp {
		t.Helper()
		return e.do(http.MethodPost, api+"/brain/ingest/text", &tn.member, tn.ws, body)
	}
	at := strings.Repeat("\u00e9", brain.SourceIDMax)
	want(t, post(a, map[string]any{"title": "At", "text": "at the limit", "source_id": at}), http.StatusCreated)
	calls := e.fake.Calls("/api/ingest")
	for _, bad := range []string{at + "\u00e9", " lead", "trail ", "line\nbreak", "nul\x00inside", "\ufffd"} {
		wantErr(t, post(a, map[string]any{"title": "Bad", "text": "refused", "source_id": bad}), http.StatusBadRequest, "invalid_source_id")
	}
	if n := e.count(`SELECT count(*) FROM fos_brain_ingests WHERE workspace_id = $1 AND title = 'Bad'`, a.ws); n != 0 || e.fake.Calls("/api/ingest") != calls {
		t.Fatalf("a refused source_id was recorded (%d rows) or sent (%d calls)", n, e.fake.Calls("/api/ingest")-calls)
	}
	for _, none := range []any{nil, ""} {
		r := post(a, map[string]any{"title": "None", "text": "no source id", "source_id": none})
		want(t, r, http.StatusCreated)
		var row ingestBody
		r.json(t, &row)
		if _, err := os.Stat(filepath.Join(e.d.Config.StorageDir, a.ws.String(), "brain", row.ID.String(), "source_id.txt")); !os.IsNotExist(err) {
			t.Fatalf("source_id %v kept a source_id file: %v", none, err)
		}
	}
	if r, sb := e.search(a, "no source id", ""); r.code != http.StatusOK || len(sb.Results) != 2 {
		t.Fatalf("null and empty source_id: %d hits, want 2 documents", len(sb.Results))
	}

	// Two workspaces, one source_id: each has its own document.
	want(t, post(a, map[string]any{"title": "Plan", "text": "A's plan is red.", "source_id": "vault/plan.md"}), http.StatusCreated)
	want(t, post(b, map[string]any{"title": "Plan", "text": "B's plan is blue.", "source_id": "vault/plan.md"}), http.StatusCreated)
	if _, sb := e.search(a, "plan is", ""); len(sb.Results) != 1 || !strings.Contains(sb.Results[0].L0Abstract, "red") {
		t.Fatalf("workspace A after B's send: %+v", sb.Results)
	}
	if _, sb := e.search(b, "plan is", ""); len(sb.Results) != 1 || !strings.Contains(sb.Results[0].L0Abstract, "blue") {
		t.Fatalf("workspace B: %+v", sb.Results)
	}

	// A text whose source_id reads like an upload's does not replace the upload.
	r := e.upload(a, &a.member, part{"playbook.md", []byte("Call every lead within an hour.")})
	want(t, r, http.StatusCreated)
	var up struct {
		Items []ingestBody `json:"items"`
	}
	r.json(t, &up)
	e.waitFor("the upload to be indexed", func() bool { return e.ingestRow(up.Items[0].ID).Status == "indexed" })
	want(t, post(a, map[string]any{"title": "Playbook", "text": "Call every lead within a day.", "source_id": "upload:playbook.md"}), http.StatusCreated)
	if _, sb := e.search(a, "call every lead", ""); len(sb.Results) != 2 {
		t.Fatalf("upload and text: %d hits, want 2", len(sb.Results))
	}

	// A failed send keeps its source_id beside its text, and its Retry
	// replaces the same document.
	e.fake.FailRoute("/api/ingest", 500)
	r = post(a, map[string]any{"title": "Plan", "text": "A's plan is green.", "source_id": "vault/plan.md"})
	wantErr(t, r, http.StatusBadGateway, "oe_failed")
	var eb struct {
		Error struct {
			Detail struct {
				Ingest ingestBody `json:"ingest"`
			} `json:"detail"`
		} `json:"error"`
	}
	r.json(t, &eb)
	id := eb.Error.Detail.Ingest.ID
	kept, err := os.ReadFile(filepath.Join(e.d.Config.StorageDir, a.ws.String(), "brain", id.String(), "source_id.txt"))
	if err != nil || string(kept) != "vault/plan.md" {
		t.Fatalf("kept source_id %q %v", kept, err)
	}
	e.fake.FailRoute("/api/ingest", 0)
	want(t, e.do(http.MethodPost, api+"/brain/ingests/"+id.String()+"/retry", &a.member, a.ws, nil), http.StatusAccepted)
	e.waitFor("the retry to index", func() bool { return e.ingestRow(id).Status == "indexed" })
	if row := e.ingestRow(id); row.OESignalID == nil || *row.OESignalID != oe.SourceContextID(e.oeWS(a), "text:vault/plan.md") {
		t.Fatalf("retried row %+v", row)
	}
	if _, sb := e.search(a, "plan is", ""); len(sb.Results) != 1 || !strings.Contains(sb.Results[0].L0Abstract, "green") {
		t.Fatalf("after the retry: %+v", sb.Results)
	}
}
