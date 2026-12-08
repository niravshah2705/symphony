package agentstream

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

// collector records what a driver would publish for one stream.
type collector struct {
	text    strings.Builder
	thought strings.Builder
	calls   []runtime.ToolCall
	results []runtime.ToolResult
	models  []runtime.ModelCall
	session string
}

func (c *collector) SessionStarted(e runtime.SessionStarted) error {
	c.session = e.ContinuationID
	return nil
}
func (c *collector) ReasoningDelta(e runtime.ReasoningDelta) error {
	c.thought.WriteString(e.Text)
	return nil
}

func (c *collector) TextDelta(e runtime.TextDelta) error { c.text.WriteString(e.Text); return nil }
func (c *collector) ToolCall(e runtime.ToolCall) error   { c.calls = append(c.calls, e); return nil }
func (c *collector) ToolResult(e runtime.ToolResult) error {
	c.results = append(c.results, e)
	return nil
}
func (c *collector) ModelCall(e runtime.ModelCall) { c.models = append(c.models, e) }

func pump(t *testing.T, stream string) (runtime.Outcome, *collector, error) {
	t.Helper()
	c := &collector{}
	outcome, err := Pump(context.Background(), strings.NewReader(stream), Input{Dialect: "qoder", MaxEventBytes: 1 << 20}, c)
	return outcome, c, err
}

func TestPumpReportsToolCallsAndModelCalls(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"s-1","model":"qoder-large","tools":["Bash"]}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"tool_use","content":[{"type":"text","text":"listing"},{"type":"tool_use","id":"t-1","name":"mcp__webfetch__fetch","input":{"url":"https://example.com"}}]},"session_id":"s-1"}`,
		`{"type":"user","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-1","content":"<html>"}]},"session_id":"s-1"}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:03Z","message":{"id":"m-2","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"text","text":"done"}],"usage":{"input_tokens":11,"output_tokens":5}},"session_id":"s-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"done","stop_reason":"end_turn","session_id":"s-1","modelUsage":{"qoder-large":{"inputTokens":11,"outputTokens":5,"cacheReadInputTokens":0,"cacheCreationInputTokens":0}}}`,
	}, "\n") + "\n"

	outcome, got, err := pump(t, stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("outcome = %+v, want success", outcome.Failure)
	}
	if got.session != "s-1" {
		t.Fatalf("session = %q, want s-1", got.session)
	}
	if len(got.calls) != 1 {
		t.Fatalf("tool calls = %d, want 1", len(got.calls))
	}
	call := got.calls[0]
	if call.ID != "t-1" || call.Name != "mcp__webfetch__fetch" || call.MCPServer != "webfetch" || call.MCPTool != "fetch" {
		t.Fatalf("tool call = %+v", call)
	}
	// Arguments reach the span as the tool's captured input.
	if got := call.Arguments["url"]; got != "https://example.com" {
		t.Fatalf("tool arguments = %v", call.Arguments)
	}
	if len(got.results) != 1 || got.results[0].ID != "t-1" || got.results[0].IsError {
		t.Fatalf("tool results = %+v", got.results)
	}
	if len(got.models) != 2 {
		t.Fatalf("model calls = %d, want 2", len(got.models))
	}
	last := got.models[1]
	if last.ResponseModel != "qoder-large" || last.InputTokens != 11 || last.OutputTokens != 5 {
		t.Fatalf("model call usage = %+v", last)
	}
	if last.StopReason != tracing.FinishReasonStop {
		t.Fatalf("stop reason = %q, want the mapped end_turn", last.StopReason)
	}
}

// TestPumpStreamsThinkingApartFromTheAnswer covers the --include-partial-messages shape: the
// thinking block streams as deltas, then the assistant envelope restates it whole. The thought
// must reach the ledger exactly once, and never as answer text.
func TestPumpStreamsThinkingApartFromTheAnswer(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"s-1","model":"qoder-large","tools":["Bash"]}`,
		`{"type":"stream_event","event":{"type":"message_start","message":{"id":"m-1","model":"qoder-large","usage":{"input_tokens":7}}}}`,
		`{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"re-read the limit on every attempt, "}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"then patch retry.rs."}}}`,
		`{"type":"stream_event","event":{"type":"content_block_stop","index":0}}`,
		`{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}`,
		`{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"patched"}}}`,
		`{"type":"stream_event","event":{"type":"content_block_stop","index":1}}`,
		`{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}}`,
		`{"type":"stream_event","event":{"type":"message_stop"}}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"re-read the limit on every attempt, then patch retry.rs."},{"type":"text","text":"patched"}],"usage":{"input_tokens":7,"output_tokens":12}},"session_id":"s-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"patched","session_id":"s-1","modelUsage":{"qoder-large":{"inputTokens":7,"outputTokens":12}}}`,
	}, "\n") + "\n"

	outcome, got, err := pump(t, stream)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Pump = %+v, %v", outcome, err)
	}
	if want := "re-read the limit on every attempt, then patch retry.rs."; got.thought.String() != want {
		t.Fatalf("thought = %q, want %q once", got.thought.String(), want)
	}
	if got.text.String() != "patched" {
		t.Fatalf("text = %q, want the thinking kept out of the answer", got.text.String())
	}
}

// TestPumpReportsThinkingFromASnapshot covers a run whose stream carried no partial messages:
// the thinking block is known only from the assistant envelope.
func TestPumpReportsThinkingFromASnapshot(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"s-1"}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"thinking","thinking":"check the retry wrapper first"},{"type":"redacted_thinking","data":"Opau"},{"type":"text","text":"done"}],"usage":{"input_tokens":4,"output_tokens":6}},"session_id":"s-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"done","session_id":"s-1","modelUsage":{"qoder-large":{"inputTokens":4,"outputTokens":6}}}`,
	}, "\n") + "\n"

	outcome, got, err := pump(t, stream)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Pump = %+v, %v", outcome, err)
	}
	if got.thought.String() != "check the retry wrapper first" {
		t.Fatalf("thought = %q, want the visible thinking only", got.thought.String())
	}
	if got.text.String() != "done" {
		t.Fatalf("text = %q", got.text.String())
	}
}

func TestPumpReportsAFailedResultMessage(t *testing.T) {
	// A derived CLI's error result carries no result text, only errors and error_message.
	stream := `{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":1,"errors":["Not logged in"],"error_message":"job token rejected","session_id":"s-1"}` + "\n"
	outcome, _, err := pump(t, stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil {
		t.Fatal("want a failure outcome")
	}
	if outcome.Failure.Message != "job token rejected" {
		t.Fatalf("failure message = %q", outcome.Failure.Message)
	}
}

func TestPumpFailsAnRejectedRequest(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"s-1"}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","error":"rate_limit","message":{"id":"m-1","model":"qoder-large","content":[]},"session_id":"s-1"}`,
		`{"type":"result","subtype":"error_during_execution","is_error":true,"result":"rate limited","session_id":"s-1"}`,
	}, "\n") + "\n"
	outcome, got, err := pump(t, stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil {
		t.Fatal("want a failure outcome")
	}
	if len(got.models) != 1 || got.models[0].ErrorType != "rate_limit" {
		t.Fatalf("model calls = %+v, want one rate_limit failure", got.models)
	}
}

func TestPumpRejectsADeferredResult(t *testing.T) {
	stream := `{"type":"result","subtype":"success","is_error":false,"stop_reason":"tool_deferred","deferred_tool_use":{"id":"t-9","name":"AskUserQuestion","input":{}},"session_id":"s-1"}` + "\n"
	if _, _, err := pump(t, stream); err == nil || !strings.Contains(err.Error(), "deferred input") {
		t.Fatalf("Pump error = %v, want a deferred-input failure", err)
	}
}

func TestPumpRequiresATerminalResult(t *testing.T) {
	if _, _, err := pump(t, `{"type":"system","subtype":"init","session_id":"s-1"}`+"\n"); err == nil ||
		!strings.Contains(err.Error(), "without a terminal result event") {
		t.Fatalf("Pump error = %v", err)
	}
}

func TestPumpNamesTheDialectInFailures(t *testing.T) {
	_, _, err := pump(t, "not json\n")
	if err == nil || !strings.Contains(err.Error(), "decode qoder event") {
		t.Fatalf("Pump error = %v, want the qoder dialect named", err)
	}
}

func TestUserMessageEncodesOneLine(t *testing.T) {
	line, err := UserMessage("first\nsecond \"quoted\"")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(line), "\n") != 1 {
		t.Fatalf("encoded prompt spans lines: %q", line)
	}
	var decoded struct {
		Type    string `json:"type"`
		Message struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(line, &decoded); err != nil {
		t.Fatalf("decode %q: %v", line, err)
	}
	if decoded.Type != "user" || decoded.Message.Role != "user" || decoded.Message.Content != "first\nsecond \"quoted\"" {
		t.Fatalf("decoded = %+v", decoded)
	}
}

func TestParserUsesArrivalTimesWithoutTimestamps(t *testing.T) {
	c := &collector{}
	start := time.Now().Add(-2 * time.Second)
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","session_id":"s-1"}`,
		`{"type":"assistant","message":{"id":"m-1","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":1,"output_tokens":1}}}`,
		`{"type":"result","subtype":"success","is_error":false,"result":"hi","session_id":"s-1"}`,
	}, "\n") + "\n"
	if err := ParseClaude(context.Background(), strings.NewReader(stream), Input{MaxEventBytes: 1 << 20}, func(event Event) error {
		outcome, err := Emit(event, c, false)
		if outcome != nil {
			return nil
		}
		return err
	}); err != nil {
		t.Fatalf("ParseClaude: %v", err)
	}
	if len(c.models) != 1 {
		t.Fatalf("model calls = %d, want 1", len(c.models))
	}
	call := c.models[0]
	if call.End.IsZero() || !call.End.After(start) {
		t.Fatalf("call end = %v, want a wall-clock time after the stream began", call.End)
	}
}
