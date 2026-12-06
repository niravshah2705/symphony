// Package driver runs the native deepagents-code CLI as a subprocess and maps
// its headless turn onto the shared Harness runtime event model.
package driver

import (
	"bufio"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const (
	// modelProvider selects deepagents-code's OpenAI-compatible client, which is
	// the one that honours OPENAI_BASE_URL — the tenant's LiteLLM origin.
	modelProvider = "openai"
	// chatCompletionsModelParams pins the wire to /v1/chat/completions. The CLI
	// defaults to the Responses API, which the LiteLLM route the Harness mounts
	// does not serve for these model rows.
	chatCompletionsModelParams = `{"use_responses_api": false}`
	// shellAllowList auto-approves every shell command. The Actor sandbox is the
	// trust boundary and a headless turn has no one to answer a prompt with.
	shellAllowList = "all"
	// threadLinePrefix introduces the stderr line the CLI prints despite -q,
	// documented in its own source as the handle a caller resumes the thread with.
	threadLinePrefix = "Thread: "
	// maxDiagnosticBytes bounds the failure detail a driver may report. The A2A
	// executor replaces any message longer than 512 bytes with a generic one, so
	// a longer diagnostic is not merely verbose — it is unreadable.
	maxDiagnosticBytes = 320
)

// Config is the constructed driver input.
type Config struct {
	Runtime     config.Config
	Workspace   string
	Environment []string
}

// Driver implements runtime.Runner for the deepagents-code CLI.
type Driver struct {
	runtime     config.Config
	workspace   string
	environment []string
}

// New returns a driver bound to the compiled configuration and Actor paths.
func New(cfg Config) *Driver {
	return &Driver{runtime: cfg.Runtime, workspace: cfg.Workspace, environment: cfg.Environment}
}

// Validate confirms the native CLI is installed and, when strict, at the pinned version.
func (d *Driver) Validate(ctx context.Context) error {
	checkCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	checkCmd := exec.CommandContext(checkCtx, d.runtime.Executable, "--version")
	checkCmd.Env = d.environment
	out, err := checkCmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("validate %s install: %w: %s", d.runtime.Executable, err, utils.OneLine(string(out), 200))
	}
	if d.runtime.StrictVersion && !strings.Contains(string(out), d.runtime.ExpectedVersion) {
		return fmt.Errorf("%s version mismatch: want %q, got %q",
			d.runtime.Executable, d.runtime.ExpectedVersion, utils.OneLine(string(out), 200))
	}
	return nil
}

// Args renders the one-turn headless invocation. The prompt travels on stdin,
// never in argv, and -a names the profile whose AGENTS.md carries the compiled
// system prompt: the CLI has no instruction flag.
func (d *Driver) Args(continuationID string) []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+10)
	args = append(args, d.runtime.ExtraArgs...)
	args = append(args, "--stdin", "-q", "-a", config.DefaultProfile,
		"-S", shellAllowList, "--no-mcp", "--no-tracing")
	if model := strings.TrimSpace(d.runtime.Model); model != "" {
		args = append(args, "-M", modelArgument(model))
	}
	args = append(args, "--model-params", chatCompletionsModelParams)
	if continuationID != "" {
		args = append(args, "-r", continuationID)
	}
	return args
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// modelArgument adds the provider prefix the CLI requires. A model id such as
// "openrouter/deepseek/deepseek-chat:free" is not provider-qualified: its colon
// trails the first slash, so the prefix check must be positional.
func modelArgument(model string) string {
	colon, slash := strings.Index(model, ":"), strings.Index(model, "/")
	if colon > 0 && (slash < 0 || colon < slash) {
		return model
	}
	return modelProvider + ":" + model
}

// streamLine is one line read from either child stream, or the error that ended
// that stream. Only the driver's own goroutine reads the channel, so every sink
// call stays serialized as the event model requires.
type streamLine struct {
	text   string
	stdout bool
	err    error
}

// Run launches one headless turn. Under -q the CLI writes only the assistant's
// final text to stdout and keeps its diagnostics — including the resumable
// "Thread: <id>" line — on stderr, so the driver reads both: stdout becomes
// TextDelta, the thread line becomes the continuation binding. The quiet stream
// carries no tool or usage events, so none are fabricated here: 0.2.9's --json
// covers the subcommands (agents/threads/doctor), and its two real event seams are
// the hooks-v2 descriptor and --acp (an ACP server over stdio), neither of which is
// a stdout transcript.
//
// The prompt is the one prepared by attachments.Prepare, so an attached file is on
// disk in the workspace and named in the text the CLI reads.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("deepagent prompt is required")
	}
	continuation := turn.ContinuationID
	if continuation != "" {
		if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: continuation}); err != nil {
			return runtime.Outcome{}, err
		}
	}

	// --stdin takes the task on stdin, which is what runs one turn and exits; -r
	// resumes the thread when the caller carried one.
	cmd := exec.CommandContext(ctx, d.runtime.Executable, d.Args(continuation)...)
	utils.ConfigureProcessGroup(cmd)
	// A canceled turn must take the CLI's shell tools with it, and a child that
	// outlives its parent's pipes must not wedge the readers.
	cmd.Cancel = func() error { return utils.TerminateProcessGroup(cmd.Process) }
	cmd.WaitDelay = d.runtime.InterruptGrace()
	cmd.Dir = d.workspace
	cmd.Env = fleetenv.Stamp(d.environment, turn, "deepagent")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open deepagent stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open deepagent stdout: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open deepagent stderr: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start deepagent: %w", err)
	}
	// Feed the prompt then close stdin so the CLI runs one turn and exits.
	go func() {
		_, _ = io.WriteString(stdin, prompt)
		_ = stdin.Close()
	}()

	lines := make(chan streamLine)
	var readers sync.WaitGroup
	readers.Add(2)
	go func() { defer readers.Done(); scanStream(stdout, d.runtime.MaxEventBytes, true, lines) }()
	go func() { defer readers.Done(); scanStream(stderr, d.runtime.MaxStderrBytes, false, lines) }()
	go func() { readers.Wait(); close(lines) }()

	diagnostics := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	streamErr, readErr := error(nil), error(nil)
	for event := range lines {
		if streamErr != nil {
			continue // draining only: the child is already being reaped
		}
		if event.err != nil {
			if event.stdout {
				readErr = event.err
			}
			continue
		}
		if !event.stdout {
			_, _ = diagnostics.Write([]byte(event.text + "\n"))
			if id := threadID(event.text); id != "" && id != continuation {
				if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: id}); err != nil {
					streamErr = err
					continue
				}
				continuation = id
			}
			continue
		}
		if err := sink.TextDelta(runtime.TextDelta{Text: event.text + "\n"}); err != nil {
			streamErr = err
			_ = utils.KillProcessGroup(cmd.Process)
		}
	}

	waitErr := cmd.Wait()

	switch {
	case streamErr != nil:
		return runtime.Outcome{}, streamErr
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case readErr != nil:
		return runtime.Outcome{}, fmt.Errorf("read deepagent stdout: %w", readErr)
	case waitErr != nil:
		return runtime.Outcome{Failure: &runtime.Failure{
			Message: failureMessage(d.runtime.Executable, waitErr, diagnostics.String()),
		}}, nil
	default:
		return runtime.Outcome{}, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }

// scanStream sends each line of reader to into and reports a read failure as
// the stream's last event. limit bounds one line, not the stream: the CLI's
// final answer is as long as the model's reply.
func scanStream(reader io.Reader, limit int, stdout bool, into chan<- streamLine) {
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 0, 64*1024), max(limit, 64*1024))
	for scanner.Scan() {
		into <- streamLine{text: scanner.Text(), stdout: stdout}
	}
	if err := scanner.Err(); err != nil {
		into <- streamLine{stdout: stdout, err: err}
	}
}

// threadID returns the thread identifier from a "Thread: <id>" line, and "" for
// every other line.
func threadID(line string) string {
	value, ok := strings.CutPrefix(strings.TrimSpace(line), threadLinePrefix)
	if !ok {
		return ""
	}
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 64 || strings.ContainsAny(value, " \t") {
		return ""
	}
	return value
}

// failureMessage reports why the CLI exited using its own diagnostic, kept to
// one bounded line. The CLI's usage dump and tracebacks run to hundreds of
// lines, and any message over the executor's limit is replaced by a generic one.
func failureMessage(executable string, waitErr error, diagnostics string) string {
	message := fmt.Sprintf("%s exited with %s", executable, exitStatus(waitErr))
	if detail := utils.OneLine(lastDiagnosticLine(diagnostics), maxDiagnosticBytes); detail != "" {
		message += ": " + detail
	}
	return message
}

func exitStatus(waitErr error) string {
	var exit *exec.ExitError
	if errors.As(waitErr, &exit) {
		return fmt.Sprintf("code %d", exit.ExitCode())
	}
	return waitErr.Error()
}

// lastDiagnosticLine returns the CLI's own error line when it printed one, and
// otherwise the last thing it said. rich writes the CLI's failures as
// "Error: ..." lines, which is the half worth carrying.
func lastDiagnosticLine(text string) string {
	last, failure := "", ""
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		last = trimmed
		if strings.Contains(trimmed, "Error") || strings.Contains(trimmed, "error") {
			failure = trimmed
		}
	}
	return cmp.Or(failure, last)
}
