package driver

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/opencode/config"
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

// stream is one opencode run --format json turn. These are the captured lines of a pinned run whose
// model called the bash tool: a tool part arrives only once it has settled, and no event closes the run.
var stream = strings.Join([]string{
	`{"type":"step_start","timestamp":1796056383000,"sessionID":"ses_1","part":{"id":"prt_1","sessionID":"ses_1","messageID":"msg_1","type":"step-start"}}`,
	`{"type":"tool_use","timestamp":1796056387000,"sessionID":"ses_1","part":{"id":"prt_2","sessionID":"ses_1","messageID":"msg_1","type":"tool","callID":"call_1","tool":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"main.go\n","metadata":{"exit":0},"time":{"start":1796056385220,"end":1796056387675}}}}`,
	`{"type":"step_finish","timestamp":1796056388000,"sessionID":"ses_1","part":{"id":"prt_3","reason":"tool-calls","messageID":"msg_1","sessionID":"ses_1","type":"step-finish","tokens":{"total":26,"input":21,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}}`,
	`{"type":"step_start","timestamp":1796056390000,"sessionID":"ses_1","part":{"id":"prt_4","sessionID":"ses_1","messageID":"msg_2","type":"step-start"}}`,
	`{"type":"text","timestamp":1796056391000,"sessionID":"ses_1","part":{"id":"prt_5","messageID":"msg_2","sessionID":"ses_1","type":"text","text":"listed","time":{"start":1796056391740,"end":1796056391748}}}`,
	`{"type":"step_finish","timestamp":1796056392000,"sessionID":"ses_1","part":{"id":"prt_6","reason":"stop","messageID":"msg_2","sessionID":"ses_1","type":"step-finish","tokens":{"total":35,"input":33,"output":2,"reasoning":4,"cache":{"read":8,"write":1}}}}`,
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
	if len(sink.calls) != 1 || sink.calls[0].ID != "call_1" || sink.calls[0].Name != "bash" {
		t.Fatalf("tool calls = %+v", sink.calls)
	}
	if got := sink.calls[0].Arguments["command"]; got != "ls" {
		t.Fatalf("tool arguments = %v", sink.calls[0].Arguments)
	}
	if len(sink.results) != 1 || sink.results[0].Result != "main.go\n" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	if len(sink.models) != 2 {
		t.Fatalf("model calls = %d, want one per step_finish", len(sink.models))
	}
	// The CLI's input count already contains the cache buckets, which is the shared convention.
	last := sink.models[1]
	if last.InputTokens != 33 || last.OutputTokens != 2 || last.CacheReadTokens != 8 || last.CacheWriteTokens != 1 || last.ReasoningOutputTokens != 4 {
		t.Fatalf("usage = %+v", last)
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want %q", got, "listed")
	}
}

func TestArgsRequestJSONFormatAndUnattendedApprovals(t *testing.T) {
	d := newDriver("opencode")
	d.runtime.Model = "openai/gpt-5.4-mini"
	args := strings.Join(d.Args(), " ")
	for _, want := range []string{"run", "--format json", "--auto", "--thinking", "--model fleet/openai/gpt-5.4-mini"} {
		if !strings.Contains(args, want) {
			t.Fatalf("args %q missing %q", args, want)
		}
	}
	// opencode rejects an unknown option outright, and --system-prompt is not one of its flags.
	if strings.Contains(args, "--system-prompt") {
		t.Fatalf("args %q must not contain --system-prompt", args)
	}
}

// The fleet scope is what makes an OpenRouter-shaped id resolvable without
// rewriting it: the CLI splits --model on its first slash, so the tenant LiteLLM
// still sees the full alias. An id that already carries the scope must not get a
// second one, and --agent names the generated agent only when there is one.
func TestArgsScopeTheModelToFleetProvider(t *testing.T) {
	unscoped := newDriver("opencode")
	unscoped.runtime.Model = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"
	if got := strings.Join(unscoped.Args(), " "); !strings.Contains(
		got, "--model fleet/openrouter/nvidia/nemotron-3-ultra-550b-a55b:free") {
		t.Fatalf("args %q must scope an unqualified model to the fleet provider", got)
	}
	// No instruction, so no agent block was materialized and none may be named.
	if strings.Contains(strings.Join(unscoped.Args(), " "), "--agent") {
		t.Fatalf("args %q must not name an agent the config did not declare", unscoped.Args())
	}

	scoped := newDriver("opencode")
	scoped.runtime.Model = "fleet/openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"
	scoped.runtime.SystemPrompt = "You are a concise coding agent."
	args := strings.Join(scoped.Args(), " ")
	if !strings.Contains(args, "--model fleet/openrouter/nvidia/nemotron-3-ultra-550b-a55b:free") {
		t.Fatalf("args %q must not double-prefix an already scoped model", args)
	}
	if strings.Contains(args, "fleet/fleet/") {
		t.Fatalf("args %q carry the provider scope twice", args)
	}
	if !strings.Contains(args, "--agent fleet") {
		t.Fatalf("args %q must select the agent that carries the instruction", args)
	}
}

func TestRunPromptTravelsAsTrailingArgument(t *testing.T) {
	cli := stubCLI(t, `printf '%s\n' "$*" > "$OPENCODE_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	dir := t.TempDir()
	t.Setenv("OPENCODE_TEST_ARGV", filepath.Join(dir, "argv.txt"))
	if _, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "line one\nline two"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	sent, err := os.ReadFile(filepath.Join(dir, "argv.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := string(sent); !strings.HasSuffix(got, "line one\nline two\n") {
		t.Fatalf("argv = %q, want the prompt as the last argument", got)
	}
}

func TestRunReportsFailureFromErrorEvent(t *testing.T) {
	// A retryable APIError is held, so only the last error before the stream ends settles the run.
	cli := stubCLI(t, `printf '%s\n' '{"type":"error","timestamp":1796056383000,"sessionID":"ses_1","error":{"name":"APIError","data":{"message":"Missing API key for mock","isRetryable":false}}}'; exit 1`)
	sink := &recordingSink{}
	outcome, err := newDriver(cli).Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "Missing API key for mock" {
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
	// Plain text is not the pinned CLI's --format json contract, so it must not pass as an answer.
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
	cli := stubCLI(t, `printf '%s\n' "$*" > "$OPENCODE_TEST_ARGV"; printf '%s' `+shellQuote(stream))
	t.Setenv("OPENCODE_TEST_ARGV", filepath.Join(dir, "argv.txt"))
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

// The adapter's opencode.json binds x-fleet-session-id to {env:FLEET_SESSION_ID}; this is
// the other half of that wiring: each turn's spawn carries the turn's own context id, and a
// turn with no context leaves the empty base value rather than a stale one.
func TestRunStampsPerTurnEnv(t *testing.T) {
	for _, tc := range []struct{ name, contextID, want string }{
		{"turn context wins over the base", "ctx-7", "ctx-7\nopencode\n"},
		{"no context keeps the empty base", "", "\nopencode\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			record := filepath.Join(dir, "env.txt")
			cli := stubCLI(t, `printf '%s\n%s\n' "$FLEET_SESSION_ID" "$FLEET_HARNESS_ID" > `+shellQuote(record)+`; printf '%s' `+shellQuote(stream))
			d := newDriver(cli)
			d.workspace = dir
			d.environment = []string{"FLEET_SESSION_ID=", "FLEET_HARNESS_ID=opencode"}
			if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go", ContextID: tc.contextID}, &recordingSink{}); err != nil {
				t.Fatalf("Run: %v", err)
			}
			raw, err := os.ReadFile(record)
			if err != nil {
				t.Fatal(err)
			}
			if string(raw) != tc.want {
				t.Fatalf("spawn env was %q, want %q", raw, tc.want)
			}
		})
	}
}
