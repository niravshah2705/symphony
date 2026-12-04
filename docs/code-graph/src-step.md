# src-step

## Overview

Community of 16 nodes

- **Size**: 16 nodes
- **Cohesion**: 0.4122
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| OnboardingStepId | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 306-306 |
| OffboardingStepId | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 307-307 |
| StepStatus | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 308-308 |
| StepState | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 310-317 |
| StepDef | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 319-322 |
| stepDef | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 324-328 |
| runnableSteps | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 332-343 |
| nextRunnableSteps | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 345-349 |
| nextRunnableOffboardSteps | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 351-355 |
| test:onboarding DAG respects dependencies and diagram mapping@L42 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/baggage.test.ts | 42-54 |
| test:every create step is reversed, and no teardown step undoes nothing@L44 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 44-63 |
| creators | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 55-56 |
| test:the order holds the teardown hazards@L67 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 67-79 |
| before | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 68-69 |
| done | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 81-86 |
| test:the teardown DAG selects its steps@L88 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts | 88-109 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `deepEqual` (9 edge(s))
- `sort` (5 edge(s))
- `fromEntries` (4 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts::ONBOARDING_STEPS.map` (3 edge(s))
- `equal` (3 edge(s))
- `filter` (2 edge(s))
- `ok` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts::OFFBOARDING_STEPS.map` (2 edge(s))
- `map` (1 edge(s))
- `every` (1 edge(s))
- `find` (1 edge(s))
- `keys` (1 edge(s))
- `includes` (1 edge(s))
- `flat` (1 edge(s))
- `values` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts` (9 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/test/offboarding-dag.test.ts` (9 edge(s))
- `deepEqual` (9 edge(s))
- `sort` (5 edge(s))
- `fromEntries` (4 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts::ONBOARDING_STEPS.map` (3 edge(s))
- `equal` (3 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts::OFFBOARDING_STEPS.map` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/test/baggage.test.ts` (1 edge(s))
- `flat` (1 edge(s))
- `values` (1 edge(s))
- `ok` (1 edge(s))
- `some` (1 edge(s))
