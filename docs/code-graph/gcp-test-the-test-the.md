# gcp-test:the-test-the

## Overview

Community of 12 nodes

- **Size**: 12 nodes
- **Cohesion**: 0.3636
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| read | Function | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 16-16 |
| tfDefault | Function | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 35-40 |
| envBinding | Function | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 45-49 |
| assertDefault | Function | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 51-54 |
| test:workflow fallbacks are the module defaults they reconcile@L79 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 79-108 |
| test:the two vars with no module default are named exactly@L110 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 110-118 |
| test@L163 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 163-163 |
| test:the public control-plane route is opt-in and nothing opts in for the operator@L190 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 190-202 |
| test:the rotator drives the cluster the other substrate workflows drive@L308 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 308-325 |
| test:the mint permission is one verb on one service account@L342 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 342-361 |
| test:the ateapi bearer is one name across the three secret maps, and browser-unwritable@L363 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 363-386 |
| test:the client fails closed on a missing credential instead of opening a socket@L388 | Test | /Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js | 388-397 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `match` (23 edge(s))
- `equal` (12 edge(s))
- `doesNotMatch` (5 edge(s))
- `ok` (2 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js::test:the power workflow waits only on namespaces the module still creates@L142` (2 edge(s))
- `readFileSync` (1 edge(s))
- `join` (1 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js::test:the static-IP grant lists the addresses the module owns@L166` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js` (25 edge(s))
- `match` (20 edge(s))
- `equal` (11 edge(s))
- `doesNotMatch` (5 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js::test:the power workflow waits only on namespaces the module still creates@L142` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/substrate-workflow-config.test.js::test:the static-IP grant lists the addresses the module owns@L166` (1 edge(s))
