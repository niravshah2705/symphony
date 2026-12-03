package a2a

import (
	"context"
	"strings"
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

type textOnlyRunner struct{}

func (textOnlyRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	return runtime.Outcome{}, nil
}

type fileRunner struct{}

func (fileRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	return runtime.Outcome{}, nil
}
func (fileRunner) SupportsAttachments() bool { return true }

func execFor(runner Runner, parts ...*a2atype.Part) (runtime.Turn, error) {
	executor := &Executor{runner: runner}
	req := &a2asrv.ExecutorContext{
		TaskID:    "task-1",
		ContextID: "ctx-1",
		Message:   &a2atype.Message{Role: a2atype.MessageRoleUser, Parts: a2atype.ContentParts(parts)},
	}
	return executor.validateRequest(req)
}

func filePart(name, mediaType, content string) *a2atype.Part {
	part := a2atype.NewRawPart([]byte(content))
	part.Filename = name
	part.MediaType = mediaType
	return part
}

// The gate that made an upload impossible: any message that was not exactly one
// text part was refused before the run began.
func TestMessageCarriesTextAndFiles(t *testing.T) {
	urlPart := a2atype.NewFileURLPart("https://files.example/screenshot.png", "image/png")
	urlPart.Filename = "shot.png"
	turn, err := execFor(fileRunner{},
		a2atype.NewTextPart("what does this show?"),
		filePart("nums.csv", "text/csv", "a,b\n1,2"),
		urlPart,
	)
	if err != nil {
		t.Fatalf("validateRequest: %v", err)
	}
	if turn.Prompt != "what does this show?" {
		t.Errorf("prompt = %q", turn.Prompt)
	}
	if len(turn.Attachments) != 2 {
		t.Fatalf("attachments = %d, want 2", len(turn.Attachments))
	}
	if string(turn.Attachments[0].Raw) != "a,b\n1,2" || turn.Attachments[0].Filename != "nums.csv" {
		t.Errorf("first attachment = %+v", turn.Attachments[0])
	}
	if turn.Attachments[1].URL == "" || turn.Attachments[1].MediaType != "image/png" {
		t.Errorf("referenced attachment = %+v", turn.Attachments[1])
	}
}

// Text parts arrive in wire order and stay in it: the caption first, then any
// continuation the sender split off.
func TestTextPartsJoinInOrder(t *testing.T) {
	turn, err := execFor(fileRunner{}, a2atype.NewTextPart("first"), a2atype.NewTextPart("second"))
	if err != nil {
		t.Fatalf("validateRequest: %v", err)
	}
	if turn.Prompt != "first\nsecond" {
		t.Errorf("prompt = %q", turn.Prompt)
	}
}

// A runtime with nowhere to put the bytes still has to acknowledge them. Silently
// dropping an upload is how "what is in this screenshot?" gets an answer about
// something the user never said.
func TestUnsupportedRunnerHearsAboutTheFile(t *testing.T) {
	turn, err := execFor(textOnlyRunner{}, a2atype.NewTextPart("read this"), filePart("secrets.txt", "text/plain", "top secret"))
	if err != nil {
		t.Fatalf("validateRequest: %v", err)
	}
	if len(turn.Attachments) != 0 {
		t.Errorf("attachments = %+v, want none for a runner that cannot open them", turn.Attachments)
	}
	if !strings.Contains(turn.Prompt, "secrets.txt") || !strings.Contains(turn.Prompt, "cannot open") {
		t.Errorf("prompt does not name the unreadable file: %q", turn.Prompt)
	}
	if !strings.HasPrefix(turn.Prompt, "read this") {
		t.Errorf("the user's own words were displaced: %q", turn.Prompt)
	}
}

// A file with no message is still a turn. The prompt must not be empty, because
// every driver refuses to launch its CLI without one.
func TestFileOnlyMessageStillHasAPrompt(t *testing.T) {
	turn, err := execFor(fileRunner{}, filePart("chart.png", "image/png", "png-bytes"))
	if err != nil {
		t.Fatalf("validateRequest: %v", err)
	}
	if strings.TrimSpace(turn.Prompt) == "" {
		t.Error("a file-only message produced an empty prompt")
	}
	if len(turn.Attachments) != 1 {
		t.Errorf("attachments = %d, want 1", len(turn.Attachments))
	}
}

func TestEmptyMessageIsRefused(t *testing.T) {
	if _, err := execFor(fileRunner{}, a2atype.NewTextPart("   ")); err == nil {
		t.Error("a blank message was accepted")
	}
	if _, err := execFor(fileRunner{}); err == nil {
		t.Error("a message with no parts was accepted")
	}
}

// A browser upload is base64-inflated on the way here and the actor's workspace is
// a sandbox's disk, so one turn cannot be handed an unbounded file.
func TestOversizedFileIsRefused(t *testing.T) {
	big := strings.Repeat("x", maxAttachmentBytes+1)
	if _, err := execFor(fileRunner{}, filePart("big.bin", "application/octet-stream", big)); err == nil {
		t.Error("a file over the per-turn limit was accepted")
	} else if !strings.Contains(err.Error(), "limit") {
		t.Errorf("error names no limit: %v", err)
	}
	// Two files that each fit but do not fit together.
	half := strings.Repeat("x", maxAttachmentBytes/2+1)
	if _, err := execFor(fileRunner{}, filePart("a.bin", "application/octet-stream", half), filePart("b.bin", "application/octet-stream", half)); err == nil {
		t.Error("a turn over the combined limit was accepted")
	}
}
