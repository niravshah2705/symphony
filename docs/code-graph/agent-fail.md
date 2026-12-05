# agent-fail

## Overview

Community of 17 nodes

- **Size**: 17 nodes
- **Cohesion**: 0.5323
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| fail | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js | 28-32 |
| usableStale | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js | 35-38 |
| getJwks | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js | 40-78 |
| recovered | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js | 55-62 |
| _resetCache | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js | 80-82 |
| jwksResponse | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 12-15 |
| failingResponse | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 16-20 |
| beforeEach@L22 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 22-22 |
| test:a configured URL is required before anything can be verified@L24 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 24-26 |
| test:a 200 carrying no keys refuses instead of caching an empty set@L30 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 30-44 |
| test:a non-2xx with no cached set refuses@L46 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 46-51 |
| test:a throwing fetch refuses rather than reporting an empty key set@L53 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 53-58 |
| test:a good set is cached for the TTL without re-fetching@L60 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 60-68 |
| test:a refresh failure serves the last good set inside the grace window@L73 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 73-86 |
| test:an empty response does not evict a good cached set@L88 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 88-92 |
| test:a different URL never serves another endpoint keys@L94 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 94-100 |
| test:a refreshed good set replaces the cached one@L102 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js | 102-108 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `rejects` (7 edge(s))
- `deepEqual` (4 edge(s))
- `equal` (2 edge(s))
- `setTimeout` (2 edge(s))
- `now` (1 edge(s))
- `fetchImpl` (1 edge(s))
- `json` (1 edge(s))
- `isArray` (1 edge(s))
- `warn` (1 edge(s))
- `stringify` (1 edge(s))
- `map` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.test.js` (12 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/substrate-jwks.js` (7 edge(s))
- `rejects` (7 edge(s))
- `deepEqual` (4 edge(s))
- `equal` (2 edge(s))
- `setTimeout` (2 edge(s))
- `stringify` (1 edge(s))
- `map` (1 edge(s))
