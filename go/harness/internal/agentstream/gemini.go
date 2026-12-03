package agentstream

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

// Gemini CLI's stream-json vocabulary is its own, not the Claude Code one:
// type init|message|tool_use|tool_result|error|result, each with a timestamp, and
// token totals only in the terminal result. Confirmed against the pinned CLI
// (0.68.0), where StreamJsonFormatter.emitEvent writes these objects at every
// emission site.

type geminiEvent struct {
	Type      string `json:"type"`
	Timestamp string `json:"timestamp"`
	SessionID string `json:"session_id"`
	Model     string `json:"model"`
	Role      string `json:"role"`
	Content   string `json:"content"`
	// tool_use
	ToolName string         `json:"tool_name"`
	ToolID   string         `json:"tool_id"`
	Params   map[string]any `json:"parameters"`
	// tool_result
	Status string `json:"status"`
	Output any    `json:"output"`
	Error  *struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
	// error
	Severity string `json:"severity"`
	Message  string `json:"message"`
	// result
	Stats *geminiStats `json:"stats"`
}

// geminiStats is the SessionMetrics summary convertToStreamStats builds for the result event.
type geminiStats struct {
	InputTokens  int64 `json:"input_tokens"`
	OutputTokens int64 `json:"output_tokens"`
	DurationMs   int64 `json:"duration_ms"`
	ToolCalls    int64 `json:"tool_calls"`
	Models       map[string]struct {
		InputTokens  int64 `json:"input_tokens"`
		OutputTokens int64 `json:"output_tokens"`
		Cached       int64 `json:"cached"`
	} `json:"models"`
}

type geminiParser struct {
	dialect  string
	terminal bool
	open     map[string]string
	stats    *geminiStats
}

// ParseGemini reads a Gemini CLI --output-format stream-json transcript and emits the
// normalized events as they become known.
//
// Gemini reports no per-request usage: the token totals arrive once, aggregated per model, in the
// terminal result. Those totals are emitted as usage-only model calls, so the turn's tokens and
// its execute_tool spans are recorded without a chat span claiming they were one request.
func ParseGemini(ctx context.Context, r io.Reader, in Input, emit func(Event) error) error {
	if in.MaxEventBytes <= 0 {
		return fmt.Errorf("max event bytes must be positive")
	}
	p := &geminiParser{dialect: cmp.Or(in.Dialect, "gemini"), open: map[string]string{}}
	done := make(chan struct{})
	defer close(done)
	for item := range readStamped(r, in.MaxEventBytes, done, p.dialect) {
		if len(bytes.TrimSpace(item.line)) > 0 {
			if parseErr := p.parseLine(item.line, emit); parseErr != nil {
				return parseErr
			}
		}
		if item.err == io.EOF {
			break
		}
		if item.err != nil {
			return errors.Join(fmt.Errorf("read %s event: %w", p.dialect, item.err))
		}
	}
	if !p.terminal {
		return fmt.Errorf("%s process exited without a terminal result event", p.dialect)
	}
	return nil
}

func (p *geminiParser) parseLine(line []byte, emit func(Event) error) error {
	var event geminiEvent
	if err := json.Unmarshal(line, &event); err != nil {
		return fmt.Errorf("decode %s event: %w", p.dialect, err)
	}
	switch event.Type {
	case "init":
		return emit(Event{Kind: EventSessionStarted, SessionID: event.SessionID})
	case "message":
		if event.Role != "assistant" || event.Content == "" {
			// The CLI echoes the user prompt as a message; it is not part of the answer.
			return nil
		}
		return emit(Event{Kind: EventTextDelta, Text: event.Content})
	case "tool_use":
		if event.ToolID == "" || event.ToolName == "" {
			return fmt.Errorf("%s tool call has no id or name", p.dialect)
		}
		if _, ok := p.open[event.ToolID]; ok {
			return fmt.Errorf("%s tool call %q reported twice", p.dialect, event.ToolID)
		}
		p.open[event.ToolID] = event.ToolName
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "started",
			ToolID: event.ToolID, ToolName: event.ToolName, Metadata: event.Params,
		})
	case "tool_result":
		name, ok := p.open[event.ToolID]
		if !ok {
			return fmt.Errorf("%s tool result %q has no tool call", p.dialect, event.ToolID)
		}
		delete(p.open, event.ToolID)
		result := event.Output
		if event.Error != nil {
			result = event.Error.Message
		}
		return emit(Event{
			Kind: EventToolActivity, ToolPhase: "completed",
			ToolID: event.ToolID, ToolName: name, ToolResult: result,
			ToolError: event.Status == "error",
		})
	case "error":
		// A warning is a note about the turn, not its outcome: the run still ends with a result.
		if event.Severity != "error" {
			return nil
		}
		return fmt.Errorf("%s stream reported an error: %s", p.dialect, event.Message)
	case "result":
		p.terminal = true
		if err := p.emitUsage(event.Stats, emit); err != nil {
			return err
		}
		if event.Status == "success" {
			return emit(Event{Kind: EventCompleted, SessionID: event.SessionID})
		}
		message := "gemini execution failed"
		if event.Error != nil {
			message = cmp.Or(event.Error.Message, message)
		}
		return emit(Event{Kind: EventFailed, SafeMessage: message})
	}
	return nil
}

func (p *geminiParser) emitUsage(stats *geminiStats, emit func(Event) error) error {
	if stats == nil {
		return nil
	}
	p.stats = stats
	models := make([]string, 0, len(stats.Models))
	for model := range stats.Models {
		models = append(models, model)
	}
	sort.Strings(models)
	for _, model := range models {
		usage := stats.Models[model]
		if usage.InputTokens+usage.OutputTokens == 0 {
			continue
		}
		call := runtime.ModelCall{
			RequestModel: model, ResponseModel: model, UsageOnly: true,
			InputTokens:     usage.InputTokens,
			OutputTokens:    usage.OutputTokens,
			CacheReadTokens: usage.Cached,
		}
		if err := emit(Event{Kind: EventModelCall, ModelCall: &call}); err != nil {
			return err
		}
	}
	return nil
}
