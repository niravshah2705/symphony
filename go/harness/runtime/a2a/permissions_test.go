package a2a

import (
	"testing"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	apia2a "github.com/niravshah2705/symphony/go/api/a2a"
	"github.com/niravshah2705/symphony/go/harness/runtime"
)

func promptContext(t *testing.T, metadata map[string]any) *a2asrv.ExecutorContext {
	t.Helper()
	message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("fix the test"))
	message.Metadata = metadata
	return &a2asrv.ExecutorContext{Message: message, TaskID: "task-1", ContextID: "ctx-1"}
}

func permissionsMetadata(mode any) map[string]any {
	return map[string]any{
		apia2a.PermissionExtensionURI: map[string]any{"permission_mode": mode},
	}
}

// TestValidateRequestPermissionMode covers the three turn shapes a chat surface
// can send: a first prompt, a tool approval, and an ask-user answer. A mode that
// reached only the first shape would vanish on the turn where a tool actually
// runs.
func TestValidateRequestPermissionMode(t *testing.T) {
	approvalRequest := a2atype.NewMessage(a2atype.MessageRoleAgent, a2atype.NewTextPart("approve writing files?"))
	if err := apia2a.AttachHITL(approvalRequest, &apia2a.ToolApprovalRequest{
		Type: apia2a.HITLTypeToolApprovalRequest,
		Tools: []apia2a.HITLTool{
			{ID: "call-1", CallID: "call-1", Name: "write_file", Args: map[string]any{"path": "notes.txt"}},
		},
	}); err != nil {
		t.Fatalf("AttachHITL: %v", err)
	}
	askRequest := a2atype.NewMessage(a2atype.MessageRoleAgent, a2atype.NewTextPart("which file?"))
	if err := apia2a.AttachHITL(askRequest, &apia2a.AskUserRequest{
		Type:      apia2a.HITLTypeAskUserRequest,
		ID:        "ask-1",
		Questions: []apia2a.HITLQuestion{{Question: "Which file?", Choices: []string{"a", "b"}}},
	}); err != nil {
		t.Fatalf("AttachHITL: %v", err)
	}
	stored := func(request *a2atype.Message) *a2atype.Task {
		return &a2atype.Task{
			ID:        "task-1",
			ContextID: "ctx-1",
			Status:    a2atype.TaskStatus{State: a2atype.TaskStateInputRequired, Message: request},
		}
	}

	approvalResponse := func(mode any) *a2atype.Message {
		message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("yes"))
		if err := apia2a.AttachHITL(message, &apia2a.ToolApprovalResponse{
			Type:      apia2a.HITLTypeToolApprovalResponse,
			Approvals: []apia2a.ToolApproval{{ID: "call-1", Approved: true}},
		}); err != nil {
			t.Fatalf("AttachHITL: %v", err)
		}
		if mode != nil {
			if message.Metadata == nil {
				message.Metadata = map[string]any{}
			}
			message.Metadata[apia2a.PermissionExtensionURI] = map[string]any{"permission_mode": mode}
		}
		return message
	}
	askResponse := func(mode any) *a2atype.Message {
		message := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("a"))
		if err := apia2a.AttachHITL(message, &apia2a.AskUserResponse{
			Type:    apia2a.HITLTypeAskUserResponse,
			ID:      "ask-1",
			Answers: []apia2a.AskUserAnswer{{Answer: []string{"a"}}},
		}); err != nil {
			t.Fatalf("AttachHITL: %v", err)
		}
		if mode != nil {
			if message.Metadata == nil {
				message.Metadata = map[string]any{}
			}
			message.Metadata[apia2a.PermissionExtensionURI] = map[string]any{"permission_mode": mode}
		}
		return message
	}

	tests := []struct {
		name    string
		reqCtx  *a2asrv.ExecutorContext
		want    string
		wantErr bool
	}{
		{
			name:   "prompt without a request",
			reqCtx: promptContext(t, nil),
		},
		{
			name:   "prompt with bypass",
			reqCtx: promptContext(t, permissionsMetadata(apia2a.PermissionModeBypassPermissions)),
			want:   runtime.PermissionModeBypassPermissions,
		},
		{
			name:   "approval resume",
			reqCtx: &a2asrv.ExecutorContext{Message: approvalResponse(apia2a.PermissionModeBypassPermissions), TaskID: "task-1", ContextID: "ctx-1", StoredTask: stored(approvalRequest)},
			want:   runtime.PermissionModeBypassPermissions,
		},
		{
			name:   "approval resume without a mode",
			reqCtx: &a2asrv.ExecutorContext{Message: approvalResponse(nil), TaskID: "task-1", ContextID: "ctx-1", StoredTask: stored(approvalRequest)},
		},
		{
			name:   "ask-user resume",
			reqCtx: &a2asrv.ExecutorContext{Message: askResponse(apia2a.PermissionModeBypassPermissions), TaskID: "task-1", ContextID: "ctx-1", StoredTask: stored(askRequest)},
			want:   runtime.PermissionModeBypassPermissions,
		},
		{
			name:    "unsupported mode",
			reqCtx:  promptContext(t, permissionsMetadata("accept_edits")),
			wantErr: true,
		},
		{
			name:    "non-string mode",
			reqCtx:  promptContext(t, permissionsMetadata(true)),
			wantErr: true,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			turn, err := validateRequest(tc.reqCtx)
			if (err != nil) != tc.wantErr {
				t.Fatalf("validateRequest() err = %v, wantErr = %v", err, tc.wantErr)
			}
			if tc.wantErr {
				return
			}
			if turn.PermissionMode != tc.want {
				t.Fatalf("turn.PermissionMode = %q, want %q", turn.PermissionMode, tc.want)
			}
		})
	}
}

// TestValidateRequestKeepsHITLResponse checks that a permissions payload
// alongside an approval does not disturb the decision it carries.
func TestValidateRequestKeepsHITLResponse(t *testing.T) {
	request := a2atype.NewMessage(a2atype.MessageRoleAgent, a2atype.NewTextPart("approve?"))
	if err := apia2a.AttachHITL(request, &apia2a.ToolApprovalRequest{
		Type:  apia2a.HITLTypeToolApprovalRequest,
		Tools: []apia2a.HITLTool{{ID: "call-1", CallID: "call-1", Name: "write_file"}},
	}); err != nil {
		t.Fatalf("AttachHITL: %v", err)
	}
	response := a2atype.NewMessage(a2atype.MessageRoleUser, a2atype.NewTextPart("no"))
	if err := apia2a.AttachHITL(response, &apia2a.ToolApprovalResponse{
		Type:      apia2a.HITLTypeToolApprovalResponse,
		Approvals: []apia2a.ToolApproval{{ID: "call-1", Approved: false, RejectionReason: "outside the workspace"}},
	}); err != nil {
		t.Fatalf("AttachHITL: %v", err)
	}
	if response.Metadata == nil {
		response.Metadata = map[string]any{}
	}
	response.Metadata[apia2a.PermissionExtensionURI] = map[string]any{"permission_mode": apia2a.PermissionModeBypassPermissions}

	turn, err := validateRequest(&a2asrv.ExecutorContext{
		Message: response, TaskID: "task-1", ContextID: "ctx-1",
		StoredTask: &a2atype.Task{ID: "task-1", ContextID: "ctx-1",
			Status: a2atype.TaskStatus{State: a2atype.TaskStateInputRequired, Message: request}},
	})
	if err != nil {
		t.Fatalf("validateRequest: %v", err)
	}
	decision, ok := turn.InputResponse.(*runtime.ApprovalDecision)
	if !ok {
		t.Fatalf("InputResponse = %T, want an ApprovalDecision", turn.InputResponse)
	}
	if decision.ID != "call-1" || decision.Approved || decision.RejectionReason != "outside the workspace" {
		t.Fatalf("decision = %+v, want the rejected call-1 with its reason", decision)
	}
	if turn.PermissionMode != runtime.PermissionModeBypassPermissions {
		t.Fatalf("turn.PermissionMode = %q, want the bypass mode", turn.PermissionMode)
	}
}
