package a2a

import (
	"context"
	"strings"
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	apia2a "github.com/niravshah2705/symphony/go/api/a2a"
	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

func thoughtPart(text string) *a2atype.Part {
	part := a2atype.NewTextPart(text)
	part.SetMeta(apia2a.ThoughtMetadataKey, true)
	return part
}

func request(parts ...*a2atype.Part) *a2asrv.ExecutorContext {
	return &a2asrv.ExecutorContext{
		TaskID: "task-1", ContextID: "ctx-1",
		Message: a2atype.NewMessage(a2atype.MessageRoleUser, parts...),
	}
}

// validate reaches the same gate Execute does, through a runner that can open files —
// these cases are about the prompt, not about where the bytes go.
func validate(reqCtx *a2asrv.ExecutorContext) (runtime.Turn, error) {
	return (&Executor{runner: fileRunner{}}).validateRequest(reqCtx)
}

// A client may split one message across several text parts: an injected context block
// ahead of the user's question. Refusing that shape cost the user a billed turn that
// issued no compute, so the parts are joined into the one prompt.
func TestValidateRequestJoinsTextParts(t *testing.T) {
	turn, err := validate(request(
		a2atype.NewTextPart("<fleet-memory>\nRecalled: 1 note\n</fleet-memory>"),
		a2atype.NewTextPart("why is the build red?"),
	))
	if err != nil {
		t.Fatalf("two text parts rejected: %v", err)
	}
	if want := "<fleet-memory>\nRecalled: 1 note\n</fleet-memory>\nwhy is the build red?"; turn.Prompt != want {
		t.Errorf("prompt = %q, want %q", turn.Prompt, want)
	}
}

func TestValidateRequest(t *testing.T) {
	file := a2atype.NewFileURLPart("https://example.invalid/diff.patch", "text/plain")
	for _, tc := range []struct {
		name      string
		reqCtx    *a2asrv.ExecutorContext
		want      string
		wantFiles int
		wantErr   string
	}{
		{name: "one part", reqCtx: request(a2atype.NewTextPart("hello")), want: "hello"},
		{name: "three parts", reqCtx: request(a2atype.NewTextPart("a"), a2atype.NewTextPart("b"), a2atype.NewTextPart("c")), want: "a\nb\nc"},
		// An empty text part carries nothing, and a nil element is what a JSON null inside the
		// parts array decodes to — Part.Text() panics on it, so it is skipped rather than run.
		{name: "empty and nil elements", reqCtx: request(nil, a2atype.NewTextPart(""), a2atype.NewTextPart("real")), want: "real"},
		{name: "thought is not a question", reqCtx: request(thoughtPart("earlier reasoning"), a2atype.NewTextPart("continue")), want: "continue"},
		{name: "thought only", reqCtx: request(thoughtPart("reasoning")), wantErr: "text part or an attached file"},
		{name: "no parts", reqCtx: request(), wantErr: "text part or an attached file"},
		{name: "all blank", reqCtx: request(nil, a2atype.NewTextPart("")), wantErr: "text part or an attached file"},
		{name: "text and file", reqCtx: request(a2atype.NewTextPart("review"), file), want: "review", wantFiles: 1},
		{name: "file only", reqCtx: request(file), want: "The user sent the attached file(s) with no message. Open them and answer about their contents.", wantFiles: 1},
		{name: "raw part", reqCtx: request(a2atype.NewRawPart([]byte("bytes"))), want: "The user sent the attached file(s) with no message. Open them and answer about their contents.", wantFiles: 1},
		// Structured data is neither a word nor a file, so it reaches no driver. It is dropped
		// rather than turned into an attachment nobody asked for; alone, it leaves nothing.
		{name: "data part", reqCtx: request(a2atype.NewDataPart(map[string]any{"k": "v"})), wantErr: "text part or an attached file"},
		{
			name: "agent role",
			reqCtx: &a2asrv.ExecutorContext{
				TaskID: "task-1", ContextID: "ctx-1",
				Message: a2atype.NewMessage(a2atype.MessageRoleAgent, a2atype.NewTextPart("hi")),
			},
			wantErr: "accepts only user messages",
		},
		{
			name:    "no task handle",
			reqCtx:  &a2asrv.ExecutorContext{ContextID: "ctx-1", Message: a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("hi"))},
			wantErr: "task ID and context ID are required",
		},
		{name: "no message", reqCtx: &a2asrv.ExecutorContext{TaskID: "task-1", ContextID: "ctx-1"}, wantErr: "message is required"},
		{name: "no request at all", reqCtx: nil, wantErr: "message is required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			turn, err := validate(tc.reqCtx)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want one containing %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if turn.Prompt != tc.want {
				t.Errorf("prompt = %q, want %q", turn.Prompt, tc.want)
			}
			if len(turn.Attachments) != tc.wantFiles {
				t.Errorf("attachments = %d, want %d", len(turn.Attachments), tc.wantFiles)
			}
		})
	}
}

// recordingRunner counts calls so a test can prove a rejected request never started a turn.
type recordingRunner struct{ calls int }

func (r *recordingRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	r.calls++
	return runtime.Outcome{}, nil
}

type stubContinuation struct{}

func (stubContinuation) Load() (string, bool, error) { return "", false, nil }
func (stubContinuation) Bind(string) error           { return nil }

// The second half of the bug: a validation rejection used to yield only an error, so the
// caller saw SUBMITTED then a bare TASK_STATE_FAILED with nothing to show a human — and
// then paid for it.
func TestExecuteRejectsWithAPublishableReason(t *testing.T) {
	runner := &recordingRunner{}
	executor, err := New(runner, stubContinuation{}, tracing.RuntimeTelemetry{})
	if err != nil {
		t.Fatalf("new executor: %v", err)
	}
	reqCtx := request()
	var events []a2atype.Event
	var errs []error
	for event, err := range executor.Execute(context.Background(), reqCtx) {
		events = append(events, event)
		errs = append(errs, err)
	}
	if runner.calls != 0 {
		t.Errorf("the runner ran %d times for a request it should never have received", runner.calls)
	}
	// One yield, carrying the event: like the runErr path, the FAILED status update IS the
	// response. Also yielding the error would make the transport answer a readable
	// rejection with a transport failure.
	if len(events) != 1 || len(errs) != 1 || errs[0] != nil {
		t.Fatalf("published %d events and errors %v, want one event and no error", len(events), errs)
	}
	update, ok := events[0].(*a2atype.TaskStatusUpdateEvent)
	if !ok {
		t.Fatalf("event is %T, want a status update", events[0])
	}
	if update.Status.State != a2atype.TaskStateFailed {
		t.Errorf("state = %q, want %q", update.Status.State, a2atype.TaskStateFailed)
	}
	if update.TaskID != "task-1" || update.ContextID != "ctx-1" {
		t.Errorf("event names task %q in %q, want task-1 in ctx-1", update.TaskID, update.ContextID)
	}
	if update.Status.Message == nil {
		t.Fatal("the failed status carries no message, so the client has nothing to show")
	}
	if update.Status.Message.Role != a2atype.MessageRoleAgent {
		t.Errorf("message role = %q, want an agent message", update.Status.Message.Role)
	}
	if len(update.Status.Message.Parts) != 1 || update.Status.Message.Parts[0] == nil {
		t.Fatalf("status message parts = %v, want one text part", update.Status.Message.Parts)
	}
	if text := update.Status.Message.Parts[0].Text(); !strings.Contains(text, "text part or an attached file") {
		t.Errorf("status message = %q, want the rejection reason", text)
	}
}

// A request that carries no task identity cannot hold a status message, so it must fail
// closed as an error rather than panic building an event for a task that does not exist.
func TestExecuteRejectsWithoutATaskHandleStaysAnError(t *testing.T) {
	runner := &recordingRunner{}
	executor, err := New(runner, stubContinuation{}, tracing.RuntimeTelemetry{})
	if err != nil {
		t.Fatalf("new executor: %v", err)
	}
	published := 0
	for range executor.Execute(context.Background(), &a2asrv.ExecutorContext{Message: nil}) {
		published++
	}
	if published != 1 {
		t.Errorf("published %d times, want the single error yield", published)
	}
	if runner.calls != 0 {
		t.Errorf("the runner ran %d times for a request with no message", runner.calls)
	}
}

// thinkingRunner reports the shape a reasoning CLI produces: two thinking
// fragments, the answer, more thinking after a tool-like interruption, and the
// rest of the answer.
type thinkingRunner struct{}

func (thinkingRunner) Run(_ context.Context, _ runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	if err := sink.ReasoningDelta(runtime.ReasoningDelta{Text: "first thought. "}); err != nil {
		return runtime.Outcome{}, err
	}
	if err := sink.ReasoningDelta(runtime.ReasoningDelta{Text: "then a second."}); err != nil {
		return runtime.Outcome{}, err
	}
	if err := sink.TextDelta(runtime.TextDelta{Text: "the answer"}); err != nil {
		return runtime.Outcome{}, err
	}
	if err := sink.ReasoningDelta(runtime.ReasoningDelta{Text: "a later thought"}); err != nil {
		return runtime.Outcome{}, err
	}
	if err := sink.TextDelta(runtime.TextDelta{Text: " and its tail"}); err != nil {
		return runtime.Outcome{}, err
	}
	return runtime.Outcome{}, nil
}

// A thinking block is the model's scratchpad, and the only thing that tells a
// reader it is not the answer is the marker on its part. An unmarked thought
// would be shown as what the agent said, and a thought that ends up in the
// answer run would split one reply across two containers, so both the marker and
// the run boundary are the contract this asserts.
func TestReasoningDeltaPublishesMarkedThoughtsAndKeepsTheAnswerApart(t *testing.T) {
	executor, err := New(thinkingRunner{}, stubContinuation{}, tracing.RuntimeTelemetry{})
	if err != nil {
		t.Fatalf("new executor: %v", err)
	}
	var updates []*a2atype.TaskArtifactUpdateEvent
	for event, err := range executor.Execute(context.Background(), request(a2atype.NewTextPart("say something"))) {
		if err != nil {
			t.Fatalf("Execute: %v", err)
		}
		if update, ok := event.(*a2atype.TaskArtifactUpdateEvent); ok {
			updates = append(updates, update)
		}
	}
	if len(updates) != 5 {
		t.Fatalf("published %d artifact events, want one per delta", len(updates))
	}

	// The two thinking fragments are one run: same container, the second appended.
	thought := updates[0].Artifact
	if thought.ID != updates[1].Artifact.ID || !updates[1].Append || updates[0].Append {
		t.Fatalf("thought run is not one appended container: %q then %q (append %v, %v)",
			thought.ID, updates[1].Artifact.ID, updates[0].Append, updates[1].Append)
	}
	for index, want := range []string{"first thought. ", "then a second."} {
		part := updates[index].Artifact.Parts[0]
		if !apia2a.IsThought(part) {
			t.Errorf("thought %d carries no thought marker, so a reader shows it as the answer", index)
		}
		if part.Text() != want {
			t.Errorf("thought %d = %q, want %q", index, part.Text(), want)
		}
	}

	// The answer is a container of its own, unmarked, and it does not open with the
	// thinking that preceded it.
	answer := updates[2].Artifact
	if answer.ID == thought.ID {
		t.Error("the answer was appended to the thought container")
	}
	if apia2a.IsThought(answer.Parts[0]) {
		t.Error("the answer part carries the thought marker")
	}
	if answer.Parts[0].Text() != "the answer" {
		t.Errorf("answer = %q", answer.Parts[0].Text())
	}

	// Thinking after the answer opens a second thought run, and the text that
	// follows it opens a second answer run rather than landing in either earlier one.
	if updates[3].Artifact.ID == thought.ID || !apia2a.IsThought(updates[3].Artifact.Parts[0]) {
		t.Errorf("later thought = %+v, want a new marked container", updates[3].Artifact.ID)
	}
	tail := updates[4].Artifact
	if tail.ID == answer.ID || apia2a.IsThought(tail.Parts[0]) {
		t.Errorf("answer tail reuses a closed container: %q", tail.ID)
	}
	if tail.Parts[0].Text() != " and its tail" {
		t.Errorf("answer tail = %q", tail.Parts[0].Text())
	}
}
