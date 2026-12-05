// Package config defines the versioned, non-secret Gemini Harness runtime
// configuration shared by its compiler and Actor entrypoint.
// EXPERIMENTAL SCAFFOLD: GEMINI_API_KEY / GOOGLE_API_KEY; Vertex via GOOGLE_GENAI_USE_VERTEXAI + GOOGLE_CLOUD_PROJECT.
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
	// PinnedGeminiVersion is the gemini release the Dockerfile installs by default.
	// It is asserted at runtime: the image installs exactly this version and Validate
	// fails a turn if `--version` does not report it.
	PinnedGeminiVersion = "0.71.1"
	// HomeEnvName relocates Gemini CLI state. gemini reads it as the user's home
	// rather than as its own directory: history, projects and the settings file land
	// under $GEMINI_CLI_HOME/.gemini, exactly where they would under $HOME. Pointing
	// it at the Actor's durable directory is what makes a settings file the adapter
	// writes one the CLI loads, and keeps a resumed Actor on its own history.
	HomeEnvName = "GEMINI_CLI_HOME"
	// SystemPromptEnvName names a markdown file that replaces the CLI's built-in
	// system prompt. gemini has no --system-prompt flag, so the compiled
	// instruction travels as a path the adapter materializes; the CLI fails the run
	// with "missing system prompt file" if it is set to a path that does not exist.
	SystemPromptEnvName = "GEMINI_SYSTEM_MD"
)

// SettingsJSON is the settings document the adapter writes to
// $GEMINI_CLI_HOME/.gemini/settings.json, the path gemini reports errors against.
// general.enableAutoUpdate is the CLI's only update opt-out — gemini reads no
// environment variable for it — and disabling it keeps a pinned image from
// upgrading itself out from under Validate's version assertion.
const SettingsJSON = `{"general":{"enableAutoUpdate":false}}` + "\n"

// OwnsEnvironment reports whether the compiler or adapter reserves name for
// Gemini runtime configuration. Harness authors cannot override these values.
func OwnsEnvironment(name string) bool {
	switch name {
	case HomeEnvName, SystemPromptEnvName:
		return true
	default:
		return false
	}
}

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
		Version: Version, Executable: "gemini",
		ExpectedVersion: PinnedGeminiVersion, StrictVersion: true,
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
// the image, which installs exactly PinnedGeminiVersion — so the strict pin is not asserted here and
// driver.Validate still checks the CLI reports an installed version. The bundle names a model and
// its headers but carries no credential or base URL: a BYO Harness has no valueFrom, so the Actor
// is handed an inert key placeholder and kagent's EgressPolicy substitutes the tenant's LiteLLM
// virtual key at the gateway.
//
// The instruction lands on SystemPrompt even though gemini has no --system-prompt flag, because
// that is the field the adapter materializes into the file named by GEMINI_SYSTEM_MD. Dropping it
// here would run every turn with the CLI's own persona.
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
	cfg.SystemPrompt = doc.Instruction()
	// A bundle that names no model keeps the CLI's default: gemini selects from its own
	// provider catalog, so an absent --model is a working configuration rather than a
	// misdeclared one.
	cfg.Model = doc.ModelID()
	// RuntimeTelemetry stays zero: a span may only name a runtime the weaver registry knows, and it
	// has no gemini entry. A partial identity would also fail Config.Validate, which requires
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
		return cfg, "gemini", nil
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
