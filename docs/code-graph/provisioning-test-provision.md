# provisioning-test:provision

## Overview

Community of 6 nodes

- **Size**: 6 nodes
- **Cohesion**: 0.0787
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| fakeClients | Function | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 31-46 |
| test:provision reuses live images and creates the full stack, returning the deployments map@L374 | Test | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 374-402 |
| test:provision is idempotent — already-existing resources do not fail@L404 | Test | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 404-411 |
| test:pipeline provision clones the gateway + orchestrator and writes back their URLs@L413 | Test | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 413-428 |
| test:invalid slug is rejected before any client call@L430 | Test | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 430-435 |
| test:teardown deletes every per-tenant resource@L439 | Test | /Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js | 439-449 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (29 edge(s))
- `push` (9 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioner.js::provision` (5 edge(s))
- `filter` (5 edge(s))
- `deepEqual` (2 edge(s))
- `sort` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/naming.js::urls` (2 edge(s))
- `map` (2 edge(s))
- `rejects` (1 edge(s))
- `fromEntries` (1 edge(s))
- `ok` (1 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioner.js::teardown` (1 edge(s))

### Incoming

- `equal` (29 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioning.test.js` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioner.js::provision` (5 edge(s))
- `filter` (5 edge(s))
- `deepEqual` (2 edge(s))
- `sort` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/naming.js::urls` (2 edge(s))
- `map` (2 edge(s))
- `rejects` (1 edge(s))
- `fromEntries` (1 edge(s))
- `ok` (1 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/provisioning/provisioner.js::teardown` (1 edge(s))
