# src-scoped

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.2000
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| scopedUsageRecords | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 244-253 |
| test:scopedUsageRecords returns only the caller org’s records (cross-tenant isolation)@L26 | Test | /Users/niravshah/git/symphony/services/billing/src/billing-api.test.js | 26-32 |
| test:shared account scopes drill-down to the caller’s own user (no cross-personal leak)@L34 | Test | /Users/niravshah/git/symphony/services/billing/src/billing-api.test.js | 34-38 |
| test:shared account with no user identity exposes nothing granular (safe default)@L40 | Test | /Users/niravshah/git/symphony/services/billing/src/billing-api.test.js | 40-43 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (6 edge(s))
- `listUsageRecords` (1 edge(s))
- `filter` (1 edge(s))
- `every` (1 edge(s))

### Incoming

- `equal` (6 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/billing-api.js` (5 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/billing-api.test.js` (3 edge(s))
- `every` (1 edge(s))
