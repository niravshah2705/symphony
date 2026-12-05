// Package adapter constructs the Gemini runtime from compiler-owned
// configuration and Actor-owned paths.
package adapter

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/gemini/config"
	"github.com/niravshah2705/symphony/go/harness/gemini/internal/driver"
	"github.com/niravshah2705/symphony/go/harness/internal/utils"
)

// Input contains compiler output and Actor-owned locations used to construct
// the Gemini driver.
type Input struct {
	ConfigJSON   []byte
	Workspace    string
	DurableDir   string
	EphemeralDir string
	Environment  []string
}

// New validates the configuration, materializes Gemini-owned state, and
// constructs its driver.
func New(_ context.Context, input Input) (*driver.Driver, error) {
	cfg, _, err := config.Load(input.ConfigJSON)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(input.Workspace) || !filepath.IsAbs(input.DurableDir) || !filepath.IsAbs(input.EphemeralDir) {
		return nil, fmt.Errorf("workspace, durable, and ephemeral directories must be absolute paths")
	}
	home := filepath.Join(input.DurableDir, "gemini")
	for _, directory := range []struct{ name, path string }{
		{name: "workspace", path: input.Workspace},
		{name: "Gemini state", path: home},
	} {
		if err := utils.EnsurePrivateDir(directory.path); err != nil {
			return nil, fmt.Errorf("prepare %s directory: %w", directory.name, err)
		}
	}
	// gemini treats GEMINI_CLI_HOME as the user's home: its own directory, and the
	// settings.json inside it, live at $GEMINI_CLI_HOME/.gemini. A settings file
	// written beside that directory is never read.
	if err := utils.ReplacePrivateFile(filepath.Join(home, ".gemini", "settings.json"), []byte(config.SettingsJSON)); err != nil {
		return nil, fmt.Errorf("materialize Gemini settings: %w", err)
	}
	systemPrompt, err := materializeInstructions(home, cfg.SystemPrompt)
	if err != nil {
		return nil, err
	}
	// The image pins a gemini version; settings.json turns off the CLI's own
	// update path, and GEMINI_CLI_HOME is what makes that file the one it reads.
	environment := append([]string{}, input.Environment...)
	environment = setEnv(environment, config.HomeEnvName, home)
	if systemPrompt != "" {
		environment = setEnv(environment, config.SystemPromptEnvName, systemPrompt)
	}
	return driver.New(driver.Config{
		Runtime:     cfg,
		Workspace:   input.Workspace,
		Environment: environment,
	}), nil
}

// materializeInstructions writes the compiled system prompt to the file
// GEMINI_SYSTEM_MD names and returns that path. gemini has no instruction flag:
// the variable holds a path whose contents replace the built-in prompt, and the
// CLI fails a run whose variable names a missing file, so an empty configuration
// removes the file and the adapter leaves the variable unset. It is rewritten on
// every Actor boot, so a stale copy cannot outlive the value that produced it.
func materializeInstructions(home, systemPrompt string) (string, error) {
	path := filepath.Join(home, "system.md")
	if strings.TrimSpace(systemPrompt) == "" {
		if err := utils.RemovePrivateFile(path); err != nil {
			return "", fmt.Errorf("clear Gemini system prompt: %w", err)
		}
		return "", nil
	}
	if err := utils.ReplacePrivateFile(path, []byte(strings.TrimRight(systemPrompt, "\n")+"\n")); err != nil {
		return "", fmt.Errorf("materialize Gemini instructions: %w", err)
	}
	return path, nil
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
