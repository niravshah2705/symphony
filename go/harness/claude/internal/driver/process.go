// Package driver translates Claude Code's streaming process protocol into the
// runtime-neutral events consumed by the shared A2A executor.
package driver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/otel/propagation"

	"github.com/niravshah2705/symphony/go/harness/claude/config"
	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/logging"
)

// ProcessConfig contains validated, compiler-owned inputs for one Claude Code
// process. Actor-owned paths and environment are supplied by the adapter.
type ProcessConfig struct {
	Executable             string
	ExpectedVersion        string
	StrictVersion          bool
	Workspace              string
	Model                  string
	AppendSystemPromptFile string
	AgentsJSON             string
	MCPConfigPath          string
	SettingsPath           string
	PermissionPromptTool   string
	PluginDirs             []string
	Environment            []string
	MaxEventBytes          int
	MaxStderrBytes         int
	InterruptGrace         time.Duration
	ApprovalBroker         *ApprovalBroker
	// AwaitTelemetry holds each prompt until Claude Code telemetry has
	// initialized.
	AwaitTelemetry bool
}

// ProcessDriver supervises one Claude Code process per ordinary runtime turn
// and exits at durable deferred-input boundaries.
type ProcessDriver struct {
	config ProcessConfig
}

type parseItem struct {
	event *agentstream.Event
	err   error
}

type processSession struct {
	command   *exec.Cmd
	items     <-chan parseItem
	stopEmit  chan struct{}
	wait      <-chan error
	stderr    *utils.BoundedBuffer
	terminal  *runtime.Outcome
	sessionID string
	deferred  *DeferredTool
	stopOnce  sync.Once
	canceled  bool
	seed      *DeferredTool
}

// processStartError proves that no native process ran for this attempt.
type processStartError struct{ err error }

func (e *processStartError) Error() string { return e.err.Error() }
func (e *processStartError) Unwrap() error { return e.err }

const cancellationCleanupTimeout = 30 * time.Second

// NewProcessDriver constructs a Claude Code process driver.
func NewProcessDriver(config ProcessConfig) *ProcessDriver {
	return &ProcessDriver{config: config}
}

// Validate checks that the configured executable is the pinned Claude version.
func (d *ProcessDriver) Validate(ctx context.Context) error {
	path, err := exec.LookPath(d.config.Executable)
	if err != nil {
		return fmt.Errorf("find Claude executable %q: %w", d.config.Executable, err)
	}
	cmd := exec.CommandContext(ctx, path, "--version")
	cmd.Dir = d.config.Workspace
	cmd.Env = append([]string(nil), d.config.Environment...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("read Claude version: %w", err)
	}
	version := strings.TrimSpace(string(output))
	if d.config.StrictVersion && !strings.Contains(version, d.config.ExpectedVersion) {
		return fmt.Errorf("claude version mismatch: got %q, expected %q", version, d.config.ExpectedVersion)
	}
	return nil
}

// Args compiles one runtime turn into Claude Code command-line arguments.
func (d *ProcessDriver) Args(turn runtime.Turn) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
		"--include-partial-messages",
		"--strict-mcp-config",
		"--dangerously-skip-permissions",
	}
	if d.config.ApprovalBroker != nil {
		args = append(args,
			"--setting-sources", "",
			"--settings", d.config.SettingsPath,
			"--permission-prompt-tool", d.config.PermissionPromptTool,
		)
	}
	if d.config.Model != "" {
		args = append(args, "--model", d.config.Model)
	}
	if d.config.AppendSystemPromptFile != "" {
		args = append(args, "--append-system-prompt-file", d.config.AppendSystemPromptFile)
	}
	if d.config.AgentsJSON != "" {
		args = append(args, "--agents", d.config.AgentsJSON)
	}
	if d.config.MCPConfigPath != "" {
		args = append(args, "--mcp-config", d.config.MCPConfigPath)
	}
	for _, dir := range d.config.PluginDirs {
		args = append(args, "--plugin-dir", dir)
	}
	if turn.ContinuationID != "" {
		// Resume the Actor's exact root conversation. --continue selects Claude's
		// latest session and can be redirected by subagents or interrupted attempts.
		args = append(args, "--resume", turn.ContinuationID)
	}
	return args
}

// SupportsAttachments says an attached file is placed in the process workspace and named in the
// prompt, so Claude reaches it with its own file tools rather than a CLI attachment flag.
func (d *ProcessDriver) SupportsAttachments() bool { return true }

// Run supervises one Claude Code process and emits its ordered runtime events.
func (d *ProcessDriver) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	return d.run(ctx, turn, sink, nil)
}

func (d *ProcessDriver) run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink, seed *DeferredTool) (outcome runtime.Outcome, returnErr error) {
	started := false
	defer func() {
		if !started && returnErr != nil {
			returnErr = &processStartError{err: returnErr}
		} else if seed != nil && ctx.Err() != nil && returnErr != nil {
			var cancellationErr *runtime.CancellationError
			if !errors.As(returnErr, &cancellationErr) {
				returnErr = &runtime.CancellationError{Err: returnErr}
			}
		}
	}()
	prompt := turn.Prompt
	if seed == nil {
		// A deferred replay sends no new user turn, so it has no files to place and
		// nothing to re-name in the prompt.
		var prepErr error
		if prompt, prepErr = attachments.Prepare(d.config.Workspace, turn); prepErr != nil {
			return runtime.Outcome{}, prepErr
		}
	}
	if strings.TrimSpace(prompt) == "" && seed == nil {
		return runtime.Outcome{}, fmt.Errorf("Claude prompt is required")
	}
	message, err := agentstream.UserMessage(prompt)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if seed != nil {
		message = nil
	} // --resume replays deferred input without a new user turn.
	environment := traceEnvironment(ctx, d.config.Environment)
	// Claude Code forwards ANTHROPIC_CUSTOM_HEADERS verbatim on every model request. It
	// is assembled here, per turn, because the chart forbids ANTHROPIC_* names in the
	// Harness env (_helpers.tpl) — and a stale session id in a durable env would outlive
	// the turn it describes.
	if headers := fleetenv.CustomHeaders(turn, "claude"); headers != "" {
		environment = append(environment, "ANTHROPIC_CUSTOM_HEADERS="+headers)
	}
	var gate *tracingGate
	if d.config.AwaitTelemetry {
		if gate, err = newTracingGate(); err != nil {
			warnTelemetryNotReady(ctx, "port_unavailable", err)
		} else {
			environment = gate.environment(environment)
		}
	}
	cmd := exec.Command(d.config.Executable, d.Args(turn)...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.config.Workspace
	cmd.Env = environment
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open Claude stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("open Claude stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.config.MaxStderrBytes)
	cmd.Stderr = stderr
	// Read before Claude starts, since the process saves its own totals when it ends.
	startUsage, err := sessionUsage(d.config.Environment, turn.ContinuationID)
	if err != nil {
		logging.FromContext(ctx).WarnContext(ctx, "failed to read the Claude session usage, so this turn adds no tokens that only its totals show", "error", err)
	}
	if err := cmd.Start(); err != nil {
		return runtime.Outcome{}, fmt.Errorf("start Claude: %w", err)
	}
	started = true
	items := make(chan parseItem)
	stopEmit := make(chan struct{})
	parseDone := make(chan struct{})
	go func() {
		defer close(items)
		parseErr := agentstream.ParseClaude(ctx, stdout, agentstream.Input{
			MaxEventBytes: d.config.MaxEventBytes, StartUsage: startUsage, Seed: seed,
		}, func(event agentstream.Event) error {
			select {
			case items <- parseItem{event: &event}:
				return nil
			case <-stopEmit:
				return context.Canceled
			}
		})
		// Wait closes pipes returned by StdoutPipe, so it runs only after the parser
		// returns; a read still in flight then fails and its goroutine exits.
		close(parseDone)
		select {
		case items <- parseItem{err: parseErr}:
		case <-stopEmit:
		}
	}()
	waitDone := make(chan error, 1)
	go func() {
		<-parseDone
		waitDone <- cmd.Wait()
		close(waitDone)
	}()
	session := &processSession{
		command: cmd, items: items, stopEmit: stopEmit, wait: waitDone, stderr: stderr, seed: seed,
	}
	go sendPrompt(ctx, stdin, message, gate, parseDone)
	defer d.stopSession(session, sink)
	outcome, err = d.consume(ctx, session, sink)
	if err == nil && session.deferred != nil {
		return d.parkDeferred(turn, session.sessionID, session.deferred)
	}
	return outcome, err
}

// sessionUsage reads the session totals Claude Code saved when its last process ended. A resumed
// process starts its result.modelUsage from these, so they are this process's baseline.
func sessionUsage(environment []string, sessionID string) (map[string]agentstream.ModelUsage, error) {
	usage := map[string]agentstream.ModelUsage{}
	if sessionID == "" {
		return usage, nil
	}
	var configDir string
	for _, entry := range environment {
		if value, ok := strings.CutPrefix(entry, config.ClaudeConfigDirEnvName+"="); ok {
			configDir = value
		}
	}
	if configDir == "" {
		return nil, fmt.Errorf("%s is not set", config.ClaudeConfigDirEnvName)
	}
	files, err := filepath.Glob(filepath.Join(configDir, "projects", "*", sessionID+".jsonl"))
	if err != nil {
		return nil, err
	}
	if len(files) != 1 {
		return nil, fmt.Errorf("found %d files for session %s, want 1", len(files), sessionID)
	}
	raw, err := os.ReadFile(files[0])
	if err != nil {
		return nil, err
	}
	for line := range bytes.Lines(raw) {
		if !bytes.Contains(line, []byte(`"cost-state"`)) {
			continue
		}
		var state struct {
			Type       string                            `json:"type"`
			ModelUsage map[string]agentstream.ModelUsage `json:"modelUsage"`
		}
		if json.Unmarshal(line, &state) == nil && state.Type == "cost-state" && state.ModelUsage != nil {
			usage = state.ModelUsage
		}
	}
	return usage, nil
}

// traceEnvironment injects the trace context into the environment variables.
// Claude reads it once at startup. A deferred resume starts a new native process
// under the current A2A invocation's trace.
func traceEnvironment(ctx context.Context, environment []string) []string {
	carrier := propagation.MapCarrier{}
	propagation.TraceContext{}.Inject(ctx, carrier)
	result := make([]string, 0, len(environment)+2)
	// First remove the trace context variables from the environment.
	for _, variable := range environment {
		if strings.HasPrefix(variable, "TRACEPARENT=") || strings.HasPrefix(variable, "TRACESTATE=") {
			continue
		}
		result = append(result, variable)
	}
	if traceparent := carrier.Get("traceparent"); traceparent != "" {
		result = append(result, "TRACEPARENT="+traceparent)
	}
	if tracestate := carrier.Get("tracestate"); tracestate != "" {
		result = append(result, "TRACESTATE="+tracestate)
	}
	return result
}

// sendPrompt writes the prompt once the gate opens, then ends the input as a
// prompt argument would, since Claude holds its result for background agents
// only once its input has ended. A gate that times out still sends the
// prompt, trading the turn's native telemetry for the turn.
func sendPrompt(ctx context.Context, stdin io.WriteCloser, message []byte, gate *tracingGate, exited <-chan struct{}) {
	defer stdin.Close()
	if gate != nil {
		err := gate.wait(ctx, exited)
		if errors.Is(err, errProcessExited) || ctx.Err() != nil {
			return
		}
		if err != nil {
			warnTelemetryNotReady(ctx, "timeout", err)
		}
	}
	// A failed write means Claude has exited, which consume reports.
	_, _ = stdin.Write(message)
}

func (d *ProcessDriver) consume(ctx context.Context, session *processSession, sink runtime.EventSink) (outcome runtime.Outcome, returnErr error) {
	cleaning := false
	defer func() {
		if cleaning && returnErr != nil {
			returnErr = &runtime.CancellationError{Err: returnErr}
		}
	}()
	for {
		select {
		case item, ok := <-session.items:
			if !ok {
				return runtime.Outcome{}, fmt.Errorf("claude parser stopped without a result")
			}
			if item.event != nil {
				if item.event.Kind == agentstream.EventDeferred {
					if session.terminal != nil || session.deferred != nil {
						return runtime.Outcome{}, fmt.Errorf("duplicate Claude deferred result")
					}
					if session.sessionID != "" && session.sessionID != item.event.SessionID {
						return runtime.Outcome{}, fmt.Errorf("Claude deferred result changed session ID")
					}
					session.sessionID = item.event.SessionID
					session.deferred = item.event.Deferred
					session.terminal = &runtime.Outcome{}
					continue
				}
				outcome, err := agentstream.Emit(*item.event, sink, session.terminal != nil)
				if err == nil {
					if item.event.Kind == agentstream.EventSessionStarted {
						if session.sessionID != "" && session.sessionID != item.event.SessionID {
							return runtime.Outcome{}, fmt.Errorf("Claude changed session ID during an active process")
						}
						session.sessionID = item.event.SessionID
					}
					if outcome != nil {
						session.terminal = outcome
					}
					continue
				}
				return runtime.Outcome{}, err
			}
			if item.err != nil {
				// A process that exits before its result can explain the failure
				// only on stderr. Reap it to finish draining stderr; malformed
				// output can also stop the parser while the process is still alive.
				d.stopSession(session, sink)
				if stderr := strings.TrimSpace(session.stderr.String()); stderr != "" {
					return runtime.Outcome{}, fmt.Errorf("%w: %s", item.err, stderr)
				}
				return runtime.Outcome{}, item.err
			}
			if waitErr := <-session.wait; waitErr != nil {
				return runtime.Outcome{}, fmt.Errorf("claude exited with an error: %w: %s", waitErr, session.stderr.String())
			}
			if session.terminal == nil {
				return runtime.Outcome{}, fmt.Errorf("claude process exited without a terminal result")
			}
			if cleaning && (session.deferred != nil || session.terminal.Failure != nil) {
				return runtime.Outcome{}, fmt.Errorf("Claude did not settle its canceled replay")
			}
			return *session.terminal, nil
		case <-ctx.Done():
			session.canceled = true
			if session.seed == nil || cleaning {
				return runtime.Outcome{}, ctx.Err()
			}
			// A deferred replay must settle its transcript before cancellation is
			// published. Deny subsequent tools and drain this process; killing it
			// here would leave its journal reserved forever.
			cleaning = true
			if err := d.cancelReplay(session.seed); err != nil {
				return runtime.Outcome{}, err
			}
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cancellationCleanupTimeout)
			defer cancel()
			ctx, sink = cleanupCtx, discardSink{ModelCallSink: sink}
		}
	}
}

// Close releases the ephemeral permission and hook listener.
func (d *ProcessDriver) Close() error {
	if d.config.ApprovalBroker != nil {
		return d.config.ApprovalBroker.Close()
	}
	return nil
}

func (d *ProcessDriver) stopSession(session *processSession, sink runtime.ModelCallSink) {
	session.stopOnce.Do(func() {
		drained := make(chan struct{})
		go func() {
			defer close(drained)
			for item := range session.items {
				if item.event != nil && item.event.ModelCall != nil {
					call := *item.event.ModelCall
					call.Canceled = session.canceled && call.UsagePartial
					sink.ModelCall(call)
				}
			}
		}()
		_ = utils.InterruptProcessGroup(session.command.Process)
		timer := time.NewTimer(d.config.InterruptGrace)
		defer timer.Stop()
		select {
		case <-session.wait:
			// The group leader can exit on the interrupt while a descendant that
			// ignores it remains alive. Kill any processes still in the group.
			_ = utils.KillProcessGroup(session.command.Process)
		case <-timer.C:
			_ = utils.KillProcessGroup(session.command.Process)
			<-session.wait
		}
		<-drained
		close(session.stopEmit)
	})
}
