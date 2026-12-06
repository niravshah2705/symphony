package adapter

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

		"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/opencode/config"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const modelID = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"

type paths struct{ workspace, durable, ephemeral, envFile string }

func newPaths(t *testing.T) paths {
	t.Helper()
	directory := t.TempDir()
	return paths{
		workspace: filepath.Join(directory, "workspace"),
		durable:   filepath.Join(directory, "durable"),
		ephemeral: filepath.Join(directory, "ephemeral"),
		envFile:   filepath.Join(directory, "child-env.txt"),
	}
}

// stubCLI is an executable that records the environment it was launched with
// instead of talking to a model, so the test can assert what the adapter wired.
// It still has to emit one stream event: the driver reports a run that produced
// none as a failure.
func stubCLI(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cli.sh")
	body := "#!/bin/sh\nprintf 'config=%s\\nnoProject=%s\\napiKey=%s\\nbaseUrl=%s\\nnoUpdate=%s\\n' " +
		"\"${" + config.ConfigPathEnvName + "-}\" \"${" + config.DisableProjectConfigEnvName + "-}\" " +
		"\"${OPENAI_API_KEY-}\" \"${OPENAI_BASE_URL-}\" \"${" + config.DisableUpdatesEnvName + "-}\" " +
		"> \"$OPENCODE_TEST_ENV\"\n" +
		`printf '%s' '{"type":"text","timestamp":1,"sessionID":"ses_1","part":` +
		`{"id":"prt_1","messageID":"msg_1","sessionID":"ses_1","type":"text","text":"ok"}}'` + "\n"
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func strictConfig(t *testing.T, executable, model, instruction string) []byte {
	t.Helper()
	encoded, err := json.Marshal(map[string]any{
		"version": config.Version, "executable": executable,
		"expected_version": config.PinnedOpenCodeVersion, "strict_version": true,
		"control_plane_url": "https://cp.example", "model": model,
		"system_prompt":   instruction,
		"max_event_bytes": 1 << 20, "max_stderr_bytes": 1 << 16, "interrupt_grace_millis": 2000,
	})
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func configPath(dirs paths) string {
	return filepath.Join(dirs.durable, "opencode", config.ConfigFileName)
}

func readConfig(t *testing.T, dirs paths) document {
	t.Helper()
	contents, err := os.ReadFile(configPath(dirs))
	if err != nil {
		t.Fatalf("read %s: %v", config.ConfigFileName, err)
	}
	if info, err := os.Stat(configPath(dirs)); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o600 {
		t.Fatalf("config mode = %v, want owner-only", info.Mode().Perm())
	}
	var out document
	if err := json.Unmarshal(contents, &out); err != nil {
		t.Fatalf("decode generated config: %v\n%s", err, contents)
	}
	return out
}

// The generated config is the only place opencode learns where the model lives,
// and it is also the only place its instruction can go. Both must arrive without
// a value that belongs to the credential the EgressPolicy substitutes.
func TestNewMaterializesTheFleetProvider(t *testing.T) {
	dirs := newPaths(t)
	instruction := "You are a concise coding agent.\nQuote \"exactly\" this."
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "opencode", modelID, instruction),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  []string{"PATH=/bin:/usr/bin", "OPENAI_API_KEY=kagent-egress-placeholder"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	got := readConfig(t, dirs)
	if got.Model != config.ProviderID+"/"+modelID {
		t.Errorf("model = %q, want the fleet-scoped id", got.Model)
	}
	provider, ok := got.Provider[config.ProviderID]
	if !ok {
		t.Fatalf("provider block absent: %+v", got.Provider)
	}
	if provider.NPM != openAICompatibleNPM {
		t.Errorf("npm = %q, want the OpenAI-compatible SDK package", provider.NPM)
	}
	// References, never values: the model endpoint is the Actor's environment, and
	// the key in it is the inert placeholder the gateway replaces.
	if provider.Options.BaseURL != "{env:"+config.ModelBaseURLEnvName+"}" ||
		provider.Options.APIKey != "{env:"+config.ModelKeyEnvName+"}" {
		t.Errorf("options = %+v, want {env:…} references", provider.Options)
	}
	// The per-turn billing identity rides the same reference mechanism: the file names
	// the variables, the driver's per-turn spawn carries their values.
	if provider.Options.Headers["x-fleet-session-id"] != "{env:"+fleetenv.SessionEnvName+"}" ||
		provider.Options.Headers["x-fleet-harness-id"] != "{env:"+fleetenv.HarnessEnvName+"}" {
		t.Errorf("options.headers = %+v, want the fleet {env:…} bindings", provider.Options.Headers)
	}
	// The models key is the FULL alias, slashes included: the provider id is CLI
	// namespacing only, and LiteLLM routes on the string that reaches it.
	if _, ok := provider.Models[modelID]; !ok {
		t.Errorf("models = %v, want the full openrouter id as the key", provider.Models)
	}
	agent, ok := got.Agent[config.AgentID]
	if !ok {
		t.Fatalf("agent block absent: %+v", got.Agent)
	}
	if agent.Prompt != instruction {
		t.Errorf("agent prompt = %q, want the instruction carried verbatim", agent.Prompt)
	}
	if agent.Mode != "primary" {
		t.Errorf("agent mode = %q, want primary so --agent can select it", agent.Mode)
	}
	contents, err := os.ReadFile(configPath(dirs))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"kagent-egress-placeholder", "Bearer "} {
		if strings.Contains(string(contents), forbidden) {
			t.Fatalf("generated config contains %q", forbidden)
		}
	}
}

// opencode has no system-prompt flag, so an empty instruction means no agent: a
// blank prompt would override the CLI's own defaults for nothing.
func TestNewOmitsTheAgentWithoutAnInstruction(t *testing.T) {
	dirs := newPaths(t)
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "opencode", modelID, ""),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	got := readConfig(t, dirs)
	if len(got.Agent) != 0 {
		t.Errorf("agent block = %+v, want it omitted", got.Agent)
	}
	if _, ok := got.Provider[config.ProviderID].Models[modelID]; !ok {
		t.Error("the provider must still route the model")
	}
}

// A config with no model has nothing to declare, and a stale file from a
// previous boot would keep pointing the CLI at a model this turn never asked for.
func TestNewWritesNoConfigWithoutAModel(t *testing.T) {
	dirs := newPaths(t)
	if err := os.MkdirAll(filepath.Dir(configPath(dirs)), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configPath(dirs), []byte(`{"stale":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "opencode", "", "be concise"),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := os.Stat(configPath(dirs)); !os.IsNotExist(err) {
		t.Fatalf("stale config survived: err = %v", err)
	}
}

// The file is found only through the environment: cmd.Dir is the workspace, so
// without OPENCODE_CONFIG the generated provider would never be read, and
// without the disable flag a repository's own opencode.json could redirect it.
func TestNewPointsTheCLIAtTheGeneratedConfig(t *testing.T) {
	dirs := newPaths(t)
	d, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, stubCLI(t), modelID, "be concise"),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		// The child environment is the driver's whole environment, so the record
		// file has to be named in it.
		Environment: []string{"PATH=/bin:/usr/bin", "OPENCODE_TEST_ENV=" + dirs.envFile,
			"OPENAI_API_KEY=kagent-egress-placeholder",
			"OPENAI_BASE_URL=http://litellm.tenant.svc.cluster.local:4000/v1",
			config.DisableUpdatesEnvName + "=0"},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := d.Run(context.Background(), runtime.Turn{Prompt: "go"}, silentSink{}); err != nil {
		t.Fatalf("Run: %v", err)
	}
	contents, err := os.ReadFile(dirs.envFile)
	if err != nil {
		t.Fatalf("read child env: %v", err)
	}
	got := string(contents)
	for _, want := range []string{
		"config=" + configPath(dirs),
		"noProject=1",
		// The inert placeholder travels untouched: the adapter holds no credential
		// to inject, and EgressPolicy substitutes at the gateway.
		"apiKey=kagent-egress-placeholder",
		"baseUrl=http://litellm.tenant.svc.cluster.local:4000/v1",
		// Appended, not left at a harness author's value.
		"noUpdate=1",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("child environment =\n%s\nwant %q", got, want)
		}
	}
}

// The BYO path is the one that matters in-cluster: the ADK bundle's instruction
// must reach the agent prompt, since that is the only channel the CLI has.
func TestNewTakesTheRouteFromTheByoAdkDocument(t *testing.T) {
	dirs := newPaths(t)
	document := `{"runtime":{"name":"harness-opencode","namespace":"tenant-1",` +
		`"control_plane_url":"http://kagent-control-plane.kagent.svc"},` +
		`"agent":{"name":"agent-opencode-worker","instruction":"You are terse.\n",` +
		`"model":{"model":"` + modelID + `"}}}`
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(document),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	got := readConfig(t, dirs)
	if got.Agent[config.AgentID].Prompt != "You are terse." {
		t.Errorf("agent prompt = %q, want the bundle instruction", got.Agent[config.AgentID].Prompt)
	}
	if got.Model != config.ProviderID+"/"+modelID {
		t.Errorf("model = %q", got.Model)
	}
}

// silentSink discards the stream; this test asserts the child environment.
type silentSink struct{}

func (silentSink) SessionStarted(runtime.SessionStarted) error { return nil }
func (silentSink) TextDelta(runtime.TextDelta) error           { return nil }
func (silentSink) ReasoningDelta(runtime.ReasoningDelta) error { return nil }
func (silentSink) ToolCall(runtime.ToolCall) error             { return nil }
func (silentSink) ToolResult(runtime.ToolResult) error         { return nil }
func (silentSink) ModelCall(runtime.ModelCall)                 {}
