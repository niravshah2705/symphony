package config

import (
	"strings"
	"testing"
)

// A `byo` Harness is handed the kagent ADK document rather than the compiler's strict one, so these
// cases are the boot path of every gemini Actor: Load must accept the bundle, project the fields the
// driver renders, and refuse a document that is neither shape.

const strictDocument = `{
	"version": 1,
	"executable": "gemini",
	"expected_version": "0.71.1",
	"strict_version": true,
	"control_plane_url": "https://cp.example",
	"model": "gemini-3-pro",
	"system_prompt": "be concise",
	"max_event_bytes": 16777216,
	"max_stderr_bytes": 65536,
	"interrupt_grace_millis": 2000
}`

const adkDocument = `{
	"runtime": {"name": "test-agent-gemini-worker", "namespace": "org-test",
	            "control_plane_url": "http://kagent-control-plane.kagent.svc", "log_level": "debug"},
	"agent": {"name": "test-agent-gemini-worker",
	          "instruction": "You are a concise coding agent. Plan, then act.\n",
	          "model": {"model": "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
	                    "headers": {"x-fleet-org-id": "org-1"}}},
	"token_propagation": {"unmodeled": true}
}`

func TestFromADKMapsBundleFields(t *testing.T) {
	cfg, err := FromADK([]byte(adkDocument))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	if cfg.Executable != "gemini" {
		t.Errorf("executable = %q, want the image's CLI", cfg.Executable)
	}
	if cfg.Version != Version {
		t.Errorf("version = %d, want %d", cfg.Version, Version)
	}
	if cfg.Model != "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" {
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

// Unlike opencode, which cannot declare a provider without being named a model, gemini runs a turn
// with the CLI's own default selection. Rejecting the bundle here would fail the Actor at boot over
// a configuration the CLI accepts.
func TestFromADKWithoutAModelKeepsTheCLIDefault(t *testing.T) {
	cfg, err := FromADK([]byte(`{"agent":{"instruction":"be concise"}}`))
	if err != nil {
		t.Fatalf("FromADK: %v", err)
	}
	if cfg.Model != "" || cfg.SystemPrompt != "be concise" {
		t.Fatalf("projection = %+v, want an empty model and the instruction carried", cfg)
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
	if source != "gemini" || cfg.Model != "gemini-3-pro" {
		t.Fatalf("Load(strict) = source %q config %+v", source, cfg)
	}
	if _, adkSource, err := Load([]byte(adkDocument)); err != nil {
		t.Fatalf("Load(ADK): %v", err)
	} else if adkSource != "adk" {
		t.Fatalf("Load(ADK) source = %q, want adk", adkSource)
	}
	if _, _, err := Load([]byte(`{"version":2,"executable":"gemini"}`)); err == nil {
		t.Fatal("expected an unsupported version to fail with no ADK fallback")
	}
	if _, _, err := Load([]byte(`garbage`)); err == nil {
		t.Fatal("expected invalid JSON to fail with no ADK fallback")
	}
}
