package agentstream

import (
	"context"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/runtime"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

func pumpDialect(t *testing.T, dialect, stream string) (runtime.Outcome, *collector, error) {
	t.Helper()
	c := &collector{}
	outcome, err := Pump(context.Background(), strings.NewReader(stream), Input{
		Dialect: dialect, MaxEventBytes: 1 << 20,
	}, c)
	return outcome, c, err
}

// streamLines joins fixture events into one newline-delimited transcript.
func streamLines(lines ...string) string {
	return strings.Join(lines, "\n") + "\n"
}

func TestPumpGeminiMapsToolsAndAggregatesUsage(t *testing.T) {
	stream := streamLines(
		`{"type":"init","timestamp":"2026-11-30T10:00:00.000Z","session_id":"g-1","model":"gemini-2.5-pro"}`,
		`{"type":"message","timestamp":"2026-11-30T10:00:01.000Z","role":"user","content":"run it","delta":true}`,
		`{"type":"error","timestamp":"2026-11-30T10:00:01.100Z","severity":"warning","message":"Telemetry notice"}`,
		`{"type":"message","timestamp":"2026-11-30T10:00:01.200Z","role":"assistant","content":"listing","delta":true}`,
		`{"type":"tool_use","timestamp":"2026-11-30T10:00:02.000Z","tool_name":"read_many_files","tool_id":"tu-1","parameters":{"paths":["a"]}}`,
		`{"type":"tool_result","timestamp":"2026-11-30T10:00:03.000Z","tool_id":"tu-1","status":"success","output":"a"}`,
		`{"type":"result","timestamp":"2026-11-30T10:00:04.000Z","status":"success","stats":{"total_tokens":30,"input_tokens":20,"output_tokens":10,"cached":4,"candidates":1,"duration_ms":4000,"tool_calls":1,"models":{"gemini-2.5-pro":{"input_tokens":20,"output_tokens":10,"cached":4}}}}`,
	)
	outcome, got, err := pumpDialect(t, "gemini", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("outcome = %+v, want success", outcome.Failure)
	}
	if got.session != "g-1" {
		t.Fatalf("session = %q, want g-1", got.session)
	}
	if got.text.String() != "listing" {
		t.Fatalf("text = %q, want only the assistant delta", got.text.String())
	}
	if len(got.calls) != 1 || got.calls[0].Name != "read_many_files" || got.calls[0].Arguments["paths"] == nil {
		t.Fatalf("tool calls = %+v", got.calls)
	}
	if len(got.results) != 1 || got.results[0].IsError {
		t.Fatalf("tool results = %+v", got.results)
	}
	// Gemini reports tokens only in the terminal result, so they join the turn as usage, not as a chat span.
	if len(got.models) != 1 || !got.models[0].UsageOnly {
		t.Fatalf("model calls = %+v, want one usage-only call", got.models)
	}
	call := got.models[0]
	if call.RequestModel != "gemini-2.5-pro" || call.InputTokens != 20 || call.OutputTokens != 10 || call.CacheReadTokens != 4 {
		t.Fatalf("usage = %+v", call)
	}
}

func TestPumpGeminiReportsAFailedResult(t *testing.T) {
	stream := streamLines(
		`{"type":"init","timestamp":"2026-11-30T10:00:00.000Z","session_id":"g-1"}`,
		`{"type":"result","timestamp":"2026-11-30T10:00:01.000Z","status":"error","error":{"type":"auth","message":"no credentials"},"stats":{"total_tokens":0,"models":{}}}`,
	)
	outcome, _, err := pumpDialect(t, "gemini", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "no credentials" {
		t.Fatalf("outcome = %+v, want the error message", outcome.Failure)
	}
}

func TestPumpGeminiRequiresAResultEvent(t *testing.T) {
	stream := streamLines(`{"type":"init","timestamp":"2026-11-30T10:00:00.000Z","session_id":"g-1"}`)
	if _, _, err := pumpDialect(t, "gemini", stream); err == nil ||
		!strings.Contains(err.Error(), "gemini process exited without a terminal result event") {
		t.Fatalf("Pump error = %v", err)
	}
}

func TestPumpOpencodeMapsTerminalToolPartsAndStepUsage(t *testing.T) {
	// Fixture lines are the captured stdout of a pinned opencode run whose model called the bash tool.
	stream := streamLines(
		`{"type":"step_start","timestamp":1796056383000,"sessionID":"ses_1","part":{"id":"prt_1","sessionID":"ses_1","messageID":"msg_1","type":"step-start","snapshot":"4b825dc"}}`,
		`{"type":"tool_use","timestamp":1796056387000,"sessionID":"ses_1","part":{"id":"prt_2","sessionID":"ses_1","messageID":"msg_1","type":"tool","callID":"call_mock1","tool":"bash","state":{"status":"completed","input":{"command":"echo KILOTOOL"},"output":"KILOTOOL\n","title":"echo KILOTOOL","metadata":{"exit":0},"time":{"start":1796056385220,"end":1796056387675}}}}`,
		`{"type":"step_finish","timestamp":1796056388000,"sessionID":"ses_1","part":{"id":"prt_3","reason":"tool-calls","snapshot":"4b825dc","messageID":"msg_1","sessionID":"ses_1","type":"step-finish","tokens":{"total":26,"input":21,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"cost":0.0001}}`,
		`{"type":"step_start","timestamp":1796056390000,"sessionID":"ses_1","part":{"id":"prt_4","sessionID":"ses_1","messageID":"msg_2","type":"step-start","snapshot":"4b825dc"}}`,
		`{"type":"text","timestamp":1796056391000,"sessionID":"ses_1","part":{"id":"prt_5","messageID":"msg_2","sessionID":"ses_1","type":"text","text":"FINAL_AFTER_TOOL","time":{"start":1796056391740,"end":1796056391748}}}`,
		`{"type":"step_finish","timestamp":1796056392000,"sessionID":"ses_1","part":{"id":"prt_6","reason":"stop","snapshot":"4b825dc","messageID":"msg_2","sessionID":"ses_1","type":"step-finish","tokens":{"total":35,"input":33,"output":2,"reasoning":4,"cache":{"read":8,"write":1}},"cost":0.0002}}`,
	)
	outcome, got, err := pumpDialect(t, "opencode", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("outcome = %+v, want success", outcome.Failure)
	}
	if got.session != "ses_1" || got.text.String() != "FINAL_AFTER_TOOL" {
		t.Fatalf("session = %q, text = %q", got.session, got.text.String())
	}
	if len(got.calls) != 1 || got.calls[0].Name != "bash" || got.calls[0].Arguments["command"] != "echo KILOTOOL" {
		t.Fatalf("tool calls = %+v", got.calls)
	}
	if len(got.results) != 1 || got.results[0].Result != "KILOTOOL\n" || got.results[0].IsError {
		t.Fatalf("tool results = %+v", got.results)
	}
	if len(got.models) != 2 {
		t.Fatalf("model calls = %d, want 2", len(got.models))
	}
	second := got.models[1]
	if second.StopReason != tracing.FinishReasonStop || second.InputTokens != 33 || second.OutputTokens != 2 ||
		second.CacheReadTokens != 8 || second.CacheWriteTokens != 1 || second.ReasoningOutputTokens != 4 || second.UsageOnly {
		t.Fatalf("model call = %+v", second)
	}
	if got.models[0].StopReason != tracing.FinishReasonToolCall {
		t.Fatalf("first model call = %+v", got.models[0])
	}
	// The stream never names a model, so the executor labels the calls with the configured one.
	if second.RequestModel != "" || second.ResponseModel != "" {
		t.Fatalf("model names = %q, %q, want the stream to name none", second.RequestModel, second.ResponseModel)
	}
}

func TestPumpOpencodeReportsReasoningApartFromTheAnswer(t *testing.T) {
	// The part types are the CLI's own: its binary serializes a thinking block as a
	// reasoning part whose text rides the same field the text part uses. The repeat of
	// prt_r1 is the same block restated, which must not double the thought.
	stream := streamLines(
		`{"type":"step_start","timestamp":1796056383000,"sessionID":"ses_1","part":{"id":"prt_1","messageID":"msg_1","sessionID":"ses_1","type":"step-start"}}`,
		`{"type":"reasoning","timestamp":1796056384000,"sessionID":"ses_1","part":{"id":"prt_r1","messageID":"msg_1","sessionID":"ses_1","type":"reasoning","text":"list the files first, "}}`,
		`{"type":"reasoning","timestamp":1796056384100,"sessionID":"ses_1","part":{"id":"prt_r1","messageID":"msg_1","sessionID":"ses_1","type":"reasoning","text":"list the files first, "}}`,
		`{"type":"reasoning","timestamp":1796056384200,"sessionID":"ses_1","part":{"id":"prt_r2","messageID":"msg_1","sessionID":"ses_1","type":"reasoning","text":"then answer."}}`,
		`{"type":"tool_use","timestamp":1796056385000,"sessionID":"ses_1","part":{"id":"prt_2","messageID":"msg_1","sessionID":"ses_1","type":"tool","callID":"call_1","tool":"bash","state":{"status":"completed","input":{"command":"ls"},"output":"a file"}}}`,
		`{"type":"step_finish","timestamp":1796056386000,"sessionID":"ses_1","part":{"id":"prt_3","reason":"stop","messageID":"msg_1","sessionID":"ses_1","type":"step-finish","tokens":{"input":9,"output":3,"reasoning":6,"cache":{"read":0,"write":0}}}}`,
	)
	outcome, got, err := pumpDialect(t, "opencode", stream)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Pump = %+v, %v", outcome, err)
	}
	if got.thought.String() != "list the files first, then answer." {
		t.Fatalf("thought = %q", got.thought.String())
	}
	// The scratchpad is not the reply: a run that only thinks has no answer text.
	if got.text.String() != "" {
		t.Fatalf("text = %q, want the thinking kept out of the answer", got.text.String())
	}
	if len(got.calls) != 1 || len(got.results) != 1 {
		t.Fatalf("tool activity = %+v, %+v", got.calls, got.results)
	}
}

func TestPumpOpencodeReportsAnUnsupersededErrorEvent(t *testing.T) {
	// The live failure line of a pinned run with an unreachable base URL: a step_start, the error, and exit.
	stream := streamLines(
		`{"type":"step_start","timestamp":1796060244991,"sessionID":"ses_1","part":{"id":"prt_1","messageID":"msg_1","sessionID":"ses_1","type":"step-start"}}`,
		`{"type":"error","timestamp":1796060245000,"sessionID":"ses_1","error":{"name":"APIError","data":{"message":"500 no deployments","isRetryable":true}}}`,
	)
	outcome, got, err := pumpDialect(t, "opencode", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "500 no deployments" {
		t.Fatalf("outcome = %+v, want the API error message", outcome.Failure)
	}
	if got.session != "ses_1" {
		t.Fatalf("session = %q", got.session)
	}
}

func TestPumpOpencodeKeepsRunningPastARetryableError(t *testing.T) {
	stream := streamLines(
		`{"type":"error","timestamp":1796060245000,"sessionID":"ses_1","error":{"name":"APIError","data":{"message":"500 transient","isRetryable":true}}}`,
		`{"type":"text","timestamp":1796060246000,"sessionID":"ses_1","part":{"id":"prt_2","messageID":"msg_1","sessionID":"ses_1","type":"text","text":"recovered"}}`,
	)
	outcome, got, err := pumpDialect(t, "opencode", stream)
	if err != nil || outcome.Failure != nil {
		t.Fatalf("Pump = %+v, %v, want the later answer to settle the run", outcome, err)
	}
	if got.text.String() != "recovered" {
		t.Fatalf("text = %q", got.text.String())
	}
}

func TestPumpOpencodeFailsAnEmptyStream(t *testing.T) {
	// A CLI that cannot start its server exits without writing events, which is not an empty answer.
	if _, _, err := pumpDialect(t, "opencode", "\n"); err == nil || !strings.Contains(err.Error(), "wrote no events") {
		t.Fatalf("Pump error = %v", err)
	}
}

func TestPumpDeepseekMapsStepsToolsAndFinalReason(t *testing.T) {
	// The projector in dsh's lib/types/json-stream.js writes these lines, and final is exempt from the byte bounds.
	stream := streamLines(
		`{"type":"session","sessionId":"session-1","cwd":"/workspace"}`,
		`{"type":"status","phase":"turn_start","turn":1}`,
		`{"type":"status","phase":"step_start","turn":1,"step":1}`,
		`{"type":"thinking","text":"I should list files"}`,
		`{"type":"tool_call","callId":"c-1","tool":"Bash","input":{"command":"ls"}}`,
		`{"type":"tool_result","callId":"c-1","status":"completed","result":"a file"}`,
		`{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":10,"outputTokens":4,"totalTokens":14,"cacheReadTokens":2,"cacheWriteTokens":0,"reasoningTokens":3}}`,
		`{"type":"text","text":"the answer"}`,
		`{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}`,
		`{"type":"final","sessionId":"session-1","reason":{"kind":"completed"},"text":"the answer"}`,
	)
	outcome, got, err := pumpDialect(t, "deepseek", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("outcome = %+v, want success", outcome.Failure)
	}
	if got.text.String() != "the answer" {
		t.Fatalf("text = %q, want the committed text once", got.text.String())
	}
	if got.thought.String() != "I should list files" {
		t.Fatalf("thought = %q, want the thinking block reported apart from the answer", got.thought.String())
	}
	if len(got.calls) != 1 || got.calls[0].Name != "Bash" || got.calls[0].Arguments["command"] != "ls" {
		t.Fatalf("tool calls = %+v", got.calls)
	}
	if len(got.results) != 1 || got.results[0].Result != "a file" {
		t.Fatalf("tool results = %+v", got.results)
	}
	if len(got.models) != 1 {
		t.Fatalf("model calls = %d, want the one step", len(got.models))
	}
	call := got.models[0]
	if call.InputTokens != 10 || call.OutputTokens != 4 || call.CacheReadTokens != 2 || call.ReasoningOutputTokens != 3 || call.UsageOnly {
		t.Fatalf("model call = %+v", call)
	}
}

func TestPumpDeepseekReportsATerminalReasonKind(t *testing.T) {
	stream := streamLines(
		`{"type":"session","sessionId":"session-1","cwd":"/w"}`,
		`{"type":"final","sessionId":"session-1","reason":{"kind":"blocked","error":"the task needs a credential"},"text":"nothing"}`,
	)
	outcome, _, err := pumpDialect(t, "deepseek", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "the task needs a credential" {
		t.Fatalf("outcome = %+v, want the reason's error", outcome.Failure)
	}
}

func TestPumpDeepseekUsesAnErrorLineWhenTheStreamStops(t *testing.T) {
	stream := streamLines(`{"type":"error","message":"headless profile requires a session"}`)
	outcome, _, err := pumpDialect(t, "deepseek", stream)
	if err != nil {
		t.Fatalf("Pump: %v", err)
	}
	if outcome.Failure == nil || outcome.Failure.Message != "headless profile requires a session" {
		t.Fatalf("outcome = %+v", outcome.Failure)
	}
}

func TestPumpDeepseekRequiresAFinalEvent(t *testing.T) {
	if _, _, err := pumpDialect(t, "deepseek", `{"type":"session","sessionId":"session-1","cwd":"/w"}`+"\n"); err == nil ||
		!strings.Contains(err.Error(), "without a terminal final event") {
		t.Fatalf("Pump error = %v", err)
	}
}

func TestParseRejectsAnUnknownDialect(t *testing.T) {
	err := Parse(context.Background(), strings.NewReader("{}\n"), Input{Dialect: "madeup", MaxEventBytes: 1024}, func(Event) error { return nil })
	if err == nil || !strings.Contains(err.Error(), `unknown agent stream dialect "madeup"`) {
		t.Fatalf("Parse error = %v", err)
	}
}
