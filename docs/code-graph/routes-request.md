# routes-request

## Overview

Community of 24 nodes

- **Size**: 24 nodes
- **Cohesion**: 0.2686
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| jobsForContext | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 72-78 |
| jobsForRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 80-82 |
| recordsForRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 84-89 |
| recordForRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 91-93 |
| stampRequestContext | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 95-102 |
| conversationForRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 108-113 |
| actorLifecycle | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js | 697-723 |
| routeHandler | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 12-16 |
| call | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 20-27 |
| loadFleet | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 29-34 |
| test:fleet agents lists the tenant profiles from the workflow store@L50 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 50-60 |
| test:fleet actors delegates to the shared substrate accessor@L62 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 62-75 |
| test:fleet actors passes a substrate context-mismatch 404 through the error seam@L77 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 77-87 |
| test:actor usage is scoped by organization, then narrowed by project when selected@L89 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 89-105 |
| test:token usage aggregates over the scope and hides other orgs@L107 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 107-123 |
| test:token usage honors since and limit@L125 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 125-141 |
| test:no organization header (trusted local profile) lists every row@L143 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js | 143-154 |
| requestWorkspaceContext | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 23-32 |
| getHeader | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 24-27 |
| substrateContext | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 45-68 |
| claimed | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 48-52 |
| substrateAccess | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 83-106 |
| resolve | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 85-87 |
| listRunningActors | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js | 119-152 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (13 edge(s))
- `deepEqual` (11 edge(s))
- `map` (10 edge(s))
- `assign` (9 edge(s))
- `after` (7 edge(s))
- `store` (5 edge(s))
- `slice` (5 edge(s))
- `json` (4 edge(s))
- `Boolean` (4 edge(s))
- `trim` (4 edge(s))
- `status` (3 edge(s))
- `matchesEventContext` (3 edge(s))
- `filter` (3 edge(s))
- `String` (2 edge(s))
- `find` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.js` (42 edge(s))
- `equal` (13 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.test.js` (11 edge(s))
- `deepEqual` (11 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/substrate-access.js` (11 edge(s))
- `map` (9 edge(s))
- `after` (7 edge(s))
- `assign` (7 edge(s))
- `slice` (5 edge(s))
- `rejects` (1 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/fleet.js` (1 edge(s))
