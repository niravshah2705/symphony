package agentstream

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// The Goose CLI's stream-json vocabulary (confirmed against a live goose 1.60.1 run against a mock
// provider) is its own message log: type message carries a whole Message whose content is a block
// list, type complete carries the run's token totals, and type error carries the failure. A tool
// request and its response are blocks of a message, and a later user-role message carries the
// response of the previous turn's request.
//
// Goose names the model on each message's metadata.inference but reports usage only once, as the
// run's totals, so those tokens become a usage-only model call rather than a chat span per request.

type gooseEvent struct {
	Type    string        `json:"type"`
	Message *gooseMessage `json:"message"`
	// type complete
	TotalTokens           int64    `json:"total_tokens"`
	InputTokens           int64    `json:"input_tokens"`
	OutputTokens          int64    `json:"output_tokens"`
	CacheReadInputTokens  int64    `json:"cache_read_input_tokens"`
	CacheWriteInputTokens int64    `json:"cache_write_input_tokens"`
	CostUSD               *float64 `json:"cost_usd"`
	// type error
	Error string `json:"error"`
}

type gooseMessage struct {
	ID       string       `json:"id"`
	Role     string       `json:"role"`
	Created  string       `json:"created"`
	Content  []gooseBlock `json:"content"`
	Metadata *struct {
		UserVisible  bool `json:"userVisible"`
		AgentVisible bool `json:"agentVisible"`
		Inference    *struct {
			Provider       string `json:"provider"`
			RequestedModel string `json:"requestedModel"`
		} `json:"inference"`
	} `json:"metadata"`
}

type gooseBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
	// type thinking
	Thinking  string `json:"thinking"`
	Signature string `json:"signature"`
	ID        string `json:"id"`
	// type toolRequest
	ToolCall *gooseToolValue `json:"toolCall"`
	// type toolResponse
	ToolResp *gooseToolValue `json:"toolResult"`
	// type error
	Error *struct {
		Kind    string `json:"kind"`
		Message string `json:"message"`
	} `json:"error"`
}

// gooseToolValue is the envelope Goose wraps a tool request or result in, whose status says whether
// the value is final.
type gooseToolValue struct {
	Status string         `json:"status"`
	Value  *gooseToolData `json:"value"`
}

type gooseToolData struct {
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	Result    string          `json:"result"`
	Content   []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	StructuredContent any    `json:"structuredContent"`
	IsError           bool   `json:"isError"`
	ErrorType         string `json:"errorType"`
}

type gooseParser struct {
	dialect  string
	tools    map[string]string
	model    string
	provider string
	terminal bool
}

// ParseGoose reads a goose --output-format stream-json transcript and emits the normalized events as
// they become known.
//
// Goose has no session identity on its stream, so a driver keeps the continuation ID it bound before
// starting the process.
func ParseGoose(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	if in.MaxEventBytes <= 0 {
		return fmt.Errorf("max event bytes must be positive")
	}
	p := &gooseParser{dialect: cmp.Or(in.Dialect, "goose"), tools: map[string]string{}}
	err := eachLine(r, in.MaxEventBytes, p.dialect, func(line []byte, _ time.Time) error {
		return p.parse(line, emit)
	})
	if err != nil {
		return err
	}
	if !p.terminal {
		return fmt.Errorf("%s process exited without a terminal complete event", p.dialect)
	}
	return nil
}

func (p *gooseParser) parse(line []byte, emit func(Event) error) error {
	if p.terminal {
		return nil
	}
	event, err := decode[gooseEvent](line, p.dialect)
	if err != nil {
		return err
	}
	switch event.Type {
	case "message":
		return p.message(event.Message, emit)
	case "error":
		if event.Error == "" {
			return fmt.Errorf("%s error event carries no message", p.dialect)
		}
		p.terminal = true
		return emit(Event{Kind: EventFailed, SafeMessage: event.Error})
	case "complete":
		p.terminal = true
		call := runtime.ModelCall{
			Provider: p.provider, RequestModel: p.model, ResponseModel: p.model, UsageOnly: true,
			InputTokens:      event.InputTokens,
			OutputTokens:     event.OutputTokens,
			CacheReadTokens:  event.CacheReadInputTokens,
			CacheWriteTokens: event.CacheWriteInputTokens,
		}
		// A provider that reports only the total still owes its input count to the turn.
		if call.InputTokens == 0 && call.CacheReadTokens == 0 && call.CacheWriteTokens == 0 {
			call.InputTokens = max(event.TotalTokens-call.OutputTokens, 0)
		}
		if err := emit(Event{Kind: EventModelCall, ModelCall: &call}); err != nil {
			return err
		}
		return emit(Event{Kind: EventCompleted})
	}
	return nil
}

// message reports the blocks of one committed message.
func (p *gooseParser) message(message *gooseMessage, emit func(Event) error) error {
	if message == nil {
		return nil
	}
	if inference := message.Metadata; inference != nil && inference.Inference != nil {
		p.provider = cmp.Or(inference.Inference.Provider, p.provider)
		p.model = cmp.Or(inference.Inference.RequestedModel, p.model)
	}
	for _, block := range message.Content {
		switch block.Type {
		case "thinking":
			if message.Role != "assistant" || block.Thinking == "" {
				continue
			}
			if err := emit(Event{Kind: EventReasoning, Text: block.Thinking}); err != nil {
				return err
			}
		case "text":
			if message.Role != "assistant" || block.Text == "" {
				continue
			}
			if err := emit(Event{Kind: EventTextDelta, Text: block.Text}); err != nil {
				return err
			}
		case "toolRequest":
			if block.ToolCall == nil || block.ToolCall.Value == nil {
				return fmt.Errorf("%s toolRequest has no tool call value", p.dialect)
			}
			name := block.ToolCall.Value.Name
			if block.ID == "" || name == "" {
				return fmt.Errorf("%s toolRequest has no id or tool name", p.dialect)
			}
			if previous, ok := p.tools[block.ID]; ok && previous != name {
				return fmt.Errorf("%s tool %q changed name from %q to %q", p.dialect, block.ID, previous, name)
			}
			p.tools[block.ID] = name
			if err := emit(Event{
				Kind: EventToolActivity, ToolPhase: "started", ToolID: block.ID, ToolName: name,
				Metadata: asArguments(rawArguments(block.ToolCall.Value.Arguments)),
			}); err != nil {
				return err
			}
		case "toolResponse":
			name, ok := p.tools[block.ID]
			if !ok {
				return fmt.Errorf("%s toolResponse %q has no tool request", p.dialect, block.ID)
			}
			delete(p.tools, block.ID)
			var result any
			isError := false
			if value := block.ToolResp; value != nil && value.Value != nil {
				result, isError = gooseResult(value.Value), value.Value.IsError || value.Status == "failed"
			}
			if err := emit(Event{
				Kind: EventToolActivity, ToolPhase: "completed", ToolID: block.ID, ToolName: name,
				ToolResult: result, ToolError: isError,
			}); err != nil {
				return err
			}
		case "error":
			// A message-level error block reports a provider or tool failure inside the transcript. The
			// run's own verdict still arrives as an error or complete event, so this fails the parse and
			// lets the driver report the stream's reason alongside the process status.
			if block.Error != nil && block.Error.Message != "" {
				return fmt.Errorf("%s stream reported an error: %s", p.dialect, block.Error.Message)
			}
		}
	}
	return nil
}

// rawArguments decodes a tool's arguments, which Goose carries as already-parsed JSON.
func rawArguments(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return string(raw)
	}
	return value
}

// gooseResult reads a tool response value: its structured content when it has any, else its text
// blocks, else its plain result field.
func gooseResult(value *gooseToolData) any {
	text := ""
	for _, block := range value.Content {
		if block.Type == "text" {
			text += block.Text
		}
	}
	switch {
	case value.StructuredContent != nil:
		return value.StructuredContent
	case text != "":
		return text
	default:
		return value.Result
	}
}
