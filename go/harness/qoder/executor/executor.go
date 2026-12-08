// Package executor builds the Qoder Harness A2A executor for
// qoder-runtime and for binaries that embed the harness elsewhere.
package executor

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/a2aproject/a2a-go/v2/a2asrv"

	"github.com/niravshah2705/symphony/go/harness/qoder/config"
	"github.com/niravshah2705/symphony/go/harness/qoder/internal/adapter"
	"github.com/niravshah2705/symphony/go/harness/qoder/internal/driver"
	runtimea2a "github.com/niravshah2705/symphony/go/harness/runtime/a2a"
	"github.com/niravshah2705/symphony/go/harness/runtime/continuation"
	"github.com/niravshah2705/symphony/go/pkg/logging"
)

// Config is the input to New.
type Config struct {
	// ConfigJSON is the compiler-owned bootstrap configuration document.
	ConfigJSON []byte
	// DataDir is the absolute durable directory; it is created if missing.
	DataDir string
	// Environment is the process environment passed to the qodercli CLI.
	Environment []string
}

// New validates the configuration and CLI installation, then returns the
// executor and the resource to close on shutdown.
func New(ctx context.Context, cfg Config) (a2asrv.AgentExecutor, io.Closer, error) {
	runner, err := adapter.New(ctx, adapter.Input{
		ConfigJSON:   cfg.ConfigJSON,
		Workspace:    cfg.DataDir + "/workspace",
		DurableDir:   cfg.DataDir,
		EphemeralDir: "/tmp/qoder-runtime",
		Environment:  cfg.Environment,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("configure Qoder Harness: %w", err)
	}
	parsed, _, err := config.Load(cfg.ConfigJSON)
	if err != nil {
		return nil, nil, err
	}
	if err := runner.Validate(ctx); err != nil {
		// A BYO Harness pins its CLI in the image, not in the bundle, so this probe asserts
		// nothing the configuration claims. Losing it to a cold sandbox would otherwise fail
		// the wake: the process never reaches the A2A listener, the readiness probe expires,
		// and kagent reports the turn as refused rather than slow. The first turn still runs
		// the same CLI and reports a genuine install fault.
		if parsed.StrictVersion || !errors.Is(err, driver.ErrProbeInterrupted) {
			_ = runner.Close()
			return nil, nil, err
		}
		logging.FromContext(ctx).WarnContext(ctx, "CLI version probe did not finish; continuing",
			"error", err, "executable", "qodercli")
	}
	store, err := continuation.New(cfg.DataDir+"/adapter", "qoder", validateContinuationID)
	if err != nil {
		_ = runner.Close()
		return nil, nil, err
	}
	executor, err := runtimea2a.New(runner, store, parsed.RuntimeTelemetry)
	if err != nil {
		_ = runner.Close()
		return nil, nil, err
	}
	return executor, runner, nil
}

// validateContinuationID accepts any opaque non-empty native session identifier.
func validateContinuationID(id string) error {
	if id == "" {
		return fmt.Errorf("qoder continuation ID must be non-empty")
	}
	return nil
}
