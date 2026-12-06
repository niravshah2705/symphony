package fleetenv

import (
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/runtime"
)

func TestTurnEnvOmitsEmptyValues(t *testing.T) {
	if got := TurnEnv(runtime.Turn{}, ""); got != nil {
		t.Fatalf("TurnEnv(empty) = %v, want no entries", got)
	}
	// A turn without a context id still names its harness; a bare context still needs one.
	if got := strings.Join(TurnEnv(runtime.Turn{ContextID: "ctx-1"}, ""), ","); got != "FLEET_SESSION_ID=ctx-1" {
		t.Fatalf("got %q", got)
	}
	if got := strings.Join(TurnEnv(runtime.Turn{}, "codex"), ","); got != "FLEET_HARNESS_ID=codex" {
		t.Fatalf("got %q", got)
	}
	if got := strings.Join(TurnEnv(runtime.Turn{ContextID: "ctx-1"}, "codex"), ","); got != "FLEET_SESSION_ID=ctx-1,FLEET_HARNESS_ID=codex" {
		t.Fatalf("got %q", got)
	}
}

// The stamp must be per-turn truth: a base environment that already defines the names
// (a stale Harness env, an inherited shell value) is replaced, not shadowed, and every
// unrelated variable survives in order.
func TestStampReplacesAndPreserves(t *testing.T) {
	base := []string{"PATH=/usr/bin", "FLEET_SESSION_ID=stale", "OPENAI_BASE_URL=http://litellm/v1", "FLEET_HARNESS_ID=old"}
	stamped := Stamp(base, runtime.Turn{ContextID: "ctx-9"}, "opencode")
	joined := strings.Join(stamped, "\n")
	if strings.Count(joined, "FLEET_SESSION_ID=") != 1 || !strings.Contains(joined, "FLEET_SESSION_ID=ctx-9") {
		t.Fatalf("stale session survived: %v", stamped)
	}
	if strings.Count(joined, "FLEET_HARNESS_ID=") != 1 || !strings.Contains(joined, "FLEET_HARNESS_ID=opencode") {
		t.Fatalf("stale harness survived: %v", stamped)
	}
	if stamped[0] != "PATH=/usr/bin" || stamped[1] != "OPENAI_BASE_URL=http://litellm/v1" {
		t.Fatalf("base entries reordered or dropped: %v", stamped)
	}
	// The base slice is not mutated in place — drivers pass a shared Environment.
	if len(base) != 4 || base[1] != "FLEET_SESSION_ID=stale" {
		t.Fatalf("Stamp mutated its input: %v", base)
	}
	// An empty turn leaves the base untouched (identity), including prior stale values?
	// No: with no per-turn value there is nothing to assert, and rewriting the base is not
	// this helper's job.
	if got := Stamp(base, runtime.Turn{}, ""); len(got) != len(base) {
		t.Fatalf("empty stamp changed the environment: %v", got)
	}
}

// A driver built with no explicit environment inherits the process one when it spawns
// (exec.Cmd nil semantics); stamping a turn must not replace that with only the two
// fleet variables.
func TestStampNilBaseInheritsProcessEnv(t *testing.T) {
	t.Setenv("FLEET_TEST_INHERIT", "kept")
	stamped := Stamp(nil, runtime.Turn{ContextID: "ctx-1"}, "codex")
	joined := strings.Join(stamped, "\n")
	if !strings.Contains(joined, "FLEET_TEST_INHERIT=kept") {
		t.Fatalf("nil-base stamp dropped process inheritance: %d entries", len(stamped))
	}
	if !strings.Contains(joined, "FLEET_SESSION_ID=ctx-1") || !strings.Contains(joined, "FLEET_HARNESS_ID=codex") {
		t.Fatalf("stamp missing on inherited base: %s", joined)
	}
}

func TestCustomHeaders(t *testing.T) {
	if got := CustomHeaders(runtime.Turn{}, ""); got != "" {
		t.Fatalf("empty turn must render no headers, got %q", got)
	}
	if got := CustomHeaders(runtime.Turn{ContextID: "ctx-4"}, "claude"); got != "x-fleet-session-id: ctx-4\nx-fleet-harness-id: claude" {
		t.Fatalf("got %q", got)
	}
	// Claude Code splits the variable on newlines; a context id containing one would
	// inject an arbitrary header, and A2A context ids are opaque client input.
	if got := CustomHeaders(runtime.Turn{ContextID: "a\nx-evil: 1"}, "claude"); strings.Contains(got, "x-evil") {
		t.Fatalf("newline in a context id injected a header: %q", got)
	}
}
