// Package config defines the versioned, non-secret OpenCode Harness runtime
// configuration shared by its compiler and Actor entrypoint.
// There is no upstream kagent `spec.opencode` key, so in-cluster this image is
// mounted as a `byo` Harness and the bootstrap document is the ADK one, which
// Load accepts alongside the compiler's strict shape. opencode reads neither a
// model endpoint nor an instruction from argv: both arrive in a generated
// opencode.json, which the adapter materializes from these fields.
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
	// PinnedOpenCodeVersion is the opencode release the Dockerfile installs by default.
	// It is asserted at runtime: the image installs exactly this version and Validate
	// fails a turn if `--version` does not report it.
	PinnedOpenCodeVersion = "1.19.6"
	// DisableUpdatesEnvName keeps the native CLI from self-updating past the installed version.
	DisableUpdatesEnvName = "OPENCODE_DISABLE_AUTOUPDATE"
	// ProviderID is the CLI-local provider key the adapter declares in
	// opencode.json, and AgentID the named agent it declares beside it. They share
	// a value because opencode namespaces the two independently: the provider key
	// only ever appears as the left half of "<provider>/<model>", while the model
	// id keeps its full OpenRouter form on the wire, which is what the tenant
	// LiteLLM matches.
	ProviderID = "fleet"
	AgentID    = "fleet"
	// ConfigPathEnvName points opencode at the materialized config file, and
	// DisableProjectConfigEnvName stops a cloned repository's own opencode.json
	// from overriding the provider block that routes the turn through the tenant
	// gateway. Both verified against 1.19.6 in the published image: with them set,
	// `opencode models` lists the declared provider and a hostile project config is
	// ignored.
	ConfigPathEnvName           = "OPENCODE_CONFIG"
	DisableProjectConfigEnvName = "OPENCODE_DISABLE_PROJECT_CONFIG"
	// ConfigFileName is what opencode reads from the path above.
	ConfigFileName = "opencode.json"
	// ModelKeyEnvName and ModelBaseURLEnvName are the endpoint variables the
	// materialized config interpolates with {env:…}. The BYO Harness fills them
	// with the tenant's LiteLLM origin and an inert placeholder key, and the
	// EgressPolicy substitutes the real virtual key at that origin.
	ModelKeyEnvName     = "OPENAI_API_KEY"
	ModelBaseURLEnvName = "OPENAI_BASE_URL"
)

// OwnsEnvironment reports whether the compiler or adapter reserves name for
// OpenCode runtime configuration. Harness authors cannot override these values.
func OwnsEnvironment(name string) bool {
	switch name {
	case DisableUpdatesEnvName, ConfigPathEnvName, DisableProjectConfigEnvName,
		ModelKeyEnvName, ModelBaseURLEnvName:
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
		Version: Version, Executable: "opencode",
		ExpectedVersion: PinnedOpenCodeVersion, StrictVersion: true,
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

// FromADK compiles a BYO ADK configuration document into a runtime Config.
// The bundle carries no executable or version pin — those belong to the image,
// which installs exactly PinnedOpenCodeVersion — so the strict pin is not
// asserted here and driver.Validate still checks the CLI reports an installed
// version. The model endpoint is not in this document either: a BYO Harness has
// no valueFrom, so the Actor is handed an inert key placeholder and kagent's
// EgressPolicy substitutes the tenant's LiteLLM virtual key at the gateway.
//
// The instruction lands on SystemPrompt even though opencode has no
// --system-prompt flag, because that is the field the adapter materializes into
// the prompt of the named agent in opencode.json. Dropping it here would run
// every turn with opencode's own default persona.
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
	// opencode selects a model from the provider catalog it is configured with, and
	// the adapter can only declare one it has been named, so a bundle without a
	// model id cannot boot a turn. Falling back to a CLI default would dial whatever
	// the image happens to trust.
	if strings.TrimSpace(doc.ModelID()) == "" {
		return Config{}, fmt.Errorf("ADK config has no agent.model.model")
	}
	cfg.Model = doc.ModelID()
	// RuntimeTelemetry stays zero: a span may only name a runtime the weaver
	// registry knows, and it has no opencode entry. A partial identity would also
	// fail Config.Validate, which requires runtime, agent name and namespace
	// together.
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
		return cfg, "opencode", nil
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
