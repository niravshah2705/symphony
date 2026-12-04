# secrets-secrets

## Overview

Community of 6 nodes

- **Size**: 6 nodes
- **Cohesion**: 0.1667
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| buildRequest | Function | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.js | 23-38 |
| fetchS2sSecrets | Function | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.js | 44-71 |
| resolveMissingSecrets | Function | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.js | 77-86 |
| test:per-org path is chosen when org id + org internal token are present@L7 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.test.js | 7-16 |
| test:shared managed path is used when only the internal token is present@L18 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.test.js | 18-22 |
| test:no request when neither credential is available (fails closed)@L24 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.test.js | 24-26 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `String` (6 edge(s))
- `trim` (5 edge(s))
- `equal` (3 edge(s))
- `encodeURIComponent` (2 edge(s))
- `entries` (2 edge(s))
- `deepEqual` (2 edge(s))
- `fetch` (1 edge(s))
- `replace` (1 edge(s))
- `timeout` (1 edge(s))
- `json` (1 edge(s))
- `map` (1 edge(s))
- `filter` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.js` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/secrets/s2s-resolver.test.js` (3 edge(s))
- `equal` (3 edge(s))
- `deepEqual` (2 edge(s))
