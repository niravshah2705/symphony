package a2a

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	apia2a "github.com/niravshah2705/symphony/go/api/a2a"
	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

// The park is the only part of a Harness turn that outlives the process that made it, and it is
// the only part with no test: a paused Actor is resumed by a different request, sometimes by a
// different Actor object after a restore, and the human's answer is worthless if either hop
// silently drops it. These cases pin the executor's side of that contract — who may hold the
// Actor, what a resume is allowed to decide, and what happens when the two race.

// pendingTurn is the runtime half of a pause. It records what the executor did with the handle,
// because from outside an Actor the only proof that a park was answered rather than abandoned is
// which of Resume or Cancel ran and with what decision.
type pendingTurn struct {
	request runtime.InputRequest
	// outcome and err are what the next Resume reports. A resumed turn is allowed to park
	// again, so this is a value rather than a one-shot.
	outcome runtime.Outcome
	err     error

	mu       sync.Mutex
	resumes  []runtime.InputResponse
	cancels  int
	cancelEr error
}

func (p *pendingTurn) Request() runtime.InputRequest { return p.request }

func (p *pendingTurn) Resume(_ context.Context, response runtime.InputResponse, _ runtime.EventSink) (runtime.Outcome, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.resumes = append(p.resumes, response)
	return p.outcome, p.err
}

func (p *pendingTurn) Cancel(context.Context, runtime.ModelCallSink) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cancels++
	return p.cancelEr
}

func (p *pendingTurn) counts() (resumes int, cancels int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.resumes), p.cancels
}

func (p *pendingTurn) decisions() []runtime.InputResponse {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]runtime.InputResponse(nil), p.resumes...)
}

// parkRunner parks every turn on one handle. entered and release exist so a test can hold Run
// open at the exact moment cancellation arrives; restores lets the same runner pretend to be a
// fresh Actor reading its pause back off disk.
type parkRunner struct {
	handle   *pendingTurn
	entered  chan struct{}
	release  chan struct{}
	restores func() (string, string, runtime.PendingTurn, error)

	runs int
}

func (r *parkRunner) Run(ctx context.Context, _ runtime.Turn, _ runtime.EventSink) (runtime.Outcome, error) {
	r.runs++
	if r.entered != nil {
		close(r.entered)
	}
	if r.release != nil {
		// Wait for the cancellation to reach the executor first, then for the handle to be
		// ready. Without the first half, a "race" would be a test that happened to win.
		<-ctx.Done()
		<-r.release
	}
	return runtime.Outcome{Pending: r.handle}, nil
}

func (r *parkRunner) RestorePending() (string, string, runtime.PendingTurn, error) {
	if r.restores == nil {
		return "", "", nil, nil
	}
	return r.restores()
}

func approvalRequest() *runtime.ApprovalRequest {
	return &runtime.ApprovalRequest{
		ID:     "toolu_fetch",
		CallID: "call_fetch",
		Name:   "mcp__webfetch__fetch",
		Args: map[string]any{
			"url": "https://example.com",
			// The two things a raw copy would get wrong: a credential that becomes a
			// permanent, replayable part of the task, and a file body the card must render.
			"headers": map[string]any{"Authorization": "Bearer sk-live-abcdef0123456789"},
			"content": strings.Repeat("x", 40_000),
		},
		Hint: "Claude requires approval before calling the fetch tool.",
	}
}

func executorWith(t *testing.T, runner Runner) *Executor {
	t.Helper()
	executor, err := New(runner, stubContinuation{}, tracing.RuntimeTelemetry{})
	if err != nil {
		t.Fatalf("new executor: %v", err)
	}
	return executor
}

// run drains one Execute and returns the task states it published, the status messages beside
// them, and only the errors it actually raised.
func run(t *testing.T, executor *Executor, reqCtx *a2asrv.ExecutorContext) ([]a2atype.TaskState, []*a2atype.Message, []error) {
	t.Helper()
	var states []a2atype.TaskState
	var messages []*a2atype.Message
	var errs []error
	for event, err := range executor.Execute(context.Background(), reqCtx) {
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if update, ok := event.(*a2atype.TaskStatusUpdateEvent); ok {
			states = append(states, update.Status.State)
			messages = append(messages, update.Status.Message)
		}
	}
	return states, messages, errs
}

// pauseRequest is the shape the controller hands a client that is answering a park: the stored
// task in input-required carrying the request, and the user message carrying the decision.
func pauseRequest(t *testing.T, taskID, contextID string, storedPayload any, responsePayload any) *a2asrv.ExecutorContext {
	t.Helper()
	stored := a2atype.NewMessage(a2atype.MessageRoleAgent, a2atype.NewTextPart("waiting for a human"))
	if err := apia2a.AttachHITL(stored, storedPayload); err != nil {
		t.Fatalf("attach stored request: %v", err)
	}
	answer := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart(""))
	if responsePayload != nil {
		if err := apia2a.AttachHITL(answer, responsePayload); err != nil {
			t.Fatalf("attach response: %v", err)
		}
	}
	return &a2asrv.ExecutorContext{
		TaskID:    a2atype.TaskID(taskID),
		ContextID: contextID,
		StoredTask: &a2atype.Task{
			ID:        a2atype.TaskID(taskID),
			ContextID: contextID,
			Status:    a2atype.TaskStatus{State: a2atype.TaskStateInputRequired, Message: stored},
		},
		Message: answer,
	}
}

func approvalResponse(approvals ...apia2a.ToolApproval) apia2a.ToolApprovalResponse {
	return apia2a.ToolApprovalResponse{Type: apia2a.HITLTypeToolApprovalResponse, Approvals: approvals}
}

func approvalPayload(tools ...apia2a.HITLTool) apia2a.ToolApprovalRequest {
	return apia2a.ToolApprovalRequest{Type: apia2a.HITLTypeToolApprovalRequest, Tools: tools}
}

// A turn that stops at a gated tool must publish the request, not an empty input-required. The
// card the human answers is built from this message, so a park that carries no tool is a pause
// nobody can act on — and the Actor stays held while they guess.
func TestParkPublishesTheRequestAndReservesTheTask(t *testing.T) {
	handle := &pendingTurn{request: approvalRequest()}
	executor := executorWith(t, &parkRunner{handle: handle})

	states, messages, errs := run(t, executor, request(a2atype.NewTextPart("fetch example.com")))
	for _, err := range errs {
		if err != nil {
			t.Fatalf("Execute failed: %v", err)
		}
	}
	if len(states) != 2 || states[0] != a2atype.TaskStateWorking || states[1] != a2atype.TaskStateInputRequired {
		t.Fatalf("states = %v, want working then input-required", states)
	}
	request, err := apia2a.ParseToolApprovalRequest(messages[1])
	if err != nil || request == nil {
		t.Fatalf("input-required carries no readable approval request: %v (%+v)", err, messages[1])
	}
	if len(request.Tools) != 1 || request.Tools[0].ID != "toolu_fetch" || request.Tools[0].Name != "mcp__webfetch__fetch" {
		t.Errorf("approval request names %+v, want the one gated call", request.Tools)
	}
	if request.Tools[0].Args["url"] != "https://example.com" {
		t.Errorf("approval request args = %v, want the args the model asked to run", request.Tools[0].Args)
	}
	// The pause is published, stored, and re-served forever. What the model passed is not the
	// same as what the human is allowed to read back later.
	encoded, err := json.Marshal(request.Tools[0].Args)
	if err != nil {
		t.Fatalf("encode published args: %v", err)
	}
	if strings.Contains(string(encoded), "sk-live") {
		t.Errorf("the published args carry the credential the model asked to send: %s", encoded)
	}
	if _, ok := request.Tools[0].Args["headers"]; !ok {
		t.Error("the header argument vanished, so the card hides that a credential is involved")
	}
	if len(string(encoded)) > 9<<10 {
		t.Errorf("published args are %d bytes; one tool call must not become a permanent megabyte", len(encoded))
	}
	// The reservation is what makes a second, unrelated request refuse rather than interleave.
	reserved, err := executor.ReservedTaskID()
	if err != nil || reserved != "task-1" {
		t.Errorf("ReservedTaskID = %q (%v), want task-1", reserved, err)
	}
	if _, cancels := handle.counts(); cancels != 0 {
		t.Errorf("a park cancelled its own turn %d times", cancels)
	}
}

// The answer must reach the handle that paused, and the row may then finish. Resuming a park with
// a fresh Run instead would re-ask the model and lose the tool call the human just approved.
func TestResumeHandsTheDecisionToTheParkedTurn(t *testing.T) {
	handle := &pendingTurn{request: approvalRequest()}
	executor := executorWith(t, &parkRunner{handle: handle})
	if _, _, errs := run(t, executor, request(a2atype.NewTextPart("fetch example.com"))); len(errs) != 0 {
		t.Fatalf("first turn failed: %v", errs)
	}

	states, _, errs := run(t, executor, pauseRequest(t, "task-1", "ctx-1",
		approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
		approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true}),
	))
	for _, err := range errs {
		if err != nil {
			t.Fatalf("resume failed: %v", err)
		}
	}
	if last := states[len(states)-1]; last != a2atype.TaskStateCompleted {
		t.Errorf("resume ended %q, want completed", last)
	}
	decisions := handle.decisions()
	if len(decisions) != 1 {
		t.Fatalf("the parked turn was resumed %d times, want exactly once", len(decisions))
	}
	decision, ok := decisions[0].(*runtime.ApprovalDecision)
	if !ok {
		t.Fatalf("resume received %T, want an approval decision", decisions[0])
	}
	if decision.ID != "toolu_fetch" || !decision.Approved {
		t.Errorf("decision = %+v, want toolu_fetch approved", decision)
	}
	if id, _ := executor.ReservedTaskID(); id != "" {
		t.Errorf("a finished turn still reserves task %q, so the Actor is never free again", id)
	}
}

// A refusal is not an answer, and a half-decision is worse than none: kagent validates the
// response against the pending request, so a resume that decides the wrong set of tools fails on
// the wire after the stream is open. The executor refuses first and leaves the pause intact, so
// the human can still answer.
func TestResumeMustDecideThePendingCallExactlyOnce(t *testing.T) {
	two := approvalPayload(
		apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"},
		apia2a.HITLTool{ID: "toolu_write", CallID: "call_write", Name: "mcp__webfetch__write"},
	)
	for _, tc := range []struct {
		name     string
		stored   apia2a.ToolApprovalRequest
		response apia2a.ToolApprovalResponse
		wantErr  string
	}{
		{
			name:     "two decisions in one resume",
			stored:   two,
			response: approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true}, apia2a.ToolApproval{ID: "toolu_write", Approved: false, RejectionReason: "no"}),
			wantErr:  "single tool approval decision",
		},
		{
			name:     "a tool nobody asked about",
			stored:   approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
			response: approvalResponse(apia2a.ToolApproval{ID: "toolu_other", Approved: true}),
			wantErr:  "unknown or duplicate ID",
		},
		{
			name:     "an approval with a rejection reason",
			stored:   approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
			response: approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true, RejectionReason: "contradictory"}),
			wantErr:  "cannot have a rejection reason",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handle := &pendingTurn{request: approvalRequest()}
			// Park on one tool first so the executor is holding the Actor when the bad
			// resume arrives; the stored task is what validateRequest reads.
			executor := executorWith(t, &parkRunner{handle: handle})
			if _, _, errs := run(t, executor, request(a2atype.NewTextPart("fetch example.com"))); len(errs) != 0 {
				t.Fatalf("park failed: %v", errs)
			}
			reqCtx := pauseRequest(t, "task-1", "ctx-1", tc.stored, tc.response)
			states, messages, errs := run(t, executor, reqCtx)
			if len(states) == 0 && len(errs) == 0 {
				t.Fatalf("the bad resume produced neither an event nor an error")
			}
			found := false
			for index, state := range states {
				if state != a2atype.TaskStateFailed {
					continue
				}
				found = true
				if text := text(messages[index]); !strings.Contains(text, tc.wantErr) {
					t.Errorf("failed status says %q, want it to name %q", text, tc.wantErr)
				}
			}
			for _, err := range errs {
				if err != nil && strings.Contains(err.Error(), tc.wantErr) {
					found = true
				}
			}
			if !found {
				t.Errorf("the bad resume was accepted: states=%v errors=%v", states, errs)
			}
			// The point of refusing before the stream opens: the pause survives being refused.
			if resumes, cancels := handle.counts(); resumes != 0 || cancels != 0 {
				t.Errorf("a rejected resume touched the parked turn (resumes %d, cancels %d)", resumes, cancels)
			}
			if id, _ := executor.ReservedTaskID(); id != "task-1" {
				t.Errorf("after a refused resume the park is reserved by %q, want task-1 so the human can still answer", id)
			}
		})
	}
}

// A parked Actor is a paused process, not a promise that the same process is still running: the
// pause is answered after a restore, by an executor built from the durable record alone. The
// restored handle has to be reservable, continuable, and — when its sandbox is gone — say so.
func TestANewExecutorRestoresThePauseItFindsOnDisk(t *testing.T) {
	for _, tc := range []struct {
		name       string
		taskID     string
		contextID  string
		noPending  bool // the record names a task but has no handle behind it
		noIDs      bool // a handle came back without the task it belongs to
		restoreErr error
		resumeErr  error
		wantErr    string
		wantDone   bool
	}{
		{name: "restored and answered", taskID: "task-1", contextID: "ctx-1", wantDone: true},
		// Substrate can swap an Actor's data directory between the pause and the resume. The
		// record survives; the process behind it does not, and only the runtime knows.
		{name: "restored but abandoned", taskID: "task-1", contextID: "ctx-1", resumeErr: runtime.ErrSessionAbandoned},
		{name: "a record with no turn", taskID: "task-1", contextID: "ctx-1", noPending: true, wantErr: "no pending turn"},
		{name: "a turn with no identity", noIDs: true, wantErr: "no task identity"},
		{name: "the read itself failed", restoreErr: context.DeadlineExceeded, wantErr: "restore runtime pending turn"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handle := &pendingTurn{request: approvalRequest()}
			if tc.resumeErr != nil {
				handle.outcome, handle.err = runtime.Outcome{}, tc.resumeErr
			}
			var restores int
			runner := &parkRunner{handle: handle, restores: func() (string, string, runtime.PendingTurn, error) {
				restores++
				if tc.restoreErr != nil {
					return "", "", nil, tc.restoreErr
				}
				if tc.noPending {
					return tc.taskID, tc.contextID, nil, nil
				}
				if tc.noIDs {
					return "", "", handle, nil
				}
				// A real store deletes the record when the turn settles; without that, an
				// assertion about the Actor being released would be reading a pause that
				// was already answered back off the disk.
				if resumed, cancelled := handle.counts(); resumed+cancelled > 0 {
					return "", "", nil, nil
				}
				return tc.taskID, tc.contextID, handle, nil
			}}
			executor := executorWith(t, runner)

			reserved, err := executor.ReservedTaskID()
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("ReservedTaskID error = %v, want one containing %q", err, tc.wantErr)
				}
				return
			}
			if err != nil || reserved != a2atype.TaskID(tc.taskID) {
				t.Fatalf("ReservedTaskID = %q (%v), want %q", reserved, err, tc.taskID)
			}
			// One lazy read, not one per poll: an idle Actor is asked repeatedly whether it is
			// busy, and each read touches the disk.
			restored := restores
			if _, err := executor.ReservedTaskID(); err != nil {
				t.Fatalf("second ReservedTaskID: %v", err)
			}
			if restores != restored {
				t.Errorf("an already-restored executor re-read the pause %d times", restores)
			}

			// The turn is a new conversation, not an answer: it must be refused while a
			// restored pause holds the Actor, or the two would drive one native session.
			_, _, errs := run(t, executor, request(a2atype.NewTextPart("do something else")))
			if len(errs) == 0 || !strings.Contains(errs[len(errs)-1].Error(), "already has an active task") {
				t.Errorf("a fresh turn was accepted over a restored pause: %v", errs)
			}
			if resumes := len(handle.decisions()); resumes != 0 {
				t.Errorf("the fresh turn resumed the held handle %d times", resumes)
			}

			states, messages, errs := run(t, executor, pauseRequest(t, tc.taskID, tc.contextID,
				approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
				approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true}),
			))
			for _, err := range errs {
				if err != nil {
					t.Fatalf("resume of the restored pause failed: %v", err)
				}
			}
			if resumes, _ := handle.counts(); resumes != 1 {
				t.Fatalf("the restored handle was resumed %d times, want once", resumes)
			}
			if tc.wantDone {
				if last := states[len(states)-1]; last != a2atype.TaskStateCompleted {
					t.Errorf("restored resume ended %q, want completed", last)
				}
				return
			}
			// Abandoned is a named failure the caller can act on, not a bare failed task.
			if last := states[len(states)-1]; last != a2atype.TaskStateFailed {
				t.Errorf("restored resume ended %q, want failed", last)
			}
			if text := text(messages[len(messages)-1]); !strings.Contains(text, runtime.ErrSessionAbandoned.Error()) {
				t.Errorf("the client is told %q, want the sentence that says to start a new session", text)
			}
			if id, _ := executor.ReservedTaskID(); id != "" {
				t.Errorf("an abandoned turn still reserves task %q", id)
			}
		})
	}
}

// liveRunner is the Runner surface of the live ask tier: it parks a turn inside its own process and
// implements no restorer, because there is nothing to restore from.
type liveRunner struct {
	handle *pendingTurn
	runs   int
}

func (r *liveRunner) Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error) {
	r.runs++
	return runtime.Outcome{Pending: r.handle}, nil
}

// The durable and live tiers differ exactly here: after an Actor restart mid-park, a durable runtime
// hands the same card back and a live one has lost the turn. The live resume must be refused rather
// than answered by a new turn, because re-running the model would execute arguments the human never
// saw and bill them to the approval they were deciding on.
func TestALiveOnlyRuntimeRefusesAResumeAfterItsActorDies(t *testing.T) {
	handle := &pendingTurn{request: approvalRequest()}
	runner := &liveRunner{handle: handle}
	actor := executorWith(t, runner)

	_, _, errs := run(t, actor, pauseRequest(t, "task-1", "ctx-1",
		approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
		approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true}),
	))
	if len(errs) == 0 || !strings.Contains(errs[len(errs)-1].Error(), "no parked turn") {
		t.Fatalf("a resume of a live-only park was accepted: %v", errs)
	}
	if runner.runs != 0 {
		t.Fatalf("the refused resume ran %d native turns, want none", runner.runs)
	}
	if resumes, cancels := handle.counts(); resumes != 0 || cancels != 0 {
		t.Errorf("the refusal reached a handle it cannot have (resumes %d, cancels %d)", resumes, cancels)
	}
	// A live runtime is never reserved across a restart, so no poll can be told to wait for a card
	// that will never be answered.
	if id, err := actor.ReservedTaskID(); err != nil || id != "" {
		t.Errorf("ReservedTaskID after a restart = %q (%v), want nothing restorable", id, err)
	}

	// The refusal must not wedge the Actor: state left behind would reject every later request.
	states, _, errs := run(t, actor, request(a2atype.NewTextPart("start over")))
	for _, err := range errs {
		t.Fatalf("a fresh turn after the refusal failed: %v", err)
	}
	if last := states[len(states)-1]; last != a2atype.TaskStateInputRequired {
		t.Errorf("the fresh turn ended %q, want a new park", last)
	}
	if runner.runs != 1 {
		t.Errorf("the fresh turn ran %d native turns, want one", runner.runs)
	}
}

// Only the parked task may be continued. A resume that names a different task would drive the
// held native session with someone else's answer, so it is refused and the park is left alone.
func TestResumeOfAnUnrelatedTaskIsRefused(t *testing.T) {
	handle := &pendingTurn{request: approvalRequest()}
	executor := executorWith(t, &parkRunner{handle: handle, restores: func() (string, string, runtime.PendingTurn, error) {
		return "task-1", "ctx-1", handle, nil
	}})
	if id, err := executor.ReservedTaskID(); err != nil || id != "task-1" {
		t.Fatalf("the pause was not restored: %q (%v)", id, err)
	}

	_, _, errs := run(t, executor, pauseRequest(t, "task-other", "ctx-1",
		approvalPayload(apia2a.HITLTool{ID: "toolu_fetch", CallID: "call_fetch", Name: "mcp__webfetch__fetch"}),
		approvalResponse(apia2a.ToolApproval{ID: "toolu_fetch", Approved: true}),
	))
	if len(errs) == 0 || !strings.Contains(errs[len(errs)-1].Error(), "does not match the parked task") {
		t.Errorf("a resume for another task was accepted: %v", errs)
	}
	if resumes, cancels := handle.counts(); resumes != 0 || cancels != 0 {
		t.Errorf("someone else's resume reached the held turn (resumes %d, cancels %d)", resumes, cancels)
	}
	if id, _ := executor.ReservedTaskID(); id != "task-1" {
		t.Errorf("the refusal released the park to %q", id)
	}
}

// The race that decides whether a human sees a card or a cancelled task: cancellation can arrive
// while the runtime is still producing its input request. Parking then would hand back a task in
// input-required that nobody owns, and the Actor would never be released.
func TestCancellationBeatsAParkInTheWindow(t *testing.T) {
	handle := &pendingTurn{request: approvalRequest()}
	entered, release := make(chan struct{}), make(chan struct{})
	executor := executorWith(t, &parkRunner{handle: handle, entered: entered, release: release})

	done := make(chan struct{})
	go func() {
		defer close(done)
		// Drain the stream; the working event is yielded before Run is entered.
		for range executor.Execute(context.Background(), request(a2atype.NewTextPart("fetch example.com"))) {
		}
	}()
	<-entered

	cancelCtx := context.Background()
	cancelled := make(chan a2atype.TaskState, 1)
	go func() {
		for event, err := range executor.Cancel(cancelCtx, &a2asrv.ExecutorContext{
			TaskID: "task-1", ContextID: "ctx-1",
		}) {
			if err != nil {
				cancelled <- ""
				continue
			}
			if update, ok := event.(*a2atype.TaskStatusUpdateEvent); ok {
				cancelled <- update.Status.State
			}
		}
	}()

	close(release) // the runtime finishes its input request while cancellation is in flight
	<-done
	state := <-cancelled
	if state != a2atype.TaskStateCanceled {
		t.Errorf("cancel published %q, want canceled", state)
	}
	if _, cancels := handle.counts(); cancels != 1 {
		t.Errorf("the handle the runtime produced was cancelled %d times, want once", cancels)
	}
	if id, _ := executor.ReservedTaskID(); id != "" {
		t.Errorf("a cancelled task left the Actor reserved by %q", id)
	}
}

// Ask-user is the other half of the pause vocabulary, and the one place where the answer is data
// rather than a yes: if the answers do not arrive in request order the agent gets someone else's
// reply.
func TestAskUserPauseRestoresAndAnswersInOrder(t *testing.T) {
	ask := &runtime.AskUserRequest{
		ID: "ask-1",
		Questions: []runtime.AskUserQuestion{
			{ID: "q1", Question: "Which region?", Choices: []string{"us", "eu"}},
			{ID: "q2", Question: "Which replicas?", Choices: []string{"1", "2", "3"}},
		},
		Hint: "The agent needs two answers.",
	}
	handle := &pendingTurn{request: ask}
	executor := executorWith(t, &parkRunner{handle: handle})

	states, messages, _ := run(t, executor, request(a2atype.NewTextPart("deploy it")))
	if len(states) == 0 || states[len(states)-1] != a2atype.TaskStateInputRequired {
		t.Fatalf("an ask-user turn did not park: %v", states)
	}
	parsed, err := apia2a.ParseAskUserRequest(messages[len(messages)-1])
	if err != nil || parsed == nil || len(parsed.Questions) != 2 {
		t.Fatalf("ask-user request did not survive the wire: %v (%+v)", err, parsed)
	}

	states, _, errs := run(t, executor, pauseRequest(t, "task-1", "ctx-1", parsed,
		apia2a.AskUserResponse{Type: apia2a.HITLTypeAskUserResponse, ID: "ask-1", Answers: []apia2a.AskUserAnswer{
			{Answer: []string{"eu"}}, {Answer: []string{"3"}},
		}},
	))
	for _, err := range errs {
		if err != nil {
			t.Fatalf("answering the questions failed: %v", err)
		}
	}
	if last := states[len(states)-1]; last != a2atype.TaskStateCompleted {
		t.Errorf("answered ask-user ended %q, want completed", last)
	}
	decisions := handle.decisions()
	if len(decisions) != 1 {
		t.Fatalf("the ask-user handle was resumed %d times, want once", len(decisions))
	}
	answer, ok := decisions[0].(*runtime.AskUserResponse)
	if !ok {
		t.Fatalf("resume received %T, want an ask-user response", decisions[0])
	}
	if answer.ID != "ask-1" || len(answer.Answers) != 2 || answer.Answers[0][0] != "eu" || answer.Answers[1][0] != "3" {
		t.Errorf("answers reached the runtime as %v, want [eu] then [3] in request order", answer.Answers)
	}
}

func text(message *a2atype.Message) string {
	if message == nil {
		return ""
	}
	var parts []string
	for _, part := range message.Parts {
		if part != nil {
			parts = append(parts, part.Text())
		}
	}
	return strings.Join(parts, "")
}
