# models-anthropic

## Overview

Community of 11 nodes

- **Size**: 11 nodes
- **Cohesion**: 0.0952
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| anthropicStopReasonToGenai | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 22-33 |
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 41-55 |
| buildAnthropicParams | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 60-101 |
| applyAnthropicConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 103-113 |
| anthropicCacheControl | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 119-125 |
| markAnthropicCacheBreakpoints | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 139-156 |
| anthropicUsageToGenai | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 166-176 |
| genaiContentsToAnthropicMessages | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 178-285 |
| genaiToolsToAnthropicTools | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 287-327 |
| runAnthropicStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 329-430 |
| runAnthropicNonStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go | 432-468 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (18 edge(s))
- `len` (11 edge(s))
- `make` (8 edge(s))
- `yield` (6 edge(s))
- `AsAny` (6 edge(s))
- `string` (4 edge(s))
- `int32` (3 edge(s))
- `Unmarshal` (3 edge(s))
- `Float` (2 edge(s))
- `NewTextBlock` (2 edge(s))
- `Join` (2 edge(s))
- `Marshal` (2 edge(s))
- `String` (2 edge(s))
- `GetCacheControl` (2 edge(s))
- `Backward` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go` (10 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/models/anthropic_adk.go::AnthropicModel` (1 edge(s))
