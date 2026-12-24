package security

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// A generated file's path is written by a model, and through the model by
// whatever text it read. Joined to a folder as it stands, "../../x" or
// "/etc/x" writes outside that folder (red-team CRIT-15). SafeRelPath is the
// check on the path alone; JoinUnder is the join that every write uses.

// ErrUnsafePath is what SafeRelPath and JoinUnder wrap when they refuse.
var ErrUnsafePath = errors.New("unsafe file path")

// SafeRelPath cleans a relative, slash-separated path and refuses one that
// could leave the folder it is joined to: empty, absolute, with a drive or a
// scheme, with a backslash, a NUL, or any ".." part. It returns the cleaned
// path with forward slashes.
func SafeRelPath(rel string) (string, error) {
	p := strings.TrimSpace(rel)
	switch {
	case p == "":
		return "", fmt.Errorf("%w: empty", ErrUnsafePath)
	case strings.ContainsRune(p, 0):
		return "", fmt.Errorf("%w: NUL in path", ErrUnsafePath)
	case strings.Contains(p, `\`):
		// A backslash is a separator on Windows and a plain character
		// elsewhere. No generated file needs one, so refuse it everywhere.
		return "", fmt.Errorf("%w: backslash in %q", ErrUnsafePath, rel)
	case strings.HasPrefix(p, "/"), strings.HasPrefix(p, "~"):
		return "", fmt.Errorf("%w: %q is not relative", ErrUnsafePath, rel)
	case strings.Contains(p, ":"):
		// "C:x", "C:/x" and "file://x" all carry a colon.
		return "", fmt.Errorf("%w: %q names a drive or a scheme", ErrUnsafePath, rel)
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." {
			return "", fmt.Errorf("%w: %q climbs out of its folder", ErrUnsafePath, rel)
		}
	}
	clean := filepath.ToSlash(filepath.Clean(filepath.FromSlash(p)))
	if clean == "." || clean == "" {
		return "", fmt.Errorf("%w: %q names no file", ErrUnsafePath, rel)
	}
	return clean, nil
}

// JoinUnder joins a generated path to root and returns the result only when
// it is inside root, by the path's own text and after following any symlink
// that already exists on the way. The file itself need not exist yet.
func JoinUnder(root, rel string) (string, error) {
	clean, err := SafeRelPath(rel)
	if err != nil {
		return "", err
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve %q: %w", root, err)
	}
	full := filepath.Join(absRoot, filepath.FromSlash(clean))
	if !isUnder(full, absRoot) {
		return "", fmt.Errorf("%w: %q leaves its folder", ErrUnsafePath, rel)
	}
	// A folder inside root can be a symlink to anywhere (a dependency
	// install or an earlier run can leave one), so compare real paths too.
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("resolve %q: %w", root, err)
	}
	realFull, err := evalDeepestExisting(full)
	if err != nil {
		return "", fmt.Errorf("resolve %q: %w", rel, err)
	}
	if !isUnder(realFull, realRoot) {
		return "", fmt.Errorf("%w: %q leaves its folder through a link", ErrUnsafePath, rel)
	}
	return full, nil
}

// isUnder reports whether p is dir itself or below it.
func isUnder(p, dir string) bool {
	r, err := filepath.Rel(dir, p)
	if err != nil {
		return false
	}
	return r == "." || (r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) && !filepath.IsAbs(r))
}

// evalDeepestExisting resolves the symlinks of the longest part of p that
// exists, and puts the rest of p back on the end.
func evalDeepestExisting(p string) (string, error) {
	rest := ""
	cur := p
	for {
		real, err := filepath.EvalSymlinks(cur)
		if err == nil {
			return filepath.Join(real, rest), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
	}
}
