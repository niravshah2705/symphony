// Package adkconfig reads the kagent ADK configuration document that a `byo`
// Harness receives as its bootstrap config. A `byo` Harness has no upstream
// spec key and no controller translator, so the runtime projects this document
// into its own configuration instead of being handed one.
package adkconfig

import (
	"encoding/json"
	"fmt"
)

// Bundle mirrors the subset of the kagent ADK configuration document
// (kagent/config/v1 ADKConfig) that an unmanaged runtime needs. It is
// deliberately a local struct rather than the generated type: this package
// keeps its dependency set, and the names below are the wire contract, not the
// Go API.
type Bundle struct {
	Runtime *Runtime `json:"runtime,omitempty"`
	Agent   *Agent   `json:"agent,omitempty"`

	// Raw is the document exactly as the bundle carried it. A runtime that needs
	// a field this projection omits — telemetry, a provider block — re-reads it
	// rather than widening every harness's copy of the type.
	Raw []byte `json:"-"`
}

// Runtime is the ADK runtime section: where the Actor reports, and how loudly.
type Runtime struct {
	Name            string `json:"name"`
	Namespace       string `json:"namespace"`
	ControlPlaneURL string `json:"control_plane_url"`
	LogLevel        string `json:"log_level"`
}

// Agent is the ADK agent section: the identity the turn runs as, its
// instruction, and the model reference the runtime dials.
type Agent struct {
	Name        string `json:"name"`
	Instruction string `json:"instruction"`
	Model       *Model `json:"model"`
}

// Model is the ADK model reference. Only the model id is projected; the
// provider block beside it names a credential the runtime is not given.
type Model struct {
	Model string `json:"model"`
}

// IsDocument reports whether b is an ADK-shaped config rather than a runtime's
// own strict one. A BYO bundle always carries a runtime and/or an agent object,
// and neither name exists in a strict harness Config.
func IsDocument(b []byte) bool {
	var probe Bundle
	if err := json.Unmarshal(b, &probe); err != nil {
		return false
	}
	return probe.Runtime != nil || probe.Agent != nil
}

// Decode reads an ADK bundle into a Bundle whose Raw still holds the whole
// document. The read is lenient on purpose: ADKRuntimeConfig and
// ADKAgentConfig carry more fields than this projection names, so a bundle
// rendered by a newer controller must not fail an older runtime's boot. The
// document is rejected only when it is not JSON or names neither half.
func Decode(b []byte) (Bundle, error) {
	var out Bundle
	if err := json.Unmarshal(b, &out); err != nil {
		return Bundle{}, fmt.Errorf("decode ADK config: %w", err)
	}
	if out.Runtime == nil && out.Agent == nil {
		return Bundle{}, fmt.Errorf("ADK config has neither a runtime nor an agent object")
	}
	out.Raw = b
	return out, nil
}

// ControlPlaneURL returns the address the Actor reports to, empty when the
// bundle carries no runtime section.
func (b Bundle) ControlPlaneURL() string {
	if b.Runtime == nil {
		return ""
	}
	return b.Runtime.ControlPlaneURL
}

// LogLevel returns the bundle's logging verbosity, empty when unset.
func (b Bundle) LogLevel() string {
	if b.Runtime == nil {
		return ""
	}
	return b.Runtime.LogLevel
}

// Instruction returns the agent instruction the turn must carry, empty when the
// bundle names no agent.
func (b Bundle) Instruction() string {
	if b.Agent == nil {
		return ""
	}
	return b.Agent.Instruction
}

// ModelID returns the model reference the agent dials, empty when the bundle
// names no model. A runtime that cannot choose one itself must fail the boot
// rather than dial a default.
func (b Bundle) ModelID() string {
	if b.Agent == nil || b.Agent.Model == nil {
		return ""
	}
	return b.Agent.Model.Model
}
