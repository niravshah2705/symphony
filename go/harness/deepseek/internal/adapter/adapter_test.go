package adapter

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/niravshah2705/symphony/go/harness/deepseek/config"
)

// instruction carries the characters that would break a naive YAML writer: an
// embedded quote, a newline, a leading dash and a hash.
const instruction = "You are terse.\nNever answer with \"maybe\".\n" +
	"# guides\n- not a list item\n\tindented"

const litellmURL = "http://litellm.tenant.svc.cluster.local:4000/v1"

func strictConfig(t *testing.T, executable, model, systemPrompt string) []byte {
	t.Helper()
	document, err := json.Marshal(config.Config{
		Version: config.Version, Executable: executable,
		Model: model, SystemPrompt: systemPrompt,
		MaxEventBytes: 1 << 20, MaxStderrBytes: 1 << 16, InterruptGraceMillis: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	return document
}

type paths struct{ workspace, durable, ephemeral string }

func newPaths(t *testing.T) paths {
	t.Helper()
	directory := t.TempDir()
	return paths{
		workspace: filepath.Join(directory, "workspace"),
		durable:   filepath.Join(directory, "durable"),
		ephemeral: filepath.Join(directory, "ephemeral"),
	}
}

func environment(baseURL string) []string {
	entries := []string{"PATH=/bin:/usr/bin", "OPENAI_API_KEY=kagent-egress-placeholder"}
	if baseURL != "" {
		entries = append(entries, config.ModelBaseURLEnvName+"="+baseURL)
	}
	return entries
}

func patchPath(dirs paths) string { return filepath.Join(dirs.ephemeral, patchFileName) }

func TestNewRoutesTheModelAndInstructionThroughAPatch(t *testing.T) {
	dirs := newPaths(t)
	d, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "dsh", "deepseek/deepseek-chat", instruction),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  environment(litellmURL),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	contents, err := os.ReadFile(patchPath(dirs))
	if err != nil {
		t.Fatalf("read profile patch: %v", err)
	}
	// This is the document dsh accepts: the route names the endpoint's variables,
	// never their values, and the instruction arrives as one quoted scalar.
	want := `- id: "agent-default-model"
  config:
    provider: "litellm"
    model: "deepseek/deepseek-chat"
- id: "llm-pi-ai"
  config:
    providers:
      litellm:
        api: "openai-completions"
        baseURL: "http://litellm.tenant.svc.cluster.local:4000/v1"
        apiKeyEnv: "OPENAI_API_KEY"
        models:
          - id: "deepseek/deepseek-chat"
- id: "system-prompt"
  config:
    personaPrefix: "You are terse.\nNever answer with \"maybe\".\n# guides\n- not a list item\n\tindented"
`
	if got := string(contents); got != want {
		t.Fatalf("profile patch =\n%s\nwant\n%s", got, want)
	}
	if info, err := os.Stat(patchPath(dirs)); err != nil {
		t.Fatal(err)
	} else if info.Mode().Perm() != 0o600 {
		t.Fatalf("patch mode = %v, want owner-only", info.Mode().Perm())
	}
	args := strings.Join(d.Args("session-1"), " ")
	if !strings.Contains(args, "--patch "+patchPath(dirs)) {
		t.Fatalf("Args() = %q, want the generated patch", args)
	}
	if strings.Contains(args, "terse") || strings.Contains(args, "deepseek/deepseek-chat") {
		t.Fatalf("Args() = %q, want neither the instruction nor the model in argv", args)
	}
}

func TestNewTakesTheRouteFromTheByoAdkDocument(t *testing.T) {
	dirs := newPaths(t)
	document := `{"runtime":{"name":"harness-deepseek","namespace":"tenant-1"},"agent":{"name":"agent-deepseek-worker","instruction":` +
		jsonString(t, instruction) + `,"model":{"model":"openrouter/deepseek/deepseek-chat"}}}`
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(document),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  environment(litellmURL),
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	contents, err := os.ReadFile(patchPath(dirs))
	if err != nil {
		t.Fatalf("read profile patch: %v", err)
	}
	for _, line := range []string{
		`    model: "openrouter/deepseek/deepseek-chat"`,
		`          - id: "openrouter/deepseek/deepseek-chat"`,
		`    personaPrefix: "You are terse.\n`,
	} {
		if !strings.Contains(string(contents), line) {
			t.Fatalf("profile patch is missing %q:\n%s", line, contents)
		}
	}
}

func TestNewWritesNoPatchWhenTheConfigContributesNothing(t *testing.T) {
	// The route needs both a model and an endpoint: writing a route with an empty
	// base URL would fail inside the CLI, whereas leaving the profile alone lets it
	// report its own configuration error.
	for _, tc := range []struct {
		name, model, instruction, baseURL string
	}{
		{name: "model without an endpoint", model: "deepseek/deepseek-chat"},
		{name: "endpoint without a model", baseURL: litellmURL},
		{name: "nothing at all"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dirs := newPaths(t)
			d, err := New(context.Background(), Input{
				ConfigJSON:   strictConfig(t, "dsh", tc.model, tc.instruction),
				Workspace:    dirs.workspace,
				DurableDir:   dirs.durable,
				EphemeralDir: dirs.ephemeral,
				Environment:  environment(tc.baseURL),
			})
			if err != nil {
				t.Fatalf("New: %v", err)
			}
			if _, err := os.Stat(patchPath(dirs)); !os.IsNotExist(err) {
				t.Fatalf("profile patch was written for a config that routes nothing: %v", err)
			}
			if args := strings.Join(d.Args(""), " "); strings.Contains(args, "--patch") {
				t.Fatalf("Args() = %q, want no patch argument", args)
			}
		})
	}
}

func TestNewPatchesTheInstructionAloneWhenNoModelIsRouted(t *testing.T) {
	dirs := newPaths(t)
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "dsh", "", instruction),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  environment(litellmURL),
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	contents, err := os.ReadFile(patchPath(dirs))
	if err != nil {
		t.Fatalf("read profile patch: %v", err)
	}
	got := string(contents)
	if !strings.HasPrefix(got, "- id: \"system-prompt\"\n") {
		t.Fatalf("profile patch =\n%s, want the instruction entry first", got)
	}
	for _, absent := range []string{modelEntryPlugin, providerPlugin} {
		if strings.Contains(got, absent) {
			t.Fatalf("profile patch routes a model the config does not set:\n%s", got)
		}
	}
}

func TestNewRetiresAStalePatch(t *testing.T) {
	dirs := newPaths(t)
	// The Actor entrypoint creates its ephemeral directory before the adapter runs.
	if err := os.MkdirAll(dirs.ephemeral, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := []byte("- id: \"agent-default-model\"\n  config:\n    model: \"an earlier route\"\n")
	if err := os.WriteFile(patchPath(dirs), stale, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "dsh", "", ""),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  environment(""),
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, err := os.Stat(patchPath(dirs)); !os.IsNotExist(err) {
		t.Fatalf("stale profile patch survived a config that routes nothing: %v", err)
	}
}

func TestNewRelocatesTheHarnessHome(t *testing.T) {
	dirs := newPaths(t)
	if _, err := New(context.Background(), Input{
		ConfigJSON:   strictConfig(t, "dsh", "deepseek/deepseek-chat", instruction),
		Workspace:    dirs.workspace,
		DurableDir:   dirs.durable,
		EphemeralDir: dirs.ephemeral,
		Environment:  environment(litellmURL),
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
	// The session log a continuation resumes from lives under DurableDir, and the
	// workspace itself must stay empty of harness state.
	if _, err := os.Stat(filepath.Join(dirs.durable, "deepseek")); err != nil {
		t.Fatalf("durable harness home: %v", err)
	}
	entries, err := os.ReadDir(dirs.workspace)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("workspace holds harness state: %v", entries)
	}
}

func jsonString(t *testing.T, value string) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}
