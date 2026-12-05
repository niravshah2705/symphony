package hitl

import (
	"encoding/json"
	"strings"
	"testing"
)

// These arguments are copied into the input-required status message, which the controller
// persists as task history, which GetTask replays to every later reader, which the browser
// renders as text. Two things follow that do not follow for a tool call that merely runs: the
// payload has a size ceiling, because one `Write` with a megabyte of content is stored forever
// and re-served on every reload; and secret-shaped values have no business being there, because
// the human who approves `curl -H "Authorization: Bearer sk-…"` should see that a credential is
// involved without the credential itself becoming a durable, readable artifact.

func TestArgsLeavesAnOrdinaryCallAlone(t *testing.T) {
	in := map[string]any{"url": "https://example.com", "max_bytes": float64(2048), "raw": true, "nothing": nil}
	got := Args(in, 8<<10)
	if got["url"] != "https://example.com" || got["max_bytes"] != float64(2048) || got["raw"] != true {
		t.Errorf("non-sensitive args were altered: %+v", got)
	}
	if _, ok := got["nothing"]; !ok {
		t.Errorf("a nil value was dropped: %+v", got)
	}
}

// The copy is the point: the runtime owns its argument map and may keep using or mutating it
// after the pause is published, and task history must not change underneath a reader.
func TestArgsCopiesRatherThanRewrites(t *testing.T) {
	inner := map[string]any{"url": "https://example.com"}
	in := map[string]any{"request": inner}
	got := Args(in, 8<<10)
	inner["url"] = "https://mutated.invalid"
	in["added"] = "later"
	if nested, ok := got["request"].(map[string]any); !ok || nested["url"] != "https://example.com" {
		t.Errorf("the published args tracked the caller's edits: %+v", got)
	}
	if _, ok := got["added"]; ok {
		t.Errorf("a key added after publishing appeared in the args")
	}
}

// A credential is redacted wherever it hides: the header map of an http call, the environment of
// a shell call, one element of a list, a key spelled with different case. All of these are shapes
// real CLIs produce, and one that leaks makes the pause the disclosure.
func TestArgsRedactsCredentialShapedKeys(t *testing.T) {
	for _, key := range []string{"token", "Token", "API_KEY", "api-key", "authorization", "secret", "password", "cookie", "access_key", "private_key", "headers", "env", "credentials"} {
		got := Args(map[string]any{"nested": map[string]any{key: "sk-live-abcdef"}}, 8<<10)
		nested, ok := got["nested"].(map[string]any)
		if !ok {
			t.Fatalf("%s: nested object disappeared", key)
		}
		if nested[key] != Redacted {
			t.Errorf("key %q kept its value (%v), want it redacted", key, nested[key])
		}
	}
	// Inside a list is where a shell command puts its secret.
	got := Args(map[string]any{"command": []any{"curl", "-H", "Authorization: Bearer sk-live", "--data", `{"api_key":"sk-live"}`}}, 8<<10)
	list, ok := got["command"].([]any)
	if !ok || len(list) != 5 {
		t.Fatalf("a list argument was not preserved: %+v", got["command"])
	}
	for index, value := range list {
		if text, _ := value.(string); strings.Contains(strings.ToLower(text), "sk-live") {
			t.Errorf("element %d still carries the secret: %q", index, text)
		}
	}
}

// A redaction must not be a deletion. Under a key that names credential material, every value
// inside is replaced and none of the names disappear: the approver decides from the fact that an
// Authorization header is being sent, and a vanished key would read as "nothing sensitive here".
func TestArgsRedactionKeepsTheShape(t *testing.T) {
	got := Args(map[string]any{"headers": map[string]any{"Authorization": "Bearer x", "Accept": "application/json"}, "url": "https://example.com"}, 8<<10)
	headers, ok := got["headers"].(map[string]any)
	if !ok {
		t.Fatalf("headers disappeared entirely: %+v", got)
	}
	for _, name := range []string{"Authorization", "Accept"} {
		if headers[name] != Redacted {
			t.Errorf("header %q kept content (%v): the value of a header is exactly what must not be shown", name, headers[name])
		}
	}
	if got["url"] != "https://example.com" {
		t.Errorf("a benign sibling argument was altered: %v", got["url"])
	}
}

// One Write tool call can carry a whole file. The task stores it, replays it on every GetTask,
// and renders it in the card, so the ceiling is the ceiling.
func TestArgsBoundsLengthAndTotal(t *testing.T) {
	got := Args(map[string]any{"content": strings.Repeat("a", 40_000)}, 8<<10)
	content, ok := got["content"].(string)
	if !ok {
		t.Fatalf("a long string became %T", got["content"])
	}
	if len(content) > MaxValueBytes+len(TruncatedMarker)+8 {
		t.Errorf("a single value kept %d bytes, want it bounded near %d", len(content), MaxValueBytes)
	}
	if !strings.Contains(content, TruncatedMarker) {
		t.Errorf("the truncated value says nothing about being truncated: %q", content)
	}
	if !strings.HasPrefix(content, strings.Repeat("a", 64)) {
		t.Error("truncation discarded the beginning of the value, so the card shows nothing useful")
	}

	wide := map[string]any{}
	for i := 0; i < 400; i++ {
		wide[strings.Repeat("k", 40)+string(rune('a'+i%26))+string(rune('a'+i/26))] = strings.Repeat("v", 60)
	}
	bounded := Args(wide, 8<<10)
	encoded, err := json.Marshal(bounded)
	if err != nil {
		t.Fatalf("sanitized args are not encodable: %v", err)
	}
	if len(encoded) > 8<<10 {
		t.Errorf("the payload is %d bytes, over the %d byte ceiling", len(encoded), 8<<10)
	}
	if _, ok := bounded[DroppedKey]; !ok {
		t.Errorf("dropping %d keys left no trace of it: %+v", len(wide)-len(bounded)+1, bounded)
	}
}

func TestArgsEdgeCases(t *testing.T) {
	if got := Args(nil, 8<<10); got != nil {
		t.Errorf("nil args became %+v", got)
	}
	// A pathological limit must still produce something encodable rather than an empty card.
	if got := Args(map[string]any{"url": "https://example.com"}, 1); len(got) == 0 {
		t.Error("a tiny limit deleted every argument instead of bounding them")
	}
	// A cyclic structure must not hang the harness that is trying to ask a question.
	cyclic := map[string]any{"name": "loop"}
	cyclic["self"] = cyclic
	if got := Args(cyclic, 8<<10); got["name"] != "loop" {
		t.Errorf("a cyclic argument map produced %+v", got)
	}
}
