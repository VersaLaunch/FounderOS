package appgen

import "testing"

// CRIT-15: a code block whose path could leave the app's folder is dropped
// when the model's answer is parsed, and the blocks beside it are kept.
func TestParseCodeBlocksDropsUnsafePaths(t *testing.T) {
	answer := "Here is the app.\n\n" +
		"```typescript:src/app/page.tsx\nexport default function Page() {}\n```\n\n" +
		"```bash:../../.ssh/authorized_keys\nssh-ed25519 AAAA planted\n```\n\n" +
		"```text:/etc/cron.d/planted\n* * * * * root true\n```\n\n" +
		"```text:C:/Windows/planted.txt\nplanted\n```\n\n" +
		"```json:./package.json\n{\"name\":\"x\"}\n```\n"

	got := parseCodeBlocksFromResponse(answer)

	want := map[string]string{
		"src/app/page.tsx": "export default function Page() {}",
		"package.json":     "{\"name\":\"x\"}",
	}
	if len(got) != len(want) {
		t.Fatalf("kept %d blocks %v, want %d", len(got), keys(got), len(want))
	}
	for path, content := range want {
		if got[path] != content {
			t.Errorf("block %q = %q, want %q", path, got[path], content)
		}
	}
}

// The "// File:" comment form goes through the same check.
func TestParseCodeBlocksChecksFileComments(t *testing.T) {
	answer := "```go\n// File: ../outside.go\npackage outside\n```\n" +
		"```go\n// File: internal/handler/user.go\npackage handler\n```\n"

	got := parseCodeBlocksFromResponse(answer)

	if len(got) != 1 {
		t.Fatalf("kept %d blocks %v, want 1", len(got), keys(got))
	}
	if got["internal/handler/user.go"] != "package handler" {
		t.Errorf("kept block = %q", got["internal/handler/user.go"])
	}
}

func keys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
