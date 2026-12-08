// Package adapter constructs the Qoder runtime from compiler-owned
// configuration and Actor-owned paths.
package adapter

import (
	"context"
	"fmt"
	"path/filepath"

	"github.com/niravshah2705/symphony/go/harness/internal/utils"
	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/qoder/internal/driver"
)

// Input contains compiler output and Actor-owned locations used to construct
// the Qoder driver.
type Input struct {
	ConfigJSON   []byte
	Workspace    string
	DurableDir   string
	EphemeralDir string
	Environment  []string
}

// New validates the configuration, materializes Qoder-owned state, and
// constructs its driver.
func New(_ context.Context, input Input) (*driver.Driver, error) {
	cfg, _, err := config.Load(input.ConfigJSON)
	if err != nil {
		return nil, err
	}
	if err := cfg.ApplyEnvironment(input.Environment); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(input.Workspace) || !filepath.IsAbs(input.DurableDir) || !filepath.IsAbs(input.EphemeralDir) {
		return nil, fmt.Errorf("workspace, durable, and ephemeral directories must be absolute paths")
	}
	for _, directory := range []struct{ name, path string }{
		{name: "workspace", path: input.Workspace},
		{name: "Qoder state", path: filepath.Join(input.DurableDir, "qoder")},
	} {
		if err := utils.EnsurePrivateDir(directory.path); err != nil {
			return nil, fmt.Errorf("prepare %s directory: %w", directory.name, err)
		}
	}
	// qodercli reads no environment variable of its own: the image pins the version and Validate
	// asserts it before a turn. QODER_ASK_TOOLS is the harness's, and ApplyEnvironment above turns
	// it into configuration rather than a flag forwarded to the CLI.
	return driver.New(driver.Config{
		Runtime:     cfg,
		Workspace:   input.Workspace,
		Environment: input.Environment,
	}), nil
}
