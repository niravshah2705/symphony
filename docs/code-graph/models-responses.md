# models-responses

## Overview

Community of 17 nodes

- **Size**: 17 nodes
- **Cohesion**: 0.1377
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| generateContentResponses | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 23-69 |
| applyOpenAIResponsesConfig | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 71-92 |
| genaiContentsToResponsesInput | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 96-210 |
| fileNameParts | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 215-220 |
| responsesInputImage | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 223-227 |
| isHTTPLink | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 229-232 |
| requestFileBytes | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 240-251 |
| overFileCapNote | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 253-256 |
| unsupportedLinkError | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 258-263 |
| genaiToolsToResponsesTools | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 265-303 |
| runResponsesNonStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 305-318 |
| runResponsesStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 320-401 |
| responseToLLMResponse | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 403-433 |
| responsesUsageToGenai | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 437-449 |
| responsesStatusToFinishReason | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 451-460 |
| responsesFileType | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 475-484 |
| ProviderAccepts | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go | 490-492 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (23 edge(s))
- `NewOpt` (14 edge(s))
- `len` (8 edge(s))
- `yield` (7 edge(s))
- `make` (5 edge(s))
- `int32` (5 edge(s))
- `string` (4 edge(s))
- `AsAny` (4 edge(s))
- `ResponseInputContentParamOfInputText` (3 edge(s))
- `TrimSpace` (3 edge(s))
- `HasPrefix` (3 edge(s))
- `ResponseInputItemParamOfMessage` (3 edge(s))
- `Errorf` (3 edge(s))
- `dataURL` (2 edge(s))
- `Or` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go` (16 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/models/openai_responses.go::OpenAIModel` (1 edge(s))
