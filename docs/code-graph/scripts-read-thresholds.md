# scripts-read-thresholds

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.1091
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:balance thresholds are mirrored from the ledger, never copied into HCL@L72 | Test | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 72-93 |
| readThresholds | Function | /Users/niravshah/git/symphony/scripts/gen-observability-inputs.js | 30-43 |
| serialize | Function | /Users/niravshah/git/symphony/scripts/gen-observability-inputs.js | 45-49 |
| main | Function | /Users/niravshah/git/symphony/scripts/gen-observability-inputs.js | 51-68 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `readFileSync` (4 edge(s))
- `doesNotMatch` (4 edge(s))
- `join` (3 edge(s))
- `match` (2 edge(s))
- `log` (2 edge(s))
- `equal` (1 edge(s))
- `deepEqual` (1 edge(s))
- `parse` (1 edge(s))
- `includes` (1 edge(s))
- `existsSync` (1 edge(s))
- `error` (1 edge(s))
- `exit` (1 edge(s))
- `writeFileSync` (1 edge(s))
- `exec` (1 edge(s))
- `map` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/scripts/gen-observability-inputs.js` (6 edge(s))
- `doesNotMatch` (4 edge(s))
- `readFileSync` (2 edge(s))
- `match` (2 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js` (1 edge(s))
- `equal` (1 edge(s))
- `deepEqual` (1 edge(s))
- `parse` (1 edge(s))
