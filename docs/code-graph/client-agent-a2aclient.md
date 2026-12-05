# client-agent-a2aclient

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.1500
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| A2AClient | Class | /Users/niravshah/git/symphony/go/api/client/a2a.go | 20-22 |
| ForAgent | Function | /Users/niravshah/git/symphony/go/api/client/a2a.go | 30-32 |
| ForSession | Function | /Users/niravshah/git/symphony/go/api/client/a2a.go | 35-41 |
| ListTaskPushConfigsPage | Function | /Users/niravshah/git/symphony/go/api/client/a2a.go | 45-72 |
| forAgent | Function | /Users/niravshah/git/symphony/go/api/client/a2a.go | 74-101 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `GetSession` (4 edge(s))
- `newSessionClient` (2 edge(s))
- `GetRef` (2 edge(s))
- `GetAgent` (2 edge(s))
- `GetNamespace` (2 edge(s))
- `GetName` (2 edge(s))
- `Errorf` (2 edge(s))
- `grpcConnection` (2 edge(s))
- `NewA2AServiceClient` (2 edge(s))
- `grpcCallContext` (1 edge(s))
- `cancel` (1 edge(s))
- `FromOutgoingContext` (1 edge(s))
- `Set` (1 edge(s))
- `string` (1 edge(s))
- `NewOutgoingContext` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/api/client/a2a.go` (1 edge(s))
