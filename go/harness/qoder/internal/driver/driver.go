// Package driver runs the native qodercli CLI as a subprocess and maps
// its stdout stream onto the shared Harness runtime event model.
package driver

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Config is the constructed driver input.
type Config struct {
	Runtime     config.Config
	Workspace   string
	Environment []string
}

// Driver implements runtime.Runner for the qodercli CLI.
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
		return fmt.Errorf("validate %s install: %w: %s", d.runtime.Executable, err, strings.TrimSpace(string(out)))
	}
	if d.runtime.StrictVersion && !strings.Contains(string(out), d.runtime.ExpectedVersion) {
		return fmt.Errorf("%s version mismatch: want %q, got %q",
			d.runtime.Executable, d.runtime.ExpectedVersion, strings.TrimSpace(string(out)))
	}
	return nil
}

// Args renders the CLI invocation for one turn. The prompt travels on stdin so
// large compiled instructions stay out of argv.
//
// qodercli speaks the Claude Code stream vocabulary on both sides, which its own headless
// bridge uses the same way: print mode, stream-JSON in and out, partial messages included so
// text and tool calls arrive as they are produced rather than only in the final snapshot.
// Permissions bypass is required because a headless run has no one to answer a prompt: left at
// the default mode, every tool the agent reaches for comes back declined.
func (d *Driver) Args() []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+8)
	args = append(args,
		"--print",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--include-partial-messages",
		"--permission-mode", "bypass_permissions",
	)
	args = append(args, d.runtime.ExtraArgs...)
	if model := strings.TrimSpace(d.runtime.Model); model != "" {
		args = append(args, "--model", model)
	}
	if sp := strings.TrimSpace(d.runtime.SystemPrompt); sp != "" {
		args = append(args, "--system-prompt", sp)
	}
	return args
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// Run launches the CLI, streams its answer, tool calls, and model calls, and returns a terminal
// Outcome. The stream is the source of truth: an exit status only explains a run whose stream
// never settled, so a turn that ended with a result event is not re-reported as a failure.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("qoder prompt is required")
	}
	continuationID := turn.ContinuationID
	if continuationID == "" {
		continuationID = uuid.NewString()
	}
	if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: continuationID}); err != nil {
		return runtime.Outcome{}, err
	}
	message, err := agentstream.UserMessage(prompt)
	if err != nil {
		return runtime.Outcome{}, err
	}

	cmd := exec.CommandContext(ctx, d.runtime.Executable, d.Args()...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	cmd.Env = d.environment
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open qoder stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open qoder stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start qoder: %w", err)
	}
	go func() {
		_, _ = stdin.Write(message)
		// Ending the input is what tells the CLI the turn is over, as a prompt argument would.
		_ = stdin.Close()
	}()

	// The runtime keeps the continuation ID it bound above, so the CLI's own session name stays
	// out of the transcript: this driver starts a fresh process per turn and never resumes one.
	outcome, pumpErr := agentstream.Pump(ctx, stdout, agentstream.Input{
		Dialect:       "qoder",
		MaxEventBytes: d.runtime.MaxEventBytes,
	}, agentstream.OwnSessionSink{EventSink: sink})

	// Wait closes the pipes returned by StdoutPipe, so it runs only after the reader returned.
	waitErr := cmd.Wait()

	switch {
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case pumpErr != nil:
		// An unsettled stream is the only case a non-zero exit explains on its own, and the
		// CLI's stderr is then the whole reason: a headless run reports its failures as events.
		return runtime.Outcome{}, fmt.Errorf("read qoder stream: %w: %s", pumpErr, stderr.String())
	case outcome.Failure != nil:
		// qodercli exits non-zero for a failed result, which the stream already reported.
		return outcome, nil
	case waitErr != nil:
		return runtime.Outcome{}, fmt.Errorf("%s exited with an error: %w: %s", d.runtime.Executable, waitErr, stderr.String())
	default:
		return outcome, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }
