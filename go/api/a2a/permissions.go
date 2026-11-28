package a2a

import (
	"fmt"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
)

const (
	// PermissionExtensionURI is the fleet-private A2A extension a chat surface
	// uses to ask for a non-default permission mode on one run. It is not a
	// kagent extension: only harnesses that opt in read it.
	PermissionExtensionURI = "https://fleet.dev/extensions/permissions/v1"

	// PermissionModeBypassPermissions is the wire spelling of
	// runtime.PermissionModeBypassPermissions. The api package names the wire
	// value and the runtime package names the turn value; they are the same
	// string, and the qoder driver is the consumer that maps it onto the native
	// CLI flag.
	PermissionModeBypassPermissions = "bypass_permissions"
)

// permissionModes are the modes a client may request. A mode the runtime does
// not implement is a rejected request, not a silently ignored one: an operator
// who flips a "full access" control must learn when it did not apply.
var permissionModes = []string{PermissionModeBypassPermissions}

// TurnPermissions is the extension payload carried under PermissionExtensionURI.
// An omitted key means the runtime's own default, so the off state sends nothing.
type TurnPermissions struct {
	PermissionMode string `json:"permission_mode,omitempty"`
}

// ParsePermissions returns the permission mode requested for one message, or ""
// when the message carries no such request.
//
// Unlike the HITL payloads, this one does not require the extension to be
// declared in Message.Extensions. A HITL response gates a stored state
// transition, so its declaration is part of the correlation; a permission mode
// is a per-request preference whose absent value is already the safe default,
// so a payload that arrives without the declaration is honoured rather than
// rejected.
func ParsePermissions(message *a2atype.Message) (string, error) {
	if message == nil || len(message.Metadata) == 0 {
		return "", nil
	}
	raw, ok := message.Metadata[PermissionExtensionURI]
	if !ok || raw == nil {
		return "", nil
	}
	payload, ok := raw.(map[string]any)
	if !ok {
		return "", fmt.Errorf("%s payload must be an object", PermissionExtensionURI)
	}
	value, ok := payload["permission_mode"]
	if !ok || value == nil {
		return "", nil
	}
	mode, ok := value.(string)
	if !ok {
		return "", fmt.Errorf("%s permission_mode must be a string", PermissionExtensionURI)
	}
	if mode == "" {
		return "", nil
	}
	for _, allowed := range permissionModes {
		if mode == allowed {
			return mode, nil
		}
	}
	return "", fmt.Errorf("unsupported permission mode: want one of %v", permissionModes)
}
