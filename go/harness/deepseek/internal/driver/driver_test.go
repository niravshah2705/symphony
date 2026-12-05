package driver

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/deepseek/config"
	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// recordingSink captures the events a driver emits during one turn.
type recordingSink struct {
	session  string
	sessions int
	text     strings.Builder
	thought  strings.Builder
	calls    []runtime.ToolCall
	results  []runtime.ToolResult
	models   []runtime.ModelCall
}

func (s *recordingSink) SessionStarted(e runtime.SessionStarted) error {
	s.session = e.ContinuationID
	s.sessions++
	return nil
}

// ReasoningDelta records thinking apart from the answer, so a test can assert
// the two never merge.
func (s *recordingSink) ReasoningDelta(e runtime.ReasoningDelta) error {
	s.thought.WriteString(e.Text)
	return nil
}

func (s *recordingSink) TextDelta(e runtime.TextDelta) error { s.text.WriteString(e.Text); return nil }
func (s *recordingSink) ToolCall(e runtime.ToolCall) error {
	s.calls = append(s.calls, e)
	return nil
}
func (s *recordingSink) ToolResult(e runtime.ToolResult) error {
	s.results = append(s.results, e)
	return nil
}
func (s *recordingSink) ModelCall(e runtime.ModelCall) { s.models = append(s.models, e) }

func stubCLI(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func newDriver(executable, patchFile string) *Driver {
	return New(Config{Runtime: config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}, PatchFile: patchFile})
}

// stream is one dsh --json run: the session header, a step whose model called a tool, the answer,
// then the final event that commits the turn. Fixtures follow the projector in lib/types/json-stream.js
// of the pinned CLI.
var stream = strings.Join([]string{
	`{"type":"session","sessionId":"session-1","cwd":"/workspace"}`,
	`{"type":"status","phase":"turn_start","turn":1}`,
	`{"type":"status","phase":"step_start","turn":1,"step":1}`,
	`{"type":"thinking","text":"I should list files"}`,
	`{"type":"tool_call","callId":"c-1","tool":"Bash","input":{"command":"ls"}}`,
	`{"type":"tool_result","callId":"c-1","status":"completed","result":"main.go"}`,
	`{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":10,"outputTokens":4,"totalTokens":14,"cacheReadTokens":2,"cacheWriteTokens":0,"reasoningTokens":3}}`,
	`{"type":"text","text":"listed"}`,
	`{"type":"final","sessionId":"session-1","reason":{"kind":"completed"},"text":"listed"}`,
}, "\n") + "\n"

func TestRunMapsToolAndModelCalls(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '%s' `+shellQuote(stream))
	sink := &recordingSink{}
	outcome, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("unexpected outcome: %+v", outcome)
	}
	// The continuation is the CLI's own session id, because that is the value
	// Args passes back as --session-id; a driver-minted id would be refused on resume.
	if sink.sessions != 1 || sink.session != "session-1" {
		t.Fatalf("SessionStarted called %d times with %q: want the CLI's session id", sink.sessions, sink.session)
	}
	if len(sink.calls) != 1 || sink.calls[0].ID != "c-1" || sink.calls[0].Name != "Bash" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["command"]; got != "ls" {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "c-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	// The CLI reports usage per step, and never names the model on the stream.
	if len(sink.models) != 1 || sink.models[0].UsageOnly || sink.models[0].InputTokens != 10 {
		t.Fatalf("model calls = %+v", sink.models)
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want %q", got, "listed")
	}
}

func TestRunLeavesTurnUnboundWhenTheCLIIssuesNoSession(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '%s\n' '{"type":"text","text":"hi"}' '{"type":"final","reason":{"kind":"completed"},"text":"hi"}'`)
	sink := &recordingSink{}
	if _, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, sink); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if sink.sessions != 0 {
		t.Fatalf("SessionStarted called %d times with %q for a stream that named no session", sink.sessions, sink.session)
	}
}

func TestArgsRequestHeadlessJSONAndUnattendedPermissions(t *testing.T) {
	args := strings.Join(newDriver("dsh", "/tmp/ephemeral/profile-patch.yml").Args("session-1"), " ")
	for _, want := range []string{"--profile headless", "--json", "--permission-mode danger-full-access"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	// The profile patch is the only channel either of them has, and the session id
	// is what carries the turn's history into the next one.
	for _, want := range []string{"--patch /tmp/ephemeral/profile-patch.yml", "--session-id session-1"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	// The headless app rejects --model and --system-prompt, so neither may reach argv.
	for _, forbidden := range []string{"--model", "--system-prompt"} {
		if strings.Contains(args, forbidden) {
			t.Fatalf("args %q must not contain %q", args, forbidden)
		}
	}
}

func TestArgsOmitThePatchAndSessionTheyDoNotHave(t *testing.T) {
	args := strings.Join(newDriver("dsh", "").Args(""), " ")
	for _, forbidden := range []string{"--patch", "--session-id"} {
		if strings.Contains(args, forbidden) {
			t.Fatalf("args %q must not contain %q: no patch, and a first turn has no session to resume", args, forbidden)
		}
	}
}

func TestRunPromptTravelsOnStdin(t *testing.T) {
	cli := stubCLI(t, `cat > "$DSH_TEST_STDIN"; printf '%s' `+shellQuote(stream))
	dir := t.TempDir()
	t.Setenv("DSH_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	if _, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "stdin.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if string(sent) != "line one\nline two" {
		t.Fatalf("stdin = %q, want the raw prompt", string(sent))
	}
}

func TestRunReportsFailureFromFinalReason(t *testing.T) {
	// dsh exits 0 for a run the durable log committed as blocked, so only the stream fails it.
	cli := stubCLI(t, `cat >/dev/null; printf '%s\n' '{"type":"session","sessionId":"session-1","cwd":"/w"}
{"type":"final","sessionId":"session-1","reason":{"kind":"blocked","error":{"message":"no API key for llm-deepseek","code":"MISSING_CREDENTIAL"}},"text":""}'`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "no API key for llm-deepseek" {
		t.Fatalf("outcome = %+v, want the reason's error message", outcome.Failure)
	}
}

func TestRunReportsFailureOnNonzeroExit(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo "Error: session \"session-gone\" does not exist" >&2; exit 3`)
	outcome, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome the transcript can carry", err)
	}
	if outcome.Failure == nil {
		t.Fatalf("outcome = %+v, want a Failure", outcome)
	}
	if !strings.Contains(outcome.Failure.Message, "code 3") ||
		!strings.Contains(outcome.Failure.Message, "does not exist") {
		t.Fatalf("failure = %q, want the exit status and the CLI's own error line", outcome.Failure.Message)
	}
}

func TestFailureMessageSurvivesTheExecutorLimit(t *testing.T) {
	// The mask is the reason the driver bounds its own diagnostic: a Node traceback
	// is not just verbose, it is replaced by "Harness runtime execution failed".
	traceback := strings.Repeat("    at Object.<anonymous> (/usr/lib/node_modules/dsh/dist/index.js:1:1)\n", 100)
	cli := stubCLI(t, `cat >/dev/null; printf '%s' `+shellQuote(traceback)+` >&2; exit 1`)
	outcome, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure == nil {
		t.Fatalf("outcome = %+v, want a Failure", outcome)
	}
	if len(outcome.Failure.Message) > 512 {
		t.Fatalf("failure message is %d bytes; the executor masks anything over 512", len(outcome.Failure.Message))
	}
}

func TestFailureMessageKeepsTheExitStatus(t *testing.T) {
	waitErr := exec.Command("/bin/sh", "-c", "exit 7").Run()
	message := failureMessage("dsh", waitErr, "dsh: Error: profile \"headless\" is not installed")
	if !strings.Contains(message, "code 7") {
		t.Fatalf("message %q lost the exit status", message)
	}
	if !strings.Contains(message, "is not installed") {
		t.Fatalf("message %q lost the CLI's own error line", message)
	}
}

func TestRunRejectsUnparseableOutput(t *testing.T) {
	// Plain text is not the pinned CLI's --json contract, so it must not pass as an answer.
	cli := stubCLI(t, `cat >/dev/null; printf 'hello\nworld\n'; exit 0`)
	if _, err := newDriver(cli, "").Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for a stream that is not the CLI's JSONL protocol")
	}
}

func TestRunRejectsEmptyPrompt(t *testing.T) {
	if _, err := newDriver("unused", "").Run(context.Background(), runtime.Turn{}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for an empty prompt")
	}
}

// TestRunPlacesAttachmentsInTheWorkspace covers the half the shared executor cannot check: a driver
// that declares support but never writes the file drops the upload in silence.
func TestRunPlacesAttachmentsInTheWorkspace(t *testing.T) {
	dir := t.TempDir()
	cli := stubCLI(t, `cat > "$DSH_TEST_STDIN"; printf '%s' `+shellQuote(stream))
	t.Setenv("DSH_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	d := newDriver(cli, "")
	d.workspace = dir
	attachmentstest.Check(t, d, dir,
		func(turn runtime.Turn) error {
			_, err := d.Run(context.Background(), turn, &recordingSink{})
			return err
		},
		func() string {
			raw, err := os.ReadFile(filepath.Join(dir, "stdin.txt"))
			if err != nil {
				t.Fatal(err)
			}
			return string(raw)
		})
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
