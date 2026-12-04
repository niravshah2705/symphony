# billing-credits

## Overview

Community of 408 nodes

- **Size**: 408 nodes
- **Cohesion**: 0.2561
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:the shipped card loads from the default path the loader computes@L25 | Test | /Users/niravshah/git/symphony/deploy/billing/credit-rates.test.js | 25-29 |
| test:every gateway model resolves by name, not by provider fallback@L41 | Test | /Users/niravshah/git/symphony/deploy/billing/credit-rates.test.js | 41-47 |
| test:the offered packages are the offers, with the credit split the invoice will state@L62 | Test | /Users/niravshah/git/symphony/deploy/billing/credit-rates.test.js | 62-81 |
| test:each metric filter names a field the emitting code actually writes@L95 | Test | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 95-121 |
| test:fixed-memory gen2 Cloud Run CPU variables reject incompatible allocations@L98 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 98-111 |
| test:user creates orgs and projects, then manages pending invitations@L267 | Test | /Users/niravshah/git/symphony/e2e/organization-flow.spec.js | 267-324 |
| test:captures a persona at onboarding and reflects it after reload@L353 | Test | /Users/niravshah/git/symphony/e2e/organization-flow.spec.js | 353-375 |
| test:organization admin creates a safe custom agent, links nodes, and shares the graph with the organization@L538 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 538-675 |
| test:the shared platform lane opens read-only and is never written back@L1182 | Test | /Users/niravshah/git/symphony/e2e/workflow-designer.spec.js | 1182-1216 |
| isPlainObject | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 65-65 |
| bad | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 66-66 |
| asCount | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 69-76 |
| checkInt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 78-89 |
| readPriceRow | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 92-122 |
| readFx | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 124-152 |
| readReconcile | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 154-166 |
| readLimits | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 168-185 |
| readPackage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 195-263 |
| loadCard | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 266-363 |
| cardPath | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 366-368 |
| rateCard | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 375-381 |
| ensureLoaded | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 390-413 |
| resetCard | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 416-418 |
| describe | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 421-429 |
| priceFor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 438-446 |
| tokenCount | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 448-455 |
| tokenCreditsFromTokens | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 465-485 |
| tokenCreditsFromUsd | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 494-506 |
| resolveCard | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 509-511 |
| listPackages | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 514-516 |
| packageById | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 519-523 |
| packageQuote | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 531-545 |
| fxRate | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js | 548-559 |
| cardFile | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 19-23 |
| mutate | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 41-44 |
| load | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 46-48 |
| test:a valid card loads as a frozen structure with money kept as strings@L50 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 50-72 |
| test:a price written as a bare YAML number is refused, not coerced@L74 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 74-79 |
| test:an absent output price is a refusal, because an absent key is not a zero@L81 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 81-86 |
| test:a zero FX rate is refused with the reason it matters@L88 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 88-93 |
| test:a duplicated key fails instead of silently last-wins@L95 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 95-100 |
| test:an unknown top-level key is refused: a typo here is a section nobody reads@L102 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 102-107 |
| test:defaults.model is required — it is the last-resort price, not a nicety@L109 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 109-112 |
| test:a package whose bonus is not an exact basis-point ratio is refused@L114 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 114-119 |
| test:a package over the bonus cap is refused, and under it is not@L121 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 121-128 |
| test:a package may grant a bonus and never take one@L130 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 130-132 |
| test:a package price with paise in it is refused: a recharge is whole rupees because 1 credit = ₹1@L134 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 134-137 |
| test:duplicate package ids are refused rather than shadowed@L139 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 139-141 |
| test:the bonus cap is refused when the float multiply could not represent it@L143 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 143-150 |
| test:an empty package list is refused: a store with no products is a broken deploy@L152 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js | 152-155 |

*... and 358 more members.*

## Execution Flows

- **childMain** (criticality: 0.75, depth: 10)
- **costTokenCreditsFromResult** (criticality: 0.73, depth: 8)
- **isBillingBlocked** (criticality: 0.71, depth: 10)
- **main** (criticality: 0.67, depth: 5)
- **main** (criticality: 0.67, depth: 6)
- **main** (criticality: 0.66, depth: 5)

## Dependencies

### Outgoing

- `equal` (589 edge(s))
- `deepEqual` (104 edge(s))
- `String` (73 edge(s))
- `expect` (55 edge(s))
- `throws` (54 edge(s))
- `get` (45 edge(s))
- `match` (40 edge(s))
- `stringify` (39 edge(s))
- `Number` (36 edge(s))
- `getByRole` (36 edge(s))
- `locator` (34 edge(s))
- `trim` (33 edge(s))
- `map` (32 edge(s))
- `ok` (31 edge(s))
- `push` (28 edge(s))

### Incoming

- `equal` (589 edge(s))
- `deepEqual` (104 edge(s))
- `expect` (55 edge(s))
- `throws` (54 edge(s))
- `match` (40 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.js` (37 edge(s))
- `getByRole` (36 edge(s))
- `locator` (34 edge(s))
- `/Users/niravshah/git/symphony/scripts/flexprice-phase1-probes.js` (34 edge(s))
- `ok` (31 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-sdk.js` (31 edge(s))
- `get` (31 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/gate.js` (27 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/credit-rates.test.js` (26 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/money-wire.js` (23 edge(s))
