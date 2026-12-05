# store-col

## Overview

Community of 14 nodes

- **Size**: 14 nodes
- **Cohesion**: 0.3095
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| makeFakeFirestore | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 13-73 |
| colMap | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 19-22 |
| notifyMain | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 23-25 |
| notifyCol | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 26-32 |
| set | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 66-66 |
| delete | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 67-67 |
| get | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 56-56 |
| onSnapshot | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 57-57 |
| commit | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 68-68 |
| makeBackend | Function | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 75-87 |
| test:init seeds an empty store and read returns the normalized mirror@L89 | Test | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 89-94 |
| test:write persists main keys and collection records, and updates the mirror synchronously@L96 | Test | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 96-109 |
| test:write deletes collection records that were removed@L111 | Test | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 111-120 |
| test:init hydrates an existing store from the main doc + collections@L122 | Test | /Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js | 122-134 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `init` (5 edge(s))
- `deepEqual` (5 edge(s))
- `push` (4 edge(s))
- `write` (4 edge(s))
- `setImmediate` (4 edge(s))
- `read` (4 edge(s))
- `keys` (3 edge(s))
- `has` (2 edge(s))
- `map` (2 edge(s))
- `values` (2 edge(s))
- `cb` (2 edge(s))
- `equal` (2 edge(s))
- `op` (1 edge(s))
- `create` (1 edge(s))
- `isArray` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/store/firestore-backend.test.js` (19 edge(s))
- `init` (5 edge(s))
- `deepEqual` (5 edge(s))
- `write` (4 edge(s))
- `setImmediate` (4 edge(s))
- `read` (4 edge(s))
- `equal` (2 edge(s))
- `keys` (2 edge(s))
