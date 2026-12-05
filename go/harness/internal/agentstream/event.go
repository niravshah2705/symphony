// Package agentstream turns an agent CLI's machine-readable stdout stream into
// the shared Harness runtime events that carry tool calls, reasoning, and model
// calls.
//
// Each dialect is one file: ParseClaude reads the Claude Code stream-json
// vocabulary, which the CLIs derived from it also speak, and ParseGemini,
// ParsePi, ParseOpencode, ParseDeepseek, and ParseGoose read the JSONL each of
// those CLIs writes. Drivers keep process supervision; this package keeps only
// the event contract, so a trace shows the same execute_tool and chat spans
// whichever runtime produced them.
package agentstream

import "github.com/niravshah2705/symphony/go/harness/runtime"

type EventKind string

const (
	EventSessionStarted EventKind = "session_started"
	EventTextDelta      EventKind = "text_delta"
	// EventReasoning is a thinking block: text the CLI reports as the model's own
	// reasoning. It is never folded into EventTextDelta, which is the answer.
	EventReasoning    EventKind = "reasoning"
	EventToolActivity EventKind = "tool_activity"
	EventCompleted    EventKind = "completed"
	EventFailed       EventKind = "failed"
	EventModelCall    EventKind = "model_call"
	EventDeferred     EventKind = "deferred"
)

// Event is the normalized stream vocabulary a driver consumes. Vendor parsing
// details stay in the dialect files and are normalized before reaching shared
// runtime code.
type Event struct {
	Kind      EventKind
	SessionID string
	Text      string
	ToolID    string
	ToolName  string
	ToolPhase string
	// ParentToolID is the subagent-spawning call whose subagent started the tool.
	ParentToolID string
	ToolResult   any
	ToolError    bool
	Metadata     map[string]any
	SafeMessage  string
	Deferred     *DeferredTool
	ModelCall    *runtime.ModelCall
}

// DeferredTool is a native deferred_tool_use payload, before execution: the
// stream paused because the tool needs an answer the runtime has to supply.
type DeferredTool struct {
	ID    string         `json:"id"`
	Name  string         `json:"name"`
	Input map[string]any `json:"input"`
}
