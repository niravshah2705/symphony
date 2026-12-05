package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/goose/config"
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

// newDriver hands the stub the inherited environment, because a driver that sets cmd.Env at all
// replaces the environment rather than adding to it, and GOOSE_MODE is appended to what it was given.
func newDriver(executable string) *Driver {
	return New(Config{
		Runtime: config.Config{
			Version: config.Version, Executable: executable,
			MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
		},
		Environment: os.Environ(),
	})
}

// stream is one goose run in the shape its stream-json formatter writes: a tool request, its
// response, the final text, then the complete event with the run's token totals.
var stream = strings.Join([]string{
	`{"type":"message","message":{"id":"m-1","role":"assistant","created":"2026-11-30T10:00:01Z","content":[{"type":"toolRequest","id":"t-1","toolCall":{"status":"completed","value":{"name":"bash","arguments":{"command":"ls"}}}}],"metadata":{"inference":{"provider":"mock","requestedModel":"mock-model"}}}}`,
	`{"type":"message","message":{"id":"m-2","role":"user","created":"2026-11-30T10:00:02Z","content":[{"type":"toolResponse","id":"t-1","toolResult":{"status":"completed","value":{"resultType":"text","content":[{"type":"text","text":"main.go"}],"structuredContent":null,"isError":false}}}],"metadata":{}}}`,
	`{"type":"message","message":{"id":"m-3","role":"assistant","created":"2026-11-30T10:00:03Z","content":[{"type":"text","text":"listed"}],"metadata":{"inference":{"provider":"mock","requestedModel":"mock-model"}}}}`,
	`{"type":"complete","model":"mock-model","total_tokens":40,"input_tokens":30,"output_tokens":10,"cache_read_input_tokens":5,"cache_write_input_tokens":2,"cost_usd":0.0001}`,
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
		t.Fatalf("SessionStarted called %d times with %q", sink.sessions, sink.session)
	}
	if len(sink.calls) != 1 || sink.calls[0].ID != "t-1" || sink.calls[0].Name != "bash" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["command"]; got != "ls" {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "t-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	if len(sink.models) != 1 || !sink.models[0].UsageOnly {
		t.Fatalf("model calls = %+v, want the run totals as usage", sink.models)
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want %q", got, "listed")
	}
}

func TestArgsRequestStreamJSONAndRunSubcommand(t *testing.T) {
	args := strings.Join(newDriver("goose").Args(), " ")
	for _, want := range []string{"run", "--output-format stream-json", "--no-session", "--quiet"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	// goose names its instructions --system, and --model carries the compiled choice.
	d := newDriver("goose")
	d.runtime.Model = "mock-model"
	d.runtime.SystemPrompt = "be brief"
	joined := strings.Join(d.Args(), " ")
	for _, want := range []string{"--model mock-model", "--system be brief"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("args %q missing %q", joined, want)
		}
	}
}

func TestRunPromptTravelsAsTextArgument(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' "$*" > "$GOOSE_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	dir := t.TempDir()
	t.Setenv("GOOSE_TEST_ARGV", filepath.Join(dir, "argv.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "argv.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(sent); !strings.Contains(got, "--text line one\nline two") {
		t.Fatalf("argv = %q, want the prompt after --text", got)
	}
}

func TestGooseModeEnv(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' "$GOOSE_MODE" > "$GOOSE_TEST_ENV"; printf '%s' `+shellQuote(stream))
	dir := t.TempDir()
	t.Setenv("GOOSE_TEST_ENV", filepath.Join(dir, "mode.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	mode, err := os.ReadFile(filepath.Join(dir, "mode.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(mode)) != "auto" {
		t.Fatalf("GOOSE_MODE = %q, want auto: without it every tool awaits an approval no one gives", strings.TrimSpace(string(mode)))
	}
}

func TestRunReportsFailureFromErrorEvent(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' '{"type":"error","error":"Missing API key for mock provider"}'; exit 1`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "Missing API key for mock provider" {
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
	// Plain text is not the pinned CLI's stream-json contract, so it must not pass as an answer.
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
	cli := stubCLI(t, `printf '%s\n' "$*" > "$GOOSE_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	t.Setenv("GOOSE_TEST_ARGV", filepath.Join(dir, "argv.txt"))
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
