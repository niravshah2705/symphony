package agentstream

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// The DeepSeek CLI's --json projection (lib/types/json-stream.js of the pinned dsh 0.2.2-rc.4)
// writes one event per line from the Agent's durable session log: type session|status|thinking|
// text|tool_call|tool_result|final|error. Every event is a commit point, so no line carries content
// the durable log does not, and every string and byte length is bounded by the CLI itself.

type deepseekEvent struct {
	Type string `json:"type"`
	// type session, final: the exact Agent identity the run was projected from.
	SessionID string `json:"sessionId"`
	// type status
	Phase string `json:"phase"`
	// type thinking, text
	Text string `json:"text"`
	// type tool_call
	CallID string `json:"callId"`
	Tool   string `json:"tool"`
	Input  any    `json:"input"`
	// type tool_result
	Status string          `json:"status"`
	Result any             `json:"result"`
	Error  json.RawMessage `json:"error"`
	// type status (phase step_end)
	Usage *deepseekUsage `json:"usage"`
	// type final
	Reason json.RawMessage `json:"reason"`
	// type error, and the message of an error result
	Message string `json:"message"`
}

// deepseekUsage is one step's token totals, summed by the projector across the attempts that step
// retried. An attempt that reported no sample makes the total unknowable, so the step omits usage
// rather than publish a partial sum.
type deepseekUsage struct {
	InputTokens      int64 `json:"inputTokens"`
	OutputTokens     int64 `json:"outputTokens"`
	TotalTokens      int64 `json:"totalTokens"`
	CacheReadTokens  int64 `json:"cacheReadTokens"`
	CacheWriteTokens int64 `json:"cacheWriteTokens"`
	ReasoningTokens  int64 `json:"reasoningTokens"`
}

// deepseekReason is final.reason: the durable turn reason forwarded verbatim, so it is either an
// object naming a kind and an error, or a bare kind string. Its error is the durable error value,
// which the projector copies without a shape of its own.
type deepseekReason struct {
	Kind  string          `json:"kind"`
	Error json.RawMessage `json:"error"`
}

type deepseekParser struct {
	dialect  string
	terminal bool
	step     time.Time
	failure  string
}

// ParseDeepseek reads a dsh --json transcript and emits the normalized events as they become known.
//
// No event names the model, so the model call a step_end reports carries none and the executor
// labels it with the runtime's configured model.
func ParseDeepseek(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	if in.MaxEventBytes <= 0 {
		return fmt.Errorf("max event bytes must be positive")
	}
	p := &deepseekParser{dialect: cmp.Or(in.Dialect, "deepseek")}
	err := eachLine(r, in.MaxEventBytes, p.dialect, func(line []byte, arrived time.Time) error {
		return p.parse(line, arrived, emit)
	})
	if err != nil {
		return err
	}
	if p.terminal {
		return nil
	}
	// A process that died before its final event usually says why on an error line first, which is
	// then the only account of the run.
	if p.failure != "" {
		p.terminal = true
		return emit(Event{Kind: EventFailed, SafeMessage: p.failure})
	}
	return fmt.Errorf("%s process exited without a terminal final event", p.dialect)
}

func (p *deepseekParser) parse(line []byte, arrived time.Time, emit func(Event) error) error {
	if p.terminal {
		// The CLI keeps the session open after final for a --session-id run; those events are not
		// part of this answer.
		return nil
	}
	event, err := decode[deepseekEvent](line, p.dialect)
	if err != nil {
		return err
	}
	switch event.Type {
	case "session":
		return emit(Event{Kind: EventSessionStarted, SessionID: event.SessionID})
	case "status":
		return p.status(event, arrived, emit)
	case "thinking":
		// A thinking block is a commit point in the durable session log, so it is
		// reported once and reaches the caller as reasoning rather than as answer
		// text — the two are separate events precisely so they cannot be confused.
		if event.Text == "" {
			return nil
		}
		return emit(Event{Kind: EventReasoning, Text: event.Text})
	case "text":
		if event.Text == "" {
			return nil
		}
		return emit(Event{Kind: EventTextDelta, Text: event.Text})
	case "tool_call":
		if event.CallID == "" || event.Tool == "" {
			return fmt.Errorf("%s tool_call has no id or name", p.dialect)
		}
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "started",
			ToolID: event.CallID, ToolName: event.Tool, Metadata: asArguments(event.Input),
		})
	case "tool_result":
		result := event.Result
		if text := deepseekErrorText(event.Error); text != "" {
			result = text
		}
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "completed",
			ToolID: event.CallID, ToolName: event.Tool, ToolResult: result,
			ToolError: event.Status == "error",
		})
	case "error":
		// Held rather than settled: a final event after it is the CLI's own verdict on the run.
		p.failure = event.Message
		return nil
	case "final":
		p.terminal = true
		reason := p.reason(event.Reason)
		if reason.Kind == "" || reason.Kind == "completed" {
			return emit(Event{Kind: EventCompleted, SessionID: event.SessionID})
		}
		message := cmp.Or(deepseekErrorText(reason.Error), p.failure, fmt.Sprintf("%s run ended: %s", p.dialect, reason.Kind))
		return emit(Event{Kind: EventFailed, SafeMessage: message})
	}
	return nil
}

// status tracks the step whose model call is open and reports the usage that closed it.
func (p *deepseekParser) status(event deepseekEvent, arrived time.Time, emit func(Event) error) error {
	switch event.Phase {
	case "step_start":
		p.step = arrived
	case "step_end":
		start, end := cmp.Or(p.step, arrived), arrived
		p.step = time.Time{}
		if event.Usage == nil {
			return nil
		}
		call := runtime.ModelCall{Start: start, End: end}
		deepseekApplyUsage(event.Usage, &call)
		return emit(Event{Kind: EventModelCall, ModelCall: &call})
	}
	return nil
}

// reason reads final.reason.
func (p *deepseekParser) reason(raw json.RawMessage) deepseekReason {
	if len(raw) == 0 || string(raw) == "null" {
		return deepseekReason{}
	}
	if bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		var value deepseekReason
		if err := json.Unmarshal(raw, &value); err == nil {
			return value
		}
		return deepseekReason{}
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return deepseekReason{Kind: text}
	}
	return deepseekReason{}
}

// deepseekApplyUsage copies the step's usage onto the call.
//
// The CLI forwards the provider's own usage object and only sums it across retries, so whether the
// cache buckets sit inside inputTokens is the provider's choice and this transcript never states
// it. The counts are copied as reported rather than rebalanced on a guess.
func deepseekApplyUsage(usage *deepseekUsage, call *runtime.ModelCall) {
	call.InputTokens = usage.InputTokens
	call.OutputTokens = usage.OutputTokens
	call.CacheReadTokens = usage.CacheReadTokens
	call.CacheWriteTokens = usage.CacheWriteTokens
	call.ReasoningOutputTokens = usage.ReasoningTokens
}

// deepseekErrorText reads a durable tool error, which the projector forwards without a shape of its
// own: a string is the message, and an object's message or error field is.
func deepseekErrorText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return text
	}
	var fields struct {
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	if err := json.Unmarshal(raw, &fields); err == nil {
		return cmp.Or(fields.Message, fields.Error)
	}
	return string(raw)
}
