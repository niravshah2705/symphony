# src-coding

## Overview

Community of 33 nodes

- **Size**: 33 nodes
- **Cohesion**: 0.3229
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| parseVerdict | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 24-42 |
| cleanId | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 63-66 |
| issueIdsFromCommand | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 68-90 |
| assertRepositorySnapshot | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 92-126 |
| codingKeys | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 128-139 |
| loadPipelineIssue | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 141-168 |
| orderCodingIssues | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 170-204 |
| priorTerminalOutcome | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 206-212 |
| authoritativeCodingReceipt | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 214-230 |
| safeReason | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 232-234 |
| publicReview | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 236-246 |
| executeCodingStage | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js | 251-407 |
| command | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 25-58 |
| exactAgent | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 60-68 |
| loadedIssue | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 70-82 |
| scopedStore | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 84-99 |
| mergeReceipt | Function | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 101-123 |
| test:coder consumes planner work items deterministically and propagates exact harness/provider/model@L125 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 125-176 |
| test:explicit snapshotted work item wins over planner output@L178 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 178-193 |
| test:coder rejects an oversized planner batch before resolution or side effects@L195 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 195-217 |
| test:coder orders planner work by Linear dependencies and rejects unresolved blockers@L219 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 219-233 |
| test:coder fails closed before execution when the repository snapshot drifts@L235 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 235-263 |
| test:coder rejects label-only recovery for a terminal aidone work item as ambiguous@L265 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 265-284 |
| test:coder rejects a completed model verdict without a broker merge receipt@L286 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 286-301 |
| test:coder rejects an issue linked to another native project before any mutation@L303 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 303-324 |
| test:parseVerdict reads a fenced verdict JSON block (completed)@L328 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 328-333 |
| test:parseVerdict reads an insufficient JSON verdict with its reason@L335 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 335-339 |
| test:parseVerdict extracts the merged PR URL when completed@L341 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 341-346 |
| test:parseVerdict leaves pr null when absent@L348 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 348-351 |
| test:parseVerdict accepts a plain VERDICT: line@L353 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 353-357 |
| test:parseVerdict normalizes case in the status field@L359 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 359-362 |
| test:parseVerdict defaults to insufficient when no verdict is present@L364 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 364-368 |
| test:parseVerdict defaults to insufficient on empty/nullish input@L370 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js | 370-373 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (30 edge(s))
- `String` (22 edge(s))
- `deepEqual` (8 edge(s))
- `map` (7 edge(s))
- `trim` (6 edge(s))
- `push` (6 edge(s))
- `slice` (6 edge(s))
- `toLowerCase` (4 edge(s))
- `rejects` (4 edge(s))
- `isArray` (3 edge(s))
- `has` (3 edge(s))
- `values` (3 edge(s))
- `match` (3 edge(s))
- `repoParts` (2 edge(s))
- `get` (2 edge(s))

### Incoming

- `equal` (30 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.js` (21 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/coding-stage.test.js` (21 edge(s))
- `deepEqual` (8 edge(s))
- `rejects` (4 edge(s))
- `push` (2 edge(s))
- `map` (2 edge(s))
- `throws` (2 edge(s))
- `ok` (1 edge(s))
- `every` (1 edge(s))
- `from` (1 edge(s))
- `match` (1 edge(s))
