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
	"net/url"
	"strings"
	"time"

	"github.com/niravshah2705/symphony/go/pkg/tracing"
)

const (
	Version = 1
	// PinnedQoderVersion is the qodercli release the Dockerfile installs by default.
	// It is asserted at runtime: the image installs exactly this version and Validate
	// fails a turn if `--version` does not report it.
	// Rolled back from 1.1.97 (2cb922ad): 1.1.97 dials api.qoder.sh for the whole turn, so
	// it never visits openapi.qoder.sh or center.qoder.sh — the only origins the EgressPolicy
	// substitutes — and never runs the region election that elects the api1|api2|api3 hosts
	// the COSY signature is built against. 1.1.92 is the bundle the substitution design was
	// verified against (fleet-local/apps/control-plane/src/config.ts:234-247) and the last one
	// with a known-good capture (fleet-local/docs/SETUP-ENVIRONMENT.md:505). See T-29.
	PinnedQoderVersion = "1.1.92"
	// AskToolsEnvName is the deployment's override of the ask list. The ADK bundle a BYO
	// Harness compiles has no field for it, so without this name the question tool would never
	// park and the CLI would answer its own AskUserQuestion call with an error.
	AskToolsEnvName = "QODER_ASK_TOOLS"
	// AskUserToolRule is the CLI's own question tool, spelled as its permission rule.
	AskUserToolRule = "AskUserQuestion"
)

// OwnsEnvironment reports whether the compiler or adapter reserves name for
// Qoder runtime configuration. Harness authors cannot override these values.
// qodercli reserves none of its own: its update toggle is a config-file setting, not an
// environment variable, so the pinned image plus Validate's version assertion is
// what guarantees the CLI a turn runs against. QODER_ASK_TOOLS is the harness's own,
// read by ApplyEnvironment rather than by the CLI.
func OwnsEnvironment(name string) bool { return name == AskToolsEnvName }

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
	// AskTools switches the turn from unattended to attended. A non-empty list runs the CLI with a
	// stdio prompt tool; an explicitly empty list is the decision to run headless, since a turn with
	// no one to answer has no reason to park. A document that never set the key is not a decision:
	// ApplyEnvironment fills in the question tool, which is the product default. The names are sent
	// as the CLI's ask rules, but under the bypass_permissions mode the attended turn runs in they do
	// not bind — measured on the CLI, neither an ask rule nor a PreToolUse hook can make a tool pause
	// there. What pauses is the CLI's own set: its interaction tools, of which AskUserQuestion is the
	// one this product uses, plus the safety checks it refuses to auto-allow under any mode. So apart
	// from the question tool the list states an intent a future CLI may honor; it is not a knob that
	// adds a tool to the pause list today. See Driver.Args for the measurement.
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
		HttpTools []struct {
			Params *struct {
				Url     string            `json:"url"`
				Headers map[string]string `json:"headers"`
			} `json:"params"`
			Tools []string `json:"tools"`
		} `json:"http_tools"`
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
		if mcpArgs := mcpConfigArgs(doc.Agent.HttpTools); len(mcpArgs) > 0 {
			cfg.ExtraArgs = append(cfg.ExtraArgs, mcpArgs...)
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

// mcpConfigArgs turns the ADK bundle's http_tools into the qodercli flags that
// register them: the CLI is a Claude Code dialect and takes the same inline
// {"mcpServers":…} document on --mcp-config. The ADK message carries no server
// name, so the first DNS label of the URL names it — which is how the platform
// binds a2ui-tools and webfetch (their RemoteMCPServer CR name is that label).
// A tool allowlist is not expressible in the CLI config schema; the whole bound
// server is exposed.
func mcpConfigArgs(httpTools []struct {
	Params *struct {
		Url     string            `json:"url"`
		Headers map[string]string `json:"headers"`
	} `json:"params"`
	Tools []string `json:"tools"`
}) []string {
	servers := map[string]map[string]any{}
	for _, t := range httpTools {
		if t.Params == nil || strings.TrimSpace(t.Params.Url) == "" {
			continue
		}
		name := serverNameFromURL(t.Params.Url)
		if name == "" {
			continue
		}
		for i := 2; servers[name] != nil; i++ {
			name = fmt.Sprintf("%s-%d", serverNameFromURL(t.Params.Url), i)
		}
		entry := map[string]any{"type": "http", "url": t.Params.Url}
		if len(t.Params.Headers) > 0 {
			entry["headers"] = t.Params.Headers
		}
		servers[name] = entry
	}
	if len(servers) == 0 {
		return nil
	}
	doc, err := json.Marshal(map[string]any{"mcpServers": servers})
	if err != nil {
		// Every value above is a string, a string map, or a string-keyed map of
		// those; marshalling cannot fail here.
		return nil
	}
	return []string{"--mcp-config", string(doc)}
}

func serverNameFromURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return ""
	}
	label, _, _ := strings.Cut(u.Hostname(), ".")
	if label == "" || label == "*" {
		return ""
	}
	return label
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

// ApplyEnvironment compiles QODER_ASK_TOOLS into the ask list, after the configuration document
// was read, so a deployment can gate a tool without a compiler that has a field for it.
//
// The three states are deliberate: a name that is absent leaves the question tool gated, which is
// the product default and what a BYO bundle cannot express; a list of comma-separated rules gates
// exactly those tools plus AskUserQuestion, which the driver adds to its rules anyway; and a name
// set to empty value is the operator's escape hatch back to an unattended run, where nothing parks
// and the CLI answers its own questions.
//
// A list the document itself wrote is kept when the environment says nothing: the compiler's
// decision outranks a default, but an explicit environment value outranks the compiler.
func (c *Config) ApplyEnvironment(environment []string) error {
	value, named := "", false
	for _, item := range environment {
		if tool, ok := strings.CutPrefix(item, AskToolsEnvName+"="); ok {
			value, named = tool, true
		}
	}
	switch {
	case named && strings.TrimSpace(value) == "":
		c.AskTools = nil
	case named:
		tools := make([]string, 0, strings.Count(value, ",")+1)
		for _, tool := range strings.Split(value, ",") {
			if tool = strings.TrimSpace(tool); tool != "" {
				tools = append(tools, tool)
			}
		}
		c.AskTools = tools
	case c.AskTools == nil:
		c.AskTools = []string{AskUserToolRule}
	}
	return c.Validate()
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
