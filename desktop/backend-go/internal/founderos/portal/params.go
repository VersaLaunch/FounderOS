package portal

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The contract's parameters (docs/agent-api.md, Parameters). The client
// checks every one before a call, so a bad value is refused here in plain
// words instead of costing a request, and only the parameters a route lists
// are ever sent (the Portal refuses any other).

// The contract's choices. They aren't case sensitive; the client sends them
// in lower case.
var (
	ProjectStages  = []string{"onboarding", "building", "live", "offboarding", "archived"}
	TicketStatuses = []string{"open", "all", "in_progress", "awaiting_client", "resolved", "closed", "duplicate", "wont_fix", "under_review", "planned", "shipped", "declined"}
	LeadStatuses   = []string{"new", "contacted", "qualified", "unqualified", "converted", "lost"}
)

// idPattern is what the Portal writes for an id.
var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// CheckID trims an id and checks it is one the Portal could have made:
// letters, digits, _ and -, up to 64 characters. An empty id is refused when
// required and passes through as "" otherwise.
func CheckID(what, id string, required bool) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		if required {
			return "", errorf(KindInvalid, 0, "A %s is needed.", what)
		}
		return "", nil
	}
	if !idPattern.MatchString(id) {
		return "", errorf(KindInvalid, 0, "That %s isn't one the Portal makes: ids are letters, digits, _ and -, up to 64 characters.", what)
	}
	return id, nil
}

// CheckChoice lowers v and checks it is one of choices ("" passes as "").
func CheckChoice(what, v string, choices []string) (string, error) {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" {
		return "", nil
	}
	for _, c := range choices {
		if v == c {
			return v, nil
		}
	}
	return "", errorf(KindInvalid, 0, "%s is one of %s.", what, strings.Join(choices, ", "))
}

// CheckSince checks a since value: a date (YYYY-MM-DD, midnight UTC) or an
// ISO time with its zone, from 2000 up to now.
func CheckSince(v string, now time.Time) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", nil
	}
	t, err := time.Parse("2006-01-02", v)
	if err != nil {
		t, err = time.Parse(time.RFC3339Nano, v)
	}
	if err != nil {
		return "", errorf(KindInvalid, 0, "since is a date (2026-12-01) or a time with its zone (2026-12-01T05:00:00Z).")
	}
	if t.UTC().Year() < 2000 {
		return "", errorf(KindInvalid, 0, "since is from the year 2000 on.")
	}
	if t.After(now.Add(time.Minute)) {
		return "", errorf(KindInvalid, 0, "since can't be in the future.")
	}
	return v, nil
}

// PageQuery is a list's paging: Limit 0 leaves the Portal's default (50).
type PageQuery struct {
	Limit  int
	Offset int
}

func (p PageQuery) values() (url.Values, error) {
	q := url.Values{}
	if p.Limit != 0 {
		if p.Limit < 1 || p.Limit > MaxLimit {
			return nil, errorf(KindInvalid, 0, "limit is 1 to %d.", MaxLimit)
		}
		q.Set("limit", strconv.Itoa(p.Limit))
	}
	if p.Offset < 0 || p.Offset > MaxOffset {
		return nil, errorf(KindInvalid, 0, "offset is 0 to %d.", MaxOffset)
	}
	if p.Offset > 0 {
		q.Set("offset", strconv.Itoa(p.Offset))
	}
	return q, nil
}

// ProjectQuery is GET /projects' filters.
type ProjectQuery struct {
	PageQuery
	Stage    string // a lifecycle stage
	ClientID string
}

func (f ProjectQuery) values() (url.Values, error) {
	q, err := f.PageQuery.values()
	if err != nil {
		return nil, err
	}
	if err := set(q, "stage", func() (string, error) { return CheckChoice("stage", f.Stage, ProjectStages) }); err != nil {
		return nil, err
	}
	if err := set(q, "clientId", func() (string, error) { return CheckID("client id", f.ClientID, false) }); err != nil {
		return nil, err
	}
	return q, nil
}

// TicketQuery is GET /tickets' filters. Status "" is the Portal's default,
// every open status.
type TicketQuery struct {
	PageQuery
	Status    string
	ProjectID string
	ClientID  string
	Since     string
}

func (f TicketQuery) values(now time.Time) (url.Values, error) {
	q, err := f.PageQuery.values()
	if err != nil {
		return nil, err
	}
	for _, p := range []struct {
		name string
		fn   func() (string, error)
	}{
		{"status", func() (string, error) { return CheckChoice("status", f.Status, TicketStatuses) }},
		{"projectId", func() (string, error) { return CheckID("project id", f.ProjectID, false) }},
		{"clientId", func() (string, error) { return CheckID("client id", f.ClientID, false) }},
		{"since", func() (string, error) { return CheckSince(f.Since, now) }},
	} {
		if err := set(q, p.name, p.fn); err != nil {
			return nil, err
		}
	}
	return q, nil
}

// LeadQuery is GET /leads' filters. Stage is a deal stage's id (the defaults
// are stage_discovery, stage_proposal, stage_negotiation, stage_won and
// stage_lost; a Portal can add its own).
type LeadQuery struct {
	PageQuery
	Status string
	Stage  string
	Since  string
}

func (f LeadQuery) values(now time.Time) (url.Values, error) {
	q, err := f.PageQuery.values()
	if err != nil {
		return nil, err
	}
	for _, p := range []struct {
		name string
		fn   func() (string, error)
	}{
		{"status", func() (string, error) { return CheckChoice("status", f.Status, LeadStatuses) }},
		{"stage", func() (string, error) { return CheckID("deal stage id", f.Stage, false) }},
		{"since", func() (string, error) { return CheckSince(f.Since, now) }},
	} {
		if err := set(q, p.name, p.fn); err != nil {
			return nil, err
		}
	}
	return q, nil
}

// ActivityQuery is GET /activity's filters: one of ClientID and ProjectID at
// most; neither is a page of clients.
type ActivityQuery struct {
	PageQuery
	ClientID  string
	ProjectID string
}

func (f ActivityQuery) values() (url.Values, error) {
	q, err := f.PageQuery.values()
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(f.ClientID) != "" && strings.TrimSpace(f.ProjectID) != "" {
		return nil, errorf(KindInvalid, 0, "Give a client id or a project id, not both.")
	}
	if err := set(q, "clientId", func() (string, error) { return CheckID("client id", f.ClientID, false) }); err != nil {
		return nil, err
	}
	if err := set(q, "projectId", func() (string, error) { return CheckID("project id", f.ProjectID, false) }); err != nil {
		return nil, err
	}
	return q, nil
}

// set puts a checked value in q when there is one.
func set(q url.Values, name string, check func() (string, error)) error {
	v, err := check()
	if err != nil {
		return err
	}
	if v != "" {
		q.Set(name, v)
	}
	return nil
}
