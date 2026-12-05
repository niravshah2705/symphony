// Package config defines the versioned, non-secret Kilo Harness runtime
// configuration shared by its compiler and Actor entrypoint.
// EXPERIMENTAL SCAFFOLD: Claude/OpenAI-compatible provider env (proposed; verify upstream).
package config

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/niravshah2705/symphony/go/harness/internal/adkconfig"
	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

const (
	Version = 1
	// PinnedKiloVersion is the kilo release the Dockerfile installs by default.
	// It is asserted at runtime: the image installs exactly this version and Validate
	// fails a turn if `--version` does not report it.
	PinnedKiloVersion = "7.8.40"
)

// OwnsEnvironment reports whether the compiler or adapter reserves name for
// Kilo runtime configuration. Harness authors cannot override these values.
// kilo reserves none: its bundle reads no update-control variable (it is a
// separately installed CLI, updated by its own installer), so the pinned image
// plus Validate's version assertion is what guarantees the CLI a turn runs against.
func OwnsEnvironment(string) bool { return false }

type Config struct {
	MaxContentLength *int64   `json:"max_content_length,omitempty"`
	ControlPlaneURL  string   `json:"control_plane_url"`
	LogLevel         string   `json:"log_level,omitempty"`
	Version          int      `json:"version"`
	Executable       string   `json:"executable"`
	ExpectedVersion  string   `json:"expected_version"`
	StrictVersion    bool     `json:"strict_version"`
	Model            string   `json:"model,omitempty"`
	SystemPrompt     string   `json:"system_prompt,omitempty"`
	ExtraArgs        []string `json:"extra_args,omitempty"`
	// RuntimeTelemetry carries the compiler-owned span identity and content
	// capture policy. It is absent for standalone runs.
	RuntimeTelemetry     tracing.RuntimeTelemetry `json:"runtime_telemetry,omitzero"`
	MaxEventBytes        int                      `json:"max_event_bytes"`
	MaxStderrBytes       int                      `json:"max_stderr_bytes"`
	InterruptGraceMillis int                      `json:"interrupt_grace_millis"`
}

const maxEventBytes = 16 << 20

func Production(model, instruction string) Config {
	return Config{
		Version: Version, Executable: "kilo",
		ExpectedVersion: PinnedKiloVersion, StrictVersion: true,
		Model: model, SystemPrompt: instruction,
		MaxEventBytes: maxEventBytes, MaxStderrBytes: 64 << 10,
		InterruptGraceMillis: 2000,
	}
}

func Parse(b []byte) (Config, error) {
	var cfg Config
	dec := json.NewDecoder(strings.NewReader(string(b)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("decode config: %w", err)
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return Config{}, fmt.Errorf("decode config: trailing JSON value")
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// FromADK compiles a BYO ADK configuration document into a runtime Config. This image is mounted
// in-cluster as a kagent `byo` Harness, so the bootstrap document it is handed is the ADK one and
// this is the projection of it. The bundle carries no executable or version pin — those belong to
// the image, which installs exactly PinnedKiloVersion — so the strict pin is not asserted here and
// driver.Validate still checks the CLI reports an installed version. The bundle names a model and
// its headers but carries no credential or base URL: a BYO Harness has no valueFrom, so the Actor
// is handed an inert key placeholder and kagent's EgressPolicy substitutes the tenant's LiteLLM
// virtual key at the gateway.
//
// The instruction is deliberately not projected: kilo has no slot for a persona, neither a
// --system-prompt option nor a config file the adapter writes, and Config.Validate refuses
// one rather than let it look applied. A BYO bundle's instructions therefore do not reach a
// kilo run until its adapter materializes the named agent config that owns them.
func FromADK(b []byte) (Config, error) {
	doc, err := adkconfig.Decode(b)
	if err != nil {
		return Config{}, err
	}
	cfg := Production("", "")
	cfg.StrictVersion = false
	cfg.ExpectedVersion = ""
	cfg.ControlPlaneURL = doc.ControlPlaneURL()
	cfg.LogLevel = doc.LogLevel()
	// kilo expects the provider-qualified id and rejects one its own catalog does not list, so it
	// passes through verbatim; a bundle that names none leaves the CLI's default selection in place.
	cfg.Model = doc.ModelID()
	// RuntimeTelemetry stays zero: a span may only name a runtime the weaver registry knows, and it
	// has no kilo entry. A partial identity would also fail Config.Validate, which requires
	// runtime, agent name and namespace together.
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Load parses the bootstrap configuration document from either author,
// returning which shape was read so the entrypoint can log the path it took.
// A strict document is never silently reinterpreted: the ADK fallback only
// applies to a bundle that is unambiguously ADK-shaped.
func Load(b []byte) (Config, string, error) {
	cfg, err := Parse(b)
	if err == nil {
		return cfg, "kilo", nil
	}
	if !adkconfig.IsDocument(b) {
		return Config{}, "", err
	}
	adk, adkErr := FromADK(b)
	if adkErr != nil {
		return Config{}, "", fmt.Errorf("%w (ADK fallback also failed: %v)", err, adkErr)
	}
	return adk, "adk", nil
}

func (c Config) Validate() error {
	if c.MaxContentLength != nil && *c.MaxContentLength < 0 {
		return fmt.Errorf("max_content_length must be nonnegative")
	}
	switch c.LogLevel {
	case "", "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("log_level must be debug, info, warn, or error")
	}
	if c.Version != Version {
		return fmt.Errorf("unsupported config version %d (want %d)", c.Version, Version)
	}
	if strings.TrimSpace(c.Executable) == "" {
		return fmt.Errorf("executable is required")
	}
	if strings.TrimSpace(c.SystemPrompt) != "" {
		return fmt.Errorf("system_prompt is not supported: the kilo CLI has no such option, so instructions belong to a named agent in its config")
	}
	if c.StrictVersion && strings.TrimSpace(c.ExpectedVersion) == "" {
		return fmt.Errorf("expected_version is required when strict_version is enabled")
	}
	if c.MaxEventBytes <= 0 || c.MaxStderrBytes <= 0 || c.InterruptGraceMillis <= 0 {
		return fmt.Errorf("event, stderr, and interrupt grace limits must be positive")
	}
	return c.RuntimeTelemetry.Validate()
}

func (c Config) InterruptGrace() time.Duration {
	return time.Duration(c.InterruptGraceMillis) * time.Millisecond
}
