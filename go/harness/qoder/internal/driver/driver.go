// Package driver runs the native qodercli CLI as a subprocess and maps
// its stdout stream onto the shared Harness runtime event model.
package driver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/attachments"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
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
	// live is the attended turn waiting for a person, if any. One parked process is the whole
	// state: it holds the CLI session, and it is what a decision answers.
	mu   sync.Mutex
	live *liveTurn
}

// New returns a driver bound to the compiled configuration and Actor paths.
func New(cfg Config) *Driver {
	return &Driver{runtime: cfg.Runtime, workspace: cfg.Workspace, environment: cfg.Environment}
}

// permissionMode is the CLI mode both turn forms run under. The two forms differ in who answers a
// prompt, not in what is allowed: an unattended run has no prompt tool attached, so the mode's
// allow-everything resolver answers for the human, and an attended run attaches one, which leaves
// the pause exactly where the CLI itself refuses to decide.
const permissionMode = "bypass_permissions"

// ErrProbeInterrupted is the version probe ending because its deadline expired rather than
// because the CLI rejected it. It is separate so a boot can tell a slow sandbox from a broken
// image: the actor's wake window is measured in tens of seconds, and a cold Node CLI can spend
// all of it here.
var ErrProbeInterrupted = errors.New("CLI version probe interrupted")

// versionProbeBudget bounds the version probe inside a wake that must reach readiness in
// seconds. A test shrinks it; production reads the constant.
var versionProbeBudget = 15 * time.Second

// Validate confirms the native CLI is installed and, when strict, at the pinned version.
func (d *Driver) Validate(ctx context.Context) error {
	checkCtx, cancel := context.WithTimeout(ctx, versionProbeBudget)
	defer cancel()
	checkCmd := exec.CommandContext(checkCtx, d.runtime.Executable, "--version")
	checkCmd.Env = d.environment
	// Without a WaitDelay the deadline does not bound the probe: killing the CLI leaves any
	// child it spawned holding the output pipe, and CombinedOutput blocks until that closes.
	checkCmd.WaitDelay = 2 * time.Second
	out, err := checkCmd.CombinedOutput()
	if err != nil {
		if checkCtx.Err() != nil {
			return fmt.Errorf("%w: validate %s install: %w: %s", ErrProbeInterrupted,
				d.runtime.Executable, err, strings.TrimSpace(string(out)))
		}
		return fmt.Errorf("validate %s install: %w: %s", d.runtime.Executable, err, strings.TrimSpace(string(out)))
	}
	if d.runtime.StrictVersion && !strings.Contains(string(out), d.runtime.ExpectedVersion) {
		return fmt.Errorf("%s version mismatch: want %q, got %q",
			d.runtime.Executable, d.runtime.ExpectedVersion, strings.TrimSpace(string(out)))
	}
	return nil
}

// Args renders the CLI invocation for one turn.
//
// qodercli speaks the Claude Code stream vocabulary on both sides, which its own headless
// bridge uses the same way: print mode, stream-JSON out, partial messages included so text and
// tool calls arrive as they are produced rather than only in the final snapshot.
//
// The unattended form passes the prompt on stdin and bypasses every permission, because a headless
// run has no one to answer a prompt: left at the default mode, every tool the agent reaches for
// comes back declined. The attended form is the opposite, and its flags are what the pinned CLI
// was measured to need.
//
// Attended runs use bypass_permissions with a prompt tool rather than the default mode, because the
// two gate different things. Under default every tool's own check is in charge, so an unrecognised
// Bash command parks the turn on a shell rule nobody asked to gate (`shell.no_match.ask`,
// `shell.dangerous_command.ask`, `shell.network_path.ask`, `shell.nested_execution.ask`): the run
// stops on the tool instead of on the question. Under bypass_permissions the resolver allows
// everything (`mode.yolo.allow`) except two classes the CLI will not auto-allow under any mode —
// interaction tools such as AskUserQuestion (`mode.needs_user.keep_ask`), which is the pause this
// mode exists to produce, and bypass-immune safety checks such as a dangerous removal. So a person
// sees the question the model actually asked, plus the operations the vendor itself treats as
// irreversible.
//
// What the mode does NOT do is let the harness widen that list. Measured on the CLI (1.1.107): an
// entry in `permissions.ask` produced no request at all under bypass — the Bash call ran — and a
// PreToolUse hook answering `permissionDecision: "ask"` produced none either, even though the hook
// itself fired. Both levers work under default: there an `allow` rule silences the shell heuristics
// and a hook `ask` raises a tool the mode would have run. So the ask list below states intent and
// binds only if a later CLI lets rule verdicts outrank the mode; today the set of things that can
// pause an attended qoder turn is the CLI's own interaction tools plus its safety checks, and
// QODER_ASK_TOOLS cannot add to it.
//
// Asking also cannot read the prompt from stdin — the CLI rejects --input-format stream-json
// alongside --permission-prompt-tool stdio — so the prompt becomes a positional argument and stdin
// carries only the answers. --settings takes inline JSON: the flag loader treats a value that
// starts and ends with braces as a document and otherwise as a path.
func (d *Driver) Args() []string {
	args := make([]string, 0, len(d.runtime.ExtraArgs)+10)
	args = append(args, "--print", "--output-format", "stream-json", "--include-partial-messages")
	if d.runtime.Asking() {
		settings, err := json.Marshal(map[string]any{
			"permissions": map[string]any{"ask": d.askRules()},
		})
		if err != nil {
			// A list of strings cannot fail to marshal; a config that reached this point already
			// validated it.
			settings = []byte("{}")
		}
		args = append(args,
			"--permission-mode", permissionMode,
			"--permission-prompt-tool", "stdio",
			"--settings", string(settings),
		)
	} else {
		args = append(args, "--input-format", "stream-json", "--permission-mode", permissionMode)
	}
	args = append(args, d.runtime.ExtraArgs...)
	if model := strings.TrimSpace(d.runtime.Model); model != "" {
		args = append(args, "--model", model)
	}
	if sp := strings.TrimSpace(d.runtime.SystemPrompt); sp != "" {
		args = append(args, "--system-prompt", sp)
	}
	return args
}

// askRules is the intent list: what the harness configured, plus the CLI's own question tool. It
// travels as an ask rule, which under the pinned bypass_permissions mode is inert for everything but
// the interaction tools (see Args) — the CLI parks those on its own. An attended turn that
// auto-approved AskUserQuestion would have the model answer its own question, which is the one thing
// the pause exists to prevent, so that name is always present.
func (d *Driver) askRules() []string {
	rules := make([]string, 0, len(d.runtime.AskTools)+1)
	rules = append(rules, d.runtime.AskTools...)
	if !slices.Contains(rules, askUserTool) {
		rules = append(rules, askUserTool)
	}
	return rules
}

// SupportsAttachments says the driver puts an attached file in the workspace the CLI reads,
// so the agent can open it. Without this the executor describes the file in the prompt
// instead, and the answer says what it could not see.
func (d *Driver) SupportsAttachments() bool { return true }

// Run launches the CLI, streams its answer, tool calls, and model calls, and returns a terminal
// Outcome, or a PendingTurn when an attended turn parks for a person. The stream is the source of
// truth: an exit status only explains a run whose stream never settled, so a turn that ended with
// a result event is not re-reported as a failure.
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
	if d.runtime.Asking() {
		return d.runAttended(ctx, turn, prompt, continuationID, sink)
	}
	return d.runUnattended(ctx, turn, prompt, continuationID, sink)
}

// runUnattended is the one-shot form: the prompt closes stdin, which is what tells the CLI the
// turn is over, as a prompt argument would.
func (d *Driver) runUnattended(ctx context.Context, turn runtime.Turn, prompt, continuationID string, sink runtime.EventSink) (runtime.Outcome, error) {
	message, err := agentstream.UserMessage(prompt)
	if err != nil {
		return runtime.Outcome{}, err
	}
	cmd := exec.CommandContext(ctx, d.runtime.Executable, d.Args()...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	// Per-turn identity in the environment; whether the qoder CLI forwards it as a model
	// request header is unproven (docs/TROUBLESHOOTING.md known gap — qoder dials its own
	// vendor endpoint, not the tenant LiteLLM, so harness attribution rides the job token).
	cmd.Env = fleetenv.Stamp(d.environment, turn, "qoder")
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

// runAttended starts the process that can stop and ask. Its context is deliberately not the
// caller's: a parked turn waits for a person, who may answer from another request long after the
// one that started this process returned. Ending the process is reap's job, and Close is the
// backstop for a park nobody answers.
func (d *Driver) runAttended(ctx context.Context, turn runtime.Turn, prompt, continuationID string, sink runtime.EventSink) (runtime.Outcome, error) {
	if len(prompt) > maxAskPromptBytes {
		return runtime.Outcome{}, fmt.Errorf("qoder attended prompt is %d bytes, over the %d byte limit of a positional argument", len(prompt), maxAskPromptBytes)
	}
	if err := d.reserve(); err != nil {
		return runtime.Outcome{}, err
	}
	cmd := exec.Command(d.runtime.Executable, append(d.Args(), prompt)...)
	utils.ConfigureProcessGroup(cmd)
	cmd.Dir = d.workspace
	cmd.Env = fleetenv.Stamp(d.environment, turn, "qoder")
	collect := &agentstream.Collector{Dialect: "qoder", Sink: agentstream.OwnSessionSink{EventSink: sink}}
	// The parser is built before the process starts, so a stream that cannot be configured never
	// launches a CLI at all.
	stream, err := agentstream.NewClaudeStream(agentstream.Input{
		Dialect:       "qoder",
		MaxEventBytes: d.runtime.MaxEventBytes,
	}, collect.Emit)
	if err != nil {
		d.release(nil)
		return runtime.Outcome{}, err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		d.release(nil)
		return runtime.Outcome{}, fmt.Errorf("open qoder stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		d.release(nil)
		return runtime.Outcome{}, fmt.Errorf("open qoder stdout: %w", err)
	}
	stderr := utils.NewBoundedBuffer(d.runtime.MaxStderrBytes)
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		d.release(nil)
		return runtime.Outcome{}, fmt.Errorf("start qoder: %w", err)
	}
	live := &liveTurn{
		driver: d, cmd: cmd, stdin: stdin, stderr: stderr, stream: stream, collect: collect,
		lines: agentstream.NewLineReader(stdout, d.runtime.MaxEventBytes, "qoder"),
	}
	d.mu.Lock()
	d.live = live
	d.mu.Unlock()
	return live.next(ctx, sink)
}

// reserve refuses a second concurrent turn while one is parked: the parked process holds the CLI
// session, and a second one would answer the wrong request.
func (d *Driver) reserve() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.live != nil {
		return errors.New("qoder turn is still waiting for a person")
	}
	return nil
}

// release drops the driver's reference to a parked turn. It runs from reap, so the turn cannot be
// resumed twice no matter which path ended it.
func (d *Driver) release(turn *liveTurn) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if turn == nil || d.live == turn {
		d.live = nil
	}
}

// Close ends a turn a person never came back to. The executor also cancels a parked turn it is
// abandoning, so this is the backstop for a harness process that exits with one still open.
func (d *Driver) Close() error {
	d.mu.Lock()
	turn := d.live
	d.live = nil
	d.mu.Unlock()
	if turn == nil {
		return nil
	}
	_ = turn.Cancel(context.Background(), noModelCalls{})
	return nil
}

type noModelCalls struct{}

func (noModelCalls) ModelCall(runtime.ModelCall) {}
