// Package hitl holds what every Harness pause shares, independent of which CLI produced it:
// the durable record of a turn awaiting a human, the store that keeps it private, and the rules
// for putting a tool's arguments in front of a person safely.
//
// It exists because a pause is the one part of a Harness turn that outlives the process that
// made it, and because the argument list a human reads to decide is simultaneously persisted as
// task history, replayed by GetTask, and rendered by the browser. That copy path is where a
// credential or a megabyte of file content escapes, so it is bounded and redacted here rather
// than in each of ten adapters.
package hitl

import (
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
)

const (
	// Redacted replaces credential content. The key survives: an approver needs to know an
	// Authorization header is being sent, and a vanished key reads as "nothing sensitive
	// here". Under a key that names credential material, every value inside it is replaced,
	// because a connection string or a cookie is a secret under a benign-looking name.
	Redacted = "[redacted]"
	// TruncatedMarker ends a value that exceeded MaxValueBytes, so a bounded card still
	// says it is a partial view.
	TruncatedMarker = "…[truncated]"
	// DroppedKey records that whole arguments were left out by the total-size ceiling.
	DroppedKey = "_sanitized"
	// MaxValueBytes bounds one string value. A file write or a shell heredoc is otherwise
	// unbounded and lands in task history permanently.
	MaxValueBytes = 512
	// DefaultArgsLimit is the ceiling applied at the one place a pause is published.
	DefaultArgsLimit = 8 << 10
	// maxDepth stops a self-referencing argument map from recursing forever.
	maxDepth = 8
)

// sensitiveKeys are matched against a key with its case, underscores, dashes and spaces removed.
// They are the shapes that appear in tool arguments, not a general secret scanner: a value under
// a matching key is never copied out.
var sensitiveKeys = []string{
	"token", "apikey", "secret", "password", "passwd", "credential", "authorization",
	"cookie", "accesskey", "privatekey", "sessionkey", "header", "headers", "env", "environment",
	"certificate", "signature", "connectionstring",
}

// inlineSecret matches a credential that travels inside a free-text value — a shell command, a
// URL query, or a JSON string someone passed as text — where the key name is one argument away
// from the secret rather than in a field name.
var inlineSecret = regexp.MustCompile(`(?i)("?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|bearer|authorization|x-api-key)\b"?[ \t]*[:=][ \t]*"?)([^\s"',;}&]{4,})`)

// secretShapes matches credential formats that are recognisable without a key at all.
var secretShapes = regexp.MustCompile(`\b(?:sk|ghp|gho|github_pat|xox[baprs|d])-?[A-Za-z0-9_\-]{8,}|AKIA[0-9A-Z]{16}|Bearer[ \t]+[A-Za-z0-9._\-]+`)

// Args returns a copy of a parked tool call's arguments that is safe to publish as task history:
// credential-shaped values redacted, one value bounded to MaxValueBytes, and the whole payload
// kept inside limit bytes of JSON. The input is never modified, because the runtime owns it and
// may keep using it after the pause is served.
func Args(args map[string]any, limit int) map[string]any {
	if args == nil {
		return nil
	}
	cleaned := make(map[string]any, len(args))
	for key, value := range args {
		cleaned[key] = walk(key, value, 0, isSensitive(key))
	}
	return bound(cleaned, limit)
}

// walk copies one value. secretParent means the value sits under a key that names credential
// material — headers, env, a token store — in which case its text is not shown at all, while its
// structure is: an approver needs to see that an Authorization header is being sent, and never
// needs its value to make that decision.
func walk(key string, value any, depth int, secretParent bool) any {
	switch typed := value.(type) {
	case nil, bool, float64, float32, int, int64, uint64, json.Number:
		return typed
	case string:
		if secretParent {
			return Redacted
		}
		return scalar(typed)
	case map[string]any:
		return walkMap(typed, depth, secretParent)
	case []any:
		return walkList(typed, depth, secretParent)
	case []string:
		list := make([]any, len(typed))
		for index, item := range typed {
			list[index] = walk("", item, depth+1, secretParent)
		}
		return list
	default:
		// A value the harness cannot describe is not shown. Anything that survives JSON
		// marshalling here arrives through the decoder's own types, so this is the
		// path a runtime passes a struct down.
		encoded, err := json.Marshal(typed)
		if err != nil {
			return Redacted
		}
		if secretParent {
			return Redacted
		}
		return scalar(string(encoded))
	}
}

func walkMap(in map[string]any, depth int, secretParent bool) any {
	if depth >= maxDepth {
		return Redacted
	}
	out := make(map[string]any, len(in))
	for key, value := range in {
		// The parent's status is inherited: everything under `headers` or `env` is
		// credential material, whatever the child is called.
		out[key] = walk(key, value, depth+1, secretParent || isSensitive(key))
	}
	return out
}

func walkList(in []any, depth int, secretParent bool) any {
	if depth >= maxDepth {
		return Redacted
	}
	out := make([]any, len(in))
	for index, nested := range in {
		// A list element has no key of its own, so under a sensitive parent its text is
		// the parent's content: `env: ["DATABASE_URL=postgres://u:p@h"]`.
		out[index] = walk("", nested, depth+1, secretParent)
	}
	return out
}

func scalar(value string) string {
	if secretShapes.MatchString(value) || inlineSecret.MatchString(value) {
		value = secretShapes.ReplaceAllString(value, Redacted)
		value = inlineSecret.ReplaceAllString(value, "$1"+Redacted)
	}
	if len(value) <= MaxValueBytes {
		return value
	}
	// Cut on a rune boundary so the card cannot end mid-emoji, then name what was dropped.
	cut := MaxValueBytes
	for cut > 0 && !utf8Start(value, cut) {
		cut--
	}
	return value[:cut] + TruncatedMarker
}

func utf8Start(value string, index int) bool { return value[index]&0xC0 != 0x80 }

func isSensitive(key string) bool {
	normalized := strings.ToLower(key)
	normalized = strings.NewReplacer("_", "", "-", "", " ", "").Replace(normalized)
	for _, pattern := range sensitiveKeys {
		if normalized == pattern || strings.Contains(normalized, pattern) {
			return true
		}
	}
	return false
}

// bound enforces the total. Keys are dropped, largest-first by encoded size, until the payload
// fits — and the drop is recorded, because a card that quietly shows three of forty arguments
// tells the approver they are looking at the whole call.
func bound(args map[string]any, limit int) map[string]any {
	dropped := 0
	for {
		encoded, err := json.Marshal(withoutMarker(args))
		if err != nil {
			// Unencodable means unpublishable; the caller turns this into a failed task
			// rather than leaking a Go representation into the wire.
			return args
		}
		if len(encoded) <= limit || len(args) <= 1 {
			break
		}
		delete(args, largest(args))
		dropped++
	}
	if dropped > 0 {
		args[DroppedKey] = truncationNote(dropped)
	}
	return args
}

func truncationNote(dropped int) string {
	return strconv.Itoa(dropped) + " argument(s) omitted for size"
}

func withoutMarker(args map[string]any) map[string]any {
	if _, ok := args[DroppedKey]; !ok {
		return args
	}
	out := make(map[string]any, len(args))
	for key, value := range args {
		if key != DroppedKey {
			out[key] = value
		}
	}
	return out
}

func largest(args map[string]any) string {
	best, size := "", -1
	for key, value := range args {
		if key == DroppedKey {
			continue
		}
		encoded, err := json.Marshal(value)
		if err != nil {
			continue
		}
		if total := len(encoded) + len(key); total > size {
			best, size = key, total
		}
	}
	if best == "" {
		for key := range args {
			if key != DroppedKey {
				return key
			}
		}
	}
	return best
}
