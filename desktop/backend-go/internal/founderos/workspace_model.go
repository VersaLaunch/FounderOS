package founderos

import (
	"context"

	"github.com/rhl/businessos-backend/internal/founderos/connections"
	"github.com/rhl/businessos-backend/internal/founderos/llm"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

// wireWorkspaceModel hands a workspace's own model credentials to the llm
// layer (M10 §5.2, SETUP.md "Model provider"): a key saved in Connections
// wins over the install's, and is the provider where the install has none.
// Until this link existed, Connections stored and checked such a key (Live)
// while every model call still answered "not set up". Neither package imports
// the other, so the link is made here.
func wireWorkspaceModel(d *platform.Deps) {
	l := llm.From(d)
	if l == nil {
		return
	}
	conn := connections.From(d)
	// The llm layer keeps a workspace's credentials for a few seconds; a change
	// made here drops them at once.
	conn.OnChange(func(ctx context.Context, slug string) {
		if sc, ok := platform.ScopeFrom(ctx); ok && slug == "llm" {
			l.ForgetWorkspace(sc.WorkspaceID)
		}
	})
	l.SetWorkspaceSource(func(ctx context.Context) (llm.Workspace, error) {
		creds, st, err := conn.Credentials(ctx, "llm")
		if err != nil {
			return llm.Workspace{}, err
		}
		return llm.Workspace{
			AnthropicKey: creds["ANTHROPIC_API_KEY"].Reveal(),
			GatewayURL:   creds["LLM_GATEWAY_URL"].Reveal(),
			GatewayKey:   creds["LLM_GATEWAY_KEY"].Reveal(),
			State:        platform.ServiceState(st.State),
		}, nil
	})
}
