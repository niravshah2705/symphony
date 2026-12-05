# gcp-cloud

## Overview

Community of 24 nodes

- **Size**: 24 nodes
- **Cohesion**: 0.2128
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| read | Function | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 10-10 |
| variableBlock | Function | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 12-17 |
| resourceBlock | Function | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 19-24 |
| test:pipeline rollout is a fail-closed Terraform default@L26 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 26-29 |
| test:all Cloud Run services use the gen2 execution environment@L31 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 31-74 |
| test:no Cloud Run service defines the reserved PORT env variable@L76 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 76-86 |
| test:gateway sets an explicit long-lived request timeout for SSE streams@L88 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 88-96 |
| test:skills mounts preserve configured Cloud Run service and proxy CPUs@L113 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 113-129 |
| test:every Cloud Run egress sidecar explicitly opts into the wildcard bind@L131 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 131-158 |
| test:deploy workflow fails closed when an unchanged live image tag cannot be resolved@L160 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 160-174 |
| test:deploy workflow does not query disabled optional Cloud Run services@L176 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 176-202 |
| test:identity verification is deployed as an internal Firestore-backed gateway dependency@L204 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 204-235 |
| test:required image resolution failure makes the tag output step fail@L285 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 285-307 |
| test:pipeline topology wires dedicated stage topics and enforces brokered agent egress@L309 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 309-350 |
| test:stream-token broker owns the signing secret behind private IAM@L352 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 352-448 |
| test@L418 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 418-418 |
| test@L433 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 433-433 |
| test:proxy artifact retention preserves a multi-revision broker rollback window@L450 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 450-455 |
| test:OpenSWE upstream is trusted proxy-only deployment configuration@L457 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 457-472 |
| test:orchestrator image packages every workspace its own dependency list declares@L474 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 474-508 |
| test:actor image installs the seccomp launcher for model-controlled commands@L510 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 510-527 |
| test:direct settings operator access is IAM-gated and never public@L529 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 529-534 |
| test:tenant vault token derivation root is limited to settings and provisioner@L536 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 536-546 |
| test:orchestrator can consume run-bound deployment approvals from settings@L548 | Test | /Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js | 548-557 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `match` (107 edge(s))
- `doesNotMatch` (29 edge(s))
- `indexOf` (17 edge(s))
- `slice` (12 edge(s))
- `equal` (12 edge(s))
- `join` (5 edge(s))
- `ok` (5 edge(s))
- `map` (4 edge(s))
- `filter` (4 edge(s))
- `matchAll` (4 edge(s))
- `notEqual` (3 edge(s))
- `sort` (3 edge(s))
- `deepEqual` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js::test:fixed-memory gen2 Cloud Run CPU variables reject incompatible allocations@L98` (2 edge(s))
- `existsSync` (2 edge(s))

### Incoming

- `match` (107 edge(s))
- `doesNotMatch` (29 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js` (22 edge(s))
- `indexOf` (13 edge(s))
- `equal` (12 edge(s))
- `slice` (10 edge(s))
- `ok` (5 edge(s))
- `join` (4 edge(s))
- `map` (4 edge(s))
- `filter` (4 edge(s))
- `matchAll` (4 edge(s))
- `sort` (3 edge(s))
- `deepEqual` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/pipeline-infra.test.js::test:fixed-memory gen2 Cloud Run CPU variables reject incompatible allocations@L98` (2 edge(s))
- `existsSync` (2 edge(s))
