// Package config defines the versioned, non-secret Qoder Harness runtime
// configuration shared by its compiler and Actor entrypoint.
// The CLI authenticates from QODER_JOB_TOKEN, which a BYO Harness carries as an inert
// envelope; the live job token is substituted at the egress gateway by kagent's
// EgressPolicy, so no credential is compiled here.
package config

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

const (
	Version = 1
	// PinnedQoderVersion is the qodercli release the Dockerfile installs by default.
	// It is asserted at runtime: the image installs exactly this version and Validate
	// fails a turn if `--version` does not report it.
	PinnedQoderVersion = "1.1.97"
)

// OwnsEnvironment reports whether the compiler or adapter reserves name for
// Qoder runtime configuration. Harness authors cannot override these values.
// qodercli reserves none: its update toggle is a config-file setting, not an
// environment variable, so the pinned image plus Validate's version assertion is
// what guarantees the CLI a turn runs against.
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
	// AskTools switches the turn from unattended to attended, and names what a person is asked
	// about: tool rules in the CLI's own permission-rule shape, such as "Bash", "Write" or
	// "mcp__kagent__*". Empty — the default — keeps today's behaviour, where the CLI is started
	// with every permission bypassed because a headless run has no one to answer.
	//
	// A non-empty list is an ask rule, not a mode: the qodercli gate was measured on the wire at
	// 1.1.97, and --permission-mode default on its own asks for nothing (its own safety checks
	// decide), so the asking has to be a rule. Everything outside this list still runs
	// unattended, which is the product decision: only the critical calls a model reaches for are
	// put in front of a human.
	AskTools []string `json:"ask_tools,omitempty"`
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
		Version: Version, Executable: "qodercli",
		ExpectedVersion: PinnedQoderVersion, StrictVersion: true,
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

// adkBundle mirrors the subset of the kagent ADK configuration document
// (kagent/config/v1 ADKConfig) that a BYO Harness hands to an unmanaged
// runtime. It is deliberately a local struct rather than the generated type:
// this package keeps its dependency set, and the ProtoJSON names below are the
// wire contract, not the Go API.
type adkBundle struct {
	Runtime *struct {
		Name            string `json:"name"`
		Namespace       string `json:"namespace"`
		ControlPlaneURL string `json:"control_plane_url"`
		LogLevel        string `json:"log_level"`
	} `json:"runtime"`
	Agent *struct {
		Name        string `json:"name"`
		Instruction string `json:"instruction"`
		Model       *struct {
			Model string `json:"model"`
		} `json:"model"`
	} `json:"agent"`
}

// IsADKDocument reports whether b is an ADK-shaped config rather than this
// package's strict one. A BYO bundle always carries a runtime and/or agent
// object; neither name exists in the strict Config.
func IsADKDocument(b []byte) bool {
	var probe adkBundle
	if err := json.Unmarshal(b, &probe); err != nil {
		return false
	}
	return probe.Runtime != nil || probe.Agent != nil
}

// FromADK compiles a BYO ADK configuration document into a runtime Config.
// The bundle carries no executable or version pin — those belong to the image,
// which installs exactly PinnedQoderVersion — so the strict pin is not asserted
// here and driver.Validate still checks the CLI reports an installed version.
func FromADK(b []byte) (Config, error) {
	var doc adkBundle
	if err := json.Unmarshal(b, &doc); err != nil {
		return Config{}, fmt.Errorf("decode ADK config: %w", err)
	}
	if doc.Runtime == nil && doc.Agent == nil {
		return Config{}, fmt.Errorf("ADK config has neither a runtime nor an agent object")
	}
	cfg := Production("", "")
	cfg.StrictVersion = false
	cfg.ExpectedVersion = ""
	if doc.Runtime != nil {
		cfg.ControlPlaneURL = doc.Runtime.ControlPlaneURL
		cfg.LogLevel = doc.Runtime.LogLevel
	}
	if doc.Agent != nil {
		cfg.SystemPrompt = doc.Agent.Instruction
		if doc.Agent.Model != nil {
			cfg.Model = doc.Agent.Model.Model
		}
	}
	// RuntimeTelemetry stays zero: a span may only name a runtime the weaver
	// registry knows, and it has no qoder entry. A partial identity would also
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
		return cfg, "qoder", nil
	}
	if !IsADKDocument(b) {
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
	if err := c.validateAsk(); err != nil {
		return err
	}
	return c.RuntimeTelemetry.Validate()
}

// Asking says whether a turn parks for a person. It is a configuration decision, not a runtime
// one: an unattended harness never stops to ask.
func (c Config) Asking() bool { return len(c.AskTools) > 0 }

// askFlags are the CLI flags ask mode renders itself. One of them arriving a second time through
// extra_args would silently win by argument order, so an operator would believe a tool is gated
// when it is bypassed.
var askFlags = []string{"--permission-mode", "--permission-prompt-tool", "--settings", "--input-format"}

const maxAskTools = 32

func (c Config) validateAsk() error {
	if !c.Asking() {
		return nil
	}
	if len(c.AskTools) > maxAskTools {
		return fmt.Errorf("ask_tools has %d entries (at most %d)", len(c.AskTools), maxAskTools)
	}
	seen := make(map[string]struct{}, len(c.AskTools))
	for _, tool := range c.AskTools {
		if tool == "" || tool != strings.TrimSpace(tool) || strings.ContainsAny(tool, " \t") {
			return fmt.Errorf("ask_tools entries are tool rules such as Bash or mcp__kagent__*, not %q", tool)
		}
		if _, dup := seen[tool]; dup {
			return fmt.Errorf("ask_tools lists %q twice", tool)
		}
		seen[tool] = struct{}{}
	}
	for _, arg := range c.ExtraArgs {
		for _, flag := range askFlags {
			if arg == flag || strings.HasPrefix(arg, flag+"=") {
				return fmt.Errorf("ask_tools cannot be combined with extra_args %q, which ask mode sets itself", arg)
			}
		}
	}
	return nil
}

func (c Config) InterruptGrace() time.Duration {
	return time.Duration(c.InterruptGraceMillis) * time.Millisecond
}
