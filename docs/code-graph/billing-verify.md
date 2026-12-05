# billing-verify

## Overview

Community of 2 nodes

- **Size**: 2 nodes
- **Cohesion**: 0.0000
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| verifyWebhookSignature | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js | 171-192 |
| test:cashfreeClient verifies webhook signatures@L28 | Test | /Users/niravshah/git/symphony/packages/shared/src/billing/cashfree-client.test.js | 28-50 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `digest` (2 edge(s))
- `update` (2 edge(s))
- `createHmac` (2 edge(s))
- `verifyWebhookSignature` (2 edge(s))
- `equal` (2 edge(s))
- `timingSafeEqual` (1 edge(s))
- `from` (1 edge(s))
- `error` (1 edge(s))
- `stringify` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/cashfree-client.js` (2 edge(s))
- `verifyWebhookSignature` (2 edge(s))
- `equal` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/billing/cashfree-client.test.js` (1 edge(s))
- `stringify` (1 edge(s))
- `digest` (1 edge(s))
- `update` (1 edge(s))
- `createHmac` (1 edge(s))
