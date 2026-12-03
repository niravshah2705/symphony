// Package attachmentstest proves one thing about a driver that declares
// runtime.AttachmentSupporter: it actually routes its turn through
// attachments.Prepare. Declaring support without calling Prepare is silent — the
// executor stops describing the file, and the upload vanishes instead of reaching
// the agent. The placement rules themselves belong to internal/attachments.
package attachmentstest

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Name is the file Check expects to find, so a driver that renames or drops it fails.
const Name = "shot.png"

// Turn is a prompt carrying one attached image, the shape a browser upload arrives as.
func Turn() runtime.Turn {
	return runtime.Turn{
		Prompt:      "what does this show?",
		Attachments: []runtime.Attachment{{Filename: Name, MediaType: "image/png", Raw: []byte("pixel bytes")}},
	}
}

// Check runs the turn through run and asserts the file landed under workspace and the text in
// sent names its workspace-relative path. sent is read after Run returns, so each driver supplies
// wherever its own stub CLI captured the prompt: stdin, argv, or a stream-JSON line.
//
// runner is typed as the interface rather than the driver, so a driver that loses
// SupportsAttachments fails to compile here instead of quietly going back to describing the file.
func Check(t *testing.T, runner runtime.AttachmentSupporter, workspace string, run func(runtime.Turn) error, sent func() string) {
	t.Helper()
	if !attachments.Supported(runner) {
		t.Fatal("SupportsAttachments must report true once the driver places the file")
	}
	if err := run(Turn()); err != nil {
		t.Fatalf("Run: %v", err)
	}
	placed := filepath.Join(workspace, filepath.FromSlash(attachments.Dir), Name)
	if _, err := os.Stat(placed); err != nil {
		t.Fatalf("the attachment never reached the workspace the CLI runs in: %v", err)
	}
	text := sent()
	if !strings.Contains(text, attachments.Dir+"/"+Name) {
		t.Fatalf("the text handed to the CLI = %q, want the path %s the agent can open", text, attachments.Dir+"/"+Name)
	}
}
