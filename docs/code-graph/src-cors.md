# src-cors

## Overview

Community of 8 nodes

- **Size**: 8 nodes
- **Cohesion**: 0.2281
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| createCorsMiddleware | Function | /Users/niravshah/git/symphony/services/gateway/src/cors.js | 13-34 |
| makeRes | Function | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 9-18 |
| test:reflects an allowlisted origin and calls next@L20 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 20-31 |
| test:does not reflect a non-allowlisted origin@L33 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 33-38 |
| test:answers preflight with 204 (and does not call next)@L40 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 40-48 |
| test:is a no-op passthrough when no origins are configured (local same-origin)@L50 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 50-57 |
| test:reflects custom domain origin configured in allowlist@L59 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 59-67 |
| test:the ArchAgentix panel on the platform domain can call the bank cross-origin@L87 | Test | /Users/niravshah/git/symphony/services/gateway/src/cors.test.js | 87-118 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (17 edge(s))
- `cors` (7 edge(s))
- `match` (7 edge(s))
- `set` (5 edge(s))
- `get` (1 edge(s))
- `has` (1 edge(s))
- `end` (1 edge(s))
- `status` (1 edge(s))
- `next` (1 edge(s))
- `parseSpaOrigins` (1 edge(s))
- `toLowerCase` (1 edge(s))
- `String` (1 edge(s))

### Incoming

- `equal` (17 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/cors.test.js` (7 edge(s))
- `cors` (7 edge(s))
- `match` (7 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/cors.js` (2 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/index.js` (1 edge(s))
- `parseSpaOrigins` (1 edge(s))
- `toLowerCase` (1 edge(s))
- `String` (1 edge(s))
