# gcp-job

## Overview

Community of 22 nodes

- **Size**: 22 nodes
- **Cohesion**: 0.2480
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| read | Function | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 10-10 |
| readTf | Function | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 11-11 |
| block | Function | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 18-23 |
| jobEntry | Function | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 26-37 |
| validationRegex | Function | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 39-44 |
| test:every billing Job overrides the image CMD with an entrypoint that exists@L53 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 53-64 |
| test:the existing recharge Job and scheduler are moved, not replaced@L66 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 66-70 |
| test:FlexPrice keys are readable by billing-sa only and never reach an agent service@L72 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 72-94 |
| test:the FlexPrice env names the containers instead of indexing them through state@L96 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 96-125 |
| test:FlexPrice env uses the names the code reads, and production posture@L127 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 127-140 |
| test:Cashfree secrets go to the recharge Job only; internal token to recharge and reconcile@L142 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 142-153 |
| test@L165 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 165-165 |
| test:the service-launched recharge path is gone@L170 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 170-176 |
| test:variable validations accept and reject the expected values@L178 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 178-197 |
| test:https://flexprice.example.com@L180 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 180-180 |
| test:http://flexprice.example.com@L181 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 181-181 |
| test@L182 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 182-182 |
| test:3f2b6c1e-9a4d-4c2b-8e1f-0a1b2c3d4e5f@L185 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 185-185 |
| test:not-a-uuid@L186 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 186-186 |
| test@L187 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 187-187 |
| test@L190 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 190-190 |
| test@L191 | Test | /Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js | 191-191 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `match` (34 edge(s))
- `doesNotMatch` (12 edge(s))
- `ok` (12 edge(s))
- `join` (4 edge(s))
- `slice` (3 edge(s))
- `filter` (3 edge(s))
- `readdirSync` (3 edge(s))
- `endsWith` (3 edge(s))
- `indexOf` (2 edge(s))
- `notEqual` (2 edge(s))
- `search` (2 edge(s))
- `readFileSync` (2 edge(s))
- `map` (2 edge(s))
- `replace` (2 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js::test:schedulers call jobs/<name>:run with an OAuth token from a run.invoker-only SA@L155` (1 edge(s))

### Incoming

- `match` (33 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js` (17 edge(s))
- `doesNotMatch` (12 edge(s))
- `ok` (11 edge(s))
- `filter` (3 edge(s))
- `readdirSync` (3 edge(s))
- `endsWith` (3 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/billing-infra.test.js::test:schedulers call jobs/<name>:run with an OAuth token from a run.invoker-only SA@L155` (2 edge(s))
- `map` (2 edge(s))
- `join` (2 edge(s))
- `flatMap` (1 edge(s))
- `deepEqual` (1 edge(s))
- `entries` (1 edge(s))
- `replace` (1 edge(s))
- `existsSync` (1 edge(s))
