package agentstream

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"time"

	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

// The OpenCode CLI's --format json writes one event per line, and the OpenCode-derived Kilo CLI
// writes the same vocabulary: the envelope is always {type, timestamp, sessionID} plus a part (or an
// error), verified against a live run of each pinned binary that executed a tool.
//
//	type step_start | text | reasoning | tool_use | step_finish | patch | permission_updated | error
//
// Neither CLI reports the model on the stream, and neither writes a terminal event, so the run ends
// where the stream does.

type opencodeEvent struct {
	Type      string        `json:"type"`
	Timestamp int64         `json:"timestamp"`
	SessionID string        `json:"sessionID"`
	Part      *opencodePart `json:"part"`
	Error     *struct {
		Name string `json:"name"`
		Data struct {
			Message     string `json:"message"`
			IsRetryable bool   `json:"isRetryable"`
		} `json:"data"`
	} `json:"error"`
}

type opencodePart struct {
	ID        string           `json:"id"`
	MessageID string           `json:"messageID"`
	Type      string           `json:"type"`
	Text      string           `json:"text"`
	CallID    string           `json:"callID"`
	Tool      string           `json:"tool"`
	State     *opencodeToolRun `json:"state"`
	Reason    string           `json:"reason"`
	Tokens    *opencodeToken   `json:"tokens"`
}

// opencodeToolRun is a ToolPart state. The writer emits a tool part only once it reaches a terminal
// status, so a call usually arrives with its result attached; a running state is still handled, as
// the CLI has emitted one between the request and its completion.
type opencodeToolRun struct {
	Status string         `json:"status"`
	Input  map[string]any `json:"input"`
	Output any            `json:"output"`
	Error  any            `json:"error"`
	Title  string         `json:"title"`
	Time   *struct {
		Start int64 `json:"start"`
		End   int64 `json:"end"`
	} `json:"time"`
}

// opencodeToken is the StepFinishPart token block, whose input count already includes the cache
// buckets: the provider usage is normalized so inputTokens is the total input and nonCachedInput
// is the part of it that was not cached.
type opencodeToken struct {
	Total     int64 `json:"total"`
	Input     int64 `json:"input"`
	Output    int64 `json:"output"`
	Reasoning int64 `json:"reasoning"`
	Cache     struct {
		Read  int64 `json:"read"`
		Write int64 `json:"write"`
	} `json:"cache"`
}

type opencodeParser struct {
	dialect string
	session string
	step    time.Time
	open    map[string]bool
	// emitted holds the ID of every text-bearing part already spoken, because a
	// part the CLI restates is the same block arriving again, not a second one.
	emitted      map[string]struct{}
	pendingError string
	progress     bool
	terminal     bool
}

// ParseOpencode reads an OpenCode or Kilo --format json transcript and emits the normalized events as
// they become known.
//
// Because the stream has no terminal event, the end of the stream settles the run: an error event
// that no later event supersedes is the failure, and a stream that produced progress without one is
// the answer. The exit status stays the driver's concern, and a process that wrote nothing at all is
// reported here rather than settled as an empty success.
func ParseOpencode(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	if in.MaxEventBytes <= 0 {
		return fmt.Errorf("max event bytes must be positive")
	}
	p := &opencodeParser{dialect: cmp.Or(in.Dialect, "opencode"), open: map[string]bool{}, emitted: map[string]struct{}{}}
	err := eachLine(r, in.MaxEventBytes, p.dialect, func(line []byte, arrived time.Time) error {
		return p.parse(line, arrived, emit)
	})
	if err != nil {
		return err
	}
	if p.terminal {
		return nil
	}
	if p.pendingError != "" {
		p.terminal = true
		return emit(Event{Kind: EventFailed, SafeMessage: p.pendingError})
	}
	if !p.progress {
		return fmt.Errorf("%s process wrote no events to its json stream", p.dialect)
	}
	p.terminal = true
	return emit(Event{Kind: EventCompleted, SessionID: p.session})
}

func (p *opencodeParser) parse(line []byte, arrived time.Time, emit func(Event) error) error {
	if p.terminal {
		return nil
	}
	event, err := decode[opencodeEvent](line, p.dialect)
	if err != nil {
		return err
	}
	if event.SessionID != "" && p.session == "" {
		p.session = event.SessionID
		if err := emit(Event{Kind: EventSessionStarted, SessionID: event.SessionID}); err != nil {
			return err
		}
	}
	if event.Type == "error" {
		if event.Error == nil {
			return fmt.Errorf("%s error event carries no error", p.dialect)
		}
		p.pendingError = cmp.Or(event.Error.Data.Message, event.Error.Name, p.dialect+" request failed")
		return nil
	}
	// Any other event is the run continuing past a transient failure, such as a retryable API error
	// followed by the step that answered it.
	p.pendingError = ""
	switch event.Type {
	case "step_start":
		p.progress = true
		p.step = arrived
	case "text":
		if event.Part == nil || event.Part.Text == "" {
			return nil
		}
		p.progress = true
		if event.Part.ID != "" {
			if _, seen := p.emitted[event.Part.ID]; seen {
				return nil
			}
			p.emitted[event.Part.ID] = struct{}{}
		}
		return emit(Event{Kind: EventTextDelta, Text: event.Part.Text})
	case "reasoning":
		// A thinking block is the model's scratchpad. It reaches the caller marked as
		// reasoning, so the answer the human reads is still only the text parts.
		if event.Part == nil || event.Part.Text == "" {
			return nil
		}
		p.progress = true
		if event.Part.ID != "" {
			if _, seen := p.emitted[event.Part.ID]; seen {
				return nil
			}
			p.emitted[event.Part.ID] = struct{}{}
		}
		return emit(Event{Kind: EventReasoning, Text: event.Part.Text})
	case "tool_use":
		return p.tool(event.Part, emit)
	case "step_finish":
		return p.stepFinish(event.Part, arrived, emit)
	}
	return nil
}

// tool reports one tool part. A part that arrives already completed becomes the call and its result,
// so the span pair the executor writes matches the call the model made.
func (p *opencodeParser) tool(part *opencodePart, emit func(Event) error) error {
	if part == nil || part.Type != "tool" {
		return nil
	}
	p.progress = true
	if part.CallID == "" || part.Tool == "" {
		return fmt.Errorf("%s tool_use part has no call id or tool name", p.dialect)
	}
	status := cmp.Or(part.State.Status, "pending")
	if status == "pending" || status == "running" {
		if p.open[part.CallID] {
			return nil
		}
		p.open[part.CallID] = true
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "started",
			ToolID: part.CallID, ToolName: part.Tool, Metadata: part.State.Input,
		})
	}
	if !p.open[part.CallID] {
		p.open[part.CallID] = true
		if err := emit(Event{
			Kind: EventToolActivity, ToolPhase: "started",
			ToolID: part.CallID, ToolName: part.Tool, Metadata: part.State.Input,
		}); err != nil {
			return err
		}
	}
	delete(p.open, part.CallID)
	result := any(part.State.Output)
	if status != "completed" {
		result = part.State.Error
	}
	return emit(Event{
		Kind: EventToolActivity, ToolPhase: "completed",
		ToolID: part.CallID, ToolName: part.Tool, ToolResult: result,
		ToolError: status != "completed",
	})
}

// stepFinish reports the model call the step was. Its usage is the provider's own, and its timing is
// the arrival of the step's two events, since only Kilo's part carries a time block.
func (p *opencodeParser) stepFinish(part *opencodePart, arrived time.Time, emit func(Event) error) error {
	if part == nil || part.Tokens == nil {
		p.step = time.Time{}
		return nil
	}
	p.progress = true
	start, end := cmp.Or(p.step, arrived), arrived
	p.step = time.Time{}
	tokens := part.Tokens
	call := runtime.ModelCall{
		Start:                 start,
		End:                   end,
		StopReason:            opencodeFinish(part.Reason),
		InputTokens:           tokens.Input,
		OutputTokens:          tokens.Output,
		CacheReadTokens:       tokens.Cache.Read,
		CacheWriteTokens:      tokens.Cache.Write,
		ReasoningOutputTokens: tokens.Reasoning,
	}
	return emit(Event{Kind: EventModelCall, ModelCall: &call})
}

// opencodeFinish maps the StepFinishPart reason onto the GenAI finish reasons. The reasons are the
// AI SDK's: stop, length, tool-calls, content-filter, unknown.
func opencodeFinish(reason string) string {
	switch reason {
	case "stop":
		return tracing.FinishReasonStop
	case "tool-calls":
		return tracing.FinishReasonToolCall
	case "length":
		return tracing.FinishReasonLength
	case "content-filter":
		return tracing.FinishReasonContentFilter
	case "unknown", "":
		return ""
	}
	return reason
}
