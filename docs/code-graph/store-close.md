# store-close

## Overview

Community of 22 nodes

- **Size**: 22 nodes
- **Cohesion**: 0.2809
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| closeStore | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store.js | 702-708 |
| encodeDocId | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 12-17 |
| create | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 47-224 |
| getDb | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 70-81 |
| assemble | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 83-87 |
| rebuildMirror | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 89-91 |
| pickMain | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 93-97 |
| background | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 99-110 |
| persistCollection | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 113-126 |
| write | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 132-148 |
| loadCollection | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 150-153 |
| subscribe | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 155-174 |
| init | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 176-196 |
| close | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js | 205-221 |
| fakeFirestore | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 10-32 |
| docRef | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 96-102 |
| collRef | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 103-108 |
| backend | Function | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 34-42 |
| test:encodeDocId rewrites only ids wrapped in double underscores@L44 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 44-48 |
| test:a reserved org id is written under an acceptable document key@L50 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 50-66 |
| test:removing an account deletes the rewritten key, not the raw one@L68 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 68-79 |
| test:close waits for the commits still in flight, then releases the client@L89 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js | 89-137 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (8 edge(s))
- `String` (5 edge(s))
- `map` (5 edge(s))
- `error` (4 edge(s))
- `collection` (4 edge(s))
- `data` (4 edge(s))
- `push` (4 edge(s))
- `delete` (3 edge(s))
- `doc` (3 edge(s))
- `get` (3 edge(s))
- `isArray` (3 edge(s))
- `set` (3 edge(s))
- `seed` (2 edge(s))
- `batch` (2 edge(s))
- `commit` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.js` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/store/firestore-backend.test.js` (10 edge(s))
- `equal` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/store.js` (2 edge(s))
- `ok` (2 edge(s))
- `filter` (1 edge(s))
- `includes` (1 edge(s))
- `deepEqual` (1 edge(s))
- `map` (1 edge(s))
- `release` (1 edge(s))
- `find` (1 edge(s))
