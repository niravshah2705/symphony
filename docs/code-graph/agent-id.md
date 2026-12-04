# agent-id

## Overview

Community of 3 nodes

- **Size**: 3 nodes
- **Cohesion**: 0.0000
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| accountIdFromIdToken | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 172-182 |
| test:accountIdFromIdToken extracts the ChatGPT account id from the id_token@L75 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/oauth.test.js | 75-84 |
| test:accountIdFromIdToken returns empty string on missing/malformed input@L86 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/oauth.test.js | 86-92 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (5 edge(s))
- `accountIdFromIdToken` (5 edge(s))
- `toString` (2 edge(s))
- `from` (2 edge(s))
- `join` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/oauth.test.js::b64url` (2 edge(s))
- `split` (1 edge(s))
- `String` (1 edge(s))
- `parse` (1 edge(s))
- `stringify` (1 edge(s))

### Incoming

- `equal` (5 edge(s))
- `accountIdFromIdToken` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/oauth.test.js` (2 edge(s))
- `join` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/oauth.test.js::b64url` (2 edge(s))
- `toString` (1 edge(s))
- `from` (1 edge(s))
- `stringify` (1 edge(s))
