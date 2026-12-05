# client-session

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.4091
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| SessionClient | Class | /Users/niravshah/git/symphony/go/api/client/session.go | 10-12 |
| CreateSession | Function | /Users/niravshah/git/symphony/go/api/client/session.go | 18-25 |
| GetSession | Function | /Users/niravshah/git/symphony/go/api/client/session.go | 27-34 |
| ListSessions | Function | /Users/niravshah/git/symphony/go/api/client/session.go | 36-43 |
| DeleteSession | Function | /Users/niravshah/git/symphony/go/api/client/session.go | 45-52 |
| sessionCall | Function | /Users/niravshah/git/symphony/go/api/client/session.go | 54-61 |
| NewSessionServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/sessions_grpc.pb.go | 59-61 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `cancel` (4 edge(s))
- `CreateSession` (1 edge(s))
- `DeleteSession` (1 edge(s))
- `GetSession` (1 edge(s))
- `ListSessions` (1 edge(s))
- `grpcConnection` (1 edge(s))
- `grpcCallContext` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/api/client/session.go` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/client/session.go::baseClient` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/sessions_grpc.pb.go` (1 edge(s))
