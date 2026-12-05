# agent-trace

## Overview

Community of 48 nodes

- **Size**: 48 nodes
- **Cohesion**: 0.3520
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| boundedInteger | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 56-60 |
| finiteMetric | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 62-66 |
| cleanText | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 68-71 |
| firstText | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 73-79 |
| metadataFor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 81-83 |
| tagValue | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 85-92 |
| resourceNames | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 99-111 |
| topResources | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 114-125 |
| runtimeAndModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 127-142 |
| metricFromParts | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 143-150 |
| latencyMs | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 152-160 |
| isErrorTrace | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 162-164 |
| isoTime | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 166-169 |
| safeTraceUrl | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 177-191 |
| normalizeRun | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 198-258 |
| sumAvailable | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 259-269 |
| percentile | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 271-276 |
| aggregateRuns | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 278-312 |
| unavailable | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 313-328 |
| normalizeOptions | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 330-342 |
| requestOptions | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 346-348 |
| pagedObservations | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 355-368 |
| scopeFilters | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 370-374 |
| windowRequest | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 376-387 |
| fetchRoots | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 389-405 |
| addTo | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 407-410 |
| fetchUsage | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 418-447 |
| resolveTraceBase | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 453-465 |
| analyticsClient | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 467-475 |
| loadAnalytics | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js | 481-534 |
| run | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 20-36 |
| test:analytics query options are bounded@L38 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 38-44 |
| test:runs aggregate cost, tokens, latency, errors, runtime, model, and change identity@L46 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 46-80 |
| test:missing usage and cost stay null instead of becoming zero@L82 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 82-89 |
| test:part-reported usage falls back to the sum of its parts@L91 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 91-97 |
| test:trace links stay on the configured Langfuse origin and require a hex trace id@L98 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 98-110 |
| test:root metadata supplies runtime, model and resource lists@L112 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 112-138 |
| test:aggregateRuns rolls up top resource usage, preferring used over configured@L140 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 140-153 |
| rootRow | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 156-167 |
| childRow | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 169-178 |
| stubClient | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 184-205 |
| test:the v2 read is scoped to the environment, the org tag, and logical roots@L207 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 207-238 |
| test:paging follows the cursor, honours the trace limit, and survives an empty page@L240 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 240-265 |
| test:usage is summed only for the traces the table shows@L266 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 266-280 |
| test:an unusable project lookup drops the deep link but keeps the table@L282 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 282-292 |
| test:the client is built from settings against the sidecar-aware base URL@L294 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 294-310 |
| test:analytics degrades honestly when tracing or the keys are unavailable@L312 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 312-326 |
| test:an empty window reports zero runs rather than an error@L328 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js | 328-334 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (73 edge(s))
- `toISOString` (8 edge(s))
- `deepEqual` (7 edge(s))
- `repeat` (7 edge(s))
- `parse` (6 edge(s))
- `isFinite` (6 edge(s))
- `includes` (6 edge(s))
- `map` (5 edge(s))
- `stringify` (5 edge(s))
- `filter` (4 edge(s))
- `slice` (4 edge(s))
- `get` (4 edge(s))
- `isArray` (4 edge(s))
- `match` (4 edge(s))
- `sort` (3 edge(s))

### Incoming

- `equal` (73 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/analytics.js` (34 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/analytics.test.js` (18 edge(s))
- `deepEqual` (7 edge(s))
- `repeat` (7 edge(s))
- `includes` (5 edge(s))
- `match` (4 edge(s))
- `stringify` (3 edge(s))
- `ok` (2 edge(s))
- `parse` (2 edge(s))
- `toISOString` (1 edge(s))
