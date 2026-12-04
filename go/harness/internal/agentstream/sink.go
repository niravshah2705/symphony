package agentstream

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Emit translates one stream event into the runtime events the shared A2A executor turns into
// chat and execute_tool spans. It reports a terminal outcome once the stream has one, so a
// driver stops publishing after its task settled.
func Emit(event Event, sink runtime.EventSink, terminal bool) (*runtime.Outcome, error) {
	if terminal {
		return nil, fmt.Errorf("agent stream emitted %s after its terminal result", event.Kind)
	}
	switch event.Kind {
	case EventSessionStarted:
		return nil, sink.SessionStarted(runtime.SessionStarted{ContinuationID: event.SessionID})
	case EventTextDelta:
		return nil, sink.TextDelta(runtime.TextDelta{Text: event.Text})
	case EventReasoning:
		return nil, sink.ReasoningDelta(runtime.ReasoningDelta{Text: event.Text})
	case EventToolActivity:
		switch event.ToolPhase {
		case "started":
			call := runtime.ToolCall{ID: event.ToolID, Name: event.ToolName, Arguments: event.Metadata, ParentToolID: event.ParentToolID}
			call.MCPServer, call.MCPTool = SplitMCPName(event.ToolName)
			return nil, sink.ToolCall(call)
		case "completed":
			return nil, sink.ToolResult(runtime.ToolResult{
				ID: event.ToolID, Name: event.ToolName, Result: event.ToolResult, IsError: event.ToolError,
			})
		default:
			return nil, fmt.Errorf("tool activity has unsupported phase %q", event.ToolPhase)
		}
	case EventModelCall:
		sink.ModelCall(*event.ModelCall)
		return nil, nil
	case EventCompleted:
		return &runtime.Outcome{}, nil
	case EventFailed:
		return &runtime.Outcome{Failure: &runtime.Failure{Message: event.SafeMessage}}, nil
	default:
		return nil, fmt.Errorf("unsupported agent stream event kind %q", event.Kind)
	}
}

// Pump reads a machine-readable stream from r into sink and returns the outcome the stream
// reported. It is the whole event loop a one-shot driver needs: the caller owns the process,
// its exit status, and its stderr. Input.Dialect selects the vocabulary the process speaks.
//
// A stream that parks on deferred input is a failure here. Serving it needs the CLI's resume
// protocol and a caller that can answer mid-run, which is what the Claude driver keeps; a
// one-shot driver has neither.
func Pump(ctx context.Context, r io.Reader, in Input, sink runtime.EventSink) (runtime.Outcome, error) {
	dialect := in.Dialect
	if dialect == "" {
		dialect = "claude"
	}
	var terminal *runtime.Outcome
	err := Parse(ctx, r, in, func(event Event) error {
		if event.Kind == EventDeferred {
			return fmt.Errorf("%s paused for deferred input, which this runtime does not serve", dialect)
		}
		outcome, err := Emit(event, sink, terminal != nil)
		if err != nil {
			return err
		}
		terminal = outcome
		return nil
	})
	if err != nil {
		return runtime.Outcome{}, err
	}
	if terminal == nil {
		return runtime.Outcome{}, fmt.Errorf("%s stream ended without a result", dialect)
	}
	return *terminal, nil
}

// Parse reads one stream in the dialect Input.Dialect names. The Claude Code vocabulary is the
// default and covers the CLIs derived from it; every other entry point is a CLI that grew its own
// event names, listed with the pinned version its shipped code was read from: gemini (0.68.0),
// pi (1.5.2), opencode (1.19.6) and its kilo fork (7.8.27), deepseek (0.2.2-rc.4), goose (1.60.1).
func Parse(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	switch in.Dialect {
	case "", "claude", "qoder":
		return ParseClaude(ctx, r, in, emit)
	case "gemini":
		return ParseGemini(ctx, r, in, emit)
	case "pi":
		return ParsePi(ctx, r, in, emit)
	case "kilo", "opencode":
		return ParseOpencode(ctx, r, in, emit)
	case "deepseek":
		return ParseDeepseek(ctx, r, in, emit)
	case "goose":
		return ParseGoose(ctx, r, in, emit)
	default:
		return fmt.Errorf("unknown agent stream dialect %q", in.Dialect)
	}
}

// OwnSessionSink hides a stream's session_started event, for a driver that binds its own
// continuation ID before the process starts and does not resume the CLI's session by name.
type OwnSessionSink struct{ runtime.EventSink }

func (OwnSessionSink) SessionStarted(runtime.SessionStarted) error { return nil }

// UserMessage encodes a prompt as one stream-JSON input line: the shape Claude Code, and the
// CLIs derived from it, read from stdin when --input-format is stream-json.
func UserMessage(prompt string) ([]byte, error) {
	line, err := json.Marshal(struct {
		Type    string     `json:"type"`
		Message userPrompt `json:"message"`
	}{Type: "user", Message: userPrompt{Role: "user", Content: prompt}})
	if err != nil {
		return nil, fmt.Errorf("encode prompt: %w", err)
	}
	return append(line, '\n'), nil
}

type userPrompt struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// SplitMCPName splits an mcp__<server>__<tool> name at the first "__". Server names come from
// Kubernetes names, which never contain "__"; a plugin server is best effort.
func SplitMCPName(name string) (server, tool string) {
	rest, ok := strings.CutPrefix(name, "mcp__")
	if !ok {
		return "", ""
	}
	server, tool, ok = strings.Cut(rest, "__")
	if !ok || server == "" || tool == "" {
		return "", ""
	}
	return server, tool
}
