# src-handle

## Overview

Community of 27 nodes

- **Size**: 27 nodes
- **Cohesion**: 0.2617
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| nowIso | Function | /Users/niravshah/git/symphony/services/provisioner/src/handler.js | 24-26 |
| handleAtespaceStep | Function | /Users/niravshah/git/symphony/services/provisioner/src/handler.js | 47-88 |
| report | Function | /Users/niravshah/git/symphony/services/provisioner/src/handler.js | 55-55 |
| handleMessage | Function | /Users/niravshah/git/symphony/services/provisioner/src/handler.js | 90-145 |
| deps | Function | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 8-22 |
| test:provision: calls provisionTenant then writes back the deployments map@L24 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 24-32 |
| test:action defaults to provision when omitted@L34 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 34-39 |
| test:teardown: calls teardownTenant then writes back shared@L41 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 41-47 |
| test:malformed message: no provision, no write-back@L49 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 49-56 |
| test:provision failure: records status=failed via write-back@L58 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 58-65 |
| test:write-back failure on the failure path is swallowed (no throw)@L67 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 67-74 |
| test:provision blocked when org funds are unavailable@L76 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 76-92 |
| test:substrate-atespace: creates the namespace the init job named and settles the step@L105 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 105-113 |
| test:substrate-atespace: SKIPPED with a reason when the deployment has no control plane@L115 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 115-123 |
| test:substrate-atespace: refuses a name the deployment would not resolve to itself@L125 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 125-136 |
| test:substrate-atespace: an ateapi error still settles the step as FAILED@L138 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 138-147 |
| test:substrate-atespace: a message without the step address performs nothing@L149 | Test | /Users/niravshah/git/symphony/services/provisioner/src/handler.test.js | 149-155 |
| buildCfg | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 29-63 |
| enabled | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 30-33 |
| resolveProjectNumber | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 66-76 |
| s2sAuthHeader | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 80-92 |
| patchInternal | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 95-104 |
| writeBack | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 106-108 |
| writeStepStatus | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 113-119 |
| createApp | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 121-147 |
| start | Function | /Users/niravshah/git/symphony/services/provisioner/src/index.js | 149-159 |
| test:buildCfg passes the shared stream-token broker URL into tenant plans@L8 | Test | /Users/niravshah/git/symphony/services/provisioner/src/index.test.js | 8-20 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (36 edge(s))
- `error` (6 edge(s))
- `push` (5 edge(s))
- `match` (5 edge(s))
- `String` (4 edge(s))
- `writeBack` (4 edge(s))
- `deepEqual` (4 edge(s))
- `trim` (3 edge(s))
- `stringify` (2 edge(s))
- `teardownTenant` (2 edge(s))
- `resolve` (2 edge(s))
- `provisionTenant` (2 edge(s))
- `use` (2 edge(s))
- `json` (2 edge(s))
- `get` (2 edge(s))

### Incoming

- `equal` (36 edge(s))
- `/Users/niravshah/git/symphony/services/provisioner/src/index.js` (14 edge(s))
- `/Users/niravshah/git/symphony/services/provisioner/src/handler.test.js` (13 edge(s))
- `/Users/niravshah/git/symphony/services/provisioner/src/handler.js` (5 edge(s))
- `match` (5 edge(s))
- `deepEqual` (4 edge(s))
- `/Users/niravshah/git/symphony/services/provisioner/src/index.test.js` (1 edge(s))
