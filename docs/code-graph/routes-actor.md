# routes-actor

## Overview

Community of 19 nodes

- **Size**: 19 nodes
- **Cohesion**: 0.3826
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| stubSubstrate | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 19-98 |
| handlerFor | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 100-104 |
| fakeReq | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 108-122 |
| invoke | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 124-128 |
| invokeRes | Function | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 132-140 |
| test:GET /substrate/status answers instead of throwing when the control plane is up@L142 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 142-150 |
| test:GET /substrate/status skips the actor list when the control plane is unreachable@L152 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 152-159 |
| test:GET /substrate/status resolves the credential per request and threads it to both RPCs@L161 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 161-171 |
| test:GET /substrate/status reports configured:false when no credential resolves@L173 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 173-180 |
| test:POST /substrate/run resolves substrateApiToken over S2S and hands it to the runner@L182 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 182-214 |
| test:substrate routes refuse a body organization that contradicts the pinned context@L221 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 221-237 |
| test:substrate routes serve the organization the context pins@L239 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 239-249 |
| test:substrate routes still honor a body organization when nothing is pinned@L254 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 254-261 |
| test:every actor verb takes its atespace from the pinned context, never the query@L273 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 273-293 |
| test:an actor verb serves the resolved namespace and reports the resulting state@L295 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 295-311 |
| test:an actor verb refuses a name the control plane cannot hold@L313 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 313-325 |
| test:an actor verb reports an absent actor as 404 rather than acting on it@L327 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 327-337 |
| test:an actor verb answers 409 when no credential resolves rather than trying anonymously@L339 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 339-349 |
| test:delete reports the control plane\'s deletion result, resume unwraps the actor@L351 | Test | /Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js | 351-368 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (46 edge(s))
- `after` (16 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js::test:the project filter narrows the list by the name token and echoes what it matched@L373` (3 edge(s))
- `require` (3 edge(s))
- `ok` (2 edge(s))
- `handler` (2 edge(s))
- `deepEqual` (2 edge(s))
- `String` (2 edge(s))
- `stringify` (2 edge(s))
- `rejects` (2 edge(s))
- `find` (1 edge(s))
- `toUpperCase` (1 edge(s))
- `runCapture` (1 edge(s))
- `push` (1 edge(s))
- `match` (1 edge(s))

### Incoming

- `equal` (46 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js` (19 edge(s))
- `after` (16 edge(s))
- `/Users/niravshah/git/symphony/services/orchestrator/src/routes/agent.substrate.test.js::test:the project filter narrows the list by the name token and echoes what it matched@L373` (3 edge(s))
- `deepEqual` (2 edge(s))
- `String` (2 edge(s))
- `stringify` (2 edge(s))
- `rejects` (2 edge(s))
- `ok` (1 edge(s))
- `push` (1 edge(s))
- `match` (1 edge(s))
- `includes` (1 edge(s))
- `repeat` (1 edge(s))
