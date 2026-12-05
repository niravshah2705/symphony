# routes-conversation

## Overview

Community of 19 nodes

- **Size**: 19 nodes
- **Cohesion**: 0.4923
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| handlerFor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 10-15 |
| call | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 18-25 |
| freshRouter | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 35-54 |
| test:GET /attachment-types is a pure passthrough of the canonical table@L56 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 56-61 |
| test:mint/complete/delete all reject and list returns empty when org or project context is missing@L63 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 63-83 |
| test:routes fall back to stored conversation org and project context when headers are omitted@L85 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 85-104 |
| test:routes reject an unknown/foreign conversation even with valid org/project headers@L106 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 106-114 |
| test:a conversation that exists but belongs to a different org is 404, not 403 (no existence oracle)@L116 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 116-137 |
| reqFor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 127-127 |
| test:mint validates the conversation id shape before touching the service@L139 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 139-148 |
| test:mint forwards org/project/conversation and body fields to the service, and returns 201@L150 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 150-172 |
| test:complete rejects a malformed attachment id before touching the service@L174 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 174-182 |
| test:complete forwards ids to the service and returns its result@L184 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 184-196 |
| test:list and delete forward to the service correctly@L198 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 198-218 |
| test:search returns [] without calling the service for an empty query, and maps/bounds results otherwise@L220 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 220-235 |
| test:ask returns a friendly no-attachments message and never calls the LLM when nothing is retrieved@L237 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 237-251 |
| test:ask rejects an empty question before touching the service@L253 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 253-261 |
| test:ask returns 400 when no thinking model is configured@L263 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 263-275 |
| test:ask assembles retrieved excerpts into the model prompt and returns a bounded, cited answer@L277 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js | 277-303 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (34 edge(s))
- `match` (7 edge(s))
- `assign` (4 edge(s))
- `deepEqual` (4 edge(s))
- `resolve` (3 edge(s))
- `attachmentsService` (2 edge(s))
- `llm` (2 edge(s))
- `ok` (2 edge(s))
- `catch` (1 edge(s))
- `then` (1 edge(s))
- `handler` (1 edge(s))
- `after` (1 edge(s))
- `require` (1 edge(s))
- `find` (1 edge(s))
- `toUpperCase` (1 edge(s))

### Incoming

- `equal` (34 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent-attachments.test.js` (19 edge(s))
- `match` (7 edge(s))
- `deepEqual` (4 edge(s))
- `ok` (1 edge(s))
- `repeat` (1 edge(s))
