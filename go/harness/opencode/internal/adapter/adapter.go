// Package adapter constructs the OpenCode runtime from compiler-owned
// configuration and Actor-owned paths.
package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/opencode/config"
	"github.com/niravshah2705/symphony/go/harness/opencode/internal/driver"
)

// openAICompatibleNPM is the AI SDK package opencode loads for any
// OpenAI-compatible endpoint. It is what lets the tenant's LiteLLM stand in for
// a vendor cloud without a provider plugin in the image.
const openAICompatibleNPM = "@ai-sdk/openai-compatible"

// Input contains compiler output and Actor-owned locations used to construct
// the OpenCode driver.
type Input struct {
	ConfigJSON   []byte
	Workspace    string
	DurableDir   string
	EphemeralDir string
	Environment  []string
}

// New validates the configuration, materializes OpenCode-owned state, and
// constructs its driver.
func New(_ context.Context, input Input) (*driver.Driver, error) {
	cfg, _, err := config.Load(input.ConfigJSON)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(input.Workspace) || !filepath.IsAbs(input.DurableDir) || !filepath.IsAbs(input.EphemeralDir) {
		return nil, fmt.Errorf("workspace, durable, and ephemeral directories must be absolute paths")
	}
	home := filepath.Join(input.DurableDir, "opencode")
	for _, directory := range []struct{ name, path string }{
		{name: "workspace", path: input.Workspace},
		{name: "OpenCode state", path: home},
	} {
		if err := utils.EnsurePrivateDir(directory.path); err != nil {
			return nil, fmt.Errorf("prepare %s directory: %w", directory.name, err)
		}
	}
	// The image pins a opencode version; keep the native runtime from
	// self-updating past the installed build.
	environment := append([]string{}, input.Environment...)
	environment = setEnv(environment, config.DisableUpdatesEnvName, "1")
	// Without a model id there is nothing to declare, and a config naming an empty
	// provider would shadow whatever the standalone run intends.
	if strings.TrimSpace(cfg.Model) == "" {
		if err := utils.RemovePrivateFile(filepath.Join(home, config.ConfigFileName)); err != nil {
			return nil, err
		}
		return driver.New(driver.Config{
			Runtime:     cfg,
			Workspace:   input.Workspace,
			Environment: environment,
		}), nil
	}
	document, err := renderConfig(cfg)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(home, config.ConfigFileName)
	if err := utils.ReplacePrivateFile(path, document); err != nil {
		return nil, fmt.Errorf("materialize OpenCode config: %w", err)
	}
	// Point the CLI at the generated file and ignore the workspace's own, which is
	// repository content the agent may even edit mid-turn: an unreviewed
	// opencode.json must not be able to redirect OPENAI_BASE_URL somewhere the
	// EgressPolicy has no credential for.
	environment = setEnv(environment, config.ConfigPathEnvName, path)
	environment = setEnv(environment, config.DisableProjectConfigEnvName, "1")
	// FLEET_HARNESS_ID is baked in as a static fallback so attribution survives even a CLI
	// build that ignores the per-turn stamp; the driver overrides both values per turn.
	environment = setEnv(environment, fleetenv.SessionEnvName, "")
	environment = setEnv(environment, fleetenv.HarnessEnvName, "opencode")
	return driver.New(driver.Config{
		Runtime:     cfg,
		Workspace:   input.Workspace,
		Environment: environment,
	}), nil
}

// document mirrors the opencode.json keys this adapter writes. Only these names
// are emitted, so a credential can never reach the file by accident: the
// endpoint travels as an {env:…} reference the CLI resolves from its own
// environment, and the inert placeholder is what arrives there.
type document struct {
	// Model is the CLI-side default, provider-qualified. The driver still passes
	// --model for the turn; this keeps a run that omits it on the tenant gateway.
	Model    string              `json:"model,omitempty"`
	Provider map[string]provider `json:"provider"`
	Agent    map[string]agent    `json:"agent,omitempty"`
}

type provider struct {
	NPM     string           `json:"npm"`
	Name    string           `json:"name,omitempty"`
	Options providerOptions  `json:"options"`
	Models  map[string]model `json:"models"`
}

type providerOptions struct {
	BaseURL string `json:"baseURL"`
	APIKey  string `json:"apiKey"`
	// Headers rides the same {env:…} resolution as BaseURL/APIKey so the per-turn
	// identity never lands in this durable file; an unset FLEET_SESSION_ID resolves to
	// empty, which fleet_identity.py reads as absent.
	Headers map[string]string `json:"headers,omitempty"`
}

type model struct {
	Name string `json:"name,omitempty"`
}

type agent struct {
	Description string `json:"description,omitempty"`
	Mode        string `json:"mode,omitempty"`
	Prompt      string `json:"prompt,omitempty"`
}

// renderConfig builds the opencode.json body for one runtime configuration.
//
// The models key is the FULL model id from the bundle, slashes included, so the
// string the CLI puts on the wire is exactly what the tenant LiteLLM matches.
// ProviderID is namespacing on the CLI side only: opencode requires
// "--model <provider>/<model>", and re-writing the id to satisfy it would break
// the openrouter/* route instead.
func renderConfig(cfg config.Config) ([]byte, error) {
	out := document{
		Model: config.ProviderID + "/" + cfg.Model,
		Provider: map[string]provider{
			config.ProviderID: {
				NPM:  openAICompatibleNPM,
				Name: "Fleet LiteLLM",
				Options: providerOptions{
					BaseURL: "{env:" + config.ModelBaseURLEnvName + "}",
					APIKey:  "{env:" + config.ModelKeyEnvName + "}",
					Headers: map[string]string{
						"x-fleet-session-id": "{env:" + fleetenv.SessionEnvName + "}",
						"x-fleet-harness-id": "{env:" + fleetenv.HarnessEnvName + "}",
					},
				},
				Models: map[string]model{cfg.Model: {Name: cfg.Model}},
			},
		},
	}
	// opencode has no system-prompt flag: an agent's prompt is the only instruction
	// channel it has. An empty one must omit the block rather than send a blank
	// persona that would override the CLI's own defaults for no reason.
	if prompt := strings.TrimSpace(cfg.SystemPrompt); prompt != "" {
		out.Agent = map[string]agent{
			config.AgentID: {
				Description: "Fleet coding agent",
				Mode:        "primary",
				Prompt:      prompt,
			},
		}
	}
	encoded, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("encode OpenCode config: %w", err)
	}
	return append(encoded, '\n'), nil
}

// setEnv replaces or appends one KEY=VALUE entry in a copy of the environment.
func setEnv(environment []string, key, value string) []string {
	out := make([]string, 0, len(environment)+1)
	for _, entry := range environment {
		if len(entry) >= len(key) && entry[:len(key)] == key+"=" {
			continue
		}
		out = append(out, entry)
	}
	return append(out, key+"="+value)
}
