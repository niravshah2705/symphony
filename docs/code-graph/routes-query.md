# routes-query

## Overview

Community of 11 nodes

- **Size**: 11 nodes
- **Cohesion**: 0.1452
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| queryLanguages | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.js | 18-21 |
| suggestionsForRequest | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.js | 24-60 |
| translationForBody | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.js | 62-74 |
| createLocalizationRouter | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.js | 77-91 |
| test:planner localization router exposes the agreed suggestions and translation routes@L13 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 13-19 |
| test:suggestions use browser hints and coarse IP location without returning the address@L21 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 21-46 |
| test:suggestions use the gateway-resolved client address rather than the planner socket peer@L48 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 48-66 |
| test:suggestions remain usable when lookup is offline or the request address is private@L68 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 68-92 |
| test:translation body passes only locale, texts, and server settings to the translator@L94 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 94-116 |
| test:translation route helper rejects a missing JSON object before reading settings@L118 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 118-125 |
| test@L122 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js | 122-122 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (18 edge(s))
- `deepEqual` (3 edge(s))
- `ok` (3 edge(s))
- `asyncHandler` (2 edge(s))
- `json` (2 edge(s))
- `isArray` (2 edge(s))
- `filter` (2 edge(s))
- `trim` (2 edge(s))
- `normalizeGeoResult` (2 edge(s))
- `doesNotMatch` (2 edge(s))
- `stringify` (2 edge(s))
- `some` (2 edge(s))
- `Router` (1 edge(s))
- `get` (1 edge(s))
- `post` (1 edge(s))

### Incoming

- `equal` (18 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.js` (8 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/localization.test.js` (6 edge(s))
- `deepEqual` (3 edge(s))
- `ok` (3 edge(s))
- `doesNotMatch` (2 edge(s))
- `stringify` (2 edge(s))
- `some` (2 edge(s))
- `map` (1 edge(s))
- `filter` (1 edge(s))
- `toUpperCase` (1 edge(s))
- `keys` (1 edge(s))
- `rejects` (1 edge(s))
