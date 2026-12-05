# src-spend

## Overview

Community of 37 nodes

- **Size**: 37 nodes
- **Cohesion**: 0.2852
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| isoWindow | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 84-88 |
| windowRecords | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 91-98 |
| stampedRate | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 106-109 |
| usdScaled | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 112-116 |
| recordedTotals | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 133-174 |
| summarizeSpendLogs | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 183-200 |
| platformTokenCredits | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 211-218 |
| toleranceBpsFor | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 226-232 |
| fxRow | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 235-238 |
| compare | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 250-267 |
| resolveLlmCostMeter | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 269-284 |
| fetchFlexpriceSpend | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 286-303 |
| fetchGatewaySpend | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 310-338 |
| buildReport | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 344-386 |
| selectOrgs | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 395-402 |
| reconcileOrg | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 404-435 |
| main | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js | 437-511 |
| fakeStore | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 30-42 |
| test:the window is inclusive and the org filter is applied before slicing@L46 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 46-51 |
| test:recorded totals keep BYOK notional cost out of charged money@L53 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 53-68 |
| test:a rate move between the run and the report stops fabricating a delta@L70 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 70-84 |
| test:a gateway response is summed whatever its shape, and never guessed at@L86 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 86-98 |
| test:the gateway read degrades to a reason, and never leaks the key@L100 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 100-139 |
| test:the verdict says which side is ahead, and abstains when the gateway is silent@L141 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 141-155 |
| report | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 181-181 |
| test:the band widens over the un-stamped share only@L157 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 157-176 |
| verdict | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 166-168 |
| test:a stale rate row answers fx_stale instead of accusing a side@L178 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 178-189 |
| test:the FlexPrice leg has no band: one credit of drift is a defect@L191 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 191-203 |
| leg | Function | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 193-198 |
| test:the band grows with the age of the rate and stops at the cap@L205 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 205-224 |
| test:a band breach on the platform leg is a pricing question, not a currency one@L226 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 226-244 |
| test:a row with no usable rate counts as un-stamped, never as free@L246 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 246-253 |
| test:org selection: a targeted sweep wins, otherwise every real org with usage@L255 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 255-260 |
| test:a reconcile run writes one report per org and touches no money API@L262 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 262-324 |
| test:a dropped FlexPrice event diverges independently while LiteLLM remains intact@L326 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 326-360 |
| test:a per-org failure is reported, not swallowed or fatal@L362 | Test | /Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js | 362-387 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (64 edge(s))
- `deepEqual` (27 edge(s))
- `Number` (15 edge(s))
- `String` (6 edge(s))
- `isFinite` (4 edge(s))
- `stringify` (4 edge(s))
- `filter` (4 edge(s))
- `push` (4 edge(s))
- `from` (4 edge(s))
- `max` (3 edge(s))
- `slice` (3 edge(s))
- `write` (3 edge(s))
- `trim` (3 edge(s))
- `decimalToScaled` (3 edge(s))
- `map` (3 edge(s))

### Incoming

- `equal` (64 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.js` (35 edge(s))
- `deepEqual` (27 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/reconcile-gateway-spend.test.js` (21 edge(s))
- `push` (4 edge(s))
- `from` (4 edge(s))
- `parse` (3 edge(s))
- `match` (3 edge(s))
- `Number` (2 edge(s))
- `require` (2 edge(s))
- `doesNotMatch` (2 edge(s))
- `tokenCreditsFromUsd` (1 edge(s))
- `replace` (1 edge(s))
- `readFileSync` (1 edge(s))
- `join` (1 edge(s))
