# billing-draw

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.3030
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| drawOrderForDebit | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.js | 111-135 |
| test:drawOrderForDebit: promotional credit is spent before real money, earliest expiry first@L95 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.test.js | 95-106 |
| test:drawOrderForDebit: draws only what exists, so a shortfall is visible to the caller@L108 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.test.js | 108-117 |
| test:drawOrderForDebit: ignores empty wallets and a zero or negative debit@L119 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.test.js | 119-130 |
| test:debits draw the promotional wallet first and the earliest expiry first inside it@L179 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/money-flow.test.js | 179-201 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `deepEqual` (8 edge(s))
- `equal` (3 edge(s))
- `Number` (2 edge(s))
- `parse` (2 edge(s))
- `reduce` (2 edge(s))
- `sort` (1 edge(s))
- `filter` (1 edge(s))
- `localeCompare` (1 edge(s))
- `String` (1 edge(s))
- `min` (1 edge(s))
- `push` (1 edge(s))
- `ok` (1 edge(s))
- `map` (1 edge(s))

### Incoming

- `deepEqual` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.test.js` (3 edge(s))
- `equal` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/credits.js` (2 edge(s))
- `reduce` (2 edge(s))
- `ok` (1 edge(s))
- `map` (1 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/money-flow.test.js` (1 edge(s))
