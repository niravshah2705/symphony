# src-unavailable

## Overview

Community of 25 nodes

- **Size**: 25 nodes
- **Cohesion**: 0.4652
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| unavailable | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.js | 8-8 |
| validateWindow | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.js | 10-16 |
| actorValues | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.js | 20-41 |
| readSavingsPanel | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.js | 50-116 |
| sample | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 11-15 |
| vector | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 16-16 |
| fixture | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 17-30 |
| input | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 31-31 |
| prometheusEnv | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 32-39 |
| assertUnavailable | Function | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 41-46 |
| test:90-second closed-session fixture: exact tenant lookback queries, seconds and explicit D4 price 0@L48 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 48-76 |
| test:a corrected final duration replaces a larger earlier heartbeat@L78 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 78-92 |
| test:both instant reads share a bounded AbortSignal.timeout@L94 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 94-105 |
| test:an observed zero duration is available, unlike an empty vector@L107 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 107-113 |
| test:90-second fixture uses supplied test rate without reading any rate metric@L115 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 115-121 |
| test:quote, backslash and newline injection is escaped as a single exact org matcher@L123 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 123-132 |
| test:missing config never fetches, even with a caller-supplied upstream URL@L134 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 134-142 |
| test:trusted environment supplies configured upstream@L144 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 144-150 |
| test:org is required and shared attribution is refused without fetching@L152 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 152-161 |
| test:only omission selects rate zero: explicit undefined/null and invalid custom rates reject@L163 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 163-170 |
| test:window and epoch seconds are validated before network access@L172 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 172-184 |
| test:network, abort, HTTP, JSON and Prometheus errors are unavailable, never fabricated zeros@L186 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 186-198 |
| test:empty, incomplete, duplicate, malformed or inconsistent actor data is unavailable@L200 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 200-217 |
| test:actor+tier join is independent of response order; tier mismatch never cross-joins@L219 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 219-229 |
| test:invalid configured URLs fail unavailable without fetching@L231 | Test | /Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js | 231-237 |

## Execution Flows

- **main** (criticality: 0.66, depth: 5)

## Dependencies

### Outgoing

- `equal` (34 edge(s))
- `get` (7 edge(s))
- `deepEqual` (5 edge(s))
- `stringify` (4 edge(s))
- `includes` (4 edge(s))
- `map` (4 edge(s))
- `rejects` (4 edge(s))
- `isFinite` (3 edge(s))
- `set` (3 edge(s))
- `hasOwn` (3 edge(s))
- `String` (3 edge(s))
- `push` (3 edge(s))
- `isArray` (2 edge(s))
- `Number` (2 edge(s))
- `trim` (2 edge(s))

### Incoming

- `equal` (30 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/savings-panel.test.js` (21 edge(s))
- `/Users/niravshah/git/symphony/services/billing/src/savings-panel.js` (5 edge(s))
- `deepEqual` (5 edge(s))
- `get` (5 edge(s))
- `rejects` (4 edge(s))
- `map` (3 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `stringify` (2 edge(s))
- `/Users/niravshah/git/symphony/scripts/flexprice-actor-verify.js::main` (1 edge(s))
- `String` (1 edge(s))
- `doesNotMatch` (1 edge(s))
- `bind` (1 edge(s))
- `method` (1 edge(s))
