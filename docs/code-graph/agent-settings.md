# agent-settings

## Overview

Community of 6 nodes

- **Size**: 6 nodes
- **Cohesion**: 0.1507
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| sanitizeSettingsPatch | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.js | 204-225 |
| applySettingsPatch | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.js | 232-240 |
| test:sanitizeSettingsPatch accepts valid keys and coerces values@L24 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.test.js | 24-39 |
| test:sanitizeSettingsPatch rejects invalid enum/provider values with reasons@L41 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.test.js | 41-50 |
| test:sanitizeSettingsPatch ignores unknown, derived, and secret keys@L52 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.test.js | 52-67 |
| test:applySettingsPatch persists valid keys to the store and skips empty patches@L105 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.test.js | 105-115 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (10 edge(s))
- `push` (3 edge(s))
- `deepEqual` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/store.js::getSettings` (3 edge(s))
- `sort` (2 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `require` (1 edge(s))
- `patchSettings` (1 edge(s))
- `isArray` (1 edge(s))
- `entries` (1 edge(s))
- `coerce` (1 edge(s))
- `map` (1 edge(s))

### Incoming

- `equal` (10 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.js` (4 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/settings-patch.test.js` (4 edge(s))
- `deepEqual` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/store.js::getSettings` (3 edge(s))
- `sort` (2 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `map` (1 edge(s))
