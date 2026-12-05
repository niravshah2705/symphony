# routes-test:get

## Overview

Community of 21 nodes

- **Size**: 21 nodes
- **Cohesion**: 0.2922
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| buildApp | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 27-40 |
| start | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 42-47 |
| call | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 49-56 |
| graph | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 58-65 |
| test:GET / lazily seeds the tenant from platform defaults@L67 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 67-81 |
| test:POST + PUT enforce the optimistic revision with a 409 carrying the server copy@L83 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 83-110 |
| test:persona gating is enforced server-side, not just in the palette@L112 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 112-139 |
| test:unknown ids 404 and v1 import refuses to clobber existing graphs@L141 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 141-154 |
| test:agent profile CRUD validates kagent specs and guards referenced deletes@L189 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 189-216 |
| test:kagent capabilities report disabled and publish refuses with 503 until configured@L257 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 257-282 |
| test:publishing a node renders the node binding rather than a copy of the profile@L284 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 284-333 |
| test:a substrate node publishes the profile behind it, and the persona gate still applies@L335 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 335-362 |
| test:GET /catalog serves the global component catalog with AgentCard tags@L364 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 364-380 |
| test:an agent node keeps a global runtime harness and a preset model id@L382 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 382-413 |
| test:a live kagent adapter receives publishes and surfaces capabilities@L415 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 415-434 |
| pickable | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 481-491 |
| test:GET /:id/chat-agents answers for the caller persona, not the request@L493 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 493-537 |
| test:GET /chat-agents aggregates the tenant, offering what is reachable and explaining the rest@L539 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 539-572 |
| fakeKagentClient | Function | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 578-588 |
| test:materialize reports an unconfigured cluster instead of guessing@L685 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 685-696 |
| test:an anonymous caller gets the frozen demo surface and nothing else@L727 | Test | /Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js | 727-751 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (85 edge(s))
- `deepEqual` (17 edge(s))
- `close` (15 edge(s))
- `ok` (13 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:the default project cannot modify the workflow through any route@L628` (12 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:a project locked to the shared lane still gets its chat agents@L757` (12 edge(s))
- `map` (12 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:the merged read shows the platform lane, and a new project forks it@L590` (9 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:v1 import passes the same persona gate as a graph write@L156` (8 edge(s))
- `find` (7 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:platform defaults are readable by members but only writable by global admins@L436` (6 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:reset re-copies the platform defaults over tenant edits@L457` (6 edge(s))
- `use` (5 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:platform lanes are authored by a global admin only@L698` (5 edge(s))
- `every` (5 edge(s))

### Incoming

- `equal` (85 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js` (21 edge(s))
- `deepEqual` (17 edge(s))
- `close` (15 edge(s))
- `ok` (13 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:the default project cannot modify the workflow through any route@L628` (12 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:a project locked to the shared lane still gets its chat agents@L757` (12 edge(s))
- `map` (12 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:the merged read shows the platform lane, and a new project forks it@L590` (9 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:v1 import passes the same persona gate as a graph write@L156` (8 edge(s))
- `find` (7 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:platform defaults are readable by members but only writable by global admins@L436` (6 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:reset re-copies the platform defaults over tenant edits@L457` (6 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::test:platform lanes are authored by a global admin only@L698` (5 edge(s))
- `every` (5 edge(s))
