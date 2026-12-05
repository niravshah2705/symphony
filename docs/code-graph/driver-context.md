# driver-context

## Overview

Community of 8 nodes

- **Size**: 8 nodes
- **Cohesion**: 0.1452
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| rpcClient | Class | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 41-46 |
| newRPCClient | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 48-52 |
| read | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 54-90 |
| call | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 92-132 |
| traceContextFromContext | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 136-144 |
| notify | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 146-148 |
| respond | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 150-166 |
| write | Function | /Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go | 168-186 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `Errorf` (13 edge(s))
- `Marshal` (4 edge(s))
- `len` (3 edge(s))
- `append` (3 edge(s))
- `RawMessage` (2 edge(s))
- `Sprintf` (2 edge(s))
- `close` (2 edge(s))
- `Is` (2 edge(s))
- `Lock` (2 edge(s))
- `Unlock` (2 edge(s))
- `Write` (2 edge(s))
- `Get` (2 edge(s))
- `make` (1 edge(s))
- `Done` (1 edge(s))
- `Err` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/harness/codex/internal/driver/rpc.go` (3 edge(s))
