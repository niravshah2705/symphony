// Package driver runs the native deepagents-code CLI as a subprocess and maps
// its stdout stream onto the shared Harness runtime event model.
package driver

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/runtime"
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
		return fmt.Errorf("validate %s install: %w: %s", d.runtime.Executable, err, strings.TrimSpace(string(out)))
	}
	if d.runtime.StrictVersion && !strings.Contains(string(out), d.runtime.ExpectedVersion) {
		return fmt.Errorf("%s version mismatch: want %q, got %q",
			d.runtime.Executable, d.runtime.ExpectedVersion, strings.TrimSpace(string(out)))
	}
	return nil
}

// Args renders the CLI invocation for one turn. --quiet is what makes stdout the answer rather than
// a transcript of server status, and it requires -n, which Run supplies with the task.
//
// deepagents-code has no --system-prompt option; its instructions belong to a named agent in
// ~/.deepagents, so passing one would end the run with an argparse error instead of guiding it.
func (d *Driver) Args() []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+3)
	args = append(args, "--quiet")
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

// Run launches the CLI, streams its answer, and returns a terminal Outcome.
//
// NOTE: deepagents-code 0.2.9 writes no machine-readable agent event stream. --json exists but covers
// the subcommands (agents/threads/doctor), -n --json still prints its status lines, and the two real
// event seams are the hooks-v2 descriptor and --acp (an ACP server over stdio), neither of which is a
// stdout transcript. So this stays a documented bounded passthrough: each stdout line becomes a
// TextDelta and the exit status selects the Outcome. Do not fabricate an event contract for it.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("deepagent prompt is required")
	}
	continuationID := turn.ContinuationID
	if continuationID == "" {
		continuationID = uuid.NewString()
	}
	if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: continuationID}); err != nil {
		return runtime.Outcome{}, err
	}

	// -n takes the task as its value, which is what runs one turn and exits; no stdin is read.
	cmd := exec.CommandContext(ctx, d.runtime.Executable, append(d.Args(), "-n", prompt)...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	cmd.Env = d.environment
	cmd.Stdin = strings.NewReader("")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open deepagent stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start deepagent: %w", err)
	}

	streamErr := error(nil)
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 0, 64*1024), d.runtime.MaxEventBytes)
	for scanner.Scan() {
		if err := sink.TextDelta(runtime.TextDelta{Text: scanner.Text() + "\n"}); err != nil {
			streamErr = err
			break
		}
	}
	readErr := scanner.Err()

	// Wait always runs after streaming stops so the pipes are reaped.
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
			Message: fmt.Sprintf("%s exited with an error: %v: %s", d.runtime.Executable, waitErr, stderr.String()),
		}}, nil
	default:
		return runtime.Outcome{}, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }
