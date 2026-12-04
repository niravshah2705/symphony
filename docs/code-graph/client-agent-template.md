# client-agent-template

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.4091
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| AgentTemplateClient | Class | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 10-12 |
| ListAgentTemplates | Function | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 19-26 |
| GetAgentTemplate | Function | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 28-35 |
| CreateAgentTemplate | Function | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 37-44 |
| UpdateAgentTemplate | Function | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 46-53 |
| agentTemplateCall | Function | /Users/niravshah/git/symphony/go/api/client/agenttemplate.go | 55-62 |
| NewAgentTemplateServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/agent_templates_grpc.pb.go | 46-48 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `cancel` (4 edge(s))
- `CreateAgentTemplate` (1 edge(s))
- `GetAgentTemplate` (1 edge(s))
- `ListAgentTemplates` (1 edge(s))
- `UpdateAgentTemplate` (1 edge(s))
- `grpcConnection` (1 edge(s))
- `grpcCallContext` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/api/client/agenttemplate.go` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/client/agenttemplate.go::baseClient` (1 edge(s))
- `/Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/agent_templates_grpc.pb.go` (1 edge(s))
