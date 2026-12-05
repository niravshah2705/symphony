package adapter

import (
	"context"
	"testing"
)

// The byo door mounts this image with the ADK configuration document, not the
// compiler's strict one. Refusing it is what kept a bundle from booting past
// config decode, so the acceptance is asserted here rather than only in the
// config package: adapter.New is the call the Actor actually makes.
func TestNewAcceptsTheByoADKDocument(t *testing.T) {
	root := t.TempDir()
	document := `{"runtime":{"name":"harness-pi","namespace":"tenant-1",` +
		`"control_plane_url":"http://kagent-control-plane.kagent.svc","log_level":"info"},` +
		`"agent":{"name":"agent-pi-worker","instruction":"You are terse.\n",` +
		`"model":{"model":"openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"}}}`
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(document),
		Workspace:    root + "/workspace",
		DurableDir:   root + "/durable",
		EphemeralDir: root + "/ephemeral",
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err != nil {
		t.Fatalf("New: %v", err)
	}
}

// The fallback is for ADK bundles, not for anything the strict shape rejects, so a
// document naming neither half must still fail.
func TestNewRefusesADocumentThatIsNeitherShape(t *testing.T) {
	root := t.TempDir()
	if _, err := New(context.Background(), Input{
		ConfigJSON:   []byte(`{"executable":"/usr/local/bin/pi-runtime","unrelated":true}`),
		Workspace:    root + "/workspace",
		DurableDir:   root + "/durable",
		EphemeralDir: root + "/ephemeral",
		Environment:  []string{"PATH=/bin:/usr/bin"},
	}); err == nil {
		t.Fatal("New accepted a document with neither a runtime nor an agent object")
	}
}
