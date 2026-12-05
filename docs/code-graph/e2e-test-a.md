# e2e-test:a

## Overview

Community of 41 nodes

- **Size**: 41 nodes
- **Cohesion**: 0.1277
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| FULL_LIFECYCLE_LANE | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 21-21 |
| json | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 87-93 |
| workflowStorageKey | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 95-97 |
| createWorkflowStore | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 104-172 |
| revisionFor | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 107-111 |
| graphsFor | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 114-117 |
| list | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 118-118 |
| read | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 123-136 |
| create | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 137-144 |
| update | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 145-157 |
| remove | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 158-164 |
| import | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 165-170 |
| installDesignerStubs | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 174-427 |
| mergedRead | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 217-235 |
| test@L254 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 254-254 |
| test@L255 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 255-255 |
| postedGraph | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 258-264 |
| openDesigner | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 429-434 |
| profileField | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 436-440 |
| selectCanvasNode | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 442-454 |
| pressSave | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 460-464 |
| expectWorkflowReadsOnly | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 472-478 |
| test:lazy Workflows route renders the selected organization and five realistic examples@L480 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 480-536 |
| test:an agent node binds to a runtime and its harness environment survives the round trip@L677 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 677-769 |
| selectExample | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 920-921 |
| labelled | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 688-688 |
| fieldSelect | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 794-796 |
| boundNode | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 742-743 |
| test:a model catalog that cannot be read says so and retries on demand@L771 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 771-808 |
| test:organization members read the shared workflows and cannot change them for anyone@L810 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 810-836 |
| test:a teammate saving first surfaces a conflict instead of being overwritten@L838 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 838-866 |
| test:a browser holding unsaved v1 graphs migrates them into an empty tenant instead of taking the examples@L868 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 868-907 |
| test:a kagent node offers the names the cluster reported, and publishing saves the graph first@L909 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 909-989 |
| bound | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 961-962 |
| test:a kagent publish answers 503 when the cluster is not configured, and says so@L991 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 991-1008 |
| test:a decision gate seeds the platform cards and locks approve until every threshold is met@L1010 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1010-1089 |
| savedGate | Function | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1047-1060 |
| test:an untitled card is refused by the gate review instead of deleting the gate@L1091 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1091-1128 |
| test:an authenticated user without an organization is routed to organization onboarding@L1168 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1168-1180 |
| test:the locked default project refuses every edit, on its own graphs too@L1218 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1218-1241 |
| test:a signed-out visitor reads the demo lane and gets no editor at all@L1243 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1243-1279 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `expect` (133 edge(s))
- `locator` (94 edge(s))
- `getByRole` (64 edge(s))
- `toHaveCount` (24 edge(s))
- `toBeDisabled` (21 edge(s))
- `/Users/niravshah/git/symphony/e2e/workflow-designer.spec.js::test:organization admin creates a safe custom agent, links nodes, and shares the graph with the organization@L538` (20 edge(s))
- `toContainText` (20 edge(s))
- `click` (18 edge(s))
- `poll` (17 edge(s))
- `toEqual` (15 edge(s))
- `nth` (15 edge(s))
- `selectOption` (14 edge(s))
- `toHaveText` (14 edge(s))
- `toBeVisible` (12 edge(s))
- `map` (11 edge(s))

### Incoming

- `expect` (123 edge(s))
- `locator` (85 edge(s))
- `getByRole` (61 edge(s))
- `/Users/niravshah/git/symphony/e2e/workflow-designer.spec.js` (41 edge(s))
- `toHaveCount` (23 edge(s))
- `toBeDisabled` (21 edge(s))
- `/Users/niravshah/git/symphony/e2e/workflow-designer.spec.js::test:organization admin creates a safe custom agent, links nodes, and shares the graph with the organization@L538` (20 edge(s))
- `toContainText` (19 edge(s))
- `poll` (17 edge(s))
- `click` (17 edge(s))
- `nth` (15 edge(s))
- `toHaveText` (14 edge(s))
- `toEqual` (13 edge(s))
- `selectOption` (12 edge(s))
- `toBeVisible` (11 edge(s))
