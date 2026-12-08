package driver

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// recordingSink captures the events a driver emits during one turn.
type recordingSink struct {
	session   string
	text      strings.Builder
	thought   strings.Builder
	calls     []runtime.ToolCall
	results   []runtime.ToolResult
	models    []runtime.ModelCall
	sessions  int
	startText []string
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

func (s *recordingSink) TextDelta(e runtime.TextDelta) error {
	s.text.WriteString(e.Text)
	s.startText = append(s.startText, e.Text)
	return nil
}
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

func newDriver(executable string) *Driver {
	return New(Config{Runtime: config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
}

// stream is one qodercli turn: a tool call, its result, then the final answer. Fixtures follow
// the shapes the pinned CLI builds, which the shared Claude Code parser reads.
var stream = strings.Join([]string{
	`{"type":"system","subtype":"init","session_id":"native-1","model":"qoder-large","tools":["Bash"]}`,
	`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"tool_use","content":[{"type":"tool_use","id":"t-1","name":"Bash","input":{"command":"ls"}}]},"session_id":"native-1"}`,
	`{"type":"user","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-1","content":"main.go"}]},"session_id":"native-1"}`,
	`{"type":"assistant","timestamp":"2026-11-30T10:00:03Z","message":{"id":"m-2","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"text","text":"listed"}],"usage":{"input_tokens":40,"output_tokens":3}},"session_id":"native-1"}`,
	`{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"listed","stop_reason":"end_turn","session_id":"native-1","modelUsage":{"qoder-large":{"inputTokens":40,"outputTokens":3,"cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}`,
}, "\n") + "\n"

func TestRunMapsToolAndModelCalls(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '%s' `+shellQuote(stream))
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("unexpected outcome: %+v", outcome)
	}
	if sink.session == "" {
		t.Fatal("expected SessionStarted with a continuation ID")
	}
	if sink.sessions != 1 {
		t.Fatalf("SessionStarted called %d times, want 1: the driver binds its own ID, not the CLI's", sink.sessions)
	}
	if len(sink.calls) != 1 || sink.calls[0].ID != "t-1" || sink.calls[0].Name != "Bash" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["command"]; got != "ls" {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "t-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	if len(sink.models) != 2 {
		t.Fatalf("model calls = %d, want 2", len(sink.models))
	}
	if last := sink.models[1]; last.ResponseModel != "qoder-large" || last.InputTokens != 40 || last.OutputTokens != 3 {
		t.Fatalf("model call usage = %+v", last)
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want %q", got, "listed")
	}
}

func TestRunPromptTravelsAsOneStreamJSONLine(t *testing.T) {
	// The stub echoes what it read on stdin back as the result text, so the test sees the exact
	// bytes the driver sent.
	cli := stubCLI(t, `read -r line; printf '%s\n' "$line" > "$QODER_TEST_STDIN"; printf '{"type":"system","subtype":"init","session_id":"native-1"}\n{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"native-1"}\n'`)
	dir := t.TempDir()
	t.Setenv("QODER_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	sink := &recordingSink{}
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, sink); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "stdin.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSuffix(string(sent), "\n"); !strings.HasPrefix(got, `{"type":"user","message":{"role":"user","content":"line one\n`) || strings.Count(got, "\n") != 0 {
		t.Fatalf("stdin line = %q, want one stream-JSON user message", string(sent))
	}
}

func TestArgsRequestStreamJSONAndUnattendedPermissions(t *testing.T) {
	d := newDriver("qodercli")
	args := strings.Join(d.Args(), " ")
	for _, want := range []string{"--print", "--input-format stream-json", "--output-format stream-json", "--include-partial-messages", "--permission-mode bypass_permissions"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
}

func TestRunReportsFailureFromErrorResult(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["Not logged in"],"error_code":41,"session_id":"native-1"}\n'; exit 1`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil {
		t.Fatal("expected a Failure outcome for an error result")
	}
	if outcome.Failure.Message != "Not logged in" {
		t.Fatalf("failure message = %q", outcome.Failure.Message)
	}
}

func TestRunFailsWhenTheStreamNeverSettles(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo boom >&2; exit 3`)
	sink := &recordingSink{}
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink); err == nil ||
		!strings.Contains(err.Error(), "boom") {
		t.Fatalf("Run error = %v, want the CLI stderr reported", err)
	}
}

func TestRunRejectsUnparseableOutput(t *testing.T) {
	// Plain text is not the pinned CLI's stream-JSON contract, so it must not pass as an answer.
	cli := stubCLI(t, `cat >/dev/null; printf 'hello\nworld\n'; exit 0`)
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for a stream that is not the CLI's JSONL protocol")
	}
}

func TestRunRejectsEmptyPrompt(t *testing.T) {
	d := newDriver("unused")
	if _, err := d.Run(context.Background(), runtime.Turn{}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for an empty prompt")
	}
}

// TestRunPlacesAttachmentsInTheWorkspace covers the half the shared executor cannot check: a driver
// that declares support but never writes the file drops the upload in silence.
func TestRunPlacesAttachmentsInTheWorkspace(t *testing.T) {
	dir := t.TempDir()
	cli := stubCLI(t, `read -r line; printf '%s\n' "$line" > "$QODER_TEST_STDIN"; printf '{"type":"system","subtype":"init","session_id":"native-1"}\n{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"native-1"}\n'`)
	t.Setenv("QODER_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	d := newDriver(cli)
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

// A CLI that never answers must read as an interrupted probe, not as a broken install: the
// executor keeps booting on that distinction, because the alternative is a wake that expires
// with a refused turn and no hint that the sandbox was merely slow.
func TestValidateReportsAnInterruptedProbe(t *testing.T) {
	budget := versionProbeBudget
	versionProbeBudget = 100 * time.Millisecond
	t.Cleanup(func() { versionProbeBudget = budget })
	start := time.Now()
	err := newDriver(stubCLI(t, "sleep 30")).Validate(context.Background())
	if !errors.Is(err, ErrProbeInterrupted) {
		t.Fatalf("err = %v, want ErrProbeInterrupted", err)
	}
	// The whole point of the sentinel is a bounded wake, so the wall clock is part of the claim:
	// a probe that reports interruption only after its child has finished is no bound at all.
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("Validate returned after %v, want the probe bounded near its %v deadline", elapsed, versionProbeBudget)
	}
}

// A CLI that answers and refuses is a real install fault, so it must not carry the sentinel —
// a boot may not continue past it.
func TestValidateDoesNotCallAFastFailureInterrupted(t *testing.T) {
	err := newDriver(stubCLI(t, "echo 'not installed' >&2; exit 3")).Validate(context.Background())
	if err == nil {
		t.Fatal("Validate accepted a CLI that refused")
	}
	if errors.Is(err, ErrProbeInterrupted) {
		t.Fatalf("err = %v must not read as an interrupted probe", err)
	}
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
