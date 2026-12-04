# js-single

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.1429
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| createSingleFlight | Function | /Users/niravshah/git/symphony/public/js/auth-retry.mjs | 46-57 |
| test:createSingleFlight: 12 concurrent calls invoke fn once and share the result@L94 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 94-104 |
| test:createSingleFlight: a rejection propagates to every awaiter@L106 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 106-111 |
| test:createSingleFlight: re-invokes fn on a later call once the slot settles@L113 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 113-123 |
| test:createSingleFlight: recovers after a rejected flight@L125 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 125-135 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `run` (6 edge(s))
- `equal` (4 edge(s))
- `from` (2 edge(s))
- `ok` (2 edge(s))
- `every` (2 edge(s))
- `finally` (1 edge(s))
- `then` (1 edge(s))
- `resolve` (1 edge(s))
- `fn` (1 edge(s))
- `all` (1 edge(s))
- `allSettled` (1 edge(s))
- `rejects` (1 edge(s))

### Incoming

- `run` (6 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth-retry.test.mjs` (4 edge(s))
- `equal` (4 edge(s))
- `from` (2 edge(s))
- `ok` (2 edge(s))
- `every` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/api.js` (1 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth-retry.mjs` (1 edge(s))
- `all` (1 edge(s))
- `allSettled` (1 edge(s))
- `rejects` (1 edge(s))
