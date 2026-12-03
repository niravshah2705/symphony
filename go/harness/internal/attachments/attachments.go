// Package attachments places a turn's files where the agent process can read them.
//
// A driver's workspace is the one directory its CLI is allowed to see, so an
// attachment that is meant to reach the model has to be written there: stdin and
// argv carry text, and a text-only harness otherwise drops the file in silence.
package attachments

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Dir is the workspace-relative directory an actor's attachments land in. It is
// dotted so a CLI that lists its own files does not mistake them for project
// sources, and it is per-task because one Actor serves many contexts.
const Dir = ".fleet/attachments"

// MaxFilename bounds a name that arrives entirely from the browser.
const MaxFilename = 120

// Supported reports whether a runner places attachments on the agent's filesystem.
// A runner that does not gets them described in its prompt instead, so the limit is
// visible in the answer rather than hidden by a reply that ignored the upload.
func Supported(runner any) bool {
	supporter, ok := runner.(runtime.AttachmentSupporter)
	return ok && supporter.SupportsAttachments()
}

// Prepare is the one call a driver makes: it writes the turn's files into the
// workspace the CLI will run in and returns the prompt with them named. A turn
// with no attachments is returned verbatim, so wiring this changes nothing for the
// text-only conversation that is every run today.
func Prepare(workspace string, turn runtime.Turn) (string, error) {
	if len(turn.Attachments) == 0 {
		return turn.Prompt, nil
	}
	files, err := Write(workspace, turn.Attachments)
	if err != nil {
		return "", err
	}
	return turn.Prompt + Note(files), nil
}

// Write puts every attachment with bytes into workspace and returns them in the
// order given, each with the workspace-relative path to name in the prompt.
//
// A URL-only attachment is not fetched: an actor's egress is a capability, not a
// convenience, and a signed URL from another tenant's storage is exactly the kind
// of address model-generated code should not be talked into opening. It is
// returned with an empty Path so the agent is told the file was referenced but is
// not reachable from inside the sandbox.
func Write(workspace string, files []runtime.Attachment) ([]runtime.FileOnDisk, error) {
	out := make([]runtime.FileOnDisk, 0, len(files))
	for i, file := range files {
		if len(file.Raw) == 0 {
			out = append(out, runtime.FileOnDisk{Attachment: file})
			continue
		}
		name := SafeFilename(file.Filename, i, file.MediaType)
		rel := filepath.ToSlash(filepath.Join(Dir, name))
		full := filepath.Join(workspace, Dir, name)
		// filepath.Join cleans, which is what keeps `..` out of the path; verify
		// the result rather than trusting it, because workspace itself is
		// operator configuration and could be relative or empty.
		if !within(workspace, full) {
			return nil, fmt.Errorf("attachment %q resolves outside the workspace", file.Filename)
		}
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			return nil, fmt.Errorf("create attachment dir: %w", err)
		}
		// 0600, not 0644: the file is the user's upload and the sandbox's other
		// processes are model-generated code.
		if err := os.WriteFile(full, file.Raw, 0o600); err != nil {
			return nil, fmt.Errorf("write attachment %s: %w", name, err)
		}
		out = append(out, runtime.FileOnDisk{Attachment: file, Path: rel})
	}
	return out, nil
}

// SafeFilename turns a browser-supplied name into one path component. The name is
// attacker-selected, so nothing about it is trusted: separators and control
// characters are removed and a traversal marker becomes a numbered placeholder.
// The extension survives, because a CLI that dispatches on file type reads it.
func SafeFilename(given string, index int, mediaType string) string {
	// A Windows-style path arrives from some browsers; Base after the rewrite
	// takes the last component of either spelling.
	name := path.Base(strings.ReplaceAll(given, "\\", "/"))
	name = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '/' || r == unicodeReplacement {
			return '_'
		}
		return r
	}, name)
	name = strings.ReplaceAll(name, " ", "_")
	// A leading dot hides the file from the agent's own listing, and a name of
	// only dots is a traversal marker. Neither is worth keeping.
	if name == "" || strings.HasPrefix(name, ".") {
		return fmt.Sprintf("attachment-%d%s", index+1, Ext(mediaType))
	}
	if len(name) > MaxFilename {
		// Never split a rune: half a multi-byte character is a name the agent
		// cannot quote back.
		cut := MaxFilename
		for cut > 0 && !utf8.RuneStart(name[cut]) {
			cut--
		}
		name = name[:cut]
	}
	return name
}

// Ext guesses a suffix from the media type so a CLI that dispatches on extension
// still recognises the file. Unknown types get none; inventing one is worse.
func Ext(mediaType string) string {
	switch mediaType {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "application/pdf":
		return ".pdf"
	case "text/plain":
		return ".txt"
	case "text/csv":
		return ".csv"
	case "application/json":
		return ".json"
	default:
		return ""
	}
}

// Note is the block appended to the prompt: what arrived, where it is, and — for a
// referenced-only part — that it cannot be opened here.
func Note(files []runtime.FileOnDisk) string {
	if len(files) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n\nAttached files:")
	for _, file := range files {
		label := file.Filename
		if label == "" {
			label = path.Base(file.Path)
		}
		if label == "." || label == "/" || label == "" {
			label = "unnamed"
		}
		kind := file.MediaType
		if kind == "" {
			kind = "unknown type"
		}
		switch {
		case file.Path != "":
			fmt.Fprintf(&b, "\n- %s (%s) is in your workspace at %s — read it before answering.", label, kind, file.Path)
		case file.URL != "":
			fmt.Fprintf(&b, "\n- %s (%s) was referenced by URL (%s) but its bytes were not sent, so it cannot be read here.", label, kind, file.URL)
		default:
			fmt.Fprintf(&b, "\n- %s (%s) arrived empty.", label, kind)
		}
	}
	return b.String()
}

// Describe is what a harness with no filesystem says instead: the user learns their
// file did not reach the model, rather than getting an answer that ignores it.
func Describe(files []runtime.Attachment) string {
	var b strings.Builder
	for _, file := range files {
		label := file.Filename
		if label == "" {
			label = "unnamed file"
		}
		kind := file.MediaType
		if kind == "" {
			kind = "unknown type"
		}
		fmt.Fprintf(&b, "\n[The user attached %s (%s). This runtime cannot open attached files, so its contents were not provided.]", label, kind)
	}
	return b.String()
}

func within(root, target string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

const unicodeReplacement = 0xfffd
