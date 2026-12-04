# pipeline-stage

## Overview

Community of 142 nodes

- **Size**: 142 nodes
- **Cohesion**: 0.4483
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| assertCommand | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 16-24 |
| toPipelinePushEnvelope | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 27-29 |
| decodePipelinePushMessage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 31-42 |
| DirectStageCommandBus | Class | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 45-61 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 46-48 |
| dispatch | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 50-60 |
| HttpStageCommandBus | Class | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 67-99 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 68-74 |
| dispatch | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 76-98 |
| PubSubStageCommandBus | Class | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 102-129 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 103-108 |
| dispatch | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js | 110-128 |
| command | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 24-44 |
| test:DirectStageCommandBus dispatches the contract to an injected local handler@L46 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 46-57 |
| test:HTTP direct delivery and Pub/Sub use the same push-compatible message body@L59 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 59-90 |
| test:push envelope decoding returns null for malformed or non-JSON messages@L92 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 92-96 |
| test:StageCommand transport budget accounts for base64 expansion and rejects one byte over the raw ceiling@L98 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 98-142 |
| make | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 105-114 |
| test:transport adapters fail closed when a stage route is not configured@L144 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js | 144-153 |
| fail | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 55-57 |
| isPlainObject | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 59-63 |
| assertIdentifier | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 65-70 |
| assertIsoTimestamp | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 72-77 |
| assertVersionAndKind | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 79-84 |
| normalizeRequestedStages | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 86-113 |
| copySecretFreeJson | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 121-150 |
| isSecretFieldName | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 152-159 |
| deepFreeze | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 161-165 |
| normalizeObject | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 167-171 |
| normalizeOptionalIdentifier | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 173-175 |
| normalizePipelineStart | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 177-193 |
| createPipelineStart | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 195-206 |
| normalizeStageConfiguration | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 208-214 |
| canonicalJson | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 216-224 |
| calculatePreflightDecisionDigest | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 226-228 |
| normalizePreflightSnapshot | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 230-254 |
| createPreflightSnapshot | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 256-269 |
| assertAttempt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 271-276 |
| stageIdempotencyKey | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 278-283 |
| normalizeStageCommandV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 285-324 |
| createStageCommandV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 326-339 |
| normalizeResultError | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 341-360 |
| normalizeArtifact | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 362-379 |
| normalizeStageResultV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 381-428 |
| createStageResultV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 430-443 |
| validationFor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 445-452 |
| validatePipelineStart | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 454-454 |
| validatePreflightSnapshot | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 455-455 |
| validateStageCommandV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 456-456 |
| validateStageResultV1 | Function | /Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js | 457-457 |

*... and 92 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (96 edge(s))
- `deepEqual` (23 edge(s))
- `throws` (23 edge(s))
- `has` (16 edge(s))
- `getRun` (16 edge(s))
- `stringify` (15 edge(s))
- `includes` (14 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js::jsonRequest` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/repository.js::PipelineRunRepository.clock` (13 edge(s))
- `setRun` (12 edge(s))
- `test` (11 edge(s))
- `transaction` (11 edge(s))
- `repeat` (10 edge(s))
- `map` (10 edge(s))
- `parse` (9 edge(s))

### Incoming

- `equal` (96 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.js` (40 edge(s))
- `deepEqual` (23 edge(s))
- `throws` (23 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/repository.test.js` (18 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js::jsonRequest` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/repository.js` (12 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.js` (11 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/contracts.test.js` (10 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/storage.js` (9 edge(s))
- `repeat` (8 edge(s))
- `rejects` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/pipeline/bus.test.js` (7 edge(s))
- `after` (7 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/app.test.js` (6 edge(s))
