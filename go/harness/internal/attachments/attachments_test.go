package attachments

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// The name is entirely browser-supplied, so every spelling of an escape has to
// land as one ordinary path component.
func TestSafeFilenameCannotEscapeItsDirectory(t *testing.T) {
	cases := []struct {
		given, mediaType string
		want             string
	}{
		{"../../etc/passwd", "text/plain", "passwd"},
		{"/absolute/path/note.txt", "text/plain", "note.txt"},
		// Every spelling of a parent reference collapses to the last component,
		// which is a name inside the attachment dir and nothing else.
		{`..\..\windows\system32`, "application/octet-stream", "system32"},
		{"", "image/png", "attachment-4.png"},
		{".", "text/plain", "attachment-5.txt"},
		{"...", "", "attachment-6"},
		{"weird\tname\u0000.png", "image/png", "weird_name_.png"},
		{"report final.PDF", "application/pdf", "report_final.PDF"},
		{strings.Repeat("a", 400), "text/plain", strings.Repeat("a", MaxFilename)},
	}
	for i, tc := range cases {
		if got := SafeFilename(tc.given, i, tc.mediaType); got != tc.want {
			t.Errorf("SafeFilename(%q, %d, %q) = %q, want %q", tc.given, i, tc.mediaType, got, tc.want)
		}
	}
}

// An empty media type must not invent a suffix: a file named x.png that holds
// text is worse than a file named x that holds text.
func TestExtOnlyKnowsWhatItIsTold(t *testing.T) {
	if Ext("image/png") != ".png" || Ext("text/csv") != ".csv" {
		t.Error("known media types lost their suffix")
	}
	if Ext("") != "" || Ext("application/x-unknown") != "" {
		t.Error("an unknown media type invented a suffix")
	}
}

func TestWritePlacesFilesInTheWorkspace(t *testing.T) {
	workspace := t.TempDir()
	files, err := Write(workspace, []runtime.Attachment{
		{Filename: "shot.png", MediaType: "image/png", Raw: []byte("png-bytes")},
		{Filename: "nums.csv", MediaType: "text/csv", Raw: []byte("a,b\n1,2")},
	})
	if err != nil {
		t.Fatalf("Write: %v", err)
	}
	if len(files) != 2 {
		t.Fatalf("wrote %d files, want 2", len(files))
	}
	for i, want := range []string{Dir + "/shot.png", Dir + "/nums.csv"} {
		if files[i].Path != filepath.ToSlash(want) {
			t.Errorf("path %d = %q, want %q", i, files[i].Path, want)
		}
		info, statErr := os.Stat(filepath.Join(workspace, filepath.FromSlash(files[i].Path)))
		if statErr != nil {
			t.Fatalf("file %d: %v", i, statErr)
		}
		// The upload is the user's, and the other processes in the sandbox are
		// model-generated code.
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Errorf("mode of %s = %o, want 600", files[i].Path, mode)
		}
	}
	// A traversal attempt lands inside the directory, never above it.
	escaped, err := Write(workspace, []runtime.Attachment{{Filename: "../../../etc/passwd", Raw: []byte("x")}})
	if err != nil {
		t.Fatalf("Write with a hostile name: %v", err)
	}
	if !strings.HasPrefix(escaped[0].Path, Dir+"/") || strings.Contains(escaped[0].Path, "..") {
		t.Fatalf("escaped outside the attachment dir: %q", escaped[0].Path)
	}
	if _, statErr := os.Stat(filepath.Join(workspace, escaped[0].Path)); statErr != nil {
		t.Errorf("the escaped name wrote nowhere: %v", statErr)
	}
}

// A referenced-only part has no bytes to write, and the agent must be told that
// rather than handed a path to a file that does not exist.
func TestURLAttachmentGetsNoPath(t *testing.T) {
	workspace := t.TempDir()
	files, err := Write(workspace, []runtime.Attachment{{Filename: "far.png", MediaType: "image/png", URL: "https://files.example/far.png"}})
	if err != nil {
		t.Fatalf("Write: %v", err)
	}
	if files[0].Path != "" {
		t.Errorf("a URL-only part claimed a path: %q", files[0].Path)
	}
	note := Note(files)
	if !strings.Contains(note, "https://files.example/far.png") || !strings.Contains(note, "cannot be read") {
		t.Errorf("note does not report the unreachable reference: %q", note)
	}
	if _, statErr := os.Stat(filepath.Join(workspace, Dir, "far.png")); statErr == nil {
		t.Error("a referenced-only part wrote a file")
	}
}

func TestNoteAndDescribeSayDifferentThings(t *testing.T) {
	note := Note([]runtime.FileOnDisk{{Attachment: runtime.Attachment{Filename: "a.txt", MediaType: "text/plain"}, Path: Dir + "/a.txt"}})
	if !strings.Contains(note, Dir+"/a.txt") || !strings.Contains(note, "Attached files:") {
		t.Errorf("note omits the path: %q", note)
	}
	if Note(nil) != "" {
		t.Error("no files must add nothing to the prompt")
	}
	describe := Describe([]runtime.Attachment{{Filename: "a.txt", MediaType: "text/plain"}})
	if !strings.Contains(describe, "cannot open") || strings.Contains(describe, Dir) {
		t.Errorf("describe promised a path it did not write: %q", describe)
	}
	if Describe(nil) != "" {
		t.Error("no files must add nothing to the prompt")
	}
}

// A text-only turn is every turn today, so Prepare must be byte-identical for it.
func TestPrepareLeavesTextTurnsAlone(t *testing.T) {
	prompt, err := Prepare(t.TempDir(), runtime.Turn{Prompt: "hello"})
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	if prompt != "hello" {
		t.Errorf("prompt = %q, want the turn's own words unchanged", prompt)
	}
}

func TestSupportedIsOptIn(t *testing.T) {
	if Supported(noFiles{}) {
		t.Error("a runner that never declared support was treated as able to open files")
	}
	if !Supported(withFiles{}) {
		t.Error("a runner declaring support was not recognised")
	}
	if Supported(nil) {
		t.Error("a nil runner supports files")
	}
}

// Supported is an optional interface: a runner that never declared it is not
// guessed at from having a Run method.
type noFiles struct{}

type withFiles struct{}

func (withFiles) SupportsAttachments() bool { return true }
