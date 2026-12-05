# db-shutdown

## Overview

Community of 3 nodes

- **Size**: 3 nodes
- **Cohesion**: 0.2500
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| close | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/db/client.ts | 31-33 |
| shutdownMetrics | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/metering/otlp.ts | 34-36 |
| shutdown | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/server.ts | 60-67 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `clearInterval` (2 edge(s))
- `end` (1 edge(s))
- `shutdown` (1 edge(s))
- `catch` (1 edge(s))
- `exit` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/db/client.ts` (1 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/metering/otlp.ts` (1 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/server.ts` (1 edge(s))
