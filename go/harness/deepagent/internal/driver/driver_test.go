package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// recordingSink captures the events a driver emits during one turn.
type recordingSink struct {
	session  string
	sessions int
	text     strings.Builder
}

func (s *recordingSink) SessionStarted(e runtime.SessionStarted) error {
	s.session = e.ContinuationID
	s.sessions++
	return nil
}
func (s *recordingSink) TextDelta(e runtime.TextDelta) error { s.text.WriteString(e.Text); return nil }
func (s *recordingSink) ToolCall(runtime.ToolCall) error     { return nil }
func (s *recordingSink) ToolResult(runtime.ToolResult) error { return nil }
func (s *recordingSink) ModelCall(runtime.ModelCall)         {}

func stubCLI(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func newDriver(executable string) *Driver {
	return New(Config{Runtime: config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
}

// deepagents-code 0.2.9 writes no agent event stream, so the driver is a bounded text passthrough:
// these tests hold that contract and the invocation that makes stdout the answer rather than a
// transcript of server status.

func TestArgsRequestQuietNonInteractiveRun(t *testing.T) {
	d := newDriver("deepagents-code")
	d.runtime.Model = "openai:gpt-5.5"
	d.runtime.SystemPrompt = "be brief"
	args := strings.Join(d.Args(), " ")
	for _, want := range []string{"--quiet", "--model openai:gpt-5.5"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	// The CLI has no system-prompt option, so one would end the run with an argparse error.
	if strings.Contains(args, "--system-prompt") {
		t.Fatalf("args %q must not contain --system-prompt", args)
	}
}

func TestRunStreamsStdoutAndSucceeds(t *testing.T) {
	cli := stubCLI(t, `printf 'hello\nworld\n'`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("unexpected outcome: %+v", outcome)
	}
	if sink.sessions != 1 || sink.session == "" {
		t.Fatalf("SessionStarted called %d times with %q", sink.sessions, sink.session)
	}
	if got := sink.text.String(); got != "hello\nworld\n" {
		t.Fatalf("text deltas = %q, want %q", got, "hello\nworld\n")
	}
}

func TestRunTaskTravelsAsNonInteractiveValue(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' "$*" > "$DEEPAGENT_TEST_ARGV"; printf 'answer\n'`)
	dir := t.TempDir()
	t.Setenv("DEEPAGENT_TEST_ARGV", filepath.Join(dir, "argv.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "argv.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(sent); !strings.Contains(got, "-n line one\nline two") {
		t.Fatalf("argv = %q, want the task as the -n value", got)
	}
}

func TestRunReportsFailureOnNonzeroExit(t *testing.T) {
	cli := stubCLI(t, `echo boom >&2; exit 3`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil {
		t.Fatal("expected a Failure outcome for a non-zero exit")
	}
}

func TestRunRejectsEmptyPrompt(t *testing.T) {
	if _, err := newDriver("unused").Run(context.Background(), runtime.Turn{}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for an empty prompt")
	}
}

// TestRunPlacesAttachmentsInTheWorkspace covers the half the shared executor cannot check: a driver
// that declares support but never writes the file drops the upload in silence.
func TestRunPlacesAttachmentsInTheWorkspace(t *testing.T) {
	dir := t.TempDir()
	cli := stubCLI(t, `printf '%s\n' "$*" > "$DEEPAGENT_TEST_ARGV"; printf 'answer\n'`)
	t.Setenv("DEEPAGENT_TEST_ARGV", filepath.Join(dir, "argv.txt"))
	d := newDriver(cli)
	d.workspace = dir
	attachmentstest.Check(t, d, dir,
		func(turn runtime.Turn) error {
			_, err := d.Run(context.Background(), turn, &recordingSink{})
			return err
		},
		func() string {
			raw, err := os.ReadFile(filepath.Join(dir, "argv.txt"))
			if err != nil {
				t.Fatal(err)
			}
			return string(raw)
		})
}
