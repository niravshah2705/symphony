package adapter

import (
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/codex/config"
	"github.com/niravshah2705/symphony/go/harness/internal/fleetenv"
)

// The billing callback reads x-fleet-session-id / x-fleet-harness-id off the model request.
// Codex resolves env_http_headers by name from the process environment at request time, so
// the durable config.toml must name the variables and never their values — the driver
// stamps the per-turn values onto the one app-server process this turn spawns.
func TestRenderConfigBindsFleetHeadersToEnvNames(t *testing.T) {
	contents, err := renderConfig(config.Config{
		Model:    "gpt-5",
		Provider: config.Provider{Name: "openai", BaseURL: "http://litellm.litellm.svc.cluster.local:4000/v1"},
	}, "/tmp/codex-home", false)
	if err != nil {
		t.Fatal(err)
	}
	toml := string(contents)
	for _, want := range []string{
		"[model_providers.kagent-openai.env_http_headers]",
		"x-fleet-session-id = '" + fleetenv.SessionEnvName + "'",
		"x-fleet-harness-id = '" + fleetenv.HarnessEnvName + "'",
	} {
		if !strings.Contains(toml, want) {
			t.Fatalf("config.toml missing %q:\n%s", want, toml)
		}
	}
	if strings.Contains(toml, "ctx-") {
		t.Fatalf("a turn value leaked into the durable config:\n%s", toml)
	}
}
