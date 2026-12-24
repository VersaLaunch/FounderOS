// Package tools registers the Client Portal window's agent tools: one per
// route of the Portal's agent API v1 (health is the Connections check's). They
// live apart from portal because they reach Connections for the saved key, and
// Connections reaches portal for its check.
//
// Every tool is read (it changes nothing in the Portal, or anywhere) and
// opt-in: no agent has one until someone grants it on that agent's sheet. Each
// is tied to the Client Portal connection, so without a usable key it reads Not
// set up with a Set up link and the model never sees it. Their results carry
// text the Portal's own users wrote (names, ticket subjects and messages), so
// agents/egress.go lists every one as outside text: a turn that used one asks
// before any tool that sends data out.
package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/rhl/businessos-backend/internal/founderos/agents"
	"github.com/rhl/businessos-backend/internal/founderos/connections"
	"github.com/rhl/businessos-backend/internal/founderos/platform"
	"github.com/rhl/businessos-backend/internal/founderos/portal"
)

// Module is the tools' module prefix (<module>_<verb>). It isn't a
// fos_modules id: the window has no screen to switch off. A grant is the
// switch.
const Module = "portal"

// Bounds on what one tool result gives the model.
const (
	// DefaultLimit and MaxLimit are a list tool's page size (the Portal
	// allows 100; a tool result stays under MaxDataBytes).
	DefaultLimit = 20
	MaxLimit     = 50
	// DefaultMessages is how many of a ticket's newest messages
	// portal_get_ticket asks for when the model doesn't say.
	DefaultMessages = 10
	// MaxDataBytes is the most JSON one result carries. The run step keeps 64
	// KB and cuts anything longer mid-text, so a result over this is cut down
	// list by list first, and says so.
	MaxDataBytes = 48 << 10
)

// Names are the window's tools, in the order they register.
var Names = []string{
	"portal_list_clients", "portal_get_client",
	"portal_list_projects", "portal_get_project",
	"portal_list_tickets", "portal_get_ticket",
	"portal_list_leads", "portal_get_lead",
	"portal_billing_summary", "portal_last_contact",
}

// window resolves the Portal client for a call's scope.
type window struct {
	d  *platform.Deps
	hc *http.Client
}

// Register adds the window's tools to d's registry (founderos.RegisterRoutes
// calls it, after portal.Attach registered the slug and its fake).
func Register(d *platform.Deps) {
	w := &window{d: d, hc: platform.OutboundClient(portal.Slug, portal.Timeout)}
	for _, t := range w.tools() {
		t.Module, t.Class, t.OptIn, t.Connection, t.Configured = Module, platform.ClassRead, true, portal.Slug, w.configured
		agents.RegisterTool(d, t)
	}
}

// fake is the scope's fake when its calls go to one (FOS_FAKES=portal, or a
// demo workspace, always).
func (w *window) fake(ctx context.Context) (*portal.Fake, bool) {
	if !w.d.Clients.UseFake(ctx, portal.Slug) {
		return nil, false
	}
	f, _ := w.d.Clients.Resolve(ctx, portal.Slug).(*portal.Fake)
	return f, true
}

// configured is each tool's Configured: the fake when the scope gets one,
// else the Client Portal connection's honest state (usable: Live or Key
// saved; an Error or no key is Not set up).
func (w *window) configured(tc agents.ToolCtx) (bool, string) {
	if f, ok := w.fake(tc.Ctx); ok {
		if f != nil && f.Configured() {
			return true, ""
		}
		return false, portal.SetupHref
	}
	conn := connections.From(w.d)
	if conn == nil {
		return false, portal.SetupHref
	}
	st, err := conn.Status(tc.Ctx, portal.Slug)
	if err != nil || !st.Usable {
		return false, portal.SetupHref
	}
	return true, ""
}

// api is the client for this call: the fake, or the Portal at the address
// and key the workspace saved in Connections (or the install's default).
func (w *window) api(ctx context.Context) (*portal.API, error) {
	if f, ok := w.fake(ctx); ok {
		if f == nil || !f.Configured() {
			return nil, notSetUp("")
		}
		return f.API(), nil
	}
	conn := connections.From(w.d)
	if conn == nil {
		return nil, notSetUp("")
	}
	creds, st, err := conn.Credentials(ctx, portal.Slug)
	if err != nil {
		var pe *platform.Error
		if errors.As(err, &pe) && pe.Code == "not_configured" {
			return nil, notSetUp("")
		}
		return nil, err
	}
	if !st.Usable {
		return nil, notSetUp(st.Detail)
	}
	addr, key := creds[portal.FieldURL].Reveal(), creds[portal.FieldKey].Reveal()
	if strings.TrimSpace(addr) == "" || strings.TrimSpace(key) == "" {
		return nil, notSetUp("")
	}
	a, err := portal.New(addr, key, w.hc)
	if err != nil {
		return nil, toolError(err)
	}
	return a, nil
}

func notSetUp(detail string) error {
	e := platform.NotConfigured(portal.Name, portal.SetupHref)
	e.Message = "The " + portal.Name + " connection is not set up. Save the Portal's address and its agent API key in Connections."
	if d := strings.TrimSpace(detail); d != "" && d != "Not set up." {
		e.Message += " Connections says: " + d
	}
	return e
}

// toolError maps the window's errors to the platform's, keeping the words.
func toolError(err error) error {
	var pe *portal.Error
	if !errors.As(err, &pe) {
		return err
	}
	e := &platform.Error{Status: http.StatusBadGateway, Code: "upstream_failed", Message: pe.Message, Detail: map[string]any{"slug": portal.Slug, "kind": pe.Kind, "provider_status": pe.Status}}
	switch pe.Kind {
	case portal.KindInvalid:
		return platform.BadRequest("invalid_args", pe.Message)
	case portal.KindNotFound:
		e.Status, e.Code = http.StatusNotFound, "not_found"
	case portal.KindBadRequest:
		e.Status, e.Code = http.StatusBadRequest, "portal_bad_request"
	case portal.KindOff:
		e.Status, e.Code, e.Setup = http.StatusServiceUnavailable, "portal_api_off", portal.SetupHref
	case portal.KindUnauthorized:
		e.Code, e.Setup = "portal_key_refused", portal.SetupHref
	case portal.KindBadAddress, portal.KindInsecure, portal.KindNoKey, portal.KindBadKey:
		e.Status, e.Code, e.Setup = http.StatusServiceUnavailable, "not_configured", portal.SetupHref
	case portal.KindRateLimited:
		e.Status, e.Code = http.StatusTooManyRequests, "rate_limited"
		e.Detail = map[string]any{"slug": portal.Slug, "retry_after": pe.RetryAfter}
	}
	return e
}

// decode reads a tool's arguments strictly: an argument the tool doesn't
// take, or a value of the wrong type, is refused by name.
func decode(raw json.RawMessage, v any) error {
	if t := bytes.TrimSpace(raw); len(t) == 0 || string(t) == "null" {
		raw = json.RawMessage(`{}`)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return platform.BadRequest("invalid_args", "The tool's arguments aren't valid: "+err.Error())
	}
	if dec.More() {
		return platform.BadRequest("invalid_args", "The tool's arguments must be one JSON object.")
	}
	return nil
}

// pageOf checks a list tool's limit and offset.
func pageOf(limit, offset int) (portal.PageQuery, error) {
	if limit == 0 {
		limit = DefaultLimit
	}
	if limit < 1 || limit > MaxLimit {
		return portal.PageQuery{}, platform.BadRequest("invalid_args", fmt.Sprintf("limit is 1 to %d.", MaxLimit))
	}
	if offset < 0 || offset > portal.MaxOffset {
		return portal.PageQuery{}, platform.BadRequest("invalid_args", fmt.Sprintf("offset is 0 to %d.", portal.MaxOffset))
	}
	return portal.PageQuery{Limit: limit, Offset: offset}, nil
}

// checked runs the window's own argument checks and maps their errors.
func checked(v string, err error) (string, error) {
	if err != nil {
		return "", toolError(err)
	}
	return v, nil
}
