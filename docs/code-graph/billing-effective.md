# billing-effective

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.4074
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| getEffectiveThresholdTokenCredits | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.js | 30-38 |
| test:amount mode compares against the configured token-credit trigger@L10 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.test.js | 10-15 |
| test:percentage mode is a share of the opening credit@L20 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.test.js | 20-25 |
| test:a percentage trigger stays in whole token credits@L27 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.test.js | 27-31 |
| test:garbage in the config never becomes a charge@L33 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.test.js | 33-37 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (11 edge(s))
- `Number` (3 edge(s))
- `round` (1 edge(s))

### Incoming

- `equal` (11 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.test.js` (4 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/recharge.js` (2 edge(s))
