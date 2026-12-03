package agentstream

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

// pi's --mode json writes one session event per line (modes/print-mode.js), which is pi's own
// AgentSessionEvent vocabulary: a session header, message_update deltas, tool_execution_* calls,
// and agent_end to settle the run. Confirmed against the shipped pi 1.5.2 dist.

type piEvent struct {
	Type string `json:"type"`
	// type session: the session header line, the first line json mode writes.
	ID string `json:"id"`
	// type message_update: the assistant delta, with the message's partial stripped off.
	Assistant *piDelta `json:"assistantMessageEvent"`
	// type message_end, turn_end: the committed message.
	Message *piMessage `json:"message"`
	// type tool_execution_start, _update, _end
	ToolCallID   string `json:"toolCallId"`
	ToolName     string `json:"toolName"`
	Args         any    `json:"args"`
	Result       any    `json:"result"`
	IsError      bool   `json:"isError"`
	ParentToolID string `json:"parentToolCallId"`
	// type agent_end
	WillRetry bool `json:"willRetry"`
	// type agent_settled
	Aborted bool `json:"aborted"`
	// type auto_retry_start
	Attempt int `json:"attempt"`
}

type piDelta struct {
	Type  string `json:"type"`
	Delta string `json:"delta"`
	ID    string `json:"id"`
	// ToolName is added to a toolcall_start delta by modes/json-event.js.
	ToolName string `json:"toolName"`
}

type piMessage struct {
	Role       string   `json:"role"`
	Model      string   `json:"model"`
	Provider   string   `json:"provider"`
	Usage      *piUsage `json:"usage"`
	StopReason string   `json:"stopReason"`
	// ErrorMessage is set when StopReason is "error" or "aborted".
	ErrorMessage string `json:"errorMessage"`
	// Timestamp is the Unix milliseconds the request started, and DurationMs how long it took.
	Timestamp  int64 `json:"timestamp"`
	DurationMs int64 `json:"durationMs"`
}

// piUsage is pi-ai's Usage: cache tokens are counted apart from input, so the input a provider
// bills for is the sum of the three.
type piUsage struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
	Reasoning  int64 `json:"reasoning"`
}

// ParsePi reads a pi --mode json transcript and emits the normalized events as they become known.
//
// pi exits 0 even when the provider rejected the request, so the stream is the only account of the
// run: agent_end closes it, and the committed assistant message carries the stop reason that says
// whether the turn answered or failed.
func ParsePi(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	if in.MaxEventBytes <= 0 {
		return fmt.Errorf("max event bytes must be positive")
	}
	p := &piParser{dialect: cmp.Or(in.Dialect, "pi")}
	err := eachLine(r, in.MaxEventBytes, p.dialect, func(line []byte, _ time.Time) error { return p.parse(line, emit) })
	if err != nil {
		return err
	}
	if !p.settled {
		return fmt.Errorf("%s process exited without a terminal agent_end event", p.dialect)
	}
	return nil
}

type piParser struct {
	dialect  string
	session  string
	settled  bool
	last     *piMessage
	open     map[string]bool
	retried  int
	terminal bool
}

func (p *piParser) parse(line []byte, emit func(Event) error) error {
	if p.settled {
		// Events after agent_end belong to the next prompt of a interactive session, not this turn.
		return nil
	}
	event, err := decode[piEvent](line, p.dialect)
	if err != nil {
		return err
	}
	switch event.Type {
	case "session":
		p.session = event.ID
		return emit(Event{Kind: EventSessionStarted, SessionID: event.ID})
	case "message_update":
		if event.Assistant == nil {
			return nil
		}
		if event.Assistant.Type == "text_delta" {
			return emit(Event{Kind: EventTextDelta, Text: event.Assistant.Delta})
		}
		return nil
	case "message_end":
		return p.messageEnd(event.Message, emit)
	case "tool_execution_start":
		if event.ToolCallID == "" || event.ToolName == "" {
			return fmt.Errorf("%s tool call has no id or name", p.dialect)
		}
		if p.open == nil {
			p.open = map[string]bool{}
		}
		p.open[event.ToolCallID] = true
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "started", ToolID: event.ToolCallID,
			ToolName: event.ToolName, Metadata: asArguments(event.Args), ParentToolID: event.ParentToolID,
		})
	case "tool_execution_end":
		delete(p.open, event.ToolCallID)
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "completed", ToolID: event.ToolCallID,
			ToolName: event.ToolName, ToolResult: event.Result, ToolError: event.IsError,
		})
	case "auto_retry_start":
		p.retried = max(p.retried, event.Attempt)
		return nil
	case "agent_end":
		if event.WillRetry {
			return nil
		}
		return p.settle(emit)
	case "agent_settled":
		// The last event of a run. pi normally settles on agent_end, but an aborted
		// disposal can reach here without one.
		return p.settle(emit)
	}
	return nil
}

// messageEnd reports one committed assistant message as the model call it was. pi emits a
// message_end for the tool result too, whose tokens belong to the assistant call before it.
func (p *piParser) messageEnd(message *piMessage, emit func(Event) error) error {
	if message == nil || message.Role != "assistant" {
		return nil
	}
	p.last = message
	start := time.UnixMilli(message.Timestamp)
	call := runtime.ModelCall{
		Provider: message.Provider, RequestModel: message.Model, ResponseModel: message.Model,
		StopReason: piFinishReason(message.StopReason), Retries: p.retried,
		Start: start, End: start.Add(time.Duration(message.DurationMs) * time.Millisecond),
	}
	if message.Usage != nil {
		usage := message.Usage
		call.InputTokens = usage.Input + usage.CacheRead + usage.CacheWrite
		call.OutputTokens, call.CacheReadTokens, call.CacheWriteTokens = usage.Output, usage.CacheRead, usage.CacheWrite
		call.ReasoningOutputTokens = usage.Reasoning
	}
	p.retried = 0
	if err := emit(Event{Kind: EventModelCall, ModelCall: &call}); err != nil {
		return err
	}
	return nil
}

func (p *piParser) settle(emit func(Event) error) error {
	p.settled = true
	if p.last != nil && (p.last.StopReason == "error" || p.last.StopReason == "aborted") {
		message := cmp.Or(p.last.ErrorMessage, "pi request "+p.last.StopReason)
		return emit(Event{Kind: EventFailed, SafeMessage: message})
	}
	return emit(Event{Kind: EventCompleted, SessionID: p.session})
}

func piFinishReason(reason string) string {
	switch reason {
	case "stop":
		return tracing.FinishReasonStop
	case "toolUse":
		return tracing.FinishReasonToolCall
	case "length":
		return tracing.FinishReasonLength
	case "error", "aborted":
		return tracing.FinishReasonError
	default:
		return ""
	}
}

// decode unmarshals one stream line, naming the dialect that produced it.
func decode[T any](line []byte, dialect string) (T, error) {
	var value T
	if err := json.Unmarshal(line, &value); err != nil {
		return value, fmt.Errorf("decode %s event: %w", dialect, err)
	}
	return value, nil
}

// asArguments keeps a tool's captured input, which a CLI reports as an object but may report as
// text for a call whose arguments never parsed.
func asArguments(value any) map[string]any {
	if args, ok := value.(map[string]any); ok {
		return args
	}
	if text, ok := value.(string); ok && text != "" {
		return map[string]any{"input": text}
	}
	return nil
}
