// Package adapter constructs the DeepSeek runtime from compiler-owned
// configuration and Actor-owned paths.
package adapter

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/deepseek/config"
	"github.com/niravshah2705/symphony/go/harness/deepseek/internal/driver"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
)

const (
	// modelEntryPlugin, providerPlugin and instructionPlugin are the dsh plugin ids
	// a profile patch addresses. Patching replaces a plugin's whole config, so the
	// provider entry declares every field the route needs.
	modelEntryPlugin  = "agent-default-model"
	providerPlugin    = "llm-pi-ai"
	instructionPlugin = "system-prompt"
	// completionsAPI is the wire dsh speaks to the tenant's LiteLLM origin.
	completionsAPI = "openai-completions"
	// patchFileName is the generated profile patch, named for what it carries.
	patchFileName = "profile-patch.yml"
)

// Input contains compiler output and Actor-owned locations used to construct
// the DeepSeek driver.
type Input struct {
	ConfigJSON   []byte
	Workspace    string
	DurableDir   string
	EphemeralDir string
	Environment  []string
}

// New validates the configuration, materializes DeepSeek-owned state, and
// constructs its driver.
func New(_ context.Context, input Input) (*driver.Driver, error) {
	cfg, _, err := config.Load(input.ConfigJSON)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(input.Workspace) || !filepath.IsAbs(input.DurableDir) || !filepath.IsAbs(input.EphemeralDir) {
		return nil, fmt.Errorf("workspace, durable, and ephemeral directories must be absolute paths")
	}
	// The harness home holds the session log a continuation resumes from, so it
	// belongs to the Actor's durable directory.
	home := filepath.Join(input.DurableDir, "deepseek")
	for _, directory := range []struct{ name, path string }{
		{name: "workspace", path: input.Workspace},
		{name: "DeepSeek state", path: home},
	} {
		if err := utils.EnsurePrivateDir(directory.path); err != nil {
			return nil, fmt.Errorf("prepare %s directory: %w", directory.name, err)
		}
	}
	// dsh takes neither the model nor the instruction from argv, so both travel as
	// a generated profile patch. It carries the endpoint's env variable names,
	// never their values, so it stays out of the snapshot with the rest of the
	// generated, non-secret runtime state.
	patchFile, err := materializeProfile(input.EphemeralDir, cfg,
		lookupEnvironment(input.Environment, config.ModelBaseURLEnvName))
	if err != nil {
		return nil, err
	}
	// The image and compiler pin an exact dsh version. dsh reads no update-control
	// variable, so Validate's assertion is what keeps a turn on the installed build;
	// DSH_HOME relocates the harness home so a resumed Actor keeps its session logs.
	environment := append([]string{}, input.Environment...)
	environment = setEnv(environment, config.HomeEnvName, home)
	return driver.New(driver.Config{
		Runtime:     cfg,
		PatchFile:   patchFile,
		Workspace:   input.Workspace,
		Environment: environment,
	}), nil
}

// materializeProfile writes the dsh profile patch carrying the compiled model
// route and system prompt, and returns its path. With no model or no endpoint to
// route it to, nothing is written and the CLI runs the profile as installed: a
// standalone run then reports the provider error in its own words, which the
// driver surfaces, instead of being pointed at an empty URL.
func materializeProfile(directory string, cfg config.Config, baseURL string) (string, error) {
	path := filepath.Join(directory, patchFileName)
	document := profilePatch(cfg, strings.TrimSpace(baseURL))
	if len(document) == 0 {
		// A patch outliving its model or instruction would keep routing turns to a
		// route the current configuration no longer declares.
		if err := utils.RemovePrivateFile(path); err != nil {
			return "", err
		}
		return "", nil
	}
	if err := utils.ReplacePrivateFile(path, document); err != nil {
		return "", fmt.Errorf("materialize DeepSeek profile patch: %w", err)
	}
	return path, nil
}

// profilePatch renders the patch document. Every value is a YAML double-quoted
// scalar emitted by encoding/json, whose string grammar is a subset of YAML's, so
// an instruction containing newlines, quotes, tabs or leading dashes round-trips
// verbatim without a YAML dependency.
func profilePatch(cfg config.Config, baseURL string) []byte {
	model := strings.TrimSpace(cfg.Model)
	var lines []string
	if model != "" && baseURL != "" {
		lines = append(lines,
			"- id: "+yamlScalar(modelEntryPlugin),
			"  config:",
			"    provider: "+yamlScalar(config.ModelProviderName),
			"    model: "+yamlScalar(model),
			"- id: "+yamlScalar(providerPlugin),
			"  config:",
			"    providers:",
			"      "+config.ModelProviderName+":",
			"        api: "+yamlScalar(completionsAPI),
			"        baseURL: "+yamlScalar(baseURL),
			"        apiKeyEnv: "+yamlScalar(config.ModelKeyEnvName),
			"        models:",
			"          - id: "+yamlScalar(model),
		)
	}
	if instruction := strings.TrimRight(cfg.SystemPrompt, "\n"); strings.TrimSpace(instruction) != "" {
		lines = append(lines,
			"- id: "+yamlScalar(instructionPlugin),
			"  config:",
			"    personaPrefix: "+yamlScalar(instruction),
		)
	}
	if len(lines) == 0 {
		return nil
	}
	return []byte(strings.Join(lines, "\n") + "\n")
}

func yamlScalar(value string) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		// json.Marshal rejects no string; an empty scalar keeps the document parseable.
		return `""`
	}
	return string(encoded)
}

// lookupEnvironment returns the value of name in a KEY=VALUE environment.
func lookupEnvironment(environment []string, name string) string {
	for _, entry := range environment {
		if value, ok := strings.CutPrefix(entry, name+"="); ok {
			return value
		}
	}
	return ""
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
