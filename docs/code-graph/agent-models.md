# agent-models

## Overview

Community of 41 nodes

- **Size**: 41 nodes
- **Cohesion**: 0.2421
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| safePositiveInt | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 158-161 |
| titleFromId | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 163-169 |
| effortOptions | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 171-186 |
| cloneModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 188-193 |
| cloneModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 195-197 |
| codexFallbackModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 199-212 |
| claudeFallbackModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 214-226 |
| providerCacheKey | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 228-230 |
| cacheKey | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 232-234 |
| seedCache | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 236-246 |
| fallbackModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 250-252 |
| result | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 254-262 |
| fallbackResult | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 264-266 |
| findCodexProfile | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 268-272 |
| findClaudeProfile | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 274-278 |
| mapCodexChatgptModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 280-304 |
| isSelectableOpenAiModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 306-310 |
| genericOpenAiApiModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 312-324 |
| mergeMeteredCodexModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 326-346 |
| capabilitySupported | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 348-350 |
| mapClaudeModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 352-390 |
| hasCredentials | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 392-394 |
| storedCodexCredentials | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 396-407 |
| storedClaudeCredentials | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 409-417 |
| configuredConnected | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 419-424 |
| credentialsFor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 426-432 |
| fetchCodexModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 434-475 |
| fetchClaudeModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 477-499 |
| discoverModels | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 506-541 |
| getCachedModel | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 544-563 |
| resetCacheForTests | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js | 565-568 |
| jsonResponse | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 11-17 |
| beforeEach@L19 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 19-21 |
| test:fallback catalogs are synchronously seeded with current hosted models@L23 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 23-38 |
| test:Codex discovery maps the live account catalog, filters hidden models, and caches it@L40 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 40-103 |
| fetchImpl | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 42-78 |
| test:live discovery caches are isolated by selected workspace@L105 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 105-132 |
| test:metered OpenAI discovery merges fallbacks and never exposes Codex ultra effort@L134 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 134-155 |
| test:Claude discovery maps SDK limits and model-specific effort capabilities@L157 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 157-226 |
| test:live discovery failures return connected static fallback data@L228 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 228-238 |
| test:strict discovery surfaces provider failures for agent readiness checks@L240 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js | 240-250 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (40 edge(s))
- `map` (17 edge(s))
- `String` (10 edge(s))
- `some` (8 edge(s))
- `set` (7 edge(s))
- `deepEqual` (7 edge(s))
- `find` (6 edge(s))
- `filter` (5 edge(s))
- `ok` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/store/workspace-context.js::currentWorkspaceContext` (4 edge(s))
- `isArray` (4 edge(s))
- `trim` (4 edge(s))
- `get` (3 edge(s))
- `has` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/egress.js::projectEgressHeaders` (3 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.js` (41 edge(s))
- `equal` (36 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/model-discovery.test.js` (10 edge(s))
- `deepEqual` (7 edge(s))
- `map` (6 edge(s))
- `ok` (5 edge(s))
- `some` (4 edge(s))
- `UTC` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/store/workspace-context.js::runWithWorkspaceContext` (3 edge(s))
- `find` (2 edge(s))
- `notEqual` (1 edge(s))
- `endsWith` (1 edge(s))
- `every` (1 edge(s))
- `rejects` (1 edge(s))
