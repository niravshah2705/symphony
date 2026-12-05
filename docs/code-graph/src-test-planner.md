# src-test:planner

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.1067
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| plannerHandler | Function | /Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js | 11-15 |
| invoke | Function | /Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js | 17-28 |
| test:planner Pub/Sub scopes every conversation event to the native workspace context@L30 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js | 30-79 |
| test:planner Pub/Sub validation errors remain scoped and never use the Linear project as native context@L81 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js | 81-104 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (7 edge(s))
- `resolve` (3 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js::test:planner Pub/Sub preserves concurrent decoded workspace contexts through detached processing@L106` (3 edge(s))
- `push` (3 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js::test:planner Pub/Sub missing context keeps legacy empty-workspace behavior@L158` (2 edge(s))
- `ok` (2 edge(s))
- `after` (2 edge(s))
- `require` (2 edge(s))
- `deepEqual` (2 edge(s))
- `some` (2 edge(s))
- `handler` (1 edge(s))
- `toPushEnvelope` (1 edge(s))
- `reject` (1 edge(s))
- `find` (1 edge(s))
- `at` (1 edge(s))

### Incoming

- `equal` (7 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js` (4 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js::test:planner Pub/Sub preserves concurrent decoded workspace contexts through detached processing@L106` (3 edge(s))
- `push` (3 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pubsub.test.js::test:planner Pub/Sub missing context keeps legacy empty-workspace behavior@L158` (2 edge(s))
- `resolve` (2 edge(s))
- `after` (2 edge(s))
- `require` (2 edge(s))
- `deepEqual` (2 edge(s))
- `some` (2 edge(s))
- `setImmediate` (1 edge(s))
- `ok` (1 edge(s))
- `every` (1 edge(s))
