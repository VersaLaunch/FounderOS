package tools

import (
	"encoding/json"
	"sort"
	"strings"
)

// Trim says one list in a result was cut to fit: Shown of Of kept.
type Trim struct {
	Shown int `json:"shown"`
	Of    int `json:"of"`
}

// cut is one list fit may shorten: its length, how to keep only its first k,
// and the fewest it may keep.
type cut struct {
	name string
	n    func() int
	keep func(k int)
	min  int
}

// fit shortens v's lists, the longest first, by a quarter at a time, until v
// encodes within max bytes or nothing more can go. It returns what it cut.
// Lists keep their order, so a newest-first list keeps its newest.
func fit(v any, max int, cuts ...cut) map[string]Trim {
	trimmed := map[string]Trim{}
	for i := 0; i < 200; i++ {
		b, err := json.Marshal(v)
		if err != nil || len(b) <= max {
			break
		}
		best := -1
		for j, c := range cuts {
			if c.n() > c.min && (best < 0 || c.n() > cuts[best].n()) {
				best = j
			}
		}
		if best < 0 {
			break
		}
		c := cuts[best]
		n := c.n()
		t, seen := trimmed[c.name]
		if !seen {
			t.Of = n
		}
		k := n - (n+3)/4
		if k < c.min {
			k = c.min
		}
		c.keep(k)
		t.Shown = k
		trimmed[c.name] = t
	}
	return trimmed
}

// trimNote is the summary's words for what fit cut ("" when nothing).
func trimNote(t map[string]Trim) string {
	if len(t) == 0 {
		return ""
	}
	names := make([]string, 0, len(t))
	for k := range t {
		names = append(names, k)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, k := range names {
		parts = append(parts, k+" "+itoa(t[k].Shown)+" of "+itoa(t[k].Of))
	}
	return " Cut to fit: " + strings.Join(parts, ", ") + "."
}

// listCut is the cut for a list tool's items: at least one stays, and the
// page's next offset moves to just after the last item kept, so the next
// call carries on where this one stopped.
func listCut[T any](items *[]T, nextOffset **int, offset int) cut {
	return cut{name: "items", min: 1, n: func() int { return len(*items) }, keep: func(k int) {
		*items = (*items)[:k]
		next := offset + k
		*nextOffset = &next
	}}
}

// sliceCut is the cut for a list inside one item; more, when given, is the
// answer's own "has more" flag, set when the list is cut.
func sliceCut[T any](name string, s *[]T, more *bool) cut {
	return cut{name: name, n: func() int { return len(*s) }, keep: func(k int) {
		*s = (*s)[:k]
		if more != nil {
			*more = true
		}
	}}
}
