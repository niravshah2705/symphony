# fileextract-text

## Overview

Community of 9 nodes

- **Size**: 9 nodes
- **Cohesion**: 0.2368
- **Dominant Language**: go

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| fileTextLLM | Class | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 26-26 |
| GenerateContent | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 33-35 |
| providerAccepts | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 42-49 |
| newestUserTurn | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 54-62 |
| partFileName | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 69-75 |
| isDataPart | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 78-82 |
| filesToText | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 87-108 |
| turnFilesToText | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 114-137 |
| hasText | Function | /Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go | 140-142 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (4 edge(s))
- `Equal` (2 edge(s))
- `ContainsFunc` (2 edge(s))
- `TrimSpace` (2 edge(s))
- `HasPrefix` (2 edge(s))
- `NewPartFromText` (2 edge(s))
- `model.LLM` (1 edge(s))
- `Clone` (1 edge(s))
- `Contains` (1 edge(s))
- `HasSuffix` (1 edge(s))
- `Backward` (1 edge(s))
- `ProviderAccepts` (1 edge(s))
- `inlineFileToText` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/go/adk/pkg/fileextract/llm.go` (8 edge(s))
