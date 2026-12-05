# agent-test:trim

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.1569
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| buildConvo | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js | 85-95 |
| test:trimMessagesForBudget returns the history unchanged when it already fits@L97 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js | 97-100 |
| test:trimMessagesForBudget is a pass-through when trimming is disabled (budget 0)@L102 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js | 102-105 |
| test:trimMessagesForBudget keeps system + first human + most recent turn, drops the middle@L107 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js | 107-113 |
| test:trimMessagesForBudget never leaves an orphaned tool result leading the tail@L115 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js | 115-130 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js::estimateMessageTokens` (5 edge(s))
- `repeat` (4 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js::trimMessagesForBudget` (4 edge(s))
- `strictEqual` (2 edge(s))
- `deepStrictEqual` (2 edge(s))
- `ok` (1 edge(s))
- `includes` (1 edge(s))
- `notStrictEqual` (1 edge(s))
- `_getType` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-budget.test.js` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js::estimateMessageTokens` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js::trimMessagesForBudget` (4 edge(s))
- `strictEqual` (2 edge(s))
- `deepStrictEqual` (2 edge(s))
- `ok` (1 edge(s))
- `includes` (1 edge(s))
- `notStrictEqual` (1 edge(s))
- `_getType` (1 edge(s))
