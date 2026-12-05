# models-orch

## Overview

Community of 9 nodes

- **Size**: 9 nodes
- **Cohesion**: 0.0714
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 24-55 |
| doRequest | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 57-95 |
| isRetryableError | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 107-115 |
| buildOrchestrationBody | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 117-169 |
| genaiContentsToOrchTemplate | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 171-257 |
| genaiToolsToOrchTools | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 259-290 |
| handleStream | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 292-444 |
| handleNonStream | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 446-516 |
| parseOrchChunk | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go | 518-529 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (15 edge(s))
- `yield` (9 edge(s))
- `len` (9 edge(s))
- `make` (7 edge(s))
- `Errorf` (6 edge(s))
- `string` (5 edge(s))
- `int32` (4 edge(s))
- `int64` (4 edge(s))
- `Set` (3 edge(s))
- `Unmarshal` (3 edge(s))
- `Err` (3 edge(s))
- `InfoContext` (2 edge(s))
- `Close` (2 edge(s))
- `Marshal` (2 edge(s))
- `NewPartFromFunctionCall` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go::SAPAICoreModel` (5 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/models/sapaicore_adk.go` (4 edge(s))
