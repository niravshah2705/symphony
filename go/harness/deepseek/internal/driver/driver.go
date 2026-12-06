// Package driver runs the native dsh (DeepSeek) CLI as a subprocess and maps
// its machine-readable --json turn onto the shared Harness runtime event model.
package driver

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"

	"github.com/niravshah2705/symphony/go/harness/deepseek/config"
	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const (
	// profileName is the dsh launcher profile that answers one task and exits. The
	// launcher takes its own arguments first, then hands the rest to the profile.
	profileName = "headless"
	// permissionMode is the autonomy preset for a headless turn: the Actor sandbox
	// is the trust boundary, and the narrower presets leave every tool the Agent
	// reaches for pending an approval nobody is there to give.
	permissionMode = "danger-full-access"
	// maxDiagnosticBytes bounds the failure detail a driver may report. The A2A
	// executor replaces any message longer than 512 bytes with a generic one, so
	// a longer diagnostic is not merely verbose — it is unreadable.
	maxDiagnosticBytes = 320
)

// Config is the constructed driver input.
type Config struct {
	Runtime config.Config
	// PatchFile is the adapter-generated dsh profile patch carrying the model
	// route and the compiled system prompt. Empty runs the profile as installed.
	PatchFile   string
	Workspace   string
	Environment []string
}

// Driver implements runtime.Runner for the dsh CLI.
type Driver struct {
	runtime     config.Config
	patchFile   string
	workspace   string
	environment []string
}

// New returns a driver bound to the compiled configuration and Actor paths.
func New(cfg Config) *Driver {
	return &Driver{
		runtime:     cfg.Runtime,
		patchFile:   cfg.PatchFile,
		workspace:   cfg.Workspace,
		environment: cfg.Environment,
	}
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

// Args renders the one-turn headless invocation. Neither the model nor the
// instruction is an argument — dsh reads both from the profile, so the adapter
// ships them as the patch. The continuation is the CLI's own session id, which is
// what makes the next turn resume the transcript instead of starting a blank one.
func (d *Driver) Args(continuationID string) []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+8)
	args = append(args, "--profile", profileName)
	if d.patchFile != "" {
		args = append(args, "--patch", d.patchFile)
	}
	args = append(args, d.runtime.ExtraArgs...)
	args = append(args, "--json", "--permission-mode", permissionMode)
	if continuationID != "" {
		args = append(args, "--session-id", continuationID)
	}
	return args
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// Run launches one headless turn and streams its events: the answer, the tool
// calls, and per-step token usage, all from the --json projection in
// agentstream's deepseek dialect. The stream is the source of truth for whether
// the turn succeeded — dsh exits 0 even when the provider rejected the request —
// while a non-zero exit is a launch or argument failure whose whole story is on
// stderr, so the two cases report differently. The prompt is the one prepared by
// attachments.Prepare, so an attached file is on disk and named in the text.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("dsh prompt is required")
	}

	cmd := exec.CommandContext(ctx, d.runtime.Executable, d.Args(turn.ContinuationID)...)
	utils.ConfigureProcessGroup(cmd)
	// A canceled turn must take the CLI's tool subprocesses with it, and a child
	// that outlives its parent's pipes must not wedge the readers.
	cmd.Cancel = func() error { return utils.TerminateProcessGroup(cmd.Process) }
	cmd.WaitDelay = d.runtime.InterruptGrace()
	// dsh keys one session's history on its working directory, so every turn of a
	// continuation must run in the same directory or the resume is refused.
	cmd.Dir = d.workspace
	cmd.Env = fleetenv.Stamp(d.environment, turn, "deepseek")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open dsh stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open dsh stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start dsh: %w", err)
	}
	go func() {
		_, _ = io.WriteString(stdin, prompt)
		// Closing the input ends the task, which is what the profile waits for.
		_ = stdin.Close()
	}()

	// The CLI's session event is forwarded, not hidden: its id is the continuation
	// this driver resumes with on the next turn, so agentstream.OwnSessionSink — for
	// drivers that mint their own id and never resume — would discard the one value
	// the run must persist.
	outcome, pumpErr := agentstream.Pump(ctx, stdout, agentstream.Input{
		Dialect:       "deepseek",
		MaxEventBytes: d.runtime.MaxEventBytes,
	}, sink)

	// Wait closes the pipes returned by StdoutPipe, so it runs only after the reader returned.
	waitErr := cmd.Wait()

	switch {
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case waitErr != nil:
		if outcome.Failure != nil {
			return outcome, nil
		}
		return runtime.Outcome{Failure: &runtime.Failure{
			Message: failureMessage(d.runtime.Executable, waitErr, stderr.String()),
		}}, nil
	case outcome.Failure != nil:
		return outcome, nil
	case pumpErr != nil:
		_ = utils.KillProcessGroup(cmd.Process)
		return runtime.Outcome{}, fmt.Errorf("read dsh stream: %w: %s",
			pumpErr, utils.OneLine(stderr.String(), maxDiagnosticBytes))
	default:
		return outcome, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }

// failureMessage reports why the CLI exited using its own diagnostic, kept to
// one bounded line. dsh prints startup failures and Node tracebacks that run to
// hundreds of lines, and any message over the executor's limit is generic.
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
// otherwise the last thing it said. dsh prefixes its diagnostics with "dsh:".
func lastDiagnosticLine(text string) string {
	last, failure := "", ""
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line), "dsh:"))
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
