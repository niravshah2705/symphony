# routes-question

## Overview

Community of 25 nodes

- **Size**: 25 nodes
- **Cohesion**: 0.4178
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| deps | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 39-46 |
| actor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 49-51 |
| invalidateCoverageForOrg | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 58-63 |
| body | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 65-67 |
| bankById | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 70-74 |
| listQuestions | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 76-84 |
| createQuestion | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 86-99 |
| updateQuestion | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 101-119 |
| deleteQuestion | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 121-136 |
| coverageReport | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 138-148 |
| aiAssist | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 150-193 |
| createGlobalQuestionsRouter | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js | 195-206 |
| makeStore | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 25-50 |
| makeRes | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 52-57 |
| makeReq | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 59-62 |
| test:the planner global-questions router exposes exactly the bank, coverage and assist routes@L80 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 80-85 |
| test:GET returns the merged bank with the counts the panel header shows@L87 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 87-96 |
| test:POST creates a custom row and refuses to overwrite a platform default id@L98 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 98-116 |
| test:PUT edits a default as an override and rejects re-filing it into another category@L118 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 118-133 |
| test:DELETE tombstones a default and hard-removes a custom row@L135 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 135-152 |
| test:every bank mutation invalidates this org\'s cached coverage report@L154 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 154-168 |
| test:a partial patch of a custom choice row cannot drop the choices it relies on@L170 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 170-178 |
| test:POST coverage forwards refresh, ids and org context and returns the report as-is@L180 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 180-193 |
| test:ai-assist validates the mode, previews only, and re-validates every proposal@L195 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 195-237 |
| test:rewrite binds a proposal to the question being rewritten so the panel can save it@L239 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js | 239-259 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (27 edge(s))
- `json` (7 edge(s))
- `deepEqual` (7 edge(s))
- `String` (6 edge(s))
- `asyncHandler` (6 edge(s))
- `push` (5 edge(s))
- `has` (5 edge(s))
- `listGlobalQuestions` (4 edge(s))
- `filter` (4 edge(s))
- `map` (4 edge(s))
- `throws` (4 edge(s))
- `slice` (3 edge(s))
- `get` (3 edge(s))
- `post` (3 edge(s))
- `upsertGlobalQuestion` (3 edge(s))

### Incoming

- `equal` (27 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.js` (20 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/global-questions.test.js` (13 edge(s))
- `deepEqual` (7 edge(s))
- `throws` (4 edge(s))
- `some` (2 edge(s))
- `filter` (2 edge(s))
- `match` (2 edge(s))
- `keys` (2 edge(s))
- `rejects` (2 edge(s))
- `find` (1 edge(s))
- `sort` (1 edge(s))
- `push` (1 edge(s))
- `map` (1 edge(s))
- `toUpperCase` (1 edge(s))
