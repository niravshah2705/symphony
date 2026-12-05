# src-valid

## Overview

Community of 15 nodes

- **Size**: 15 nodes
- **Cohesion**: 0.2270
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| validDate | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 18-25 |
| nonNegativeMs | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 27-36 |
| boundedLimit | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 38-42 |
| selectAccounts | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 44-49 |
| pendingRows | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 51-76 |
| inspectAccount | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 78-97 |
| main | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js | 99-174 |
| account | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 16-18 |
| runJob | Function | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 20-49 |
| test:selects only UUID accounts with a cached wallet and never the shared pseudo-org@L51 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 51-62 |
| test:searches each wallet with the exact bounded expiry query@L64 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 64-76 |
| test:reports only positive expired rows older than grace as pending materialization@L78 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 78-105 |
| test:accepts rowsOf response shapes and bounds rows even if the server over-returns@L107 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 107-117 |
| test:isolates wallet failures and continues checking other organizations@L119 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 119-133 |
| test:rejects invalid now or grace before initializing the store@L135 | Test | /Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js | 135-149 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (16 edge(s))
- `String` (7 edge(s))
- `isFinite` (4 edge(s))
- `toISOString` (4 edge(s))
- `getTime` (4 edge(s))
- `push` (4 edge(s))
- `deepEqual` (4 edge(s))
- `Number` (3 edge(s))
- `trim` (3 edge(s))
- `map` (3 edge(s))
- `slice` (2 edge(s))
- `rowsOf` (2 edge(s))
- `write` (2 edge(s))
- `rejects` (2 edge(s))
- `min` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.js` (15 edge(s))
- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/credit-expiry-job.test.js` (8 edge(s))
- `deepEqual` (4 edge(s))
- `map` (3 edge(s))
- `rejects` (2 edge(s))
- `from` (1 edge(s))
- `toISOString` (1 edge(s))
