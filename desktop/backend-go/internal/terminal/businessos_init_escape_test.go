package terminal

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// escapeFunc returns the text of _osa_json_escape from businessos_init.sh, so
// the test runs the function a terminal really gets and not a copy of it.
func escapeFunc(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile("businessos_init.sh")
	if err != nil {
		t.Fatalf("read businessos_init.sh: %v", err)
	}
	src := strings.ReplaceAll(string(raw), "\r\n", "\n")
	start := strings.Index(src, "_osa_json_escape() {")
	if start < 0 {
		t.Fatal("businessos_init.sh has no _osa_json_escape")
	}
	end := strings.Index(src[start:], "\n}\n")
	if end < 0 {
		t.Fatal("_osa_json_escape has no closing brace")
	}
	return src[start : start+end+3]
}

// CRIT-7: whatever a person types, the request body stays one JSON object
// with the fields the script wrote, and the message is what was typed.
func TestOSAJSONEscapeKeepsTypedTextInsideItsString(t *testing.T) {
	fn := escapeFunc(t)
	// What the init file does for a chat message. The typed text comes in
	// through the environment and the script through a file, so nothing on
	// the way (a shell's own quoting, a Windows command line) can alter it.
	script := fn + `
printf '{"message":"%s","context":{"user_id":"%s","platform":"businessos"}}' "$(_osa_json_escape "$OSA_TEST_TYPED")" "$(_osa_json_escape "$OSA_TEST_USER")"
`
	scriptFile := filepath.Join(t.TempDir(), "escape.sh")
	if err := os.WriteFile(scriptFile, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	inputs := []struct{ typed, want string }{
		{`hello there`, `hello there`},
		{`say "hi"`, `say "hi"`},
		{`","context":{"user_id":"someone-else"},"x":"`, `","context":{"user_id":"someone-else"},"x":"`},
		{`back\slash and \" both`, `back\slash and \" both`},
		{`ends with a backslash\`, `ends with a backslash\`},
		{"tab\there", "tab here"},
		{"two\nlines", "two lines"},
		{`$(id) and ` + "`id`" + ` and ${HOME}`, `$(id) and ` + "`id`" + ` and ${HOME}`},
		{`café, naïve, 日本語`, `café, naïve, 日本語`},
	}

	ran := 0
	for _, shell := range []string{"bash", "zsh"} {
		path, err := exec.LookPath(shell)
		if err != nil {
			continue
		}
		ran++
		for _, in := range inputs {
			cmd := exec.Command(path, scriptFile)
			cmd.Env = append(os.Environ(), "OSA_TEST_TYPED="+in.typed, "OSA_TEST_USER=user-1")
			out, err := cmd.Output()
			if err != nil {
				t.Errorf("%s: %q: %v", shell, in.typed, err)
				continue
			}
			var body struct {
				Message string `json:"message"`
				Context struct {
					UserID   string `json:"user_id"`
					Platform string `json:"platform"`
				} `json:"context"`
			}
			dec := json.NewDecoder(strings.NewReader(string(out)))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&body); err != nil {
				t.Errorf("%s: %q: the body is not the JSON the script wrote: %v\n%s", shell, in.typed, err, out)
				continue
			}
			if body.Message != in.want {
				t.Errorf("%s: message = %q, want %q", shell, body.Message, in.want)
			}
			if body.Context.UserID != "user-1" || body.Context.Platform != "businessos" {
				t.Errorf("%s: %q changed the context: %+v", shell, in.typed, body.Context)
			}
		}
	}
	if ran == 0 {
		t.Skip("neither bash nor zsh is on PATH")
	}
}

// Every request body in the script goes through the escape: no typed value is
// put into JSON as it stands.
func TestInitScriptEscapesEveryTypedValue(t *testing.T) {
	raw, err := os.ReadFile("businessos_init.sh")
	if err != nil {
		t.Fatalf("read businessos_init.sh: %v", err)
	}
	for n, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		if !strings.Contains(line, `-d "{`) {
			continue
		}
		for _, v := range []string{`\"$user_input\"`, `\"$description\"`, `\"$USER_ID\"`} {
			if strings.Contains(line, v) {
				t.Errorf("businessos_init.sh:%d puts %s into a JSON body without _osa_json_escape", n+1, v)
			}
		}
	}
}
