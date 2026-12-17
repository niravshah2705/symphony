package config

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

const strictDocument = `{
	"version": 1,
	"executable": "qodercli",
	"expected_version": "1.1.92",
	"strict_version": true,
	"control_plane_url": "https://cp.example",
	"model": "mock-gpt",
	"system_prompt": "be concise",
	"max_event_bytes": 16777216,
	"max_stderr_bytes": 65536,
	"interrupt_grace_millis": 2000
}`

const adkDocument = `{
	"runtime": {"name": "test-agent-qoder-worker", "namespace": "org-test",
	            "control_plane_url": "http://kagent-control-plane.kagent.svc", "log_level": "debug"},
	"agent": {"name": "test-agent-qoder-worker",
	          "instruction": "You are a concise coding agent. Plan, then act.\n",
	          "model": {"model": "openrouter/qwen/qwen3.8-flash",
	                    "headers": {"x-fleet-org-id": "org-1"}}},
	"token_propagation": {"unmodeled": true}
}`

func TestParseAcceptsStrictDocument(t *testing.T) {
	cfg, err := Parse([]byte(strictDocument))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if cfg.Executable != "qodercli" || !cfg.StrictVersion || cfg.Model != "mock-gpt" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

func TestParseRejectsUnknownField(t *testing.T) {
	if _, err := Parse([]byte(`{"version":1,"executable":"qodercli","nope":true}`)); err == nil {
		t.Fatal("expected strict Parse to reject an unknown field")
	}
}

func TestParseAcceptsAskTools(t *testing.T) {
	cfg, err := Parse([]byte(strings.Replace(strictDocument, `"model": "mock-gpt",`,
		`"model": "mock-gpt", "ask_tools": ["Bash", "Write", "mcp__kagent__*"],`, 1)))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if !cfg.Asking() {
		t.Fatal("ask_tools present but the config says it is unattended")
	}
}

func TestAskToolsRejectsWhatWouldSilentlyNotGate(t *testing.T) {
	cases := []struct {
		name     string
		askTools []string
		want     string
	}{
		{"empty rule", []string{""}, "tool rules"},
		{"padded rule", []string{" Bash "}, "tool rules"},
		{"rule with a space", []string{"Bash: echo hi"}, "tool rules"},
		{"duplicate rule", []string{"Bash", "Bash"}, "twice"},
		{"too many rules", repeat("Bash", maxAskTools+1), "at most"},
	}
	for _, tc := range cases {
		cfg := Production("mock-gpt", "instruction")
		cfg.AskTools = tc.askTools
		if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: Validate = %v, want it to mention %q", tc.name, err, tc.want)
		}
	}
}

func repeat(value string, count int) []string {
	out := make([]string, count)
	for i := range out {
		out[i] = value + string(rune('a'+i%26)) + string(rune('A'+i%26))
	}
	return out
}

func TestAskToolsRejectsAFlagItAlsoSets(t *testing.T) {
	// A second --permission-mode in argv wins by order, so an operator would believe a tool is
	// gated when the later flag bypassed it.
	for _, arg := range []string{"--permission-mode", "--settings", "--permission-prompt-tool", "--input-format"} {
		cfg := Production("mock-gpt", "instruction")
		cfg.AskTools = []string{"Bash"}
		cfg.ExtraArgs = []string{arg, "bypass_permissions"}
		if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "extra_args") {
			t.Fatalf("%s: Validate = %v, want the conflict named", arg, err)
		}
	}
}

func TestAskToolsFromEnvironment(t *testing.T) {
	cases := []struct {
		name        string
		document    []string
		environment []string
		want        []string
		wantErr     string
	}{
		// A BYO ADK bundle has no field for the ask list, so the default is what makes an
		// AskUserQuestion call park instead of erroring.
		{name: "unset", want: []string{AskUserToolRule}},
		{name: "a named list gates those tools", environment: []string{AskToolsEnvName + "=Bash,Write"}, want: []string{"Bash", "Write"}},
		{name: "spaces between rules are the operator's", environment: []string{AskToolsEnvName + "=Bash, Write"}, want: []string{"Bash", "Write"}},
		{name: "an empty value is the unattended escape hatch", environment: []string{AskToolsEnvName + "="}, want: nil},
		{name: "the environment outranks the document", document: []string{"Write"}, environment: []string{AskToolsEnvName + "=Bash"}, want: []string{"Bash"}},
		{name: "a rule with a flag is not a rule", environment: []string{AskToolsEnvName + "=Bash -y"}, wantErr: "tool rules"},
		{name: "the list cannot outgrow the flag", environment: []string{AskToolsEnvName + "=" + strings.Join(repeat("Tool", maxAskTools+1), ",")}, wantErr: "at most"},
	}
	for _, tc := range cases {
		cfg := Production("mock-gpt", "instruction")
		cfg.AskTools = tc.document
		err := cfg.ApplyEnvironment(tc.environment)
		if tc.wantErr != "" {
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("%s: ApplyEnvironment = %v, want it to mention %q", tc.name, err, tc.wantErr)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: ApplyEnvironment: %v", tc.name, err)
		}
		if !slices.Equal(cfg.AskTools, tc.want) {
			t.Fatalf("%s: ask_tools = %q, want %q", tc.name, cfg.AskTools, tc.want)
		}
		if cfg.Asking() != (len(tc.want) > 0) {
			t.Fatalf("%s: Asking = %v for %q", tc.name, cfg.Asking(), cfg.AskTools)
		}
	}
}

func TestFromADKLeavesTheAskListToTheEnvironment(t *testing.T) {
	// The bundle shape has no ask field: FromADK names nothing, and the attended default is
	// ApplyEnvironment's, so one place decides it.
	cfg, err := FromADK([]byte(adkDocument))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	if cfg.AskTools != nil {
		t.Fatalf("ask_tools = %q, want the bundle to name none", cfg.AskTools)
	}
	if err := cfg.ApplyEnvironment(nil); err != nil {
		t.Fatalf("ApplyEnvironment: %v", err)
	}
	if !slices.Equal(cfg.AskTools, []string{AskUserToolRule}) {
		t.Fatalf("ask_tools = %q, want the question tool gated by default", cfg.AskTools)
	}
}

func TestIsADKDocument(t *testing.T) {
	if IsADKDocument([]byte(strictDocument)) {
		t.Fatal("a strict document must not be classified as ADK")
	}
	if !IsADKDocument([]byte(adkDocument)) {
		t.Fatal("an ADK document was not classified as ADK")
	}
	if IsADKDocument([]byte(`[]`)) || IsADKDocument([]byte(`not json`)) {
		t.Fatal("a non-object or invalid document must not be classified as ADK")
	}
}

func TestFromADKMapsBundleFields(t *testing.T) {
	cfg, err := FromADK([]byte(adkDocument))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	if cfg.Executable != "qodercli" {
		t.Errorf("executable = %q, want the image's CLI", cfg.Executable)
	}
	if cfg.Version != Version {
		t.Errorf("version = %d, want %d", cfg.Version, Version)
	}
	if cfg.Model != "openrouter/qwen/qwen3.8-flash" {
		t.Errorf("model = %q", cfg.Model)
	}
	if !strings.HasPrefix(cfg.SystemPrompt, "You are a concise coding agent") {
		t.Errorf("system_prompt = %q", cfg.SystemPrompt)
	}
	if cfg.ControlPlaneURL != "http://kagent-control-plane.kagent.svc" {
		t.Errorf("control_plane_url = %q", cfg.ControlPlaneURL)
	}
	if cfg.LogLevel != "debug" {
		t.Errorf("log_level = %q", cfg.LogLevel)
	}
	if cfg.StrictVersion || cfg.ExpectedVersion != "" {
		t.Errorf("a BYO bundle must not assert the image pin: strict=%v expected=%q", cfg.StrictVersion, cfg.ExpectedVersion)
	}
	if cfg.MaxEventBytes <= 0 || cfg.MaxStderrBytes <= 0 || cfg.InterruptGraceMillis <= 0 {
		t.Errorf("production limits missing: %+v", cfg)
	}
	if cfg.RuntimeTelemetry.Runtime != "" || cfg.RuntimeTelemetry.AgentName != "" {
		t.Errorf("runtime telemetry must stay empty for an ADK bundle: %+v", cfg.RuntimeTelemetry)
	}
}

func TestFromADKMapsHttpToolsToMcpConfig(t *testing.T) {
	doc := `{
	"runtime": {"name": "a", "namespace": "ns", "control_plane_url": "http://cp"},
	"agent": {"name": "a", "instruction": "x",
	          "model": {"model": "m"},
	          "http_tools": [
	            {"params": {"url": "http://a2ui-tools.kagent.svc.cluster.local:8000/mcp"},
	             "tools": ["render_choices", "render_confirmation"]},
	            {"params": {"url": "http://webfetch.kagent.svc.cluster.local:8087/mcp",
	                       "headers": {"x-guard": "tok"}}},
	            {"params": {"url": ""}}
	          ]}}`
	cfg, err := FromADK([]byte(doc))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	i := slices.Index(cfg.ExtraArgs, "--mcp-config")
	if i == -1 || i+1 >= len(cfg.ExtraArgs) {
		t.Fatalf("extra_args missing --mcp-config: %v", cfg.ExtraArgs)
	}
	var parsed struct {
		MCPServers map[string]struct {
			Type    string            `json:"type"`
			URL     string            `json:"url"`
			Headers map[string]string `json:"headers"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal([]byte(cfg.ExtraArgs[i+1]), &parsed); err != nil {
		t.Fatalf("--mcp-config is not JSON: %v", err)
	}
	if len(parsed.MCPServers) != 2 {
		t.Fatalf("want the two url-bearing tools, got %v", parsed.MCPServers)
	}
	a2ui := parsed.MCPServers["a2ui-tools"]
	if a2ui.Type != "http" || !strings.Contains(a2ui.URL, ":8000/mcp") {
		t.Errorf("a2ui-tools = %+v", a2ui)
	}
	if parsed.MCPServers["webfetch"].Headers["x-guard"] != "tok" {
		t.Errorf("webfetch headers dropped: %+v", parsed.MCPServers["webfetch"])
	}
}

func TestFromADKRejectsForeignDocument(t *testing.T) {
	if _, err := FromADK([]byte(strictDocument)); err == nil {
		t.Fatal("expected an ADK read of a strict document to fail")
	}
	if _, err := FromADK([]byte(`{"runtime":{"log_level":"verbose"}}`)); err == nil {
		t.Fatal("expected an invalid log_level to fail validation")
	}
}

func TestLoadPrefersStrictAndFallsBackToADK(t *testing.T) {
	cfg, source, err := Load([]byte(strictDocument))
	if err != nil {
		t.Fatalf("Load(strict): %v", err)
	}
	if source != "qoder" || cfg.Model != "mock-gpt" {
		t.Fatalf("Load(strict) = source %q config %+v", source, cfg)
	}
	if _, adkSource, err := Load([]byte(adkDocument)); err != nil {
		t.Fatalf("Load(ADK): %v", err)
	} else if adkSource != "adk" {
		t.Fatalf("Load(ADK) source = %q, want adk", adkSource)
	}
	if _, _, err := Load([]byte(`{"version":2,"executable":"qodercli"}`)); err == nil {
		t.Fatal("expected an unsupported version to fail with no ADK fallback")
	}
	if _, _, err := Load([]byte(`garbage`)); err == nil {
		t.Fatal("expected invalid JSON to fail with no ADK fallback")
	}
}
