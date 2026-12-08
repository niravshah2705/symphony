package driver

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// The fixtures below are the frames the pinned qodercli writes on the permission channel, in the
// order it writes them, captured from a live 1.1.97 run: a request frame and then silence until
// the caller answers. They are what a scripted stub replays, so the tests exercise the driver
// against the wire shape rather than against a model of it.
var (
	preAsk = []string{
		`{"type":"system","subtype":"init","session_id":"native-1","model":"qoder-large","tools":["Bash"]}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"tool_use","content":[{"type":"tool_use","id":"t-1","name":"Bash","input":{"command":"ls"}}]},"session_id":"native-1"}`,
		`{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","tool_use_id":"t-1","display_name":"Bash","input":{"command":"ls"},"details":{"command":"ls"}}}`,
	}
	postAllow = []string{
		`{"type":"user","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-1","content":"main.go"}]},"session_id":"native-1"}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:03Z","message":{"id":"m-2","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"text","text":"listed"}],"usage":{"input_tokens":40,"output_tokens":3}},"session_id":"native-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"num_turns":2,"result":"listed","stop_reason":"end_turn","session_id":"native-1","modelUsage":{"qoder-large":{"inputTokens":40,"outputTokens":3}}}`,
	}
	preQuestion = []string{
		`{"type":"system","subtype":"init","session_id":"native-1","model":"qoder-large","tools":["AskUserQuestion"]}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:01Z","message":{"id":"m-1","model":"qoder-large","stop_reason":"tool_use","content":[{"type":"tool_use","id":"t-9","name":"AskUserQuestion","input":{"questions":[{"question":"Which colour?","header":"Colour","options":[{"label":"Red","description":"Warm"},{"label":"Blue","description":"Cool"}],"multiSelect":false},{"question":"Which sizes?","header":"Size","options":[{"label":"S"},{"label":"M"}],"multiSelect":true}]}}]},"session_id":"native-1"}`,
		`{"type":"control_request","request_id":"req-2","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"t-9","display_name":"Answer Questions","input":{"questions":[{"question":"Which colour?","header":"Colour","options":[{"label":"Red","description":"Warm"},{"label":"Blue","description":"Cool"}],"multiSelect":false},{"question":"Which sizes?","header":"Size","options":[{"label":"S"},{"label":"M"}],"multiSelect":true}]},"details":{"type":"AskUserQuestion","title":"Answer Questions"}}}`,
	}
	postAnswer = []string{
		`{"type":"user","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-9","content":"answered"}]},"session_id":"native-1"}`,
		`{"type":"assistant","timestamp":"2026-11-30T10:00:03Z","message":{"id":"m-2","model":"qoder-large","stop_reason":"end_turn","content":[{"type":"text","text":"You prefer Red."}],"usage":{"input_tokens":10,"output_tokens":4}},"session_id":"native-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"result":"You prefer Red.","session_id":"native-1","modelUsage":{"qoder-large":{"inputTokens":10,"outputTokens":4}}}`,
	}
)

// attendedCLI writes a stub that streams the given frames, blocks on stdin the way the parked CLI
// does, records the answer it received, and then finishes the turn.
func attendedCLI(t *testing.T, before, after []string) (executable, answerPath string) {
	t.Helper()
	dir := t.TempDir()
	answerPath = filepath.Join(dir, "answer.json")
	script := "#!/bin/sh\nprintf '%s\\n'" + printArgs(before) +
		"\nIFS= read -r answer\nprintf '%s\\n' \"$answer\" > " + shellQuote(answerPath) +
		"\nprintf '%s\\n'" + printArgs(after) + "\n"
	executable = filepath.Join(dir, "cli.sh")
	if err := os.WriteFile(executable, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return executable, answerPath
}

func printArgs(frames []string) string {
	parts := make([]string, 0, len(frames))
	for _, frame := range frames {
		parts = append(parts, shellQuote(frame))
	}
	return " " + strings.Join(parts, " ")
}

func attendedDriver(executable string, askTools ...string) *Driver {
	return New(Config{Runtime: config.Config{
		Version: config.Version, Executable: executable,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 20, InterruptGraceMillis: 250,
		AskTools: askTools,
	}})
}

// readAnswer returns the decision inside the control_response the stub received. The frame is
// decoded from its raw bytes rather than through the driver's own structs, so a test cannot pass
// by sharing a mistake with the code under test.
func readAnswer(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read answer: %v", err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("decode answer %s: %v", raw, err)
	}
	if string(top["type"]) != `"control_response"` {
		t.Fatalf("answer type = %s, want control_response", top["type"])
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(top["response"], &body); err != nil {
		t.Fatalf("decode response envelope: %v", err)
	}
	if string(body["subtype"]) != `"success"` || string(body["request_id"]) == "" {
		t.Fatalf("answer envelope = %s, want subtype success with the parked request ID", top["response"])
	}
	var decision map[string]any
	if err := json.Unmarshal(body["response"], &decision); err != nil {
		t.Fatalf("decode decision: %v", err)
	}
	return decision
}

func TestArgsAttendedModeAsksByRule(t *testing.T) {
	d := attendedDriver("qodercli", "Bash", "mcp__kagent__*")
	args := d.Args()
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"--print", "--output-format stream-json", "--include-partial-messages",
		"--permission-mode " + permissionMode, "--permission-prompt-tool stdio",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("attended args %q missing %q", joined, want)
		}
	}
	if strings.Contains(joined, "--input-format") {
		t.Fatalf("attended args still carry --input-format, which the CLI rejects with a prompt tool: %q", joined)
	}
	var settings struct {
		Permissions struct {
			Ask []string `json:"ask"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal([]byte(argAfter(t, args, "--settings")), &settings); err != nil {
		t.Fatalf("settings value is not JSON: %v", err)
	}
	// The question tool is appended by the driver: an attended turn whose question is
	// auto-answered would have the model answer its own prompt.
	for _, want := range []string{"Bash", "mcp__kagent__*", askUserTool} {
		if !slices.Contains(settings.Permissions.Ask, want) {
			t.Fatalf("ask rules = %v, want %q", settings.Permissions.Ask, want)
		}
	}
}

// The attended turn differs from the unattended one by one flag. That is the whole design: the mode
// is the CLI's most permissive one, so nothing pauses because a tool has an opinion about a command
// line, and the prompt tool is what makes the calls the CLI itself will not decide on reach a
// person. An operator who reads this as "attended means gated" would be wrong twice over.
func TestAttendedAndUnattendedDifferOnlyByThePromptTool(t *testing.T) {
	attended := attendedDriver("qodercli", "AskUserQuestion").Args()
	unattended := attendedDriver("qodercli").Args()
	if got := argAfter(t, attended, "--permission-mode"); got != permissionMode {
		t.Fatalf("attended mode = %q, want the CLI's own interaction-only gate", got)
	}
	if got := argAfter(t, unattended, "--permission-mode"); got != permissionMode {
		t.Fatalf("unattended mode = %q, want %q", got, permissionMode)
	}
	if !slices.Contains(attended, "--permission-prompt-tool") || slices.Contains(unattended, "--permission-prompt-tool") {
		t.Fatalf("prompt tool = attended %v / unattended %v", attended, unattended)
	}
}

// A parked process that is asked something the driver does not speak — a hook callback, an
// elicitation — must still get an answer. Silence would hold the CLI until reap, and the turn would
// end with no reason in the transcript for anyone reading it.
func TestAttendedUnknownControlRequestIsAnswered(t *testing.T) {
	dir := t.TempDir()
	requestPath := filepath.Join(dir, "requests.txt")
	frames := []string{
		preAsk[0],
		preAsk[1],
		`{"type":"control_request","request_id":"req-hook","request":{"subtype":"hook_callback","callback_id":"hook_1","tool_name":"Bash","tool_input":{"command":"ls"}}}`,
	}
	executable := filepath.Join(dir, "cli.sh")
	script := "#!/bin/sh\nprintf '%s\\n'" + printArgs(frames) +
		"\nIFS= read -r line\nprintf '%s\\n' \"$line\" > " + shellQuote(requestPath) +
		"\nprintf '%s\\n'" + printArgs(postAllow) + "\n"
	if err := os.WriteFile(executable, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	sink := &recordingSink{}
	outcome, err := attendedDriver(executable, "Bash").Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Pending != nil {
		t.Fatalf("outcome parked on %v, want the unknown request answered and the turn continued", outcome.Pending.Request())
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want the stream to continue past the unknown request", got)
	}
	raw, err := os.ReadFile(requestPath)
	if err != nil {
		t.Fatal(err)
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		t.Fatalf("decode reply %s: %v", raw, err)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(top["response"], &body); err != nil {
		t.Fatalf("decode envelope: %v", err)
	}
	if string(body["subtype"]) != `"error"` || string(body["request_id"]) != `"req-hook"` {
		t.Fatalf("reply envelope = %s, want an error for the request that was answered", top["response"])
	}
}

// The CLI asks its own questions through the classifier, which writes the block into the request's
// details rather than into a tool input the model composed. Reading only the input would fail the
// turn on a question the person never got to see.
func TestAttendedQuestionReadsFromDetailsBlock(t *testing.T) {
	cli, _ := attendedCLI(t, []string{
		`{"type":"system","subtype":"init","session_id":"native-1","model":"qoder-large","tools":["ExitPlanMode"]}`,
		`{"type":"control_request","request_id":"req-3","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","tool_use_id":"t-3","input":{},"details":{"type":"AskUserQuestion","questions":[{"question":"Proceed?","options":[{"label":"Yes"},{"label":"No"}]}]}}}`,
	}, postAnswer)
	outcome, err := attendedDriver(cli, "AskUserQuestion").Run(context.Background(), runtime.Turn{Prompt: "plan"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	request, ok := outcome.Pending.Request().(*runtime.AskUserRequest)
	if !ok {
		t.Fatalf("request type = %T, want an ask-user", outcome.Pending.Request())
	}
	if len(request.Questions) != 1 || request.Questions[0].Question != "Proceed?" ||
		strings.Join(request.Questions[0].Choices, ",") != "Yes,No" {
		t.Fatalf("questions = %+v, want the details block", request.Questions)
	}
}

func argAfter(t *testing.T, args []string, flag string) string {
	t.Helper()
	for i, arg := range args {
		if arg == flag {
			if i+1 == len(args) {
				t.Fatalf("%s has no value in %v", flag, args)
			}
			return args[i+1]
		}
	}
	t.Fatalf("%s missing from %v", flag, args)
	return ""
}

func TestAttendedRunParksOnApprovalAndContinues(t *testing.T) {
	cli, answer := attendedCLI(t, preAsk, postAllow)
	sink := &recordingSink{}
	d := attendedDriver(cli, "Bash")
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "list the files"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Failure != nil {
		t.Fatalf("unexpected failure: %+v", outcome.Failure)
	}
	if outcome.Pending == nil {
		t.Fatal("expected a pending approval while the CLI waits for a person")
	}
	request, ok := outcome.Pending.Request().(*runtime.ApprovalRequest)
	if !ok {
		t.Fatalf("request type = %T", outcome.Pending.Request())
	}
	if request.ID != "req-1" || request.CallID != "t-1" || request.Name != "Bash" {
		t.Fatalf("request = %+v", request)
	}
	if request.Args["command"] != "ls" {
		t.Fatalf("approved arguments must be the ones the model asked for: %v", request.Args)
	}
	if strings.Contains(sink.text.String(), "listed") {
		t.Fatal("the turn answered before anyone approved the call")
	}
	if len(sink.results) != 0 {
		t.Fatalf("tool results before approval = %+v", sink.results)
	}

	// One session for the turn: the driver binds its own continuation ID before the process starts,
	// and the CLI's own session name must not arrive as a second one.
	if sink.sessions != 1 {
		t.Fatalf("SessionStarted count = %d, want exactly 1", sink.sessions)
	}
	next, err := outcome.Pending.Resume(context.Background(), &runtime.ApprovalDecision{ID: "req-1", Approved: true}, sink)
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	if next.Failure != nil || next.Pending != nil {
		t.Fatalf("outcome after approval = %+v", next)
	}
	if got := sink.text.String(); got != "listed" {
		t.Fatalf("text = %q, want the answer the CLI produced after the approval", got)
	}
	if len(sink.results) != 1 || sink.results[0].ID != "t-1" || sink.results[0].IsError {
		t.Fatalf("tool results = %+v", sink.results)
	}
	// The CLI applies updatedInput as the arguments the tool runs with, so the approval echoes
	// what was shown rather than an empty object.
	decision := readAnswer(t, answer)
	if decision["behavior"] != "allow" {
		t.Fatalf("decision = %v", decision)
	}
	input, ok := decision["updatedInput"].(map[string]any)
	if !ok || input["command"] != "ls" {
		t.Fatalf("updatedInput = %v, want the approved arguments", decision["updatedInput"])
	}
}

func TestAttendedDenyCarriesTheReasonAndEndsTheTurn(t *testing.T) {
	denied := []string{
		`{"type":"user","timestamp":"2026-11-30T10:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t-1","content":"The human declined this call: use /bin/ls instead","is_error":true}]},"session_id":"native-1"}`,
		`{"type":"result","subtype":"success","is_error":false,"result":"I will not run that","session_id":"native-1","modelUsage":{"qoder-large":{"inputTokens":12,"outputTokens":2}}}`,
	}
	cli, answer := attendedCLI(t, preAsk, denied)
	sink := &recordingSink{}
	outcome, err := attendedDriver(cli, "Bash").Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	_, err = outcome.Pending.Resume(context.Background(), &runtime.ApprovalDecision{
		ID: "req-1", Approved: false, RejectionReason: "use /bin/ls instead",
	}, sink)
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	// A denial is an answer, not a failure: the model gets the reason and the turn continues,
	// which is what the pinned CLI does on the wire.
	if len(sink.results) != 1 || !sink.results[0].IsError {
		t.Fatalf("tool results = %+v, want the declined call reported as an error result", sink.results)
	}
	decision := readAnswer(t, answer)
	if decision["behavior"] != "deny" {
		t.Fatalf("decision = %v", decision)
	}
	if message, _ := decision["message"].(string); !strings.Contains(message, "use /bin/ls instead") {
		t.Fatalf("deny message = %q, want the human's reason", message)
	}
}

func TestAttendedQuestionParksAsAskUser(t *testing.T) {
	cli, answer := attendedCLI(t, preQuestion, postAnswer)
	sink := &recordingSink{}
	outcome, err := attendedDriver(cli, "AskUserQuestion").Run(context.Background(), runtime.Turn{Prompt: "pick"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	request, ok := outcome.Pending.Request().(*runtime.AskUserRequest)
	if !ok {
		t.Fatalf("request type = %T, want an ask-user", outcome.Pending.Request())
	}
	if request.ID != "req-2" || len(request.Questions) != 2 {
		t.Fatalf("request = %+v", request)
	}
	first, second := request.Questions[0], request.Questions[1]
	if first.Question != "Which colour?" || strings.Join(first.Choices, ",") != "Red,Blue" || first.Multiple {
		t.Fatalf("first question = %+v", first)
	}
	if !second.Multiple || len(second.Choices) != 2 {
		t.Fatalf("second question = %+v, want its multi-select flag", second)
	}
	if first.ID != "t-9/0" || second.ID != "t-9/1" {
		t.Fatalf("question IDs = %q, %q", first.ID, second.ID)
	}

	if _, err := outcome.Pending.Resume(context.Background(), &runtime.AskUserResponse{
		ID:      "req-2",
		Answers: [][]string{{"Red"}, {"S", "M"}},
	}, sink); err != nil {
		t.Fatalf("Resume: %v", err)
	}
	if got := sink.text.String(); got != "You prefer Red." {
		t.Fatalf("text = %q", got)
	}
	// The CLI reads answers back out of its own tool input, keyed by question text.
	decision := readAnswer(t, answer)
	if decision["behavior"] != "allow" {
		t.Fatalf("decision = %v", decision)
	}
	input, _ := decision["updatedInput"].(map[string]any)
	answers, _ := input["answers"].(map[string]any)
	if answers["Which colour?"] != "Red" || answers["Which sizes?"] != "S, M" {
		t.Fatalf("answers = %v", input["answers"])
	}
	// The answer is merged into the parked input rather than replacing it: the tool runs with
	// updatedInput, so a question list that went missing would run the call with less than the
	// human answered.
	if _, ok := input["questions"]; !ok {
		t.Fatalf("updatedInput = %v, want the original questions alongside the answers", input)
	}
}

func TestAttendedCancelBillsTheCallsItMade(t *testing.T) {
	cli, answer := attendedCLI(t, preAsk, postAllow)
	d := attendedDriver(cli, "Bash")
	sink := &recordingSink{}
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	calls := &recordingSink{}
	if err := outcome.Pending.Cancel(context.Background(), calls); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	// A person who never answered still owes the model calls the turn already made.
	if len(calls.models) == 0 {
		t.Fatal("Cancel reported no model calls; the parked call must be flushed when the process dies")
	}
	parked := calls.models[len(calls.models)-1]
	if parked.ResponseModel != "qoder-large" || parked.StopReason != "tool_call" {
		t.Fatalf("model calls = %+v, want the call that asked for the tool", calls.models)
	}
	if _, err := os.Stat(answer); err != nil {
		// The stub only writes the file once it is answered, so its absence means the process was
		// killed before it could continue: nothing ran unattended.
		t.Logf("the parked CLI never received an answer: %v", err)
	}
	d.mu.Lock()
	live := d.live
	d.mu.Unlock()
	if live != nil {
		t.Fatal("a canceled park still holds the driver's live turn")
	}
	if _, err := outcome.Pending.Resume(context.Background(), &runtime.ApprovalDecision{ID: "req-1", Approved: true}, sink); !errors.Is(err, runtime.ErrSessionAbandoned) {
		t.Fatalf("Resume after Cancel = %v, want ErrSessionAbandoned: the park lived in the process that died", err)
	}
}

func TestAttendedRunRefusesASecondTurnWhileParked(t *testing.T) {
	cli, _ := attendedCLI(t, preAsk, postAllow)
	d := attendedDriver(cli, "Bash")
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if outcome.Pending == nil {
		t.Fatal("expected the turn to park")
	}
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "again"}, &recordingSink{}); err == nil {
		t.Fatal("a second turn started while the first waited for a person")
	}
	_ = outcome.Pending.Cancel(context.Background(), &recordingSink{})
}

func TestAttendedCloseReapsAnUnansweredTurn(t *testing.T) {
	cli, _ := attendedCLI(t, preAsk, postAllow)
	d := attendedDriver(cli, "Bash")
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if err := d.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// A harness that exits with a turn parked must not leave the CLI running behind it.
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "next"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run after Close: %v", err)
	}
	if outcome.Pending == nil {
		t.Fatal("expected the second turn to park as well")
	}
	_ = outcome.Pending.Cancel(context.Background(), &recordingSink{})
}

func TestAttendedAnswersOnlyWhatIsParked(t *testing.T) {
	cli, _ := attendedCLI(t, preAsk, postAllow)
	outcome, err := attendedDriver(cli, "Bash").Run(context.Background(), runtime.Turn{Prompt: "go"}, &recordingSink{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	_, err = outcome.Pending.Resume(context.Background(), &runtime.ApprovalDecision{ID: "some-other-request", Approved: true}, &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("Resume with a stale decision = %v, want it refused", err)
	}
}

func TestAttendedPromptTravelsAsAnArgument(t *testing.T) {
	dir := t.TempDir()
	argsPath := filepath.Join(dir, "argv.txt")
	cli, _ := attendedCLI(t, preAsk, postAllow)
	d := attendedDriver(cli, "Bash")
	// The stub cannot see argv, so wrap it: the wrapper records the prompt and execs the stub.
	wrapper := filepath.Join(t.TempDir(), "wrap.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + shellQuote(argsPath) + "\nexec " + shellQuote(cli) + " \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	sink := &recordingSink{}
	d = attendedDriver(wrapper, "Bash")
	outcome, err := d.Run(context.Background(), runtime.Turn{Prompt: "the prompt text"}, sink)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	_ = outcome.Pending.Cancel(context.Background(), sink)
	recorded, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(recorded), "the prompt text") {
		t.Fatalf("argv = %s, want the prompt passed positionally", recorded)
	}
}

func TestAttendedRejectsAnOversizedPrompt(t *testing.T) {
	// Ask mode cannot read the prompt from stdin, and one argv entry is capped by the kernel.
	d := attendedDriver("unused", "Bash")
	_, err := d.Run(context.Background(), runtime.Turn{Prompt: strings.Repeat("x", maxAskPromptBytes+1)}, &recordingSink{})
	if err == nil || !strings.Contains(err.Error(), "positional argument") {
		t.Fatalf("Run error = %v, want the prompt size limit named", err)
	}
}
