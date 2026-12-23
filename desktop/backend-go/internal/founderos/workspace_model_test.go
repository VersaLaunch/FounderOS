package founderos_test

// A key saved in Connections reaches the model layer (M10 §5.2, SETUP.md
// "Model provider"): through the wired app, with no install key. Until
// wireWorkspaceModel, Connections stored and checked the key (Live) while the
// chat dock, Brain Ask and every other model call answered "not set up".

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/rhl/businessos-backend/internal/founderos"
	"github.com/rhl/businessos-backend/internal/founderos/agents"
	"github.com/rhl/businessos-backend/internal/founderos/connections"
	"github.com/rhl/businessos-backend/internal/founderos/fostest"
	"github.com/rhl/businessos-backend/internal/founderos/llm"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

func TestWorkspaceModelKeyFromConnections(t *testing.T) {
	// Claude's free models call, which the Connections check makes.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Api-Key") == "" {
			http.Error(w, `{"error":{"type":"authentication_error","message":"no key"}}`, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-5-5","type":"model"}]}`))
	}))
	t.Cleanup(srv.Close)

	env := map[string]string{
		"TOKEN_ENCRYPTION_KEY": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		"SECRET_KEY":           "workspace-model-secret",
		"FOS_FAKES":            "", "ANTHROPIC_API_KEY": "", "LLM_PROVIDER": "", "LLM_GATEWAY_URL": "", "LLM_GATEWAY_KEY": "",
	}
	for k, v := range env {
		t.Setenv(k, v)
	}
	pool := fostest.DB(t)
	cfg := platform.ConfigFrom(func(k string) string { return env[k] })
	cfg.StorageDir = t.TempDir()
	d := founderos.Build(cfg, fostest.AppFor(t, pool), nil)
	conns := connections.From(d)
	conns.SetEnv(func(k string) string { return env[k] })
	conns.SetBase("llm", srv.URL)

	scoped := func(name string) context.Context {
		u := fostest.NewUser(t, pool, name)
		ws := fostest.NewWorkspace(t, pool, u, name)
		return platform.WithScope(context.Background(), platform.Scope{WorkspaceID: ws, Actor: platform.ActorUser, UserID: u.ID, Role: platform.RoleOwner})
	}
	mine, theirs := scoped("ws-model-mine"), scoped("ws-model-theirs")

	model := func(ctx context.Context) agents.ModelState {
		t.Helper()
		c, err := agents.From(d).Context(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return c.Model
	}
	if m := model(mine); m.Provider != nil || m.State != string(platform.StateNotSetUp) || m.Setup == nil {
		t.Fatalf("before any key: %+v", m)
	}

	if _, err := conns.PutSecrets(mine, "llm", map[string]string{"ANTHROPIC_API_KEY": "sk-ant-workspace-model-test-key"}); err != nil {
		t.Fatalf("save the workspace's key: %v", err)
	}
	conns.Wait() // the check PutSecrets starts

	if got := llm.From(d).ProviderFor(mine); got != "anthropic" {
		t.Fatalf("the model layer's provider with the key saved: %q, want anthropic", got)
	}
	m := model(mine)
	if m.Provider == nil || *m.Provider != "anthropic" || m.Fake || m.Setup != nil {
		t.Fatalf("chat context with the key saved: %+v", m)
	}
	if m.State != string(platform.StateLive) && m.State != string(platform.StateKeySaved) {
		t.Fatalf("chat context state %q, want live or key_saved", m.State)
	}

	// The key is that workspace's alone.
	if got := llm.From(d).ProviderFor(theirs); got != "" {
		t.Fatalf("another workspace's provider: %q", got)
	}
	if o := model(theirs); o.Provider != nil || o.State != string(platform.StateNotSetUp) {
		t.Fatalf("another workspace's chat context: %+v", o)
	}

	// Removing the key takes the provider away again.
	if err := conns.RemoveSecret(mine, "llm", "ANTHROPIC_API_KEY", true); err != nil {
		t.Fatalf("remove the key: %v", err)
	}
	conns.Wait()
	if got := llm.From(d).ProviderFor(mine); got != "" {
		t.Fatalf("provider after the key was removed: %q", got)
	}
}
