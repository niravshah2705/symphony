# client-grpc

## Overview

Community of 2 nodes

- **Size**: 2 nodes
- **Cohesion**: 0.0385
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| grpcConnection | Function | /Users/niravshah/git/symphony/go/api/client/grpc.go | 134-167 |
| grpcTransportCredentials | Function | /Users/niravshah/git/symphony/go/api/client/grpc.go | 169-198 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `Errorf` (4 edge(s))
- `append` (3 edge(s))
- `NewTLS` (2 edge(s))
- `Lock` (1 edge(s))
- `Unlock` (1 edge(s))
- `make` (1 edge(s))
- `len` (1 edge(s))
- `WithTransportCredentials` (1 edge(s))
- `WithDefaultCallOptions` (1 edge(s))
- `MaxCallRecvMsgSize` (1 edge(s))
- `MaxCallSendMsgSize` (1 edge(s))
- `NewClient` (1 edge(s))
- `NewCredentials` (1 edge(s))
- `ReadFile` (1 edge(s))
- `SystemCertPool` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/api/client/grpc.go::baseClient` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/client/grpc.go` (1 edge(s))
