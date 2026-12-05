# src-caller

## Overview

Community of 213 nodes

- **Size**: 213 nodes
- **Cohesion**: 0.2719
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:Qoder SDK confines tools to the workspace and denies shell while it holds the PAT@L928 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/runtimes.test.js | 928-946 |
| test:Claude permission guard denies credential-bearing shell and path escapes@L1017 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/runtimes.test.js | 1017-1026 |
| test:Qoder permission guard denies shell and symlink escapes out of the workspace@L1028 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/runtimes.test.js | 1028-1041 |
| createStoreHydrationMiddleware | Function | /Users/niravshah/git/symphony/services/billing/src/app.js | 19-23 |
| createApp | Function | /Users/niravshah/git/symphony/services/billing/src/app.js | 25-129 |
| listen | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 63-74 |
| test:billing service health probes@L76 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 76-85 |
| test:billing standalone UI dashboard serves HTML@L87 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 87-97 |
| test:billing routes hydrate the store before reading it; probes do not@L103 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 103-119 |
| test:a store that will not hydrate fails closed instead of reading stale state@L121 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 121-131 |
| test:reads scope to the injected org and report isAdmin from the injected role@L133 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 133-146 |
| test:a client-controlled org header is ignored without the trusted billing header@L148 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 148-160 |
| test:the quote is the GST breakdown the customer is shown before paying@L196 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 196-236 |
| test:the summary lists the card offers, and only the card offers@L238 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 238-253 |
| test:a client-composed price is refused on the way in, not ignored@L255 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 255-298 |
| post | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 631-639 |
| test:auto-recharge stores a package preference and refuses one that does not exist@L322 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 322-357 |
| putConfig | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 744-746 |
| test:a config posted in rupees is refused, not filed as zero@L363 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 363-392 |
| put | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 368-370 |
| test:billing /pubsub/billing-tick runs sweep@L394 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 394-413 |
| test:billing tick runs actor sweep then outbox drain, and no longer reconciles@L415 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 415-432 |
| test:the Razorpay path picks its gateway, proves its signature, and settles nothing without it@L529 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 529-569 |
| test:a gateway with no keys creates no order unless the dev mock flag is on@L571 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 571-593 |
| test:cashfree mandate creation fails closed when Cashfree is not configured@L595 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 595-614 |
| sign | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 630-630 |
| signed | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 640-643 |
| test:the Razorpay webhook needs its secret and settles only an order we quoted@L696 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 696-738 |
| test:a saved GSTIN is validated on the way in and decides the tax split on the way out@L740 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 740-775 |
| recharge | Function | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 747-749 |
| test:the service has no recharge tick route@L779 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 779-787 |
| test:a Cashfree credential rejection surfaces as a typed 502, not an opaque 500@L789 | Test | /Users/niravshah/git/symphony/services/billing/src/app.test.js | 789-831 |
| rejectCustomAmount | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 108-117 |
| parsePackageId | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 119-137 |
| packageView | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 140-149 |
| offeredPackages | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 152-159 |
| customerGstinFor | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 168-175 |
| supplierStateCode | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 178-180 |
| quoteRecharge | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 182-198 |
| quoteView | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 201-224 |
| newOrderId | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 227-230 |
| resolveCallerOrg | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 239-241 |
| requireAdmin | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 313-317 |
| resolveProvider | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 729-742 |
| bonusExpiryFrom | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 750-752 |
| createRechargeOrder | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 754-873 |
| settleAndRefresh | Function | /Users/niravshah/git/symphony/services/billing/src/billing-api.js | 915-919 |
| tenantFlexprice | Function | /Users/niravshah/git/symphony/services/billing/src/flexprice-reads-isolation.test.js | 37-85 |
| walletFor | Function | /Users/niravshah/git/symphony/services/billing/src/flexprice-reads-isolation.test.js | 40-40 |
| creditsOfWallet | Function | /Users/niravshah/git/symphony/services/billing/src/flexprice-reads-isolation.test.js | 81-84 |

*... and 163 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (320 edge(s))
- `String` (91 edge(s))
- `get` (52 edge(s))
- `json` (45 edge(s))
- `deepEqual` (44 edge(s))
- `trim` (32 edge(s))
- `fetch` (31 edge(s))
- `stringify` (26 edge(s))
- `push` (26 edge(s))
- `close` (24 edge(s))
- `Number` (20 edge(s))
- `toISOString` (20 edge(s))
- `slice` (20 edge(s))
- `join` (15 edge(s))
- `await` (15 edge(s))

### Incoming

- `equal` (316 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/billing-api.js` (60 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/flexprice-reads.js` (45 edge(s))
- `deepEqual` (44 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/app.test.js` (29 edge(s))
- `get` (29 edge(s))
- `json` (29 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/recharge-settle.test.js` (27 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/payment-providers.js` (25 edge(s))
- `fetch` (23 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/trusted-caller.js` (21 edge(s))
- `close` (20 edge(s))
- `stringify` (19 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/flexprice-reads-isolation.test.js` (17 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/flexprice-reads.test.js` (17 edge(s))
