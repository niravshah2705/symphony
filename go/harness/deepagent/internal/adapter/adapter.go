// Package adapter constructs the DeepAgent runtime from compiler-owned
// configuration and Actor-owned paths.
package adapter

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/deepagent/config"
	"github.com/niravshah2705/symphony/go/harness/deepagent/internal/driver"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
)

// Input contains compiler output and Actor-owned locations used to construct
// the DeepAgent driver.
type Input struct {
	ConfigJSON   []byte
	Workspace    string
	DurableDir   string
	EphemeralDir string
	Environment  []string
}

// New validates the configuration, materializes DeepAgent-owned state, and
// constructs its driver.
func New(_ context.Context, input Input) (*driver.Driver, error) {
	cfg, _, err := config.Load(input.ConfigJSON)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(input.Workspace) || !filepath.IsAbs(input.DurableDir) || !filepath.IsAbs(input.EphemeralDir) {
		return nil, fmt.Errorf("workspace, durable, and ephemeral directories must be absolute paths")
	}
	// The profile root holds the thread store a continuation resumes from, so it
	// belongs to the Actor's durable directory.
	home := filepath.Join(input.DurableDir, "deepagent")
	for _, directory := range []struct{ name, path string }{
		{name: "workspace", path: input.Workspace},
		{name: "DeepAgent state", path: home},
	} {
		if err := utils.EnsurePrivateDir(directory.path); err != nil {
			return nil, fmt.Errorf("prepare %s directory: %w", directory.name, err)
		}
	}
	if err := materializeInstructions(home, cfg.SystemPrompt); err != nil {
		return nil, err
	}
	// The image and compiler pin an exact deepagents-code version. Prevent the
	// native runtime from self-updating past the version validated at startup,
	// from downloading managed binaries it cannot reach through the egress proxy,
	// from inheriting a cloned repository's .env, and from writing its own
	// learnings into the file that carries the compiled system prompt.
	environment := append([]string{}, input.Environment...)
	environment = setEnv(environment, config.DisableUpdatesEnvName, "1")
	environment = setEnv(environment, config.ProfileHomeEnvName, home)
	environment = setEnv(environment, config.OfflineEnvName, "1")
	environment = setEnv(environment, config.ReadProjectDotEnvEnvName, "0")
	environment = setEnv(environment, config.MemoryAutoSaveEnvName, "0")
	return driver.New(driver.Config{
		Runtime:     cfg,
		Workspace:   input.Workspace,
		Environment: environment,
	}), nil
}

// materializeInstructions writes the compiled system prompt where the CLI reads
// it. deepagents-code has no instruction flag: -a selects a profile, and the
// profile's AGENTS.md is appended to the CLI's own prompt. It is rewritten on
// every Actor boot, and removed when the configuration carries none, so a stale
// copy can never outlive the value that produced it.
func materializeInstructions(home, systemPrompt string) error {
	path := filepath.Join(home, config.DefaultProfile, "AGENTS.md")
	if strings.TrimSpace(systemPrompt) == "" {
		return utils.RemovePrivateFile(path)
	}
	if err := utils.ReplacePrivateFile(path, []byte(strings.TrimRight(systemPrompt, "\n")+"\n")); err != nil {
		return fmt.Errorf("materialize DeepAgent instructions: %w", err)
	}
	return nil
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
