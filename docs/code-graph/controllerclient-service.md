# controllerclient-service

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.1154
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| New | Function | /Users/niravshah/git/symphony/go/adk/pkg/controllerclient/client.go | 52-97 |
| targetFromURL | Function | /Users/niravshah/git/symphony/go/adk/pkg/controllerclient/client.go | 99-115 |
| NewMemoryServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/runtime/v1/memory_grpc.pb.go | 53-55 |
| NewTaskStoreServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/runtime/v1/task_store_grpc.pb.go | 53-55 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `Errorf` (4 edge(s))
- `append` (3 edge(s))
- `NewTLS` (1 edge(s))
- `NewCredentials` (1 edge(s))
- `make` (1 edge(s))
- `len` (1 edge(s))
- `WithTransportCredentials` (1 edge(s))
- `WithStatsHandler` (1 edge(s))
- `NewClientHandler` (1 edge(s))
- `WithDefaultCallOptions` (1 edge(s))
- `MaxCallRecvMsgSize` (1 edge(s))
- `MaxCallSendMsgSize` (1 edge(s))
- `NewClient` (1 edge(s))
- `Parse` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/controllerclient/client.go` (2 edge(s))
- `/Users/niravshah/git/symphony/go/api/gen/kagent/runtime/v1/memory_grpc.pb.go` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/gen/kagent/runtime/v1/task_store_grpc.pb.go` (1 edge(s))
