# src-idempotency

## Overview

Community of 12 nodes

- **Size**: 12 nodes
- **Cohesion**: 0.2609
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| documentId | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 8-10 |
| MemoryIdempotencyStore | Class | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 12-53 |
| constructor | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 13-17 |
| claim | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 19-34 |
| complete | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 36-46 |
| release | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 48-52 |
| FirestoreIdempotencyStore | Class | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 55-108 |
| constructor | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 56-61 |
| claim | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 63-82 |
| complete | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 84-98 |
| release | Function | /Users/niravshah/git/symphony/services/email/src/idempotency.js | 100-107 |
| test:document ids are stable hashes and never expose the caller key@L7 | Test | /Users/niravshah/git/symphony/services/email/src/idempotency.test.js | 7-12 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `get` (6 edge(s))
- `now` (4 edge(s))
- `set` (4 edge(s))
- `doc` (3 edge(s))
- `runTransaction` (3 edge(s))
- `data` (3 edge(s))
- `Number` (2 edge(s))
- `randomUUID` (2 edge(s))
- `toISOString` (2 edge(s))
- `delete` (2 edge(s))
- `equal` (2 edge(s))
- `collection` (1 edge(s))
- `digest` (1 edge(s))
- `update` (1 edge(s))
- `createHash` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/services/email/src/idempotency.js` (6 edge(s))
- `equal` (2 edge(s))
- `/Users/niravshah/git/symphony/services/email/src/idempotency.test.js` (1 edge(s))
- `match` (1 edge(s))
- `includes` (1 edge(s))
