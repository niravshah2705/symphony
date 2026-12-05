# client-sandbox

## Overview

Community of 37 nodes

- **Size**: 37 nodes
- **Cohesion**: 0.0531
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| SandboxClient | Class | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 19-21 |
| call | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 23-30 |
| guestCall | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 32-40 |
| ListSandboxTemplates | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 42-49 |
| CreateSandbox | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 51-58 |
| GetSandbox | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 60-67 |
| ListSandboxes | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 69-76 |
| SuspendSandbox | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 78-85 |
| ResumeSandbox | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 87-94 |
| DeleteSandbox | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 96-103 |
| StartProcess | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 105-112 |
| GetProcess | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 114-121 |
| SignalProcess | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 123-130 |
| ReadProcessOutput | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 134-156 |
| ReadFile | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 158-184 |
| WriteFile | Function | /Users/niravshah/git/symphony/go/api/client/sandbox.go | 188-234 |
| NewSandboxTemplateServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/sandbox_templates_grpc.pb.go | 44-46 |
| NewSandboxServiceClient | Function | /Users/niravshah/git/symphony/go/api/gen/kagent/api/v1/sandboxes_grpc.pb.go | 57-59 |
| TestNewMaterializesInstructionsAsProfileAgentMd | Test | /Users/niravshah/git/symphony/go/harness/deepagent/internal/adapter/adapter_test.go | 55-83 |
| TestNewRetiresAStaleInstructionFile | Test | /Users/niravshah/git/symphony/go/harness/deepagent/internal/adapter/adapter_test.go | 85-104 |
| TestNewTakesInstructionsFromTheByoAdkDocument | Test | /Users/niravshah/git/symphony/go/harness/deepagent/internal/adapter/adapter_test.go | 106-132 |
| TestNewHardensTheRuntimeEnvironment | Test | /Users/niravshah/git/symphony/go/harness/deepagent/internal/adapter/adapter_test.go | 150-189 |
| TestRunCarriesPromptOnStdinAndThreadFlagsInArgv | Test | /Users/niravshah/git/symphony/go/harness/deepagent/internal/driver/driver_test.go | 182-207 |
| TestNewRoutesTheModelAndInstructionThroughAPatch | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 56-106 |
| TestNewTakesTheRouteFromTheByoAdkDocument | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 108-134 |
| TestNewPatchesTheInstructionAloneWhenNoModelIsRouted | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 169-193 |
| TestNewRetiresAStalePatch | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go | 195-217 |
| TestRunPromptTravelsOnStdin | Test | /Users/niravshah/git/symphony/go/harness/deepseek/internal/driver/driver_test.go | 148-162 |
| TestNewMaterializesGeminiState | Test | /Users/niravshah/git/symphony/go/harness/gemini/internal/adapter/adapter_test.go | 96-132 |
| TestNewRetiresAStaleInstructionFile | Test | /Users/niravshah/git/symphony/go/harness/gemini/internal/adapter/adapter_test.go | 137-153 |
| TestRunPromptTravelsOnStdin | Test | /Users/niravshah/git/symphony/go/harness/gemini/internal/driver/driver_test.go | 109-124 |
| TestRunPromptTravelsAsTextArgument | Test | /Users/niravshah/git/symphony/go/harness/goose/internal/driver/driver_test.go | 117-131 |
| TestGooseModeEnv | Test | /Users/niravshah/git/symphony/go/harness/goose/internal/driver/driver_test.go | 133-147 |
| TestRunPromptTravelsAsTrailingArgument | Test | /Users/niravshah/git/symphony/go/harness/kilo/internal/driver/driver_test.go | 115-129 |
| TestRunPromptTravelsAsTrailingArgument | Test | /Users/niravshah/git/symphony/go/harness/opencode/internal/driver/driver_test.go | 115-129 |
| TestRunPromptTravelsAsTrailingArgument | Test | /Users/niravshah/git/symphony/go/harness/pi/internal/driver/driver_test.go | 115-129 |
| TestRunPromptTravelsAsOneStreamJSONLine | Test | /Users/niravshah/git/symphony/go/harness/qoder/internal/driver/driver_test.go | 108-125 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `Fatalf` (62 edge(s))
- `Join` (35 edge(s))
- `Fatal` (20 edge(s))
- `string` (20 edge(s))
- `Background` (17 edge(s))
- `ReadFile` (16 edge(s))
- `cancel` (13 edge(s))
- `Contains` (11 edge(s))
- `New` (10 edge(s))
- `Perm` (10 edge(s))
- `Mode` (10 edge(s))
- `TempDir` (9 edge(s))
- `Run` (9 edge(s))
- `Stat` (8 edge(s))
- `Setenv` (8 edge(s))

### Incoming

- `Fatalf` (62 edge(s))
- `Join` (33 edge(s))
- `Fatal` (20 edge(s))
- `string` (20 edge(s))
- `Background` (17 edge(s))
- `ReadFile` (16 edge(s))
- `Contains` (11 edge(s))
- `Perm` (10 edge(s))
- `Mode` (10 edge(s))
- `TempDir` (9 edge(s))
- `New` (9 edge(s))
- `Run` (9 edge(s))
- `Stat` (8 edge(s))
- `Setenv` (8 edge(s))
- `/Users/niravshah/git/symphony/go/harness/deepseek/internal/adapter/adapter_test.go::patchPath` (7 edge(s))
