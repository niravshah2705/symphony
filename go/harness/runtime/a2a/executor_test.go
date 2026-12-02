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

// A client may split one message across several text parts: fleet-local's BFF puts a
// recalled memory index ahead of the user's question. Refusing that shape cost the user a
// billed turn that issued no compute, so the parts are joined into the one prompt.
func TestValidateRequestJoinsTextParts(t *testing.T) {
	turn, err := validateRequest(request(
		a2atype.NewTextPart("<fleet-memory>\nRecalled: 1 note\n</fleet-memory>"),
		a2atype.NewTextPart("why is the build red?"),
	))
	if err != nil {
		t.Fatalf("two text parts rejected: %v", err)
	}
	if want := "<fleet-memory>\nRecalled: 1 note\n</fleet-memory>\n\nwhy is the build red?"; turn.Prompt != want {
		t.Errorf("prompt = %q, want %q", turn.Prompt, want)
	}
}

func TestValidateRequest(t *testing.T) {
	file := a2atype.NewFileURLPart("https://example.invalid/diff.patch", "text/plain")
	for _, tc := range []struct {
		name    string
		reqCtx  *a2asrv.ExecutorContext
		want    string
		wantErr string
	}{
		{name: "one part", reqCtx: request(a2atype.NewTextPart("hello")), want: "hello"},
		{name: "three parts", reqCtx: request(a2atype.NewTextPart("a"), a2atype.NewTextPart("b"), a2atype.NewTextPart("c")), want: "a\n\nb\n\nc"},
		// An empty text part carries nothing, and a nil element is what a JSON null inside the
		// parts array decodes to — Part.Text() panics on it, so it is skipped rather than run.
		{name: "empty and nil elements", reqCtx: request(nil, a2atype.NewTextPart(""), a2atype.NewTextPart("real")), want: "real"},
		{name: "thought is not a question", reqCtx: request(thoughtPart("earlier reasoning"), a2atype.NewTextPart("continue")), want: "continue"},
		{name: "thought only", reqCtx: request(thoughtPart("reasoning")), wantErr: "at least one non-empty text part"},
		{name: "no parts", reqCtx: request(), wantErr: "at least one non-empty text part"},
		{name: "all blank", reqCtx: request(nil, a2atype.NewTextPart("")), wantErr: "at least one non-empty text part"},
		// A file cannot be represented in runtime.Turn at all. Saying so by name is the
		// honest answer; accepting it would have the agent answer a question whose
		// attachment silently vanished.
		{name: "text and file", reqCtx: request(a2atype.NewTextPart("review"), file), wantErr: "accepts text parts, not a2a.URL"},
		{name: "file only", reqCtx: request(file), wantErr: "accepts text parts, not a2a.URL"},
		{name: "raw part", reqCtx: request(a2atype.NewRawPart([]byte("bytes"))), wantErr: "accepts text parts, not a2a.Raw"},
		{name: "data part", reqCtx: request(a2atype.NewDataPart(map[string]any{"k": "v"})), wantErr: "accepts text parts, not a2a.Data"},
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
			turn, err := validateRequest(tc.reqCtx)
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
	if text := update.Status.Message.Parts[0].Text(); !strings.Contains(text, "at least one non-empty text part") {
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
