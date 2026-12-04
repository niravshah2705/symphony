# models-bedrock

## Overview

Community of 20 nodes

- **Size**: 20 nodes
- **Cohesion**: 0.1603
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| sanitizeBedrockToolName | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 37-52 |
| sanitizeBedrockToolID | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 58-72 |
| bedrockGuardrailConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 139-148 |
| bedrockGuardrailStreamConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 150-160 |
| bedrockCachePointBlock | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 170-176 |
| BedrockModel | Class | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 180-184 |
| Name | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 187-189 |
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 234-304 |
| bedrockOutputConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 308-328 |
| buildAdditionalModelRequestFields | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 334-339 |
| generateStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 344-510 |
| streamingToolCall | Class | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 513-517 |
| parseArgs | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 525-535 |
| generateNonStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 539-627 |
| documentToMap | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 631-644 |
| truncateToolResult | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 648-653 |
| convertGenaiContentsToBedrockMessages | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 659-790 |
| convertGenaiToolsToBedrock | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 802-871 |
| bedrockStopReasonToGenai | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 874-887 |
| buildInferenceConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go | 892-909 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (18 edge(s))
- `String` (17 edge(s))
- `len` (12 edge(s))
- `ToInt32` (9 edge(s))
- `ToString` (7 edge(s))
- `make` (6 edge(s))
- `yield` (6 edge(s))
- `Sprintf` (4 edge(s))
- `NewLazyDocument` (3 edge(s))
- `string` (3 edge(s))
- `Error` (2 edge(s))
- `WriteString` (2 edge(s))
- `delete` (2 edge(s))
- `GuardrailTrace` (2 edge(s))
- `Float32` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/bedrock.go` (14 edge(s))
