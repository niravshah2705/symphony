# scripts-invoice

## Overview

Community of 30 nodes

- **Size**: 30 nodes
- **Cohesion**: 0.2477
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| parseEnvFile | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 17-49 |
| parseArgs | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 51-75 |
| sleep | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 77-79 |
| main | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 81-372 |
| check | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 88-93 |
| section | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 95-97 |
| rowsOf | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 99-104 |
| balance | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 160-165 |
| creditRows | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 167-169 |
| debitRows | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 171-184 |
| ensureAccount | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 186-225 |
| purchasedTopUp | Function | /Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js | 227-240 |
| monthOf | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 12-16 |
| keysFor | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 18-25 |
| invoiceSearch | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 27-39 |
| invoiceBody | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 41-58 |
| findInvoice | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 60-65 |
| ensureInvoice | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 67-78 |
| findDebit | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 80-95 |
| readBalance | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 97-102 |
| selectAccounts | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 104-108 |
| chargeAccount | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 110-154 |
| main | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js | 156-200 |
| clientFixture | Function | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 17-59 |
| test:month, keys and exact invoice search reject ambiguous input@L63 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 63-83 |
| test:the statement shape is ₹3000, finalized and tax/payment free@L85 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 85-104 |
| test:running twice creates one invoice identity and one idempotent debit@L106 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 106-137 |
| test:a create race recovers the finalized invoice id before debit@L139 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 139-152 |
| test:insufficient balance and dry-run never create an invoice or debit@L154 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 154-164 |
| test:main isolates accounts with unresolved wallets and per-org failures@L166 | Test | /Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js | 166-187 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (33 edge(s))
- `String` (18 edge(s))
- `Number` (15 edge(s))
- `filter` (11 edge(s))
- `find` (10 edge(s))
- `push` (9 edge(s))
- `randomUUID` (8 edge(s))
- `log` (7 edge(s))
- `slice` (7 edge(s))
- `deepEqual` (7 edge(s))
- `now` (5 edge(s))
- `walletTransactionsSearch` (4 edge(s))
- `require` (4 edge(s))
- `startsWith` (4 edge(s))
- `test` (4 edge(s))

### Incoming

- `equal` (33 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/platform-charge-job.js` (23 edge(s))
- `/Users/niravshah/git/symphony/scripts/flexprice-phase5-verify.js` (13 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/platform-charge-job.test.js` (7 edge(s))
- `deepEqual` (7 edge(s))
- `find` (5 edge(s))
- `throws` (3 edge(s))
- `hasOwn` (3 edge(s))
- `map` (2 edge(s))
- `filter` (2 edge(s))
- `push` (1 edge(s))
- `parse` (1 edge(s))
