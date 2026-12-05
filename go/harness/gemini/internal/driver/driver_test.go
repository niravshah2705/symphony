package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/gemini/config"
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

func newDriver(executable string) *Driver {
	return New(Config{Runtime: config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}})
}

// stream is one gemini CLI turn in the vocabulary its StreamJsonFormatter writes: an init, the
// prompt echo, assistant text, a tool call and its result, and the terminal result with the run's
// token totals.
var stream = strings.Join([]string{
	`{"type":"init","timestamp":"2026-11-30T10:00:00.000Z","session_id":"native-1","model":"gemini-2.5-pro"}`,
	`{"type":"message","timestamp":"2026-11-30T10:00:00.500Z","role":"user","content":"go","delta":true}`,
	`{"type":"message","timestamp":"2026-11-30T10:00:01.000Z","role":"assistant","content":"listing","delta":true}`,
	`{"type":"tool_use","timestamp":"2026-11-30T10:00:01.200Z","tool_name":"read_many_files","tool_id":"tu-1","parameters":{"paths":["main.go"]}}`,
	`{"type":"tool_result","timestamp":"2026-11-30T10:00:01.400Z","tool_id":"tu-1","status":"success","output":"package main"}`,
	`{"type":"result","timestamp":"2026-11-30T10:00:02.000Z","status":"success","stats":{"total_tokens":30,"input_tokens":20,"output_tokens":10,"cached":4,"candidates":1,"duration_ms":2000,"tool_calls":1,"models":{"gemini-2.5-pro":{"input_tokens":20,"output_tokens":10,"cached":4}}}}`,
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
	if sink.sessions != 1 || sink.session == "" {
		t.Fatalf("SessionStarted called %d times with %q: the driver binds its own ID, not the CLI's", sink.sessions, sink.session)
	}
	if len(sink.calls) != 1 || sink.calls[0].ID != "tu-1" || sink.calls[0].Name != "read_many_files" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["paths"]; got == nil {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "tu-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	// The CLI reports usage only in the terminal result, so it arrives as tokens rather than a chat span.
	if len(sink.models) != 1 || !sink.models[0].UsageOnly {
		t.Fatalf("model calls = %+v, want one usage-only call", sink.models)
	}
	if got := sink.text.String(); got != "listing" {
		t.Fatalf("text = %q, want %q", got, "listing")
	}
}

func TestArgsRequestStreamJSONAndUnattendedApproval(t *testing.T) {
	args := strings.Join(newDriver("gemini").Args(), " ")
	for _, want := range []string{"--output-format stream-json", "--approval-mode yolo"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
}

func TestRunPromptTravelsOnStdin(t *testing.T) {
	cli := stubCLI(t, `cat > "$GEMINI_TEST_STDIN"; printf '%s' '{"type":"init","session_id":"native-1"}
{"type":"result","status":"success","stats":{"total_tokens":0,"models":{}}}'`)
	dir := t.TempDir()
	t.Setenv("GEMINI_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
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

func TestRunReportsFailureFromErrorResult(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf '{"type":"result","status":"error","error":{"type":"auth","message":"Could not authenticate"},"stats":{"total_tokens":0,"models":{}}}\n'; exit 1`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "Could not authenticate" {
		t.Fatalf("outcome = %+v, want the CLI's error message", outcome.Failure)
	}
}

func TestRunFailsWhenTheStreamNeverSettles(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo boom >&2; exit 3`)
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err == nil ||
		!strings.Contains(err.Error(), "boom") {
		t.Fatalf("Run error = %v, want the CLI stderr reported", err)
	}
}

func TestRunRejectsUnparseableOutput(t *testing.T) {
	// Plain text is not the pinned CLI's stream-json contract, so it must not pass as an answer.
	cli := stubCLI(t, `cat >/dev/null; printf 'hello\nworld\n'; exit 0`)
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for a stream that is not the CLI's JSONL protocol")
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
	cli := stubCLI(t, `cat > "$GEMINI_TEST_STDIN"; printf '%s' '{"type":"init","session_id":"native-1"}
{"type":"result","status":"success","stats":{"total_tokens":0,"models":{}}}'`)
	t.Setenv("GEMINI_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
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

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
