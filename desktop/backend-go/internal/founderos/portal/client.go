// Package portal is FounderOS's read-only window into the owner's own Client
// Portal: a client for the Portal's agent API v1, its fake, and the bounds both
// keep. The agent tools that use it are in portal/tools; the Connections check
// (connections/checks.go) calls Health through this client too.
//
// The contract is the Portal's docs/agent-api.md: GET only, JSON under
// <address>/api/agent/v1/, "Authorization: Bearer <key>". While the Portal has
// no key set every address answers 404; a wrong key is 401; bad input is 400
// with a reason. testdata/agent-api holds the Portal's example answers, one per
// route, copied byte for byte from its tests/fixtures/agent-api.
//
// The client only reads. It sends the key to the saved address and nowhere
// else: it refuses plain http unless the host is this machine's loopback, and
// it never follows a redirect.
package portal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/rhl/businessos-backend/internal/founderos/platform"
)

const (
	// Slug is the window's outbound service (platform.ServiceSlugs), its
	// Connections entry and its FOS_FAKES name.
	Slug = "portal"
	// Name is how errors and the Connections board name the Portal.
	Name = "Client Portal"
	// FieldURL and FieldKey are the Connections fields (and the install's env
	// names for a default): the Portal's address and its agent API key.
	FieldURL = "PORTAL_URL"
	FieldKey = "PORTAL_AGENT_API_KEY"
	// SetupHref is the Set up link for the window.
	SetupHref = "/connections#" + Slug

	// APIPath is where the agent API lives under the Portal's address.
	APIPath = "/api/agent/v1"
	// Timeout is each request's budget.
	Timeout = 15 * time.Second
	// MaxAnswerBytes caps how much of one answer is read (2 MiB; the largest
	// answer the contract allows, a billing summary with 1,000 subscriptions,
	// is well under it).
	MaxAnswerBytes = 2 << 20
	// The contract's paging bounds.
	MaxLimit  = 100
	MaxOffset = 50000
	// MaxMessages is the most messages one ticket answer carries.
	MaxMessages = 50
)

// Kind says what went wrong, so callers can act on it without reading words.
type Kind string

const (
	KindBadAddress   Kind = "bad_address"  // the saved address can't be used
	KindInsecure     Kind = "insecure"     // plain http to a host that isn't loopback
	KindNoKey        Kind = "no_key"       // no key saved
	KindBadKey       Kind = "bad_key"      // a key that can't go in a header
	KindInvalid      Kind = "invalid"      // a parameter refused before any call
	KindOff          Kind = "off"          // 404 for everything: the Portal has no key set
	KindNotFound     Kind = "not_found"    // 404 for one item while the API answers
	KindUnauthorized Kind = "unauthorized" // 401: the wrong key
	KindBadRequest   Kind = "bad_request"  // 400, with the Portal's reason
	KindRateLimited  Kind = "rate_limited" // 429
	KindServer       Kind = "server_error" // 5xx
	KindRefused      Kind = "refused"      // any other status
	KindRedirect     Kind = "redirect"     // 3xx, never followed
	KindTooLarge     Kind = "too_large"    // over MaxAnswerBytes
	KindBadAnswer    Kind = "bad_answer"   // not the contract's shape
	KindTimeout      Kind = "timeout"      // no answer within Timeout
	KindUnreachable  Kind = "unreachable"  // no connection
)

// Error is a failed call, worded for a person (and the model).
type Error struct {
	Kind       Kind
	Status     int // the Portal's HTTP status, 0 when it didn't answer
	Message    string
	RetryAfter int // seconds, for KindRateLimited
}

func (e *Error) Error() string { return e.Message }

func errorf(kind Kind, status int, format string, args ...any) *Error {
	return &Error{Kind: kind, Status: status, Message: fmt.Sprintf(format, args...)}
}

// KindOf is err's Kind, or "" when err isn't the window's.
func KindOf(err error) Kind {
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	return ""
}

// API is a client for one Portal and one key.
type API struct {
	base string // scheme://host[:port][/prefix], no trailing slash
	key  string
	hc   *http.Client
}

// ParseAddress checks a saved Portal address and returns the base the API
// paths go under: https, or http only to a loopback host; no user name,
// password, query or fragment. The API's own address (ending in /api/agent/v1)
// is accepted too.
func ParseAddress(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", errorf(KindBadAddress, 0, "No %s address is saved. Add it in Connections, for example https://portal.example.com.", Name)
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.Opaque != "" {
		return "", errorf(KindBadAddress, 0, "The %s address isn't a web address FounderOS can use. Give it as https://portal.example.com.", Name)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
	case "http":
		if !platform.IsLoopbackHost(u.Host) {
			return "", errorf(KindInsecure, 0, "The %s address must start with https://. Plain http is allowed only for this machine's own address (localhost or 127.0.0.1), so the key never crosses a network unencrypted.", Name)
		}
	default:
		return "", errorf(KindBadAddress, 0, "The %s address must start with https://.", Name)
	}
	if u.User != nil {
		return "", errorf(KindBadAddress, 0, "The %s address has a user name or password in it. Keep the key in its own field and save the address without it.", Name)
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", errorf(KindBadAddress, 0, "The %s address has a query or a # part. Save just the address, for example https://portal.example.com.", Name)
	}
	p := strings.TrimRight(u.EscapedPath(), "/")
	p = strings.TrimRight(strings.TrimSuffix(p, APIPath), "/")
	return strings.ToLower(u.Scheme) + "://" + u.Host + p, nil
}

// New is a client for the Portal at address with key. hc nil is the guarded
// outbound client; any client given is copied with redirects refused, so the
// key can't follow one to another host.
func New(address, key string, hc *http.Client) (*API, error) {
	base, err := ParseAddress(address)
	if err != nil {
		return nil, err
	}
	key = strings.TrimSpace(key)
	if key == "" {
		return nil, errorf(KindNoKey, 0, "No %s key is saved. Save the Portal's PORTAL_AGENT_API_KEY in Connections.", Name)
	}
	if strings.IndexFunc(key, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return nil, errorf(KindBadKey, 0, "The %s key has a space or a control character in it, so it can't be sent. The Portal treats such a key as not set.", Name)
	}
	if hc == nil {
		hc = platform.OutboundClient(Slug, Timeout)
	}
	cp := *hc
	cp.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if cp.Timeout <= 0 {
		cp.Timeout = Timeout
	}
	return &API{base: base, key: key, hc: &cp}, nil
}

// Base is the address the API paths go under (tests, the check's detail).
func (a *API) Base() string { return a.base }

// get sends one GET and decodes a 200 into out.
func (a *API) get(ctx context.Context, route string, q url.Values, out any) error {
	u := a.base + APIPath + route
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return errorf(KindBadAddress, 0, "The %s address can't be used for a request: %s", Name, short(err.Error()))
	}
	req.Header.Set("Authorization", "Bearer "+a.key)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "FounderOS-portal-window")
	res, err := a.hc.Do(req)
	if err != nil {
		return transportError(ctx, err, a.hc.Timeout)
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 && res.StatusCode < 400 {
		return errorf(KindRedirect, res.StatusCode, "The %s answered with a redirect (HTTP %d). FounderOS doesn't follow redirects, so the key is never sent to another address. Save the Portal's final https address in Connections.", Name, res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, MaxAnswerBytes+1))
	if err != nil {
		if e := transportError(ctx, err, a.hc.Timeout); e.Kind == KindTimeout {
			return e
		}
		return errorf(KindUnreachable, res.StatusCode, "The %s's answer was cut off: %s", Name, short(err.Error()))
	}
	if len(body) > MaxAnswerBytes {
		return errorf(KindTooLarge, res.StatusCode, "The %s's answer was larger than %d MB, so FounderOS stopped reading it.", Name, MaxAnswerBytes>>20)
	}
	switch {
	case res.StatusCode == http.StatusOK:
		return decode(body, out)
	case res.StatusCode == http.StatusBadRequest:
		msg := portalMessage(body)
		if msg == "" {
			msg = "it gave no reason"
		}
		return errorf(KindBadRequest, res.StatusCode, "The %s refused the request (HTTP 400): %s", Name, msg)
	case res.StatusCode == http.StatusUnauthorized:
		return errorf(KindUnauthorized, res.StatusCode, "The %s refused the key (HTTP 401). Save the key the Portal has in PORTAL_AGENT_API_KEY in Connections.", Name)
	case res.StatusCode == http.StatusNotFound:
		return errorf(KindOff, res.StatusCode, "The %s answered 404, so its agent API is switched off (or the address is wrong). Set PORTAL_AGENT_API_KEY on the Portal (32 or more characters, no spaces), restart it, and save the same key in Connections.", Name)
	case res.StatusCode == http.StatusTooManyRequests:
		n := retryAfter(res.Header, time.Now())
		e := errorf(KindRateLimited, res.StatusCode, "The %s is rate limiting this server (120 requests a minute). Try again in %d s.", Name, n)
		e.RetryAfter = n
		return e
	case res.StatusCode >= 500:
		return errorf(KindServer, res.StatusCode, "The %s had a server error (HTTP %d). Its server log has the reason.", Name, res.StatusCode)
	default:
		return errorf(KindRefused, res.StatusCode, "The %s answered HTTP %d.", Name, res.StatusCode)
	}
}

// getItem is get for a route with an id. The contract answers 404 both while
// the API is off and for an id it doesn't have, so a 404 asks health which
// one it was.
func (a *API) getItem(ctx context.Context, route, what, id string, q url.Values, out any) error {
	err := a.get(ctx, route, q, out)
	if KindOf(err) != KindOff {
		return err
	}
	if _, herr := a.Health(ctx); herr == nil {
		return errorf(KindNotFound, http.StatusNotFound, "The %s has no %s with id %s.", Name, what, id)
	} else if KindOf(herr) != KindOff {
		return herr
	}
	return err
}

// decode reads a 200 answer: a JSON object with data and asOf, the data an
// array when out is a list.
func decode(body []byte, out any) error {
	var env struct {
		Data json.RawMessage `json:"data"`
		Page json.RawMessage `json:"page"`
		AsOf string          `json:"asOf"`
	}
	bad := errorf(KindBadAnswer, http.StatusOK, "The %s answered, but not in the shape of its agent API v1.", Name)
	if json.Unmarshal(body, &env) != nil || len(env.Data) == 0 || string(env.Data) == "null" || env.AsOf == "" {
		return bad
	}
	if _, list := out.(interface{ isList() }); list && (env.Data[0] != '[' || len(env.Page) == 0 || string(env.Page) == "null") {
		return bad
	}
	if json.Unmarshal(body, out) != nil {
		return bad
	}
	return nil
}

func (List[T]) isList() {}

// transportError words a failed round trip.
func transportError(ctx context.Context, err error, budget time.Duration) *Error {
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		secs := int(budget / time.Second)
		if dl, ok := ctx.Deadline(); ok && time.Until(dl) < budget {
			return errorf(KindTimeout, 0, "The %s didn't answer in time.", Name)
		}
		return errorf(KindTimeout, 0, "The %s didn't answer within %d s.", Name, secs)
	}
	if errors.Is(err, platform.ErrDemoEgress) {
		return errorf(KindUnreachable, 0, "This workspace can't reach outside services, so the %s wasn't called.", Name)
	}
	msg := err.Error()
	var ue *url.Error
	if errors.As(err, &ue) && ue.Err != nil {
		msg = ue.Err.Error()
	}
	return errorf(KindUnreachable, 0, "The %s couldn't be reached: %s", Name, short(msg))
}

// portalMessage is the "message" of a Portal error body.
func portalMessage(body []byte) string {
	var b struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &b) != nil {
		return ""
	}
	return short(b.Message)
}

// short trims a message for an error line (the Connections detail column
// holds 500 characters; the sentence around it needs room).
func short(s string) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > 200 {
		s = string(r[:200])
	}
	return s
}

// retryAfter reads Retry-After, then the standard RateLimit headers; 60 s
// when none says.
func retryAfter(h http.Header, now time.Time) int {
	clamp := func(n int) int { return max(1, min(n, 3600)) }
	if v := strings.TrimSpace(h.Get("Retry-After")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			return clamp(n)
		}
		if t, err := http.ParseTime(v); err == nil {
			return clamp(int(t.Sub(now).Seconds()))
		}
	}
	if n, err := strconv.Atoi(strings.TrimSpace(h.Get("RateLimit-Reset"))); err == nil && n >= 0 {
		return clamp(n)
	}
	for _, part := range strings.Split(h.Get("RateLimit"), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok && strings.TrimSpace(k) == "reset" {
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 0 {
				return clamp(n)
			}
		}
	}
	return 60
}

// ---- the routes ----

// Health is GET /health: the key works and the routes are listed.
func (a *API) Health(ctx context.Context) (One[Health], error) {
	var out One[Health]
	return out, a.get(ctx, "/health", nil, &out)
}

// ListClients is GET /clients, newest account first.
func (a *API) ListClients(ctx context.Context, p PageQuery) (List[ClientSummary], error) {
	var out List[ClientSummary]
	q, err := p.values()
	if err != nil {
		return out, err
	}
	return out, a.get(ctx, "/clients", q, &out)
}

// GetClient is GET /clients/:id.
func (a *API) GetClient(ctx context.Context, id string) (One[ClientDetail], error) {
	var out One[ClientDetail]
	id, err := CheckID("client id", id, true)
	if err != nil {
		return out, err
	}
	return out, a.getItem(ctx, "/clients/"+url.PathEscape(id), "client", id, nil, &out)
}

// ListProjects is GET /projects, newest first.
func (a *API) ListProjects(ctx context.Context, f ProjectQuery) (List[ProjectSummary], error) {
	var out List[ProjectSummary]
	q, err := f.values()
	if err != nil {
		return out, err
	}
	return out, a.get(ctx, "/projects", q, &out)
}

// GetProject is GET /projects/:id.
func (a *API) GetProject(ctx context.Context, id string) (One[ProjectDetail], error) {
	var out One[ProjectDetail]
	id, err := CheckID("project id", id, true)
	if err != nil {
		return out, err
	}
	return out, a.getItem(ctx, "/projects/"+url.PathEscape(id), "project", id, nil, &out)
}

// ListTickets is GET /tickets, newest first (open ones unless Status says).
func (a *API) ListTickets(ctx context.Context, f TicketQuery) (List[Ticket], error) {
	var out List[Ticket]
	q, err := f.values(time.Now())
	if err != nil {
		return out, err
	}
	return out, a.get(ctx, "/tickets", q, &out)
}

// GetTicket is GET /tickets/:id with its newest messages (0: the Portal's
// default of 20).
func (a *API) GetTicket(ctx context.Context, id string, messages int) (One[TicketDetail], error) {
	var out One[TicketDetail]
	id, err := CheckID("ticket id", id, true)
	if err != nil {
		return out, err
	}
	var q url.Values
	if messages != 0 {
		if messages < 1 || messages > MaxMessages {
			return out, errorf(KindInvalid, 0, "messages is 1 to %d.", MaxMessages)
		}
		q = url.Values{"messages": {strconv.Itoa(messages)}}
	}
	return out, a.getItem(ctx, "/tickets/"+url.PathEscape(id), "ticket", id, q, &out)
}

// ListLeads is GET /leads, newest first.
func (a *API) ListLeads(ctx context.Context, f LeadQuery) (List[Lead], error) {
	var out List[Lead]
	q, err := f.values(time.Now())
	if err != nil {
		return out, err
	}
	return out, a.get(ctx, "/leads", q, &out)
}

// GetLead is GET /leads/:id.
func (a *API) GetLead(ctx context.Context, id string) (One[LeadDetail], error) {
	var out One[LeadDetail]
	id, err := CheckID("lead id", id, true)
	if err != nil {
		return out, err
	}
	return out, a.getItem(ctx, "/leads/"+url.PathEscape(id), "lead", id, nil, &out)
}

// BillingSummary is GET /billing/summary.
func (a *API) BillingSummary(ctx context.Context) (One[BillingSummary], error) {
	var out One[BillingSummary]
	return out, a.get(ctx, "/billing/summary", nil, &out)
}

// Activity is GET /activity: the last contact per client, for one client, or
// for one project.
func (a *API) Activity(ctx context.Context, f ActivityQuery) (List[ActivityEntry], error) {
	var out List[ActivityEntry]
	q, err := f.values()
	if err != nil {
		return out, err
	}
	return out, a.get(ctx, "/activity", q, &out)
}
