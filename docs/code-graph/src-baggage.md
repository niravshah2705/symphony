# src-baggage

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.1818
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| encodeBaggage | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 238-243 |
| decodeBaggage | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 245-261 |
| test:baggage roundtrip preserves unicode and skips empties@L13 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/baggage.test.ts | 13-26 |
| test:decodeBaggage tolerates malformed members@L28 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/baggage.test.ts | 28-34 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (5 edge(s))
- `trim` (2 edge(s))
- `slice` (2 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `split` (1 edge(s))
- `indexOf` (1 edge(s))
- `decodeURIComponent` (1 edge(s))
- `join` (1 edge(s))
- `map` (1 edge(s))
- `filter` (1 edge(s))
- `entries` (1 edge(s))
- `encodeURIComponent` (1 edge(s))
- `deepEqual` (1 edge(s))

### Incoming

- `equal` (5 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/test/baggage.test.ts` (2 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `deepEqual` (1 edge(s))
