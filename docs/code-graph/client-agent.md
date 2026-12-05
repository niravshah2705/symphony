# client-agent

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.4091
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| AgentClient | Class | /Users/niravshah/git/symphony/go/api/client/agent.go | 10-12 |
| ListAgents | Function | /Users/niravshah/git/symphony/go/api/client/agent.go | 19-26 |
| GetAgent | Function | /Users/niravshah/git/symphony/go/api/client/agent.go | 28-35 |
| CreateAgent | Function | /Users/niravshah/git/symphony/go/api/client/agent.go | 37-44 |
| UpdateAgent | Function | /Users/niravshah/git/symphony/go/api/client/agent.go | 46-53 |
| agentCall | Function | /Users/niravshah/git/symphony/go/api/client/agent.go | 55-62 |
| NewAgentServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/agents_grpc.pb.go | 46-48 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `cancel` (4 edge(s))
- `CreateAgent` (1 edge(s))
- `GetAgent` (1 edge(s))
- `ListAgents` (1 edge(s))
- `UpdateAgent` (1 edge(s))
- `grpcConnection` (1 edge(s))
- `grpcCallContext` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/api/client/agent.go` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/client/agent.go::baseClient` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/agents_grpc.pb.go` (1 edge(s))
