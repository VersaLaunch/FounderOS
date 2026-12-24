package services

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/rhl/businessos-backend/internal/security"
)

// A bundle whose paths stay inside the app's folder is written where it says.
func TestBundleTargetsStayInsideTheAppFolder(t *testing.T) {
	appDir := t.TempDir()
	files := ParseFileBundle(strings.Join([]string{
		"=== FILE: package.json ===", `{"name":"x"}`, "=== END FILE ===",
		"=== FILE: src/app/page.tsx ===", "export default function Page() {}", "=== END FILE ===",
	}, "\n"))
	if len(files) != 2 {
		t.Fatalf("parsed %d files, want 2", len(files))
	}
	targets, err := bundleTargets(appDir, files)
	if err != nil {
		t.Fatalf("bundleTargets: %v", err)
	}
	absDir, _ := filepath.Abs(appDir)
	want := []string{
		filepath.Join(absDir, "package.json"),
		filepath.Join(absDir, "src", "app", "page.tsx"),
	}
	for i := range want {
		if targets[i] != want[i] {
			t.Errorf("target %d = %q, want %q", i, targets[i], want[i])
		}
	}
}

// CRIT-15: one path that climbs out refuses the whole bundle, and nothing is
// written anywhere.
func TestBundleTargetsRefuseAPathOutOfTheAppFolder(t *testing.T) {
	parent := t.TempDir()
	appDir := filepath.Join(parent, "app")
	if err := os.Mkdir(appDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		"../planted.txt",
		"src/../../planted.txt",
		"/tmp/planted.txt",
		`..\planted.txt`,
		"C:/planted.txt",
		"~/.ssh/authorized_keys",
	} {
		files := ParseFileBundle(strings.Join([]string{
			"=== FILE: package.json ===", `{"name":"x"}`, "=== END FILE ===",
			"=== FILE: " + bad + " ===", "planted", "=== END FILE ===",
		}, "\n"))
		if len(files) != 2 {
			t.Fatalf("%q: parsed %d files, want 2", bad, len(files))
		}
		targets, err := bundleTargets(appDir, files)
		if err == nil {
			t.Errorf("%q: bundleTargets = %v, want a refusal", bad, targets)
			continue
		}
		if !errors.Is(err, security.ErrUnsafePath) {
			t.Errorf("%q: error %v does not wrap security.ErrUnsafePath", bad, err)
		}
	}
	if _, err := os.Stat(filepath.Join(parent, "planted.txt")); !os.IsNotExist(err) {
		t.Fatalf("a refused bundle left a file outside the app folder (stat: %v)", err)
	}
}
