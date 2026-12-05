# src-mint

## Overview

Community of 9 nodes

- **Size**: 9 nodes
- **Cohesion**: 0.3256
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| sendUnavailable | Function | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.js | 5-10 |
| createStreamTokenHandlers | Function | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.js | 13-60 |
| mintConversation | Function | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.js | 22-42 |
| mintWorkspace | Function | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.js | 44-57 |
| responseRecorder | Function | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js | 11-20 |
| test:conversation mint handler preserves the public response and authoritative context@L24 | Test | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js | 24-50 |
| test:workspace mint handler preserves the public response shape@L52 | Test | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js | 52-73 |
| test:mint proxy failures map to exact 503 code@L75 | Test | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js | 75-96 |
| test:conversation mint keeps existing 400 and 404 decisions ahead of the proxy@L98 | Test | /Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js | 98-116 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (6 edge(s))
- `json` (5 edge(s))
- `deepEqual` (5 edge(s))
- `status` (3 edge(s))
- `requestContext` (2 edge(s))
- `set` (2 edge(s))
- `fail` (2 edge(s))
- `trim` (1 edge(s))
- `String` (1 edge(s))
- `getConversation` (1 edge(s))
- `matchesEventContext` (1 edge(s))
- `mintStreamToken` (1 edge(s))
- `mintWorkspaceToken` (1 edge(s))
- `handler` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.js` (6 edge(s))
- `equal` (6 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/stream-token-handlers.test.js` (5 edge(s))
- `deepEqual` (5 edge(s))
- `fail` (2 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/index.js` (1 edge(s))
- `handler` (1 edge(s))
