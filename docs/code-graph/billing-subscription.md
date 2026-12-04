# billing-subscription

## Overview

Community of 14 nodes

- **Size**: 14 nodes
- **Cohesion**: 0.1875
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| getBaseUrl | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 6-15 |
| getHeaders | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 17-26 |
| isConfigured | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 28-30 |
| providerError | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 40-59 |
| environmentLabel | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 61-64 |
| logProviderFailure | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 67-74 |
| createOnDemandSubscription | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 76-121 |
| getSubscription | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 123-141 |
| chargeSubscription | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 143-169 |
| createOrder | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 194-244 |
| getOrder | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 246-269 |
| test:cashfreeClient getBaseUrl respects CASHFREE_BASE_URL and CASHFREE_ENV@L52 | Test | /Users/niravshah/git/symphony/packages/shared/src/billing/cashfree-client.test.js | 52-74 |
| test:cashfreeClient createOrder and getOrder fallback to mock when credentials missing@L76 | Test | /Users/niravshah/git/symphony/packages/shared/src/billing/cashfree-client.test.js | 76-99 |
| test:the sandbox credentials reach Cashfree and return a parseable order@L43 | Test | /Users/niravshah/git/symphony/services/billing/src/sandbox-e2e.test.js | 43-69 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (12 edge(s))
- `Number` (5 edge(s))
- `fetch` (5 edge(s))
- `catch` (5 edge(s))
- `json` (5 edge(s))
- `getBaseUrl` (5 edge(s))
- `stringify` (3 edge(s))
- `String` (3 edge(s))
- `randomUUID` (2 edge(s))
- `encodeURIComponent` (2 edge(s))
- `createOrder` (2 edge(s))
- `ok` (2 edge(s))
- `getOrder` (2 edge(s))
- `match` (2 edge(s))
- `slice` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js` (17 edge(s))
- `equal` (12 edge(s))
- `getBaseUrl` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/billing/cashfree-client.test.js` (2 edge(s))
- `createOrder` (2 edge(s))
- `ok` (2 edge(s))
- `getOrder` (2 edge(s))
- `match` (2 edge(s))
- `slice` (2 edge(s))
- `Number` (2 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/sandbox-e2e.test.js` (1 edge(s))
- `notEqual` (1 edge(s))
- `randomUUID` (1 edge(s))
- `String` (1 edge(s))
