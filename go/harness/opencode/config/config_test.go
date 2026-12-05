package config

import (
	"strings"
	"testing"
)

const strictDocument = `{
	"version": 1,
	"executable": "opencode",
	"expected_version": "1.19.6",
	"strict_version": true,
	"control_plane_url": "https://cp.example",
	"model": "mock-gpt",
	"max_event_bytes": 16777216,
	"max_stderr_bytes": 65536,
	"interrupt_grace_millis": 2000
}`

const adkDocument = `{
	"runtime": {"name": "test-agent-opencode-worker", "namespace": "org-test",
	            "control_plane_url": "http://kagent-control-plane.kagent.svc", "log_level": "debug",
	            "gateway_url": "http://gateway.example"},
	"agent": {"name": "test-agent-opencode-worker",
	          "description": "Fleet coding workflow (OpenCode runtime)",
	          "instruction": "You are a concise coding agent. Plan, then act.\n",
	          "model": {"model": "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
	                    "headers": {"x-fleet-org-id": "org-1"}}},
	"token_propagation": {"unmodeled": true}
}`

func TestParseAcceptsStrictDocument(t *testing.T) {
	cfg, err := Parse([]byte(strictDocument))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if cfg.Executable != "opencode" || !cfg.StrictVersion || cfg.Model != "mock-gpt" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

func TestParseRejectsUnknownField(t *testing.T) {
	if _, err := Parse([]byte(`{"version":1,"executable":"opencode","nope":true}`)); err == nil {
		t.Fatal("expected strict Parse to reject an unknown field")
	}
}

// opencode takes no --system-prompt argument, but the instruction is not discarded: the adapter
// turns SystemPrompt into the prompt of the named agent in the generated opencode.json, which is the
// channel the CLI has. So a compiler document may declare one, and rejecting it here would
// silently un-compile a template's instructions.
func TestParseCarriesSystemPrompt(t *testing.T) {
	cfg, err := Parse([]byte(strings.Replace(strictDocument, `"model": "mock-gpt",`, `"model": "mock-gpt", "system_prompt": "be concise",`, 1)))
	if err != nil {
		t.Fatalf("Parse rejected an instruction: %v", err)
	}
	if cfg.SystemPrompt != "be concise" {
		t.Errorf("system_prompt = %q, want it carried to the generated agent", cfg.SystemPrompt)
	}
}

func TestFromADKMapsBundleFields(t *testing.T) {
	cfg, err := FromADK([]byte(adkDocument))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	if cfg.Executable != "opencode" {
		t.Errorf("executable = %q, want the image's CLI", cfg.Executable)
	}
	if cfg.Version != Version {
		t.Errorf("version = %d, want %d", cfg.Version, Version)
	}
	if cfg.Model != "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" {
		t.Errorf("model = %q", cfg.Model)
	}
	if !strings.HasPrefix(cfg.SystemPrompt, "You are a concise coding agent") {
		t.Errorf("system_prompt = %q, want the ADK instruction carried into the generated agent", cfg.SystemPrompt)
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

func TestFromADKRejectsForeignAndIncompleteDocuments(t *testing.T) {
	if _, err := FromADK([]byte(strictDocument)); err == nil {
		t.Fatal("expected an ADK read of a strict document to fail")
	}
	if _, err := FromADK([]byte(`{"runtime":{"log_level":"verbose"}}`)); err == nil {
		t.Fatal("expected an invalid log_level to fail validation")
	}
	// The adapter can only declare a model it has been named, so a bundle without one
	// must fail the boot instead of falling through to whatever the CLI defaults to.
	if _, err := FromADK([]byte(`{"runtime":{"log_level":"info"},"agent":{"instruction":"x"}}`)); err == nil {
		t.Fatal("expected an ADK config with no model to be rejected")
	}
	if _, err := FromADK([]byte(`{"version":1}`)); err == nil {
		t.Fatal("expected a document naming neither half to be rejected")
	}
}

func TestLoadPrefersStrictAndFallsBackToADK(t *testing.T) {
	cfg, source, err := Load([]byte(strictDocument))
	if err != nil {
		t.Fatalf("Load(strict): %v", err)
	}
	if source != "opencode" || cfg.Model != "mock-gpt" {
		t.Fatalf("Load(strict) = source %q config %+v", source, cfg)
	}
	if _, adkSource, err := Load([]byte(adkDocument)); err != nil {
		t.Fatalf("Load(ADK): %v", err)
	} else if adkSource != "adk" {
		t.Fatalf("Load(ADK) source = %q, want adk", adkSource)
	}
	if _, _, err := Load([]byte(`{"version":2,"executable":"opencode"}`)); err == nil {
		t.Fatal("expected an unsupported version to fail with no ADK fallback")
	}
	if _, _, err := Load([]byte(`garbage`)); err == nil {
		t.Fatal("expected invalid JSON to fail with no ADK fallback")
	}
}

func TestOwnsEnvironmentReservesTheGeneratedConfigNames(t *testing.T) {
	for _, name := range []string{DisableUpdatesEnvName, ConfigPathEnvName, DisableProjectConfigEnvName,
		ModelKeyEnvName, ModelBaseURLEnvName} {
		if !OwnsEnvironment(name) {
			t.Errorf("OwnsEnvironment(%q) = false, want the adapter-owned name reserved", name)
		}
	}
	if OwnsEnvironment("PATH") || OwnsEnvironment("OPENCODE_DISABLE_AUTOUPDATEX") {
		t.Error("OwnsEnvironment must not match an unrelated name")
	}
}
