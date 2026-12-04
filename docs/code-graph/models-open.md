# models-open

## Overview

Community of 16 nodes

- **Size**: 16 nodes
- **Cohesion**: 0.1180
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| openAIFinishReasonToGenai | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 35-44 |
| extractThoughtSignatureFromRaw | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 52-70 |
| extractThoughtSignatureFromExtraFields | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 72-81 |
| openAIExtraContentForThoughtSignature | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 83-93 |
| thoughtSignaturesByToolCallID | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 95-109 |
| newFunctionCallPart | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 111-120 |
| apiFormat | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 127-132 |
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 135-152 |
| generateContentChatCompletions | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 154-198 |
| applyOpenAIConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 200-235 |
| genaiContentsToOpenAIMessages | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 237-339 |
| genaiToolsToOpenAITools | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 341-379 |
| runStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 381-491 |
| runNonStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 493-505 |
| chatCompletionToLLMResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 507-550 |
| dataURL | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go | 553-555 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (18 edge(s))
- `len` (16 edge(s))
- `make` (9 edge(s))
- `yield` (7 edge(s))
- `int32` (6 edge(s))
- `Float` (4 edge(s))
- `Int` (4 edge(s))
- `string` (4 edge(s))
- `NewOpt` (4 edge(s))
- `Unmarshal` (3 edge(s))
- `String` (3 edge(s))
- `EncodeToString` (2 edge(s))
- `TrimSpace` (2 edge(s))
- `SetExtraFields` (2 edge(s))
- `Join` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go` (14 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/models/openai_adk.go::OpenAIModel` (2 edge(s))
