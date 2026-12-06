// Package driver runs the native opencode CLI as a subprocess and maps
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
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/opencode/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Config is the constructed driver input.
type Config struct {
	Runtime     config.Config
	Workspace   string
	Environment []string
}

// Driver implements runtime.Runner for the opencode CLI.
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

// Args renders the CLI invocation for one turn. The task is the trailing positional argument of
// "run", which Run appends.
//
// --format json is the CLI's event stream: step_start, text/reasoning, tool_use, step_finish, patch,
// error. opencode writes no terminal event, so the end of the stream settles the turn.
//
// --auto approves the permissions a run would otherwise ask about. Headless has no reviewer, and
// without it a tool the agent reaches for is declined rather than executed.
//
// --thinking is what makes the CLI project its reasoning parts. Without it a thinking block is
// still fetched and counted — a live Nemotron turn reported 79 reasoning tokens on step_finish
// while its --format json stream carried no reasoning event at all — so the scratchpad would be
// metered and never shown.
//
// Every claim here was verified against opencode 1.19.6 in the published image, including that
// "--model fleet/openrouter/nvidia/…:free" parses on the FIRST slash: the request log shows
// providerID=fleet with modelID=openrouter/nvidia/nemotron-3-ultra-550b-a55b:free on the wire,
// which is the string the tenant LiteLLM matches.
func (d *Driver) Args() []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+7)
	args = append(args, "run", "--format", "json", "--auto", "--thinking")
	args = append(args, d.runtime.ExtraArgs...)
	if model := strings.TrimSpace(d.runtime.Model); model != "" {
		// opencode rejects a model its catalog does not list, and the adapter's
		// generated config lists exactly this one under the fleet provider.
		args = append(args, "--model", modelArgument(model))
	}
	if sp := strings.TrimSpace(d.runtime.SystemPrompt); sp != "" {
		// opencode has no system-prompt option, so the instruction travels as the
		// named agent the adapter materialized. Naming it only when that agent
		// exists keeps a config-less run on the CLI's own default agent.
		args = append(args, "--agent", config.AgentID)
	}
	return args
}

// modelArgument adds the provider scope the CLI requires. A model id such as
// "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" is not provider-qualified
// even though it contains slashes, so only the fleet prefix is missing; an
// author who spelled it already must not receive it twice.
func modelArgument(model string) string {
	if strings.HasPrefix(model, config.ProviderID+"/") {
		return model
	}
	return config.ProviderID + "/" + model
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// Run launches the CLI, streams its answer, tool calls, and per-step token usage, and returns a
// terminal Outcome. The stream is the source of truth: an exit status only explains a run whose
// stream produced no events, so a turn that reached step_finish is not re-reported as a failure.
func (d *Driver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	prompt, err := attachments.Prepare(d.workspace, turn)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if strings.TrimSpace(prompt) == "" {
		return runtime.Outcome{}, errors.New("opencode prompt is required")
	}
	continuationID := turn.ContinuationID
	if continuationID == "" {
		continuationID = uuid.NewString()
	}
	if err := sink.SessionStarted(runtime.SessionStarted{ContinuationID: continuationID}); err != nil {
		return runtime.Outcome{}, err
	}

	cmd := exec.CommandContext(ctx, d.runtime.Executable, append(d.Args(), prompt)...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	// One process per turn, so the turn's context id is correct process environment.
	cmd.Env = fleetenv.Stamp(d.environment, turn, "opencode")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open opencode stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr
	// The task travels as an argument, so stdin stays closed rather than becoming an input source.
	cmd.Stdin = strings.NewReader("")

	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start opencode: %w", err)
	}

	// The runtime keeps the continuation ID it bound above, so the CLI's own sessionID stays out of
	// the transcript: this driver starts a fresh process per turn and never resumes one.
	outcome, pumpErr := agentstream.Pump(ctx, stdout, agentstream.Input{
		Dialect:       "opencode",
		MaxEventBytes: d.runtime.MaxEventBytes,
	}, agentstream.OwnSessionSink{EventSink: sink})

	// Wait closes the pipes returned by StdoutPipe, so it runs only after the reader returned.
	waitErr := cmd.Wait()

	switch {
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case pumpErr != nil:
		return runtime.Outcome{}, fmt.Errorf("read opencode stream: %w: %s", pumpErr, stderr.String())
	case outcome.Failure != nil:
		// opencode exits non-zero for an error event, which the stream already reported.
		return outcome, nil
	case waitErr != nil:
		return runtime.Outcome{}, fmt.Errorf("%s exited with an error: %w: %s", d.runtime.Executable, waitErr, stderr.String())
	default:
		return outcome, nil
	}
}

// Close is a no-op; the driver owns no persistent resources between turns.
func (d *Driver) Close() error { return nil }
