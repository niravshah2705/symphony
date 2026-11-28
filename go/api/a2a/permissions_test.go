package a2a

import (
	"strings"
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
)

func permissionsMessage(payload any, declared bool) *a2atype.Message {
	message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("go"))
	message.Metadata = map[string]any{PermissionExtensionURI: payload}
	if declared {
		message.Extensions = []string{PermissionExtensionURI}
	}
	return message
}

func TestParsePermissions(t *testing.T) {
	tests := []struct {
		name     string
		message  *a2atype.Message
		want     string
		wantErr  bool
		redacted string
	}{
		{name: "nil message", message: nil},
		{name: "no metadata", message: a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("go"))},
		{
			name:    "bypass mode",
			message: permissionsMessage(map[string]any{"permission_mode": PermissionModeBypassPermissions}, true),
			want:    PermissionModeBypassPermissions,
		},
		{
			// The payload is a per-request preference, so it is honoured without the
			// extension declaration that a HITL response requires.
			name:    "bypass mode without declaration",
			message: permissionsMessage(map[string]any{"permission_mode": PermissionModeBypassPermissions}, false),
			want:    PermissionModeBypassPermissions,
		},
		{name: "empty payload", message: permissionsMessage(map[string]any{}, true)},
		{name: "empty mode", message: permissionsMessage(map[string]any{"permission_mode": ""}, true)},
		{name: "unknown field only", message: permissionsMessage(map[string]any{"other": true}, true)},
		{name: "scalar payload", message: permissionsMessage(PermissionModeBypassPermissions, true), wantErr: true},
		{name: "non-string mode", message: permissionsMessage(map[string]any{"permission_mode": 1}, true), wantErr: true},
		{
			// An unsupported mode must fail the request instead of running with the
			// runtime default, and the reason must not repeat the client's payload.
			name:     "unsupported mode",
			message:  permissionsMessage(map[string]any{"permission_mode": "sudo_please"}, true),
			wantErr:  true,
			redacted: "sudo_please",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ParsePermissions(tc.message)
			if (err != nil) != tc.wantErr {
				t.Fatalf("ParsePermissions() err = %v, wantErr = %v", err, tc.wantErr)
			}
			if got != tc.want {
				t.Fatalf("ParsePermissions() = %q, want %q", got, tc.want)
			}
			if tc.redacted != "" && strings.Contains(err.Error(), tc.redacted) {
				t.Fatalf("error %q echoes the payload value %q", err, tc.redacted)
			}
		})
	}
}

func TestParsePermissionsIgnoresOtherMetadata(t *testing.T) {
	message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("go"))
	message.Metadata = map[string]any{
		HITLExtensionURI:  map[string]any{"type": HITLTypeAskUserResponse},
		"fleet.dev/model": "gpt-5",
	}
	got, err := ParsePermissions(message)
	if err != nil || got != "" {
		t.Fatalf("ParsePermissions() = %q, %v; want an empty mode and no error", got, err)
	}
}
