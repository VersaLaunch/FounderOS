package tools_test

// The saved-key path, end to end: Connections holds the Portal's address and
// key for a workspace, its check calls the Portal's health route, and the
// tools then read the Portal with that key. This needs the test database.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/rhl/businessos-backend/internal/founderos"
	"github.com/rhl/businessos-backend/internal/founderos/agents"
	"github.com/rhl/businessos-backend/internal/founderos/connections"
	"github.com/rhl/businessos-backend/internal/founderos/fostest"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
	"github.com/rhl/businessos-backend/internal/founderos/portal"
	"github.com/rhl/businessos-backend/internal/middleware"
)

func TestSavedKeyReachesThePortal(t *testing.T) {
	gin.SetMode(gin.TestMode)
	pool := fostest.DB(t)
	cfg := platform.ConfigFrom(func(string) string { return "" })
	cfg.StorageDir = t.TempDir()
	cfg.SecretKey = "portal-window-test-secret"
	cfg.TokenEncryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" // 32 zero bytes, test only
	d := founderos.Build(cfg, fostest.AppFor(t, pool), nil)
	founderos.RegisterRoutes(gin.New().Group("/api/v1"), middleware.AuthMiddleware(fostest.UpstreamFor(t, pool)), d)
	owner := fostest.NewUser(t, pool, "portal-window-owner")
	ws := fostest.NewWorkspace(t, pool, owner, "portal-window")
	ctx := platform.WithScope(context.Background(), platform.Scope{WorkspaceID: ws, Actor: platform.ActorUser, UserID: owner.ID, Role: platform.RoleOwner})
	conn := connections.From(d)
	conn.SetCheckOnRead(false)
	t.Cleanup(conn.Wait)

	// The owner's Portal, on this machine: the examples, for its key only.
	const key = "portal-window-db-test-key-0123456789abcdef"
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.URL.Path+" "+r.Header.Get("Authorization"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
			return
		}
		route := strings.TrimPrefix(r.URL.Path, portal.APIPath)
		file, ok := portal.Examples[route]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		b, _ := portal.Example(file)
		_, _ = w.Write(b)
	}))
	defer srv.Close()

	tl, ok := agents.LookupTool(d, "portal_list_clients")
	if !ok {
		t.Fatal("portal_list_clients isn't registered")
	}
	tc := agents.ToolCtx{Ctx: ctx, Deps: d, WorkspaceID: ws.String(), UserID: owner.ID}
	if ok, href := tl.Configured(tc); ok || href != "/connections#portal" {
		t.Fatalf("before any key: configured %v %q", ok, href)
	}

	if _, err := conn.PutConfig(ctx, portal.Slug, map[string]string{portal.FieldURL: srv.URL}); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.PutSecrets(ctx, portal.Slug, map[string]string{portal.FieldKey: key}); err != nil {
		t.Fatal(err)
	}
	conn.Wait() // the check after the save
	st, err := conn.Status(ctx, portal.Slug)
	if err != nil || st.State != connections.StateLive {
		t.Fatalf("after the check: %+v %v", st, err)
	}
	if ok, _ := tl.Configured(tc); !ok {
		t.Fatal("a Live connection's tools aren't configured")
	}
	res, err := tl.Run(tc, json.RawMessage(`{"limit":2}`))
	if err != nil || !strings.Contains(res.Summary, "2 clients") {
		t.Fatalf("run: %v %q", err, res.Summary)
	}
	mu.Lock()
	got := append([]string(nil), seen...)
	mu.Unlock()
	if len(got) < 2 || got[0] != "/api/agent/v1/health Bearer "+key || got[len(got)-1] != "/api/agent/v1/clients Bearer "+key {
		t.Fatalf("the Portal saw %v", got)
	}

	// A key the Portal doesn't have: the check fails, the connection reads
	// Error, and the tools are Not set up.
	if _, err := conn.PutSecrets(ctx, portal.Slug, map[string]string{portal.FieldKey: "not-the-portal-key-0123456789abcdef"}); err != nil {
		t.Fatal(err)
	}
	conn.Wait()
	st, _ = conn.Status(ctx, portal.Slug)
	if st.State != connections.StateError || !strings.Contains(st.Detail, "refused the key") {
		t.Fatalf("wrong key: %+v", st)
	}
	if ok, _ := tl.Configured(tc); ok {
		t.Fatal("tools read configured on a connection in Error")
	}
	if _, err := tl.Run(tc, json.RawMessage(`{}`)); err == nil || !strings.Contains(err.Error(), "not set up") {
		t.Fatalf("run on Error: %v", err)
	}

	// Plain http to a host that isn't this machine: the check refuses before
	// any request, so the key never leaves.
	if _, err := conn.PutSecrets(ctx, portal.Slug, map[string]string{portal.FieldKey: key}); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.PutConfig(ctx, portal.Slug, map[string]string{portal.FieldURL: "http://portal.example.com"}); err != nil {
		t.Fatal(err)
	}
	conn.Wait()
	st, _ = conn.Status(ctx, portal.Slug)
	if st.State != connections.StateError || !strings.Contains(st.Detail, "https://") {
		t.Fatalf("plain http: %+v", st)
	}
}
