# scripts-step

## Overview

Community of 27 nodes

- **Size**: 27 nodes
- **Cohesion**: 0.4896
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| log | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 47-47 |
| step | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 48-48 |
| detail | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 49-49 |
| sh | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 52-60 |
| tenantOrgId | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 62-64 |
| resolveOrg | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 66-71 |
| demoAgentRecord | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 79-86 |
| agentDrift | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 97-106 |
| normalizeExpected | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 114-120 |
| stripVolatile | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 122-125 |
| stepNamespace | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 129-168 |
| stepWorker | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 170-217 |
| stepTemplate | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 219-246 |
| stepDemoAgent | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 248-268 |
| stepDemoWorkflow | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 270-289 |
| stepPreflight | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 291-321 |
| main | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 325-379 |
| fail | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 331-331 |
| drift | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 332-332 |
| skipped | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 333-333 |
| body | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.js | 351-358 |
| load | Function | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 6-9 |
| test:--org wins over the pinned environment, and the env pin is the fallback@L11 | Test | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 11-27 |
| test:a bare --org refuses instead of silently bootstrapping the default tenant@L29 | Test | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 29-32 |
| test:the demo agent is a tenant-owned copy of the template, not the template@L34 | Test | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 34-48 |
| test:the agent drift check ignores store-managed keys and catches a stale prompt@L50 | Test | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 50-74 |
| test:the demo workflow id is the one the defaults ship, so the script cannot fork it@L76 | Test | /Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js | 76-81 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (15 edge(s))
- `require` (5 edge(s))
- `join` (4 edge(s))
- `includes` (4 edge(s))
- `stringify` (3 edge(s))
- `push` (3 edge(s))
- `trim` (3 edge(s))
- `String` (3 edge(s))
- `find` (3 edge(s))
- `write` (2 edge(s))
- `runWithWorkspaceContext` (1 edge(s))
- `forEach` (1 edge(s))
- `isArray` (1 edge(s))
- `slice` (1 edge(s))
- `findIndex` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/scripts/bootstrap-demo.js` (26 edge(s))
- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/scripts/bootstrap-demo.test.js` (6 edge(s))
- `require` (3 edge(s))
- `find` (2 edge(s))
- `entries` (1 edge(s))
- `throws` (1 edge(s))
- `notEqual` (1 edge(s))
