package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/pi/config"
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
func (s *recordingSink) ToolCall(e runtime.ToolCall) error   { s.calls = append(s.calls, e); return nil }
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

// stream is one pi --mode json turn, in the event vocabulary modes/print-mode.js writes: the session
// header, the text delta of an assistant message, the tool it called, and agent_end settling the run.
var stream = strings.Join([]string{
	`{"type":"session","version":3,"id":"pi-1","timestamp":"2026-11-30T10:00:00.000Z","cwd":"/data"}`,
	`{"type":"agent_start"}`,
	`{"type":"turn_start"}`,
	`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"listing"}}`,
	`{"type":"message_end","message":{"role":"assistant","provider":"xai","model":"grok-4.7","usage":{"input":10,"output":4,"cacheRead":2,"cacheWrite":1,"totalTokens":17},"stopReason":"toolUse","timestamp":1796058629701,"durationMs":631}}`,
	`{"type":"tool_execution_start","toolCallId":"call-1","toolName":"bash","args":{"command":"ls"}}`,
	`{"type":"tool_execution_end","toolCallId":"call-1","toolName":"bash","result":{"content":[{"type":"text","text":"main.go"}]},"isError":false}`,
	`{"type":"message_end","message":{"role":"toolResult","toolCallId":"call-1","content":[{"type":"text","text":"main.go"}]}}`,
	`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"listed"}}`,
	`{"type":"message_end","message":{"role":"assistant","provider":"xai","model":"grok-4.7","usage":{"input":20,"output":3,"cacheRead":0,"cacheWrite":0,"totalTokens":23},"stopReason":"stop","timestamp":1796058630701,"durationMs":400}}`,
	`{"type":"turn_end"}`,
	`{"type":"agent_end","messages":[],"willRetry":false}`,
	`{"type":"agent_settled","aborted":false}`,
}, "\n") + "\n"

func TestRunMapsToolAndModelCalls(t *testing.T) {
	cli := stubCLI(t, `printf '%s' `+shellQuote(stream))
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
	if len(sink.calls) != 1 || sink.calls[0].ID != "call-1" || sink.calls[0].Name != "bash" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["command"]; got != "ls" {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "call-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	// Only the assistant messages are model calls; the toolResult message_end is not.
	if len(sink.models) != 2 {
		t.Fatalf("model calls = %d, want 2", len(sink.models))
	}
	if got := sink.text.String(); got != "listinglisted" {
		t.Fatalf("text = %q", got)
	}
}

func TestArgsRequestJSONMode(t *testing.T) {
	d := newDriver("pi")
	d.runtime.Model = "xai/grok-4.7"
	d.runtime.SystemPrompt = "be brief"
	args := strings.Join(d.Args(), " ")
	for _, want := range []string{"--mode json", "--model xai/grok-4.7", "--system-prompt be brief"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
}

func TestRunPromptTravelsAsTrailingArgument(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' "$*" > "$PI_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	dir := t.TempDir()
	t.Setenv("PI_TEST_ARGV", filepath.Join(dir, "argv.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "argv.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(sent); !strings.HasSuffix(got, "--mode json line one\nline two\n") {
		t.Fatalf("argv = %q, want the prompt as the last argument", got)
	}
}

func TestRunReportsFailureFromCommittedStopReason(t *testing.T) {
	// pi exits 0 for a provider rejection, so only the transcript's error stop reason fails the run.
	cli := stubCLI(t, `printf '%s\n' '{"type":"session","id":"pi-1"}
{"type":"message_end","message":{"role":"assistant","model":"grok-4.7","stopReason":"error","errorMessage":"401 Incorrect API key provided"}}
{"type":"agent_end","messages":[],"willRetry":false}'`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "401 Incorrect API key provided" {
		t.Fatalf("outcome = %+v, want the CLI's error message", outcome.Failure)
	}
}

func TestRunFailsWhenTheStreamNeverSettles(t *testing.T) {
	cli := stubCLI(t, `echo boom >&2; exit 3`)
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err == nil ||
		!strings.Contains(err.Error(), "boom") {
		t.Fatalf("Run error = %v, want the CLI stderr reported", err)
	}
}

func TestRunRejectsUnparseableOutput(t *testing.T) {
	// Plain text is not the pinned CLI's json mode contract, so it must not pass as an answer.
	cli := stubCLI(t, `printf 'hello\nworld\n'; exit 0`)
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
	cli := stubCLI(t, `printf '%s\n' "$*" > "$PI_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	t.Setenv("PI_TEST_ARGV", filepath.Join(dir, "argv.txt"))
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

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
