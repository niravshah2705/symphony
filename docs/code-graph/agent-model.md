# agent-model

## Overview

Community of 480 nodes

- **Size**: 480 nodes
- **Cohesion**: 0.3247
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:resolveLlm builds a Gemini-key descriptor carrying the OpenAI-compatible endpoint@L28 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 28-37 |
| test:resolveLlm applies the config-driven agent-id override and model default@L39 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 39-44 |
| test:llmReady requires the Gemini key; notReadyReason names the Gemini API key@L46 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 46-50 |
| test:createChatModel maps antigravity to a ChatOpenAI targeting the Gemini endpoint@L52 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 52-58 |
| test:availability probes the Gemini key against the OpenAI-compatible endpoint@L73 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 73-86 |
| test:availability fails fast when the Gemini key is missing@L88 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/antigravity.test.js | 88-94 |
| resolveTaskLabelId | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 13-21 |
| withCriteria | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 24-28 |
| modelLabelForSize | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 31-33 |
| makeLabelResolver | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 40-55 |
| makeModelLabelResolver | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 63-83 |
| issueLabelIds | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 86-93 |
| applyPlan | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 104-222 |
| applyIssuesForMilestones | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 229-290 |
| applyAidone | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 293-302 |
| applyAiplanned | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 309-318 |
| applyAifail | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 325-346 |
| startIssue | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 355-370 |
| finishIssue | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 378-410 |
| safeAt | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 412-414 |
| errMsg | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/apply.js | 416-418 |
| resolveDeps | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 32-48 |
| bp | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 34-34 |
| defaultResolveBusiness | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 50-64 |
| computeDeadline | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 67-71 |
| createGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 77-98 |
| proceedGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 107-166 |
| approveGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 169-175 |
| reevaluateGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 182-221 |
| sweepExpiredGates | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.js | 229-254 |
| makeStore | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 9-33 |
| getApprovalGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 21-21 |
| updateApprovalGate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 22-27 |
| makeDeps | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 36-50 |
| test:createGate sets deadline = createdAt + waitMinutes exactly and starts awaiting@L52 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 52-58 |
| test:sweepExpiredGates auto-approves a past-deadline gate once and documents the decision@L60 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 60-76 |
| test:sweepExpiredGates leaves a gate whose deadline is still in the future@L78 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 78-85 |
| test:proceedGate is idempotent — prepareBusiness runs once across repeated calls@L87 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 87-97 |
| test:approveGate proceeds a human decision; a non-awaiting or missing gate throws GateError@L99 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 99-108 |
| test:sweepExpiredGates recovers gates decided but not yet proceeded (crash between)@L110 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 110-121 |
| test:reevaluateGate supersedes the old gate; green returns no gate, amber creates a fresh one with attempts+1@L123 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 123-146 |
| test:gate lifecycle preserves native context and publishes only to that workspace@L148 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 148-169 |
| test:default business resolution selects only the gate workspace when ids collide@L171 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/approval-gate.test.js | 171-192 |
| statusOf | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 43-46 |
| publicAvailabilityMessage | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 48-75 |
| pauseReasonFor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 77-89 |
| isModelAvailabilityError | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 103-120 |
| selectedModelExists | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 122-127 |
| normalize | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 125-125 |
| probeModelAvailability | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/availability.js | 129-236 |

*... and 430 more members.*

## Execution Flows

- **generateIssuesForMilestones** (criticality: 0.67, depth: 4)
- **generatePlan** (criticality: 0.67, depth: 6)
- **createMemoryMiddleware** (criticality: 0.67, depth: 6)

## Dependencies

### Outgoing

- `equal` (356 edge(s))
- `deepEqual` (75 edge(s))
- `String` (73 edge(s))
- `push` (54 edge(s))
- `strictEqual` (48 edge(s))
- `replace` (42 edge(s))
- `Number` (39 edge(s))
- `step` (37 edge(s))
- `map` (37 edge(s))
- `trim` (35 edge(s))
- `slice` (35 edge(s))
- `ok` (34 edge(s))
- `includes` (30 edge(s))
- `join` (29 edge(s))
- `match` (28 edge(s))

### Incoming

- `equal` (356 edge(s))
- `deepEqual` (75 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/linear.js` (72 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/scheduler.js` (55 edge(s))
- `strictEqual` (48 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/localization.js` (48 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/business-pipeline.js` (46 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/local-intelligence.js` (44 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js` (42 edge(s))
- `ok` (34 edge(s))
- `match` (25 edge(s))
- `rejects` (22 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/apply.js` (22 edge(s))
- `throws` (21 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/business-pipeline.test.js` (20 edge(s))
