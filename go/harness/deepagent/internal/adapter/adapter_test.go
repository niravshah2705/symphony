package adapter

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const instructions = "You are terse.\nNever answer with \"maybe\"."

func strictConfig(t *testing.T, executable, model, systemPrompt string) []byte {
	t.Helper()
	document, err := json.Marshal(config.Config{
		Version: config.Version, Executable: executable,
		Model: model, SystemPrompt: systemPrompt,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 16, InterruptGraceMillis: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	return document
}

// jsonString renders value as one JSON string literal, so a document embedded in
// a test keeps its quotes and newlines intact.
func jsonString(t *testing.T, value string) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

type paths struct {
	workspace, durable, ephemeral string
}

func newPaths(t *testing.T) paths {
	t.Helper()
	directory := t.TempDir()
	return paths{
		workspace: filepath.Join(directory, "workspace"),
		durable:   filepath.Join(directory, "durable"),
		ephemeral: filepath.Join(directory, "ephemeral"),
	}
}

func TestNewMaterializesInstructionsAsProfileAgentMd(t *testing.T) {
	dirs := newPaths(t)
	if _, err := New(context.Background(), Input{
		ConfigJSON: strictConfig(t, "deepagents-code", "gpt-4o", instructions),
		Workspace:  dirs.workspace, DurableDir: dirs.durable, EphemeralDir: dirs.ephemeral,
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	// The CLI reads instructions from no flag: the profile's AGENTS.md is the only
	// channel, and it must sit under the durable profile home.
	path := filepath.Join(dirs.durable, "deepagent", config.DefaultProfile, "AGENTS.md")
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	if got := string(contents); got != instructions+"\n" {
		t.Fatalf("AGENTS.md = %q, want the instruction plus a trailing newline", got)
	}
	if info, err := os.Stat(path); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o600 {
		t.Fatalf("AGENTS.md mode = %v, want owner-only", info.Mode().Perm())
	}
	if info, err := os.Stat(filepath.Join(dirs.durable, "deepagent")); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o700 {
		t.Fatalf("profile home mode = %v, want owner-only", info.Mode().Perm())
	}
}

func TestNewRetiresAStaleInstructionFile(t *testing.T) {
	dirs := newPaths(t)
	home := filepath.Join(dirs.durable, "deepagent", config.DefaultProfile)
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "AGENTS.md")
	if err := os.WriteFile(path, []byte("an earlier organisation's instruction"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(context.Background(), Input{
		ConfigJSON: strictConfig(t, "deepagents-code", "gpt-4o", "   "),
		Workspace:  dirs.workspace, DurableDir: dirs.durable, EphemeralDir: dirs.ephemeral,
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("stale AGENTS.md survived a config with no instruction: %v", err)
	}
}

func TestNewTakesInstructionsFromTheByoAdkDocument(t *testing.T) {
	dirs := newPaths(t)
	document := `{"runtime":{"name":"harness-deepagent","namespace":"tenant-1"},"agent":{"name":"agent-deepagent-worker","instruction":` +
		jsonString(t, instructions) + `,"model":{"model":"openrouter/deepseek/deepseek-chat"}}}`
	d, err := New(context.Background(), Input{
		ConfigJSON: []byte(document),
		Workspace:  dirs.workspace, DurableDir: dirs.durable, EphemeralDir: dirs.ephemeral,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	contents, err := os.ReadFile(filepath.Join(dirs.durable, "deepagent", config.DefaultProfile, "AGENTS.md"))
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	if string(contents) != instructions+"\n" {
		t.Fatalf("AGENTS.md = %q, want the ADK instruction", contents)
	}
	// The model id travels as one provider-qualified argument, never the instruction.
	args := strings.Join(d.Args("thread-1"), " ")
	if !strings.Contains(args, "-M openai:openrouter/deepseek/deepseek-chat") {
		t.Fatalf("Args() = %q, want the ADK model as an openai route", args)
	}
	if strings.Contains(args, "terse") || strings.Contains(args, "--system-prompt") {
		t.Fatalf("Args() = %q, want no instruction in argv", args)
	}
}

// textSink collects what a stub CLI printed so the adapter's environment can be
// observed through the child process rather than through unexported fields.
type textSink struct {
	text    strings.Builder
	thought strings.Builder
	session string
}

func (s *textSink) SessionStarted(e runtime.SessionStarted) error {
	s.session = e.ContinuationID
	return nil
}

// ReasoningDelta records thinking apart from the answer, so a test can assert
// the two never merge.
func (s *textSink) ReasoningDelta(e runtime.ReasoningDelta) error {
	s.thought.WriteString(e.Text)
	return nil
}

func (s *textSink) TextDelta(e runtime.TextDelta) error { s.text.WriteString(e.Text); return nil }
func (s *textSink) ToolCall(runtime.ToolCall) error     { return nil }
func (s *textSink) ToolResult(runtime.ToolResult) error { return nil }
func (s *textSink) ModelCall(runtime.ModelCall)         {}

func TestNewHardensTheRuntimeEnvironment(t *testing.T) {
	dirs := newPaths(t)
	stub := filepath.Join(t.TempDir(), "cli.sh")
	body := "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' " +
		"\"home=${" + config.ProfileHomeEnvName + "}\" " +
		"\"offline=${" + config.OfflineEnvName + "}\" " +
		"\"dotenv=${" + config.ReadProjectDotEnvEnvName + "}\" " +
		"\"memory=${" + config.MemoryAutoSaveEnvName + "}\" " +
		"\"autoUpdate=${" + config.AutoUpdateEnvName + "}\"\n" +
		"echo 'Thread: thread-1' >&2"
	if err := os.WriteFile(stub, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	d, err := New(context.Background(), Input{
		ConfigJSON: strictConfig(t, stub, "gpt-4o", instructions),
		Workspace:  dirs.workspace, DurableDir: dirs.durable, EphemeralDir: dirs.ephemeral,
		Environment: []string{"PATH=/bin:/usr/bin", "OPENAI_API_KEY=kagent-egress-placeholder",
			"OPENAI_BASE_URL=http://litellm.tenant.svc.cluster.local:4000/v1"},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	sink := &textSink{}
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, sink); err != nil {
		t.Fatalf("Run: %v", err)
	}
	got := sink.text.String()
	want := strings.Join([]string{
		"home=" + filepath.Join(dirs.durable, "deepagent"),
		"offline=1", "dotenv=0", "memory=0", "autoUpdate=0",
	}, "\n")
	for _, line := range strings.Split(want, "\n") {
		if !strings.Contains(got, line) {
			t.Fatalf("child environment = %q, want %q", got, line)
		}
	}
	if sink.session != "thread-1" {
		t.Fatalf("session = %q, want the CLI's own thread", sink.session)
	}
}
