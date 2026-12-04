# adapter-config

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.1217
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| strictConfig | Function | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 21-32 |
| newPaths | Function | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 36-44 |
| environment | Function | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 46-52 |
| patchPath | Function | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 54-54 |
| TestNewWritesNoPatchWhenTheConfigContributesNothing | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 136-167 |
| TestNewRelocatesTheHarnessHome | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 219-242 |
| jsonString | Function | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 244-251 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `Fatalf` (6 edge(s))
- `Join` (6 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewRoutesTheModelAndInstructionThroughAPatch` (6 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewRetiresAStalePatch` (5 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewTakesTheRouteFromTheByoAdkDocument` (4 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewPatchesTheInstructionAloneWhenNoModelIsRouted` (4 edge(s))
- `Fatal` (3 edge(s))
- `Helper` (3 edge(s))
- `New` (2 edge(s))
- `Background` (2 edge(s))
- `Stat` (2 edge(s))
- `Marshal` (2 edge(s))
- `ReadDir` (1 edge(s))
- `len` (1 edge(s))
- `Run` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go` (7 edge(s))
- `Fatalf` (6 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewRoutesTheModelAndInstructionThroughAPatch` (6 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewRetiresAStalePatch` (5 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewTakesTheRouteFromTheByoAdkDocument` (4 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::TestNewPatchesTheInstructionAloneWhenNoModelIsRouted` (4 edge(s))
- `New` (2 edge(s))
- `Background` (2 edge(s))
- `Stat` (2 edge(s))
- `Join` (2 edge(s))
- `ReadDir` (1 edge(s))
- `Fatal` (1 edge(s))
- `len` (1 edge(s))
- `Run` (1 edge(s))
- `IsNotExist` (1 edge(s))
