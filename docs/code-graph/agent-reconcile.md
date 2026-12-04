# agent-reconcile

## Overview

Community of 11 nodes

- **Size**: 11 nodes
- **Cohesion**: 0.2881
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| reconcileStacks | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.js | 53-137 |
| harness | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 10-24 |
| test:retargets the dependent PR and clears the link once the blocker has merged@L38 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 38-51 |
| test:leaves the link and records the dependent review id while the blocker is unmerged@L53 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 53-66 |
| test:clears the link when the dependent PR already targets the default base@L68 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 68-79 |
| test:clears the link when the dependent PR is itself merged or closed@L81 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 81-91 |
| test:leaves the link untouched when the dependent PR is not open yet@L93 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 93-103 |
| test:retires a stale link whose dependent PR never appeared@L105 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 105-114 |
| test:pins the repo to the link identity, not the current business fallback@L116 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 116-127 |
| test:a provider error on one link is swallowed and does not throw@L129 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 129-137 |
| test:reconcileStacks requires a resolveSelection function@L139 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js | 139-141 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (15 edge(s))
- `deepEqual` (8 edge(s))
- `parse` (4 edge(s))
- `removeLink` (4 edge(s))
- `push` (3 edge(s))
- `findReview` (2 edge(s))
- `listStackLinks` (1 edge(s))
- `resolveSelection` (1 edge(s))
- `repoPartsImpl` (1 edge(s))
- `validateRepositoryImpl` (1 edge(s))
- `now` (1 edge(s))
- `isFinite` (1 edge(s))
- `updateLink` (1 edge(s))
- `retarget` (1 edge(s))
- `rejects` (1 edge(s))

### Incoming

- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.test.js` (10 edge(s))
- `deepEqual` (8 edge(s))
- `parse` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/stack-reconcile.js` (2 edge(s))
- `rejects` (1 edge(s))
