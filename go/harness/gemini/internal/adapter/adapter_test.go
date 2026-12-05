package adapter

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/gemini/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const instructions = "You are terse.\nNever answer with \"maybe\"."

func strictConfig(t *testing.T, executable, systemPrompt string) []byte {
	t.Helper()
	document, err := json.Marshal(config.Config{
		Version: config.Version, Executable: executable,
		Model: "gemini-2.5-pro", SystemPrompt: systemPrompt,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 16, InterruptGraceMillis: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	return document
}

// recordingSink is enough of runtime.EventSink to drive one stub turn: the tests
// here assert on what the child process saw, not on the events it emitted.
type recordingSink struct{}

func (recordingSink) SessionStarted(runtime.SessionStarted) error { return nil }
func (recordingSink) TextDelta(runtime.TextDelta) error           { return nil }
func (recordingSink) ReasoningDelta(runtime.ReasoningDelta) error { return nil }
func (recordingSink) ToolCall(runtime.ToolCall) error             { return nil }
func (recordingSink) ToolResult(runtime.ToolResult) error         { return nil }
func (recordingSink) ModelCall(runtime.ModelCall)                 {}

// stubCLI is a gemini stand-in that records the home and instruction variables and
// its own argv, then emits the two events a settled stream needs.
func stubCLI(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.sh")
	body := `#!/bin/sh
printf '%s\t%s\n' "home=${` + config.HomeEnvName + `-unset}" "md=${` + config.SystemPromptEnvName + `-unset}" > "$GEMINI_TEST_RECORD"
printf '%s\n' "$*" >> "$GEMINI_TEST_RECORD"
cat >/dev/null
printf '%s\n' '{"type":"init","session_id":"native-1"}' '{"type":"result","status":"success","stats":{"total_tokens":0,"models":{}}}'
`
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func runStubTurn(t *testing.T, dirs paths, systemPrompt string) string {
	t.Helper()
	record := filepath.Join(t.TempDir(), "record.txt")
	d, err := New(context.Background(), Input{
		ConfigJSON: strictConfig(t, stubCLI(t), systemPrompt),
		Workspace:  dirs.workspace, DurableDir: dirs.durable, EphemeralDir: dirs.ephemeral,
		Environment: []string{"PATH=/bin:/usr/bin", "GEMINI_TEST_RECORD=" + record},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, recordingSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	contents, err := os.ReadFile(record)
	if err != nil {
		t.Fatal(err)
	}
	return string(contents)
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

// TestNewMaterializesGeminiState covers the two channels gemini reads that have no
// command-line flag: the settings document under GEMINI_CLI_HOME and the instruction
// file named by GEMINI_SYSTEM_MD. Both must sit under the Actor's durable directory,
// because that is the only path a resumed Actor carries over.
func TestNewMaterializesGeminiState(t *testing.T) {
	dirs := newPaths(t)
	home := filepath.Join(dirs.durable, "gemini")
	if got := runStubTurn(t, dirs, instructions); !strings.Contains(got, "home="+home) {
		t.Fatalf("child environment = %q, want %s=%s", got, config.HomeEnvName, home)
	} else if !strings.Contains(got, "md="+filepath.Join(home, "system.md")) {
		t.Fatalf("child environment = %q, want %s to name the instruction file", got, config.SystemPromptEnvName)
	}

	settingsPath := filepath.Join(home, ".gemini", "settings.json")
	settings, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("read settings: %v", err)
	}
	if string(settings) != config.SettingsJSON {
		t.Fatalf("settings.json = %q, want the auto-update opt-out", settings)
	}
	prompt, err := os.ReadFile(filepath.Join(home, "system.md"))
	if err != nil {
		t.Fatalf("read instructions: %v", err)
	}
	if string(prompt) != instructions+"\n" {
		t.Fatalf("system.md = %q, want the instruction plus a trailing newline", prompt)
	}
	for _, file := range []string{settingsPath, filepath.Join(home, "system.md")} {
		if info, err := os.Stat(file); err != nil {
			t.Fatal(err)
		} else if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s mode = %v, want owner-only", file, info.Mode().Perm())
		}
	}
	if info, err := os.Stat(home); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o700 {
		t.Fatalf("Gemini home mode = %v, want owner-only", info.Mode().Perm())
	}
}

// TestNewRetiresAStaleInstructionFile: an empty configuration must leave no prompt
// behind, and must not name a missing file either — gemini fails a run whose
// GEMINI_SYSTEM_MD points at a path that does not exist.
func TestNewRetiresAStaleInstructionFile(t *testing.T) {
	dirs := newPaths(t)
	home := filepath.Join(dirs.durable, "gemini")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(home, "system.md")
	if err := os.WriteFile(path, []byte("an earlier organisation's instruction"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := runStubTurn(t, dirs, "   "); !strings.Contains(got, "md=unset") {
		t.Fatalf("child environment = %q, want %s unset for an empty instruction", got, config.SystemPromptEnvName)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("stale system.md survived a config with no instruction: %v", err)
	}
}

// TestRunPassesNoInstructionFlag pins the argv defect: gemini 0.68.0 rejects
// --system-prompt at argument parsing, and refuses an untrusted cwd — where the
// workspace always is — while silently downgrading yolo approval to default.
func TestRunPassesNoInstructionFlag(t *testing.T) {
	dirs := newPaths(t)
	got := runStubTurn(t, dirs, instructions)
	argv := strings.SplitN(strings.TrimSpace(got), "\n", 2)[1]
	if strings.Contains(argv, "--system-prompt") {
		t.Fatalf("argv = %q, want the instruction to travel only as a file", argv)
	}
	if strings.Contains(argv, instructions) || strings.Contains(argv, "terse") {
		t.Fatalf("argv = %q, want no instruction text in argv", argv)
	}
	for _, want := range []string{"--output-format stream-json", "--approval-mode yolo", "--skip-trust", "--model gemini-2.5-pro"} {
		if !strings.Contains(argv, want) {
			t.Fatalf("argv = %q, missing %q", argv, want)
		}
	}
}

// The byo door mounts this image with the ADK configuration document, not the
// compiler's strict one. Refusing it is what kept a bundle from booting past
// config decode, so acceptance is asserted on adapter.New — the call the Actor
// makes — and not only in the config package.
func TestNewAcceptsTheByoADKDocument(t *testing.T) {
	root := t.TempDir()
	document := `{"runtime":{"name":"harness-gemini","namespace":"tenant-1",` +
		`"control_plane_url":"http://kagent-control-plane.kagent.svc","log_level":"info"},` +
		`"agent":{"name":"agent-gemini-worker","instruction":"You are terse.\n",` +
		`"model":{"model":"openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"}}}`
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(document),
		Workspace:    root + "/workspace",
		DurableDir:   root + "/durable",
		EphemeralDir: root + "/ephemeral",
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
}

// The fallback is for ADK bundles, not for anything the strict shape rejects.
func TestNewRefusesADocumentThatIsNeitherShape(t *testing.T) {
	root := t.TempDir()
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(`{"executable":"/bin/true","unrelated":true}`),
		Workspace:    root + "/workspace",
		DurableDir:   root + "/durable",
		EphemeralDir: root + "/ephemeral",
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err == nil {
		t.Fatal("New accepted a document with neither a runtime nor an agent object")
	}
}
