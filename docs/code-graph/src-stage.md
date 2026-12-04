# src-stage

## Overview

Community of 136 nodes

- **Size**: 136 nodes
- **Cohesion**: 0.3130
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| createAgentSurface | Function | /Users/niravshah/git/symphony/services/orchestrator/src/agent-surface.js | 35-88 |
| header | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 17-19 |
| safeEqual | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 21-25 |
| asyncRoute | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 27-29 |
| requestScope | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 31-36 |
| assertScope | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 38-51 |
| internalResultAuth | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 53-94 |
| controlApiAuth | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 96-114 |
| resultFromBody | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 116-121 |
| errorResponse | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 123-141 |
| createApp | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 143-301 |
| warn | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 146-146 |
| error | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.js | 146-146 |
| setup | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 33-70 |
| listen | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 72-76 |
| jsonRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 78-88 |
| integratedSetup | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 90-123 |
| waitFor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 125-131 |
| test:control API starts, reads, resumes, and cancels a scoped run@L133 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 133-162 |
| test:direct HTTP start returns after durable admission without waiting for stage execution@L259 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 259-295 |
| test:authoritative context cannot be overridden and cross-scope status is hidden as 404@L297 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 297-315 |
| test:cloud mode exposes no direct internal result ingress despite a valid shared token@L350 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 350-370 |
| test:direct result ingress requires the shared token when configured@L395 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 395-409 |
| test:direct stage-specific result ingress enforces the stage in its URL@L411 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 411-428 |
| test:cloud internal ingress has neither a stage-specific nor generic shared-token bypass@L430 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 430-453 |
| test:cloud result ingress fails closed when OIDC identity constraints are absent@L455 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/app.test.js | 455-468 |
| requiredString | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 24-27 |
| checkpointIdFromConfig | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 29-33 |
| configParts | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 35-44 |
| DurablePipelineCheckpointer | Class | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 258-378 |
| constructor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 259-263 |
| serialize | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 265-268 |
| deserialize | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 270-272 |
| tuple | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 274-304 |
| getTuple | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 306-309 |
| list | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 311-332 |
| put | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 334-355 |
| putWrites | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 357-372 |
| deleteThread | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 374-377 |
| createPipelineCheckpointer | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js | 380-401 |
| checkpoint | Function | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.test.js | 11-20 |
| test:JSON LangGraph checkpoints and pending writes survive process reconstruction@L22 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.test.js | 22-47 |
| test:the cloud checkpointer factory rejects memory and constructs a Firestore-backed saver@L49 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.test.js | 49-56 |
| bool | Function | /Users/niravshah/git/symphony/services/orchestrator/src/config.js | 5-8 |
| csv | Function | /Users/niravshah/git/symphony/services/orchestrator/src/config.js | 10-12 |
| stageEndpoint | Function | /Users/niravshah/git/symphony/services/orchestrator/src/config.js | 14-17 |
| loadConfig | Function | /Users/niravshah/git/symphony/services/orchestrator/src/config.js | 19-55 |
| test:PIPELINE_ORCHESTRATOR_ENABLED is an explicit rollback switch and defaults off@L9 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/config.test.js | 9-12 |
| test:production defaults to the durable Firestore + Pub/Sub stack with no deploy stage@L14 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/config.test.js | 14-23 |
| test:pipeline messaging uses dedicated StageCommand topics@L25 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/config.test.js | 25-35 |

*... and 86 more members.*

## Execution Flows

- **start** (criticality: 0.72, depth: 6)

## Dependencies

### Outgoing

- `equal` (121 edge(s))
- `deepEqual` (33 edge(s))
- `json` (30 edge(s))
- `status` (24 edge(s))
- `use` (22 edge(s))
- `String` (20 edge(s))
- `map` (15 edge(s))
- `trim` (14 edge(s))
- `next` (13 edge(s))
- `push` (13 edge(s))
- `post` (9 edge(s))
- `after` (9 edge(s))
- `close` (8 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js::test:direct HTTP cancellation reports requested until the active worker result actually stops it@L181` (7 edge(s))
- `get` (6 edge(s))

### Incoming

- `equal` (121 edge(s))
- `deepEqual` (33 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pipeline-stage.js` (20 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.js` (17 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/controller.test.js` (14 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js` (13 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/pipeline-stage.test.js` (12 edge(s))
- `push` (10 edge(s))
- `after` (9 edge(s))
- `close` (8 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/index.js` (8 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js::test:direct HTTP cancellation reports requested until the active worker result actually stops it@L181` (7 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/checkpointer.js` (7 edge(s))
- `map` (7 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/store-context.js` (7 edge(s))
