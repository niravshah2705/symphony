// Package driver runs the native gemini CLI as a subprocess and maps
// its stdout stream onto the shared Harness runtime event model.
package driver

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/niravshah2705/symphony/go/harness/gemini/config"
	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Config is the constructed driver input.
type Config struct {
	Runtime     config.Config
	Workspace   string
	Environment []string
}

// Driver implements runtime.Runner for the gemini CLI.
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
// stream-json is the CLI's event vocabulary: init, assistant messages, tool_use, tool_result, and
// a terminal result, which is what turns a run into execute_tool spans and token counts instead of
// an undifferentiated block of text. yolo approval mode is required because a headless run has no
// one to answer a tool prompt: at the default mode every tool the agent reaches for is declined.
//
// --skip-trust is not optional. The workspace is a directory no operator has trusted
// interactively, and an untrusted folder both ends the run with "Gemini CLI is not
// running in a trusted directory" and silently downgrades yolo to default, so a turn
// that appeared to be agent-driven would be read-only. Instructions travel through the
// GEMINI_SYSTEM_MD file the adapter materializes instead: gemini has no --system-prompt
// flag, and passing one fails the run at argument parsing.
func (d *Driver) Args() []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+4)
	args = append(args,
		"--output-format", "stream-json",
		"--approval-mode", "yolo",
		"--skip-trust",
	)
	args = append(args, d.runtime.ExtraArgs...)
	if model := strings.TrimSpace(d.runtime.Model); model != "" {
		args = append(args, "--model", model)
	}
	return args
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// Run launches the CLI, streams its answer, tool calls, and token totals, and returns a terminal
// Outcome. The stream is the source of truth: an exit status only explains a run whose stream
// never settled, so a turn that ended with a result event is not re-reported as a failure.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("gemini prompt is required")
	}
	continuationID := turn.ContinuationID
	if continuationID == "" {
		continuationID = uuid.NewString()
	}
	if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: continuationID}); err != nil {
		return runtime.Outcome{}, err
	}

	cmd := exec.CommandContext(ctx, d.runtime.Executable, d.Args()...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	cmd.Env = fleetenv.Stamp(d.environment, turn, "gemini")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open gemini stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open gemini stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start gemini: %w", err)
	}
	go func() {
		_, _ = io.WriteString(stdin, prompt)
		// Closing the input is what ends the prompt, as a positional argument would.
		_ = stdin.Close()
	}()

	// The runtime keeps the continuation ID it bound above, so the CLI's own session name stays
	// out of the transcript: this driver starts a fresh process per turn and never resumes one.
	outcome, pumpErr := agentstream.Pump(ctx, stdout, agentstream.Input{
		Dialect:       "gemini",
		MaxEventBytes: d.runtime.MaxEventBytes,
	}, agentstream.OwnSessionSink{EventSink: sink})

	// Wait closes the pipes returned by StdoutPipe, so it runs only after the reader returned.
	waitErr := cmd.Wait()

	switch {
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case pumpErr != nil:
		return runtime.Outcome{}, fmt.Errorf("read gemini stream: %w: %s", pumpErr, stderr.String())
	case outcome.Failure != nil:
		// The CLI exits non-zero for a failed result, which the stream already reported.
		return outcome, nil
	case waitErr != nil:
		return runtime.Outcome{}, fmt.Errorf("%s exited with an error: %w: %s", d.runtime.Executable, waitErr, stderr.String())
	default:
		return outcome, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }
