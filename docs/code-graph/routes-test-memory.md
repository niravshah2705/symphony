# routes-test:memory

## Overview

Community of 16 nodes

- **Size**: 16 nodes
- **Cohesion**: 0.3185
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| handlerFor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 17-22 |
| call | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 37-44 |
| test:memory write, list, and delete round-trip with server-side validation@L144 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 144-173 |
| test:memory-search detects scope from the query and returns scoped stored matches@L175 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 175-190 |
| test:memory records are stamped and isolated by selected organization/project@L192 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 192-228 |
| test:message yields a confirmable memory draft and canPrepare, never auto-writing@L230 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 230-240 |
| test:message echoes the gateway-stamped agent and ignores one the browser claims@L248 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 248-260 |
| test:business/prepare re-blocks unsafe input without a model call@L262 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 262-267 |
| test:business/prepare resolves the linked business and forwards pipeline output@L269 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 269-284 |
| test:conversation threads: create, append (auto-title), list, get, rename, delete@L286 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 286-328 |
| test:conversation routes reject malformed ids and unknown threads@L330 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 330-336 |
| test:deleting a conversation cascades to its attachments (best-effort) before removing it@L338 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 338-365 |
| test:a cascade failure never blocks the conversation delete itself@L367 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 367-392 |
| test:a conversation with no org/project context skips the cascade entirely (nothing could have been attached without it)@L394 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 394-418 |
| test:planner job and status routes honor the exact selected organization and project@L486 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 486-604 |
| test:redacts secrets in inbound user text server-side across every ingest path (defense in depth)@L606 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js | 606-671 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (42 edge(s))
- `ok` (22 edge(s))
- `require` (20 edge(s))
- `resolve` (12 edge(s))
- `after` (10 edge(s))
- `includes` (10 edge(s))
- `deepEqual` (9 edge(s))
- `assign` (8 edge(s))
- `store` (8 edge(s))
- `filter` (7 edge(s))
- `some` (7 edge(s))
- `map` (6 edge(s))
- `rejects` (4 edge(s))
- `every` (3 edge(s))
- `at` (3 edge(s))

### Incoming

- `equal` (42 edge(s))
- `ok` (21 edge(s))
- `require` (20 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.test.js` (16 edge(s))
- `resolve` (10 edge(s))
- `after` (10 edge(s))
- `includes` (10 edge(s))
- `deepEqual` (9 edge(s))
- `assign` (8 edge(s))
- `filter` (7 edge(s))
- `some` (7 edge(s))
- `map` (6 edge(s))
- `rejects` (4 edge(s))
- `every` (3 edge(s))
- `at` (3 edge(s))
