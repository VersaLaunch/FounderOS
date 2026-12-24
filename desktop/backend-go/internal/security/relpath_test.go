package security

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestSafeRelPathAcceptsOrdinaryPaths(t *testing.T) {
	cases := map[string]string{
		"index.html":             "index.html",
		"src/app/page.tsx":       "src/app/page.tsx",
		"./src/main.go":          "src/main.go",
		"  package.json  ":       "package.json",
		"a//b/./c.txt":           "a/b/c.txt",
		".env.example":           ".env.example",
		"docs/notes..final.md":   "docs/notes..final.md",
		"internal/handler/..a/x": "internal/handler/..a/x",
	}
	for in, want := range cases {
		got, err := SafeRelPath(in)
		if err != nil {
			t.Errorf("SafeRelPath(%q): unexpected error %v", in, err)
			continue
		}
		if got != want {
			t.Errorf("SafeRelPath(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestSafeRelPathRefusesEscapes(t *testing.T) {
	cases := []string{
		"",
		"   ",
		".",
		"./",
		"..",
		"../x",
		"../../etc/passwd",
		"a/../../x",
		"a/b/../../../x",
		"/etc/passwd",
		"/",
		"~/.ssh/authorized_keys",
		`..\..\x`,
		`a\b`,
		`C:\Windows\x`,
		"C:/Windows/x",
		"C:x",
		"file:///etc/passwd",
		"a/b\x00c",
	}
	for _, in := range cases {
		got, err := SafeRelPath(in)
		if err == nil {
			t.Errorf("SafeRelPath(%q) = %q, want a refusal", in, got)
			continue
		}
		if !errors.Is(err, ErrUnsafePath) {
			t.Errorf("SafeRelPath(%q): error %v does not wrap ErrUnsafePath", in, err)
		}
	}
}

func TestJoinUnderStaysInsideRoot(t *testing.T) {
	root := t.TempDir()
	got, err := JoinUnder(root, "src/app/page.tsx")
	if err != nil {
		t.Fatalf("JoinUnder: %v", err)
	}
	absRoot, _ := filepath.Abs(root)
	want := filepath.Join(absRoot, "src", "app", "page.tsx")
	if got != want {
		t.Fatalf("JoinUnder = %q, want %q", got, want)
	}
	for _, bad := range []string{"../outside.txt", "/abs.txt", "a/../../outside.txt", `..\outside.txt`} {
		if p, err := JoinUnder(root, bad); err == nil {
			t.Errorf("JoinUnder(root, %q) = %q, want a refusal", bad, p)
		}
	}
}

// A folder inside the root that is a link to somewhere else must not carry a
// write out of the root.
func TestJoinUnderRefusesALinkOutOfRoot(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	link := filepath.Join(root, "linked")
	if err := os.Symlink(outside, link); err != nil {
		if runtime.GOOS == "windows" {
			t.Skipf("making a symlink needs a privilege on Windows: %v", err)
		}
		t.Fatalf("symlink: %v", err)
	}
	if p, err := JoinUnder(root, "linked/planted.txt"); err == nil {
		t.Fatalf("JoinUnder through a link out of the root = %q, want a refusal", p)
	} else if !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("error %v does not wrap ErrUnsafePath", err)
	}

	// A link that stays inside the root is fine.
	inside := filepath.Join(root, "real")
	if err := os.Mkdir(inside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(inside, filepath.Join(root, "alias")); err != nil {
		t.Fatal(err)
	}
	if _, err := JoinUnder(root, "alias/ok.txt"); err != nil {
		t.Fatalf("JoinUnder through a link inside the root: %v", err)
	}
}
