// Package fleetenv stamps the fleet's per-turn identity into the environment of the
// spawned CLI, so every model call carries the session and harness the LiteLLM
// billing callback needs (deploy/litellm/fleet_identity.py reads the
// x-fleet-session-id / x-fleet-harness-id request headers; each driver turns these
// variables into headers with its CLI's own mechanism).
package fleetenv

import (
	"os"
	"strings"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

const (
	// SessionEnvName holds the A2A context id of the turn being run. One CLI process is
	// spawned per turn, so a static environment variable is per-turn truth here.
	SessionEnvName = "FLEET_SESSION_ID"
	// HarnessEnvName holds the runtime token (codex, opencode, claude, …) — the same
	// vocabulary as the fleet_harness key metadata and the picker rows.
	HarnessEnvName = "FLEET_HARNESS_ID"
)

// TurnEnv returns the KEY=VALUE entries for this turn, omitting any with no value: an
// unset variable must beat an empty one, because fleet_identity treats "" as absent and
// some CLIs refuse to bind a header from a missing variable at all.
func TurnEnv(turn runtime.Turn, harness string) []string {
	var entries []string
	if session, ok := headerSafe(turn.ContextID); ok {
		entries = append(entries, SessionEnvName+"="+session)
	}
	if harness != "" {
		entries = append(entries, HarnessEnvName+"="+harness)
	}
	return entries
}

// Stamp appends TurnEnv to a base environment, replacing any earlier definition of the
// same names so the per-turn value is the one the CLI resolves. A nil base keeps exec.Cmd's
// inherit-the-process semantics: stamping must not silently turn "inherit everything" into
// "only the two fleet variables".
func Stamp(environment []string, turn runtime.Turn, harness string) []string {
	entries := TurnEnv(turn, harness)
	if len(entries) == 0 {
		return environment
	}
	base := environment
	if base == nil {
		base = os.Environ()
	}
	stamped := make([]string, 0, len(base)+len(entries))
	for _, variable := range base {
		name, _, _ := strings.Cut(variable, "=")
		if name != SessionEnvName && name != HarnessEnvName {
			stamped = append(stamped, variable)
		}
	}
	return append(stamped, entries...)
}

// CustomHeaders renders the value for Claude Code's ANTHROPIC_CUSTOM_HEADERS — newline
// separated "Name: Value" pairs the CLI attaches to every model request — and returns ""
// when there is nothing to stamp, so the caller omits the variable entirely rather than
// sending empty headers.
func CustomHeaders(turn runtime.Turn, harness string) string {
	var lines []string
	if session, ok := headerSafe(turn.ContextID); ok {
		lines = append(lines, "x-fleet-session-id: "+session)
	}
	if harness != "" {
		lines = append(lines, "x-fleet-harness-id: "+harness)
	}
	return strings.Join(lines, "\n")
}

// headerSafe drops a context id that cannot be a header value: the id is opaque client
// input, and one carrying CR/LF would inject an additional header (CustomHeaders) or an
// additional environment entry (env-var interpolation) rather than just a session id.
func headerSafe(value string) (string, bool) {
	if value == "" || strings.ContainsAny(value, "\r\n") {
		return "", false
	}
	return value, true
}
