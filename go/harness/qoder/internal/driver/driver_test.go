package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// recordingSink captures the events a driver emits during one turn.
type recordingSink struct {
	session string
	text    strings.Builder
}

func (s *recordingSink) SessionStarted(e runtime.SessionStarted) error {
	s.session = e.ContinuationID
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

func TestRunStreamsStdoutAndSucceeds(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf 'hello\nworld\n'`)
	d := New(Config{Runtime: config.Config{
		Version: config.Version, Executable: cli,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
	sink := &recordingSink{}
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("unexpected outcome: %+v", outcome)
	}
	if sink.session == "" {
		t.Fatal("expected SessionStarted with a continuation ID")
	}
	if got := sink.text.String(); got != "hello\nworld\n" {
		t.Fatalf("text deltas = %q, want %q", got, "hello\nworld\n")
	}
}

func TestRunReportsFailureOnNonzeroExit(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo boom >&2; exit 3`)
	d := New(Config{Runtime: config.Config{
		Version: config.Version, Executable: cli,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
	sink := &recordingSink{}
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil {
		t.Fatal("expected a Failure outcome for a non-zero exit")
	}
}

func TestRunRejectsEmptyPrompt(t *testing.T) {
	d := New(Config{Runtime: config.Config{Version: config.Version, Executable: "unused"}})
	if _, err := d.Run(context.Background(), runtime.Turn{}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for an empty prompt")
	}
}

func TestArgsPermissionMode(t *testing.T) {
	d := New(Config{Runtime: config.Config{
		Version: config.Version, Executable: "qodercli", Model: "qoder-large",
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
	if got := strings.Join(d.Args(runtime.Turn{Prompt: "go"}), " "); strings.Contains(got, "--permission-mode") {
		t.Fatalf("default turn args = %q, want no permission override", got)
	}
	want := "--model qoder-large --permission-mode bypass_permissions"
	turn := runtime.Turn{Prompt: "go", PermissionMode: runtime.PermissionModeBypassPermissions}
	if got := strings.Join(d.Args(turn), " "); got != want {
		t.Fatalf("full-access args = %q, want %q", got, want)
	}
	// A mode the A2A whitelist never produces must not reach argv.
	turn = runtime.Turn{Prompt: "go", PermissionMode: "accept_edits"}
	if got := strings.Join(d.Args(turn), " "); strings.Contains(got, "--permission-mode") {
		t.Fatalf("unknown mode args = %q, want no permission override", got)
	}
}

// TestRunPassesPermissionMode proves the mode reaches the child's argv, which is
// what an operator greps for in the Actor's log.
func TestRunPassesPermissionMode(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '%s\n' "$@"`)
	d := New(Config{Runtime: config.Config{
		Version: config.Version, Executable: cli,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
	sink := &recordingSink{}
	if _, err := d.Run(context.Background(), runtime.Turn{
		Prompt: "go", PermissionMode: runtime.PermissionModeBypassPermissions,
	}, sink); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if got := sink.text.String(); !strings.Contains(got, "--permission-mode\nbypass_permissions\n") {
		t.Fatalf("cli argv = %q, want the bypass permission mode", got)
	}
}
