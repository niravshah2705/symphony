# driver-validate

## Overview

Community of 901 nodes

- **Size**: 901 nodes
- **Cohesion**: 0.2439
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| EnrichAgentCard | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/agentcard.go | 16-38 |
| EnsureHITLExtension | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/agentcard.go | 43-45 |
| EnsureUsageExtension | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/agentcard.go | 49-51 |
| ensureExtension | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/agentcard.go | 53-60 |
| KAgentExecutor | Class | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 51-60 |
| NewKAgentExecutor | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 71-132 |
| structuredOutputPartConverter | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 138-145 |
| transformStructuredOutput | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 147-174 |
| finalStructuredOutput | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 180-202 |
| resolveStructuredOutput | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 206-219 |
| UserIDCallInterceptor | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 224-226 |
| userIDInterceptor | Class | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 228-230 |
| Before | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 232-247 |
| Execute | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 251-365 |
| stampStatusMessageTimeline | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 367-377 |
| requestSpanAttributes | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 381-393 |
| endsTurn | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 397-411 |
| flushTurnSpans | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 423-430 |
| ensureSession | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 434-465 |
| Cancel | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 468-486 |
| Cleanup | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 489-493 |
| extractSessionName | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 496-512 |
| withBearerToken | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 516-522 |
| dropPreAppendedDecisionFromHistory | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go | 526-538 |
| HITLActivationInterceptor | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 34-36 |
| rawHitlMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 73-79 |
| decodeJSON | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 82-95 |
| GetToolApprovalRequest | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 97-104 |
| GetAskUserRequest | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 106-109 |
| GetToolApprovalResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 111-117 |
| GetAskUserResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 119-122 |
| IsHITLResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 125-127 |
| AttachHitlExtension | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 130-146 |
| toJSONMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 149-162 |
| normalizeTools | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 165-171 |
| RemoteHitlState | Class | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 175-184 |
| ToMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 188-203 |
| requestMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 205-216 |
| responseMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 218-229 |
| ParseRemoteHitlState | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 232-261 |
| BuildRemoteHitlState | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 263-281 |
| HasResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 283-285 |
| ResponsePayload | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 287-292 |
| ResponseType | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 294-302 |
| VisibleTools | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 305-322 |
| askUserQuestionText | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 325-333 |
| RemoteHitlHint | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 335-358 |
| asDataPart | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 360-369 |
| confirmationTool | Class | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 372-379 |
| parseConfirmationTool | Function | /Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go | 382-404 |

*... and 851 more members.*

## Execution Flows

- **New** (criticality: 0.75, depth: 7)
- **NewKAgentExecutor** (criticality: 0.74, depth: 2)
- **New** (criticality: 0.74, depth: 7)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- **main** (criticality: 0.73, depth: 6)
- *... and 23 more flows.*

## Dependencies

### Outgoing

- `Errorf` (676 edge(s))
- `len` (264 edge(s))
- `Fatalf` (222 edge(s))
- `append` (203 edge(s))
- `Join` (136 edge(s))
- `New` (99 edge(s))
- `make` (97 edge(s))
- `string` (95 edge(s))
- `TrimSpace` (94 edge(s))
- `Background` (88 edge(s))
- `String` (73 edge(s))
- `Contains` (68 edge(s))
- `Close` (60 edge(s))
- `Unlock` (53 edge(s))
- `ErrorContext` (52 edge(s))

### Incoming

- `Fatalf` (218 edge(s))
- `len` (67 edge(s))
- `Background` (51 edge(s))
- `Run` (48 edge(s))
- `Contains` (41 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/a2a/hitl.go` (34 edge(s))
- `Join` (30 edge(s))
- `Fatal` (30 edge(s))
- `String` (24 edge(s))
- `Errorf` (23 edge(s))
- `/Users/niravshah/git/symphony/go/harness/internal/agentstream/dialects_test.go` (22 edge(s))
- `/Users/niravshah/git/symphony/go/core/pkg/agentplugins/materialize.go` (18 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepagent/internal/driver/driver_test.go` (17 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/a2a/executor.go` (14 edge(s))
- `NewTextPart` (14 edge(s))
