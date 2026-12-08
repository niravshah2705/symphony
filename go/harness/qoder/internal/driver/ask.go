// The attended half of the qoder driver: a CLI process that stopped mid-turn to ask a person
// something, and the answer that lets it continue.
//
// This seam was measured against the CLI rather than assumed, and three of its properties shape the
// code below. The CLI asks by writing one "control_request" frame to stdout and blocking until the
// caller answers on stdin, so the answerer must keep the process, its pipes, and the transcript
// parser's state alive across a wait for a human. It has no way to persist a parked turn — there is
// no deferral record, the resume flags replay a transcript rather than a pending permission, and the
// hook-callback request that would let an outside process answer a hook is refused in print mode
// ("Hook callbacks are not available in headless mode") — so this park is in-process only, and an
// actor that dies while a person is deciding loses the turn. Faking durability would mean re-running
// a model turn whose arguments the human never saw. And the park is the CLI's own, not one the
// harness grants itself: in the attended mode's permission settings, only the interaction tools and
// the vendor's safety checks stop, which is what keeps a question from being replaced by a
// tool-noise prompt (see Driver.Args).
package driver

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/niravshah2705/symphony/go/harness/internal/agentstream"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const (
	// askSubtype is the only control request this driver answers.
	askSubtype = "can_use_tool"
	// askUserTool is the CLI's own question tool. It is added to the ask rules whenever the
	// harness attends a turn: an auto-approved question would be answered by the model itself.
	askUserTool = config.AskUserToolRule
	// maxAskPromptBytes bounds the positional prompt of an attended turn. Ask mode cannot read
	// the prompt from stdin — the CLI rejects --input-format stream-json alongside
	// --permission-prompt-tool stdio — so the prompt is one argv entry, and the kernel caps a
	// single argument at 128 KiB. Failing here beats an exec error that names nothing useful.
	maxAskPromptBytes = 100 << 10
	allowBehavior     = "allow"
	denyBehavior      = "deny"
)

// controlFrame is the envelope of both directions on the permission channel. Fields the CLI also
// sends (a "details" block, a "display_name") are deliberately not read: the answer echoes the
// tool input the request carried, so nothing the driver does not understand can influence it.
type controlFrame struct {
	Type      string         `json:"type"`
	RequestID string         `json:"request_id"`
	Request   controlRequest `json:"request"`
}

type controlRequest struct {
	// requestID comes from the enclosing frame, because that is what the answer must echo.
	requestID string
	Subtype   string `json:"subtype"`
	ToolName  string `json:"tool_name"`
	// DisplayName and PermissionKind are the CLI's own words for the call and for the check that
	// stopped it. They are what a person reads, so the harness reports them instead of naming the
	// tool itself.
	DisplayName string         `json:"display_name"`
	ToolUseID   string         `json:"tool_use_id"`
	Input       map[string]any `json:"input"`
	// Details is the CLI's own rendering of the same request: for a question tool it repeats the
	// question block and adds a title. The question is read from the tool input first and from here
	// otherwise, so a request that puts a question to a person is recognized whichever half the CLI
	// filled in.
	Details map[string]any `json:"details"`
}

type allowDecision struct {
	Behavior     string         `json:"behavior"`
	UpdatedInput map[string]any `json:"updatedInput"`
}

type denyDecision struct {
	Behavior string `json:"behavior"`
	Message  string `json:"message"`
}

// decodeControl reports whether a transcript line is a permission request rather than part of the
// answer stream.
func decodeControl(line []byte) (controlRequest, bool) {
	frame, ok := decodeFrame(line)
	if !ok || frame.Request.Subtype != askSubtype {
		return controlRequest{}, false
	}
	request := frame.Request
	request.requestID = frame.RequestID
	return request, true
}

// decodeFrame reports whether a transcript line is a control request at all, whatever it asks for.
// The caller has to distinguish: an unanswered request blocks the CLI, so a subtype the driver does
// not know is an error to report rather than a line to hand to the transcript parser.
func decodeFrame(line []byte) (controlFrame, bool) {
	var frame controlFrame
	if err := json.Unmarshal(line, &frame); err != nil {
		return controlFrame{}, false
	}
	if frame.Type != "control_request" || frame.RequestID == "" {
		return controlFrame{}, false
	}
	return frame, true
}

// inputRequest is the runtime's view of one parked call. The approval carries the tool's raw
// arguments: the shared executor bounds and redacts them where the person reads them, so a
// credential in an argument never reaches the transcript, and what the human approves is echoed
// back unchanged.
func (r controlRequest) inputRequest() (runtime.InputRequest, error) {
	if r.ToolName != askUserTool {
		return &runtime.ApprovalRequest{
			ID: r.requestID, CallID: r.ToolUseID, Name: r.ToolName, Args: r.Input,
			Hint: "Qoder requires approval before calling " +
				cmp.Or(strings.TrimSpace(r.DisplayName), r.ToolName) + ".",
		}, nil
	}
	questions, err := r.askedQuestions()
	if err != nil {
		return nil, err
	}
	return &runtime.AskUserRequest{
		ID:        r.requestID,
		Questions: questions,
		Hint:      "Qoder is waiting for your answer before it continues.",
	}, nil
}

// nativeQuestion mirrors the CLI's question tool input. The shape is the wire contract of the
// Claude Code transcript this CLI derives from, and the answer travels back inside that same
// input, so a rename here would silently break the mapping.
type nativeQuestion struct {
	Question string `json:"question"`
	Options  []struct {
		Label string `json:"label"`
	} `json:"options"`
	Multiple bool `json:"multiSelect"`
}

// askedQuestions decodes the question block out of a request that arrived as generic JSON. The CLI
// writes it into the tool input for a call the model made itself and into the request's "details"
// block when its own classifier is the one asking, so both halves are read; a block in neither is
// not a question and fails the turn rather than parking an unanswerable card.
func (r controlRequest) askedQuestions() ([]runtime.AskUserQuestion, error) {
	block := r.Input
	if _, ok := block["questions"].([]any); !ok {
		block = r.Details
	}
	data, err := json.Marshal(block)
	if err != nil {
		return nil, fmt.Errorf("encode qoder questions: %w", err)
	}
	var input struct {
		Questions []nativeQuestion `json:"questions"`
	}
	if err := json.Unmarshal(data, &input); err != nil {
		return nil, fmt.Errorf("decode qoder questions: %w", err)
	}
	if len(input.Questions) == 0 {
		return nil, errors.New("qoder question request has no questions")
	}
	// Answers come back keyed by question text, so two questions with the same text could not be
	// told apart by the caller.
	seen := make(map[string]struct{}, len(input.Questions))
	questions := make([]runtime.AskUserQuestion, 0, len(input.Questions))
	for i, question := range input.Questions {
		if strings.TrimSpace(question.Question) == "" {
			return nil, errors.New("qoder question text is empty")
		}
		if _, dup := seen[question.Question]; dup {
			return nil, errors.New("qoder question text is duplicated")
		}
		seen[question.Question] = struct{}{}
		ask := runtime.AskUserQuestion{
			ID:       fmt.Sprintf("%s/%d", r.ToolUseID, i),
			Question: question.Question,
			Multiple: question.Multiple,
		}
		for _, option := range question.Options {
			if option.Label != "" {
				ask.Choices = append(ask.Choices, option.Label)
			}
		}
		questions = append(questions, ask)
	}
	return questions, nil
}

// liveTurn is one qodercli process parked on a request it is waiting for a person to answer.
// The mutex is what makes the park safe to hand to a different caller than the one that started
// the process: the executor answers a parked turn from the request carrying the decision, which
// is not the goroutine that ran the turn.
type liveTurn struct {
	mu      sync.Mutex
	driver  *Driver
	pending controlRequest
	request runtime.InputRequest

	cmd   *exec.Cmd
	stdin io.WriteCloser
	// lines is one reader held for the life of the process. The stream is read in stretches
	// around a park, and a reader that prefetches past the pause would take the CLI's post-answer
	// bytes with it when the stretch ends.
	lines  agentstream.LineReader
	stderr *utils.BoundedBuffer

	stream  *agentstream.ClaudeStream
	collect *agentstream.Collector
	reaped  bool
}

// Resume answers the parked request and returns the turn to a terminal outcome, or a new
// PendingTurn when the CLI asks again.
func (t *liveTurn) Resume(ctx context.Context, response runtime.InputResponse, sink runtime.EventSink) (runtime.Outcome, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.reaped {
		// The process behind this park is gone, and unlike a durable runtime there is nothing to
		// rebuild it from. Say so rather than starting a fresh turn the human never approved.
		return runtime.Outcome{}, runtime.ErrSessionAbandoned
	}
	decision, err := t.decision(response)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if err := t.answer(decision); err != nil {
		t.reap(ctx)
		return runtime.Outcome{}, err
	}
	return t.next(ctx, sink)
}

// Cancel reaps the parked process and reports the model calls it had already made, which is what
// the executor needs to bill a turn a person walked away from.
func (t *liveTurn) Cancel(ctx context.Context, calls runtime.ModelCallSink) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.reaped {
		return nil
	}
	// The denial goes out first: if the CLI is racing to continue, it should continue denied
	// rather than approved by an answer nobody sent.
	_ = t.answer(denyDecision{Behavior: denyBehavior, Message: "The session ended before a person answered."})
	t.collect.Sink = cancelSink{calls: calls}
	t.reap(ctx)
	return nil
}

// Request returns the pending input. It is stable for one park: the executor publishes it, and a
// later read of the same handle must describe the same decision or the card the human answers
// would not match the call being allowed.
func (t *liveTurn) Request() runtime.InputRequest { return t.request }

// next reads the transcript until the process ends or parks on a request it is waiting for an
// answer to. It is called with t.mu held, by whoever owns the process at the time: Run for the
// first stretch, Resume after an answer. Each of those callers brings its own sink, which is why
// the collector's sink is replaced here rather than at construction.
func (t *liveTurn) next(ctx context.Context, sink runtime.EventSink) (runtime.Outcome, error) {
	t.collect.Sink = agentstream.OwnSessionSink{EventSink: sink}
	parked, asking, err := t.consume(ctx)
	if err != nil {
		t.reap(ctx)
		if ctx.Err() != nil {
			return runtime.Outcome{}, ctx.Err()
		}
		return runtime.Outcome{}, fmt.Errorf("read qoder stream: %w: %s", err, t.stderr.String())
	}
	if asking {
		if err := t.bind(parked); err != nil {
			t.reap(ctx)
			return runtime.Outcome{}, err
		}
		// Parked: the process, the pipes and the parser stay exactly as they are, including the
		// half-finished model call the CLI is still holding.
		return runtime.Outcome{Pending: t}, nil
	}
	// The pipe reached end of stream, so the process is on its way out.
	if err := t.stream.Finish(); err != nil {
		t.reap(ctx)
		if ctx.Err() != nil {
			return runtime.Outcome{}, ctx.Err()
		}
		return runtime.Outcome{}, fmt.Errorf("read qoder stream: %w: %s", err, t.stderr.String())
	}
	outcome, settled := t.collect.Outcome()
	waitErr := t.reap(ctx)
	switch {
	case ctx.Err() != nil:
		return runtime.Outcome{}, ctx.Err()
	case !settled:
		return runtime.Outcome{}, errors.New("qoder stream ended without a result")
	case outcome.Failure != nil:
		// qodercli exits non-zero for a failed result, which the stream already reported.
		return outcome, nil
	case waitErr != nil:
		return runtime.Outcome{}, fmt.Errorf("%s exited with an error: %w: %s", t.driver.runtime.Executable, waitErr, t.stderr.String())
	default:
		return outcome, nil
	}
}

// consume reads transcript lines until the CLI parks on a request it is waiting for an answer to,
// or its stream ends. It reports the parked request and whether there is one; a nil error with no
// request means the stream finished.
func (t *liveTurn) consume(ctx context.Context) (controlRequest, bool, error) {
	for {
		line, err := t.lines()
		if errors.Is(err, io.EOF) {
			return controlRequest{}, false, nil
		}
		if err != nil {
			return controlRequest{}, false, err
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		if request, ok := decodeControl(line); ok {
			return request, true, nil
		}
		if frame, ok := decodeFrame(line); ok {
			// The CLI is waiting for an answer to something this driver has no handling for — a hook
			// callback, an elicitation. Saying nothing would park the turn on a request no card can
			// answer and no timeout explains, so it gets the failure half of the answer schema and
			// the stream keeps going.
			if err := t.answerTo(frame.RequestID, nil); err != nil {
				return controlRequest{}, false, err
			}
			continue
		}
		if err := t.stream.ReadLine(ctx, line, time.Now()); err != nil {
			return controlRequest{}, false, err
		}
	}
}

// bind records what the CLI is asking about, so a malformed question block fails the turn instead
// of parking it on a card nobody can answer.
func (t *liveTurn) bind(request controlRequest) error {
	input, err := request.inputRequest()
	if err != nil {
		return err
	}
	t.pending = request
	t.request = input
	return nil
}

// decision turns the runtime's response into the CLI's answer for the parked request.
func (t *liveTurn) decision(response runtime.InputResponse) (any, error) {
	switch r := response.(type) {
	case *runtime.ApprovalDecision:
		if r.ID != t.pending.requestID {
			return nil, fmt.Errorf("qoder decision %q does not match the parked request %q", r.ID, t.pending.requestID)
		}
		if !r.Approved {
			return denyDecision{
				Behavior: denyBehavior,
				Message:  cmp.Or(strings.TrimSpace(r.RejectionReason), "The human declined this call."),
			}, nil
		}
		return t.allow(nil)
	case *runtime.AskUserResponse:
		if r.ID != t.pending.requestID {
			return nil, fmt.Errorf("qoder answer %q does not match the parked request %q", r.ID, t.pending.requestID)
		}
		questions, err := t.pending.askedQuestions()
		if err != nil {
			return nil, err
		}
		if len(r.Answers) < len(questions) {
			return nil, fmt.Errorf("qoder answer has %d entries for %d questions", len(r.Answers), len(questions))
		}
		answers := make(map[string]string, len(questions))
		for i, question := range questions {
			answers[question.Question] = strings.Join(r.Answers[i], ", ")
		}
		return t.allow(map[string]any{"answers": answers})
	default:
		return nil, fmt.Errorf("unsupported qoder input response %T", response)
	}
}

// allow merges an answer into the parked tool input rather than replacing it: the CLI applies
// updatedInput as the arguments the tool runs with, so dropping a field would run the call with
// less than the human approved. A request that carried no input object gets an empty one, which
// is what the CLI's schema expects.
func (t *liveTurn) allow(extra map[string]any) (any, error) {
	base := t.pending.Input
	if base == nil {
		base = map[string]any{}
	}
	if len(extra) == 0 {
		return allowDecision{Behavior: allowBehavior, UpdatedInput: base}, nil
	}
	updated := maps.Clone(base)
	for key, value := range extra {
		updated[key] = value
	}
	return allowDecision{Behavior: allowBehavior, UpdatedInput: updated}, nil
}

// answer writes one control response line for the parked request. stdin stays open for the whole
// life of the process: in ask mode it carries answers only, and closing it would end the turn.
func (t *liveTurn) answer(payload any) error { return t.answerTo(t.pending.requestID, payload) }

// answerTo writes one control response line for one request id. A nil payload is the failure half
// of the answer schema: the request is closed without a decision, which is what lets the CLI settle
// a call the harness cannot speak to rather than wait on it forever.
func (t *liveTurn) answerTo(requestID string, payload any) error {
	subtype := "success"
	if payload == nil {
		subtype = "error"
	}
	frame, err := json.Marshal(controlEnvelope{
		Type:     "control_response",
		Response: controlBody{Subtype: subtype, RequestID: requestID, Response: payload},
	})
	if err != nil {
		return fmt.Errorf("encode qoder permission answer: %w", err)
	}
	if _, err := t.stdin.Write(append(frame, '\n')); err != nil {
		return fmt.Errorf("answer qoder permission request: %w", err)
	}
	return nil
}

type controlEnvelope struct {
	Type     string      `json:"type"`
	Response controlBody `json:"response"`
}

type controlBody struct {
	Subtype   string `json:"subtype"`
	RequestID string `json:"request_id"`
	Response  any    `json:"response,omitempty"`
}

// reap ends the process: interrupt the group, give it the configured grace to write what it
// wants, then kill it. The drain read is what bounds the wait — the pipe closes when the last
// writer in the group is gone, and the timer guarantees there is one.
func (t *liveTurn) reap(ctx context.Context) error {
	if t.reaped {
		return nil
	}
	t.reaped = true
	t.driver.release(t)
	if t.cmd.Process != nil {
		_ = utils.InterruptProcessGroup(t.cmd.Process)
		killer := time.AfterFunc(t.driver.runtime.InterruptGrace(), func() {
			_ = utils.KillProcessGroup(t.cmd.Process)
		})
		// Drain so the parser sees the last lines the process wrote, then flush what it still
		// holds: a turn a person walked away from made its model calls, and they have to be
		// reported even though the stream never reached its result event.
		_, _, _ = t.consume(ctx)
		_ = t.stream.Finish()
		killer.Stop()
	}
	_ = t.stdin.Close()
	return t.cmd.Wait()
}

// cancelSink serves Cancel's contract, which is usage rather than chat: a person who walked away
// from a turn still has to be billed for the model calls it made.
type cancelSink struct{ calls runtime.ModelCallSink }

func (cancelSink) SessionStarted(runtime.SessionStarted) error { return nil }
func (cancelSink) TextDelta(runtime.TextDelta) error           { return nil }
func (cancelSink) ReasoningDelta(runtime.ReasoningDelta) error { return nil }
func (cancelSink) ToolCall(runtime.ToolCall) error             { return nil }
func (cancelSink) ToolResult(runtime.ToolResult) error         { return nil }

func (s cancelSink) ModelCall(call runtime.ModelCall) { s.calls.ModelCall(call) }
