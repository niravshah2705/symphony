# agent-stage

## Overview

Community of 163 nodes

- **Size**: 163 nodes
- **Cohesion**: 0.3063
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| clone | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 12-14 |
| documentId | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 16-18 |
| commandHash | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 20-22 |
| storeError | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 34-36 |
| assertRecord | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 38-49 |
| newExecutionRecord | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 51-67 |
| completedRecord | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 69-78 |
| claimRecord | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 80-118 |
| SerializedStageExecutionStore | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 120-173 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 121-126 |
| loadRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 128-128 |
| persistRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 130-130 |
| transaction | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 132-142 |
| execute | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 133-138 |
| claim | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 144-160 |
| complete | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 162-172 |
| MemoryStageExecutionStore | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 175-184 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 176-179 |
| loadRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 181-181 |
| persistRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 183-183 |
| JsonFileStageExecutionStore | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 188-221 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 189-193 |
| loadRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 195-207 |
| persistRecords | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 209-220 |
| FirestoreStageExecutionStore | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 223-290 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 224-240 |
| getDb | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 242-253 |
| ref | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 255-257 |
| claim | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 259-275 |
| complete | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 277-289 |
| configuredLeaseMs | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 292-298 |
| createStageExecutionStore | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js | 300-330 |
| command | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 23-41 |
| result | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 43-53 |
| test:memory store claims once and replays the exact durable completion@L55 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 55-71 |
| test:local file store replays a completion after a new store instance starts@L98 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 98-113 |
| test:Firestore store transactionally replays a completion across worker instances@L115 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 115-145 |
| test:production worker store refuses non-Firestore durability@L147 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.test.js | 147-155 |
| command | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 13-45 |
| dependencies | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 47-55 |
| test:durable stage resolve merges the admitted llm-gateway flag into settings@L57 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 57-68 |
| test:durable stage resolve merges a litellm flag into settings the same way@L70 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 70-79 |
| test:durable stage resolve leaves settings untouched without the flag@L81 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 81-89 |
| test:durable stage resolve ignores unknown llm-gateway selectors@L91 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-llmgw.test.js | 91-99 |
| command | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 17-49 |
| dependencies | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 51-56 |
| resolve | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 58-60 |
| test:a stage admitted on the organization key reports itself as customer@L62 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 62-64 |
| test:a stage admitted on a platform key reports no source at all@L66 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 66-68 |
| test:a stage snapshot without the decision reports no source@L73 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime-provider-source.test.js | 73-75 |

*... and 113 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (91 edge(s))
- `String` (39 edge(s))
- `join` (33 edge(s))
- `trim` (24 edge(s))
- `deepEqual` (22 edge(s))
- `push` (16 edge(s))
- `isArray` (14 edge(s))
- `stringify` (13 edge(s))
- `toLowerCase` (12 edge(s))
- `parse` (11 edge(s))
- `includes` (11 edge(s))
- `existsSync` (10 edge(s))
- `rejects` (10 edge(s))
- `processCommand` (9 edge(s))
- `claim` (8 edge(s))

### Incoming

- `equal` (91 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime.js` (39 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/environments.js` (35 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/exec.js` (26 edge(s))
- `deepEqual` (22 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-service.js` (21 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-execution-store.js` (20 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/docker.js` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/quality.js` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-service.test.js` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/pipeline-stage-runtime.test.js` (11 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/security.js` (11 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/exec.test.js` (11 edge(s))
- `rejects` (10 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/build.js` (9 edge(s))
