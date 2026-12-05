# gcp-decision

## Overview

Community of 4 nodes

- **Size**: 4 nodes
- **Cohesion**: 0.1579
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| metaEqualities | Function | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 30-35 |
| decisionKeys | Function | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 38-44 |
| test:every alertable egress decision is a decision the sidecar can record@L46 | Test | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 46-61 |
| test:the sidecar severity table only names levels the logger exposes@L63 | Test | /Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js | 63-70 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `ok` (5 edge(s))
- `map` (2 edge(s))
- `matchAll` (2 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js::test:each metric filter names a field the emitting code actually writes@L95` (2 edge(s))
- `exec` (1 edge(s))
- `fromEntries` (1 edge(s))
- `replace` (1 edge(s))
- `filter` (1 edge(s))
- `some` (1 edge(s))
- `entries` (1 edge(s))
- `has` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js` (4 edge(s))
- `ok` (4 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/observability-config.test.js::test:each metric filter names a field the emitting code actually writes@L95` (2 edge(s))
- `filter` (1 edge(s))
- `some` (1 edge(s))
- `entries` (1 edge(s))
- `has` (1 edge(s))
