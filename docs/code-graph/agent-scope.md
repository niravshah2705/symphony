# agent-scope

## Overview

Community of 22 nodes

- **Size**: 22 nodes
- **Cohesion**: 0.4556
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| globToRegExp | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 41-76 |
| matchesAny | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 78-80 |
| applyScope | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 87-93 |
| resolveDomain | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 96-101 |
| scopeFor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 103-106 |
| resolveEffective | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js | 113-120 |
| dp | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 28-30 |
| test:models domain cascades: org/project deny then user shortlist@L36 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 36-45 |
| test:globToRegExp matches literal, wildcard and char class@L67 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 67-75 |
| test:security:raven@L68 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 68-68 |
| test:web-research@L69 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 69-69 |
| test:codex-sdk@L70 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 70-70 |
| test:codex@L71 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 71-71 |
| test:file1@L72 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 72-72 |
| test:ay@L73 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 73-73 |
| test:xy@L74 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 74-74 |
| test:applyScope: empty include keeps all, exclude removes and wins@L77 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 77-81 |
| test:exclude at org blocks project AND user (no re-include downward)@L83 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 83-94 |
| test:exclude at project blocks user@L96 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 96-101 |
| test:project narrows within org-allowed; a non-candidate include is a no-op@L103 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 103-113 |
| test:resolveEffective covers every domain and treats missing policies as empty@L115 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 115-130 |
| test:resolveEffective with no policies returns the full universe@L132 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js | 132-135 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `deepEqual` (13 edge(s))
- `ok` (13 edge(s))
- `includes` (6 edge(s))
- `filter` (2 edge(s))
- `test` (2 edge(s))
- `slice` (1 edge(s))
- `String` (1 edge(s))
- `replace` (1 edge(s))
- `some` (1 edge(s))

### Incoming

- `deepEqual` (13 edge(s))
- `ok` (13 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.js` (11 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/settings-policy.test.js` (9 edge(s))
- `includes` (6 edge(s))
