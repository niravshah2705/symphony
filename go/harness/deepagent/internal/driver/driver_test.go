package driver

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/internal/attachmentstest"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// recordingSink captures the events one turn emits. failWith, when set, makes
// every emit return it, as a sink that cannot persist the stream does.
type recordingSink struct {
	sessions []string
	text     strings.Builder
	thought  strings.Builder
	failWith error
}

func (s *recordingSink) SessionStarted(e runtime.SessionStarted) error {
	if s.failWith == nil {
		s.sessions = append(s.sessions, e.ContinuationID)
	}
	return s.failWith
}

// ReasoningDelta records thinking apart from the answer, so a test can assert
// the two never merge.
func (s *recordingSink) ReasoningDelta(e runtime.ReasoningDelta) error {
	s.thought.WriteString(e.Text)
	return nil
}

func (s *recordingSink) TextDelta(e runtime.TextDelta) error {
	s.text.WriteString(e.Text)
	return s.failWith
}
func (s *recordingSink) ToolCall(runtime.ToolCall) error     { return s.failWith }
func (s *recordingSink) ToolResult(runtime.ToolResult) error { return s.failWith }
func (s *recordingSink) ModelCall(runtime.ModelCall)         {}

func stubCLI(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

// recordingCLI is a stub that also writes each argument on its own line to the
// file named by $RECORD and the prompt it read on stdin to $PROMPT.
func recordingCLI(t *testing.T, body string) (cli, argvPath, promptPath string) {
	t.Helper()
	directory := t.TempDir()
	cli, argvPath, promptPath = filepath.Join(directory, "cli.sh"),
		filepath.Join(directory, "argv"), filepath.Join(directory, "prompt")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$RECORD\"\ncat > \"$PROMPT\"\n" + body + "\n"
	if err := os.WriteFile(cli, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return cli, argvPath, promptPath
}

func testConfig(executable string) config.Config {
	return config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 1000,
	}
}

func recordingEnvironment(argvPath, promptPath string) []string {
	return []string{"RECORD=" + argvPath, "PROMPT=" + promptPath, "PATH=/bin:/usr/bin"}
}

func recordedArgs(t *testing.T, path string) []string {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read recorded argv: %v", err)
	}
	return strings.Split(strings.TrimSuffix(string(contents), "\n"), "\n")
}

func run(t *testing.T, d *Driver, turn runtime.Turn) (runtime.Outcome, *recordingSink, error) {
	t.Helper()
	sink := &recordingSink{}
	outcome, err := d.Run(context.Background(), turn, sink)
	return outcome, sink, err
}

func TestArgsMatchTheHeadlessCLIContract(t *testing.T) {
	for _, tc := range []struct {
		name, model, continuationID string
		extraArgs                   []string
		want                        []string
	}{
		{
			name:  "bare model gains the openai provider",
			model: "gpt-4o",
			want: []string{"--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp", "--no-tracing",
				"-M", "openai:gpt-4o", "--model-params", chatCompletionsModelParams},
		},
		{
			// The catalog's own id carries a ":free" suffix after its first slash, so
			// a prefix test must be positional rather than "does it contain a colon".
			name:  "openrouter model with a variant suffix stays one argument",
			model: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
			want: []string{"--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp", "--no-tracing",
				"-M", "openai:openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
				"--model-params", chatCompletionsModelParams},
		},
		{
			name:  "provider-qualified model is passed through",
			model: "openai:gpt-4o",
			want: []string{"--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp", "--no-tracing",
				"-M", "openai:gpt-4o", "--model-params", chatCompletionsModelParams},
		},
		{
			name: "no model leaves the CLI profile in charge",
			want: []string{"--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp", "--no-tracing",
				"--model-params", chatCompletionsModelParams},
		},
		{
			name:           "a continuation resumes the reported thread",
			continuationID: "550e8400-e29b-41d4-a716-446655440000",
			want: []string{"--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp", "--no-tracing",
				"--model-params", chatCompletionsModelParams,
				"-r", "550e8400-e29b-41d4-a716-446655440000"},
		},
		{
			name:      "operator arguments come first",
			model:     "gpt-4o",
			extraArgs: []string{"--verbose"},
			want: []string{"--verbose", "--stdin", "-q", "-a", "agent", "-S", "all", "--no-mcp",
				"--no-tracing", "-M", "openai:gpt-4o", "--model-params", chatCompletionsModelParams},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig("deepagents-code")
			cfg.Model, cfg.ExtraArgs = tc.model, tc.extraArgs
			got := New(Config{Runtime: cfg}).Args(tc.continuationID)
			if strings.Join(got, " ") != strings.Join(tc.want, " ") {
				t.Fatalf("Args() = %q, want %q", got, tc.want)
			}
			for _, flag := range []string{"--system-prompt", "--json", "--timeout"} {
				if contains(got, flag) {
					t.Fatalf("Args() passes %s, which the CLI has no such flag for or silently ignores", flag)
				}
			}
		})
	}
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestRunStreamsAnswerAndBindsNativeThread(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null
echo 'usage: deepagents-code [options]' >&2
echo 'Thread: 550e8400-e29b-41d4-a716-446655440000' >&2
printf 'part 1\npart 2\n'`)
	d := New(Config{Runtime: testConfig(cli)})
	outcome, sink, err := run(t, d, runtime.Turn{Prompt: "go"})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil || outcome.Pending != nil {
		t.Fatalf("unexpected outcome: %+v", outcome)
	}
	if want := []string{"550e8400-e29b-41d4-a716-446655440000"}; !equal(sink.sessions, want) {
		t.Fatalf("sessions = %v, want %v", sink.sessions, want)
	}
	if got := sink.text.String(); got != "part 1\npart 2\n" {
		t.Fatalf("text deltas = %q, want %q", got, "part 1\npart 2\n")
	}
}

func TestRunCarriesPromptOnStdinAndThreadFlagsInArgv(t *testing.T) {
	cli, argvPath, promptPath := recordingCLI(t, `echo 'Thread: thread-9' >&2`)
	cfg := testConfig(cli)
	cfg.Model = "openrouter/deepseek/deepseek-chat"
	d := New(Config{
		Runtime:     cfg,
		Environment: recordingEnvironment(argvPath, promptPath),
	})
	if _, _, err := run(t, d, runtime.Turn{Prompt: "summarise the diff", ContinuationID: "thread-9"}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	prompt, err := os.ReadFile(promptPath)
	if err != nil {
		t.Fatalf("read recorded prompt: %v", err)
	}
	if string(prompt) != "summarise the diff" {
		t.Fatalf("stdin = %q, want the prompt", prompt)
	}
	argv := recordedArgs(t, argvPath)
	if contains(argv, "summarise the diff") {
		t.Fatalf("prompt reached argv: %v", argv)
	}
	if !contains(argv, "-r") || argv[len(argv)-1] != "thread-9" {
		t.Fatalf("argv does not resume the thread last: %v", argv)
	}
}

func TestRunRebindsWhenTheCLIReportsAnotherThread(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo 'Thread: fresh-thread' >&2`)
	d := New(Config{Runtime: testConfig(cli)})
	_, sink, err := run(t, d, runtime.Turn{Prompt: "go", ContinuationID: "stale-thread"})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if want := []string{"stale-thread", "fresh-thread"}; !equal(sink.sessions, want) {
		t.Fatalf("sessions = %v, want %v", sink.sessions, want)
	}
}

func TestRunLeavesTurnUnboundWhenTheCLIIssuesNoThread(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf 'answer\n'`)
	d := New(Config{Runtime: testConfig(cli)})
	outcome, sink, err := run(t, d, runtime.Turn{Prompt: "go"})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("unexpected failure: %+v", outcome.Failure)
	}
	// A fabricated id would look resumable and fail on the next turn, so nothing
	// is bound: the following turn starts a new thread instead.
	if len(sink.sessions) != 0 {
		t.Fatalf("sessions = %v, want none", sink.sessions)
	}
	if got := sink.text.String(); got != "answer\n" {
		t.Fatalf("text deltas = %q, want %q", got, "answer\n")
	}
}

func TestRunReportsFailureOnNonzeroExit(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; echo boom >&2; exit 3`)
	d := New(Config{Runtime: testConfig(cli)})
	outcome, _, err := run(t, d, runtime.Turn{Prompt: "go"})
	if err != nil {
		t.Fatalf("Run returned err %v; want a Failure outcome", err)
	}
	if outcome.Failure == nil {
		t.Fatal("expected a Failure outcome for a non-zero exit")
	}
	if !strings.Contains(outcome.Failure.Message, "code 3") ||
		!strings.Contains(outcome.Failure.Message, "boom") {
		t.Fatalf("failure message = %q, want the exit status and the CLI's line", outcome.Failure.Message)
	}
}

func TestFailureMessageSurvivesTheExecutorLimit(t *testing.T) {
	// The real defect looked like this: argparse printed a usage dump, and a
	// message over 512 bytes is replaced wholesale by a generic one.
	var dump strings.Builder
	fmt.Fprintln(&dump, "usage: deepagents-code [-h] [--stdin] [--quiet]")
	for index := 0; index < 40; index++ {
		fmt.Fprintf(&dump, "  --option-%d %s\n", index, strings.Repeat("x", 40))
	}
	fmt.Fprintln(&dump, "Error: unknown flag: --system-prompt")
	cli := stubCLI(t, fmt.Sprintf(`cat >/dev/null; cat <<'DUMP' >&2
%sDUMP
exit 2`, dump.String()))
	d := New(Config{Runtime: testConfig(cli)})
	outcome, _, err := run(t, d, runtime.Turn{Prompt: "go"})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure == nil {
		t.Fatal("expected a Failure outcome")
	}
	message := outcome.Failure.Message
	if len(message) > 512 {
		t.Fatalf("failure message is %d bytes; the executor would mask it", len(message))
	}
	if strings.ContainsAny(message, "\n") {
		t.Fatalf("failure message is not one line: %q", message)
	}
	if !strings.Contains(message, "unknown flag: --system-prompt") {
		t.Fatalf("failure message drops the CLI's own error: %q", message)
	}
}

func TestRunReturnsSinkError(t *testing.T) {
	cli := stubCLI(t, `cat >/dev/null; printf 'answer\n'; exit 0`)
	d := New(Config{Runtime: testConfig(cli)})
	sink := &recordingSink{failWith: errors.New("sink refused the event")}
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, sink); !errors.Is(err, sink.failWith) {
		t.Fatalf("Run error = %v, want the sink failure", err)
	}
}

func TestRunRejectsEmptyPrompt(t *testing.T) {
	d := New(Config{Runtime: testConfig("unused")})
	if _, err := d.Run(context.Background(), runtime.Turn{}, &recordingSink{}); err == nil {
		t.Fatal("expected an error for an empty prompt")
	}
}

// TestRunPlacesAttachmentsInTheWorkspace covers the half the shared executor cannot check: a driver
// that declares support but never writes the file drops the upload in silence.
func TestRunPlacesAttachmentsInTheWorkspace(t *testing.T) {
	dir := t.TempDir()
	cli := stubCLI(t, `cat > "$DEEPAGENT_TEST_STDIN"; printf 'answer\n'`)
	t.Setenv("DEEPAGENT_TEST_STDIN", filepath.Join(dir, "stdin.txt"))
	d := New(Config{Runtime: testConfig(cli)})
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

func equal(values []string, want []string) bool {
	if len(values) != len(want) {
		return false
	}
	for index := range values {
		if values[index] != want[index] {
			return false
		}
	}
	return true
}
