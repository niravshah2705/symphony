# models-generate

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.0506
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go | 19-57 |
| generateStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go | 60-160 |
| generateNonStreaming | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go | 163-235 |
| convertGenaiContentsToOllamaMessages | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go | 239-342 |
| convertGenaiToolsToOllama | Function | /Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go | 345-437 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (15 edge(s))
- `len` (9 edge(s))
- `int32` (6 edge(s))
- `yield` (5 edge(s))
- `String` (3 edge(s))
- `Sorted` (3 edge(s))
- `Keys` (3 edge(s))
- `Set` (3 edge(s))
- `Chat` (2 edge(s))
- `Error` (2 edge(s))
- `ToMap` (2 edge(s))
- `New` (2 edge(s))
- `Join` (2 edge(s))
- `convertOllamaOptions` (1 edge(s))
- `WriteString` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go::OllamaModel` (3 edge(s))
- `/Users/niravshah/git/symphony/go/adk/pkg/models/ollama_adk.go` (2 edge(s))
