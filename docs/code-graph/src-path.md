# src-path

## Overview

Community of 8 nodes

- **Size**: 8 nodes
- **Cohesion**: 0.3846
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| canonicalPath | Function | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.js | 17-35 |
| isInternalPath | Function | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.js | 38-42 |
| blockInternalProxy | Function | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.js | 45-53 |
| test:isInternalPath matches internal/operator surfaces but not normal settings paths@L8 | Test | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js | 8-20 |
| test:privileged settings guard canonicalizes encoded paths and fails closed on ambiguity@L22 | Test | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js | 22-36 |
| invoke | Function | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js | 38-55 |
| test:blockInternalProxy 404s browser requests to privileged settings surfaces@L57 | Test | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js | 57-68 |
| test:blockInternalProxy passes normal settings-policy requests through@L70 | Test | /Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js | 70-74 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (18 edge(s))
- `test` (2 edge(s))
- `json` (1 edge(s))
- `status` (1 edge(s))
- `next` (1 edge(s))
- `split` (1 edge(s))
- `String` (1 edge(s))
- `decodeURIComponent` (1 edge(s))

### Incoming

- `equal` (18 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.js` (6 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/settings-internal-guard.test.js` (5 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/index.js` (1 edge(s))
