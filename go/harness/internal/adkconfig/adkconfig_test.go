package adkconfig

import (
	"bytes"
	"testing"
)

const adkDocument = `{
	"runtime": {"name": "test-agent-opencode-worker", "namespace": "org-test",
	            "control_plane_url": "http://kagent-control-plane.kagent.svc", "log_level": "debug",
	            "gateway_url": "http://gateway.example", "builtin_tools": {"unmodeled": true}},
	"agent": {"name": "test-agent-opencode-worker",
	          "description": "Fleet coding workflow (OpenCode runtime)",
	          "instruction": "You are a concise coding agent. Plan, then act.\n",
	          "model": {"model": "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
	                    "headers": {"x-fleet-org-id": "org-1"}}},
	"token_propagation": {"unmodeled": true}
}`

func TestIsDocument(t *testing.T) {
	if IsDocument([]byte(`{"version":1,"executable":"opencode","model":"m"}`)) {
		t.Fatal("a strict harness document must not be classified as ADK")
	}
	if !IsDocument([]byte(adkDocument)) {
		t.Fatal("an ADK document was not classified as ADK")
	}
	// Either half alone is enough: a bundle may carry runtime settings with no
	// agent, or an agent the controller rendered without runtime overrides.
	if !IsDocument([]byte(`{"runtime":{}}`)) || !IsDocument([]byte(`{"agent":{}}`)) {
		t.Fatal("a bundle naming only one half is still an ADK document")
	}
	if IsDocument([]byte(`[]`)) || IsDocument([]byte(`not json`)) || IsDocument(nil) {
		t.Fatal("a non-object or invalid document must not be classified as ADK")
	}
}

// The generated ADKConfig carries more than this projection names, so an
// unmodeled field is expected rather than an error, and the bytes survive for a
// runtime that needs one.
func TestDecodeCarriesRawAndIgnoresUnmodeledFields(t *testing.T) {
	doc, err := Decode([]byte(adkDocument))
	if err != nil {
		t.Fatalf("Decode: %v", err)
	}
	if !bytes.Equal(doc.Raw, []byte(adkDocument)) {
		t.Error("Raw must be the document as delivered, not a re-encode")
	}
	if doc.ControlPlaneURL() != "http://kagent-control-plane.kagent.svc" {
		t.Errorf("control_plane_url = %q", doc.ControlPlaneURL())
	}
	if doc.LogLevel() != "debug" {
		t.Errorf("log_level = %q", doc.LogLevel())
	}
	if doc.Instruction() != "You are a concise coding agent. Plan, then act.\n" {
		t.Errorf("instruction = %q", doc.Instruction())
	}
	if doc.ModelID() != "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free" {
		t.Errorf("model = %q", doc.ModelID())
	}
}

// A BYO bundle can be partial: the controller renders only what the Agent CR
// declares. Every projection must answer empty rather than panic.
func TestProjectionsAreNilSafe(t *testing.T) {
	for _, tc := range []struct {
		name, document, wantURL, wantInstruction, wantModel string
	}{
		{"runtime only", `{"runtime":{"control_plane_url":"http://cp","log_level":"info"}}`, "http://cp", "", ""},
		{"agent only", `{"agent":{"instruction":"be concise"}}`, "", "be concise", ""},
		{"agent without a model", `{"agent":{"name":"a","instruction":"x"}}`, "", "x", ""},
		{"model without an id", `{"agent":{"model":{}}}`, "", "", ""},
		{"empty halves", `{"runtime":{},"agent":{}}`, "", "", ""},
	} {
		doc, err := Decode([]byte(tc.document))
		if err != nil {
			t.Fatalf("Decode(%s): %v", tc.name, err)
		}
		if got := doc.ControlPlaneURL(); got != tc.wantURL {
			t.Errorf("%s: ControlPlaneURL = %q, want %q", tc.name, got, tc.wantURL)
		}
		if got := doc.Instruction(); got != tc.wantInstruction {
			t.Errorf("%s: Instruction = %q, want %q", tc.name, got, tc.wantInstruction)
		}
		if got := doc.ModelID(); got != tc.wantModel {
			t.Errorf("%s: ModelID = %q, want %q", tc.name, got, tc.wantModel)
		}
		if got := doc.LogLevel(); got != "" && tc.name != "runtime only" {
			t.Errorf("%s: LogLevel = %q, want empty", tc.name, got)
		}
	}
}

func TestDecodeRejectsForeignAndInvalidDocuments(t *testing.T) {
	if _, err := Decode([]byte(`{"version":1,"executable":"opencode"}`)); err == nil {
		t.Fatal("expected a strict document to be rejected as an ADK bundle")
	}
	if _, err := Decode([]byte(`{}`)); err == nil {
		t.Fatal("expected a document naming neither half to be rejected")
	}
	if _, err := Decode([]byte(`garbage`)); err == nil {
		t.Fatal("expected invalid JSON to be rejected")
	}
}
