# agent-remote

## Overview

Community of 26 nodes

- **Size**: 26 nodes
- **Cohesion**: 0.2255
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| runWithRemoteTraceparent | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/langfuse.js | 172-178 |
| createSubstrateActorRouter | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.js | 37-165 |
| signJwt | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 15-23 |
| b64 | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 37-37 |
| makeKeypair | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 25-32 |
| forgedActorToken | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 36-42 |
| startApp | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 44-53 |
| test:substrate-actor: rejects missing Bearer token@L63 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 63-80 |
| test:substrate-actor: rejects invalid JWT reason from verify@L82 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 82-98 |
| test:substrate-actor: 503 when JWKS is unconfigured@L100 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 100-117 |
| test:substrate-actor: 400 when prompt is missing@L119 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 119-135 |
| test:substrate-actor: runs planning in-process and returns the result shape@L137 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 137-174 |
| atespaceResolverFor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 182-190 |
| authorizedOrgBody | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 192-194 |
| test:substrate-actor: a verified token cannot run another tenant organization@L196 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 196-218 |
| test:substrate-actor: an organization the operator never bound is refused too@L220 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 220-238 |
| test:substrate-actor: the actor serves its own organization@L240 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 240-258 |
| test:substrate-actor: an actor that cannot name its own atespace serves nothing@L260 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 260-279 |
| test:substrate-actor: an unsigned token is refused when the JWKS endpoint answers with no keys@L281 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 281-299 |
| test:substrate-actor: a JWKS that yields nothing is a 503, not a pass and not a caller 401@L301 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 301-317 |
| test:substrate-actor: binds the caller trace so actor logs and spans join the run@L319 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 319-344 |
| test:substrate-actor: an unusable traceparent is dropped, not carried into the logs@L346 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 346-365 |
| test:substrate-actor: reports usage to the caller and never meters locally@L367 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 367-401 |
| test:substrate-actor: a run without usage reports null rather than fabricating a row@L403 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 403-420 |
| test:substrate-actor: real verifyActorJwt accepts a well-signed RS256 token@L422 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 422-450 |
| test:substrate-actor: real verifyActorJwt rejects a tampered signature@L452 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js | 452-476 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (46 edge(s))
- `json` (21 edge(s))
- `stringify` (18 edge(s))
- `fetch` (17 edge(s))
- `close` (17 edge(s))
- `status` (8 edge(s))
- `require` (6 edge(s))
- `String` (5 edge(s))
- `replace` (3 edge(s))
- `toString` (3 edge(s))
- `floor` (3 edge(s))
- `now` (3 edge(s))
- `cleanTraceparent` (2 edge(s))
- `trim` (2 edge(s))
- `slice` (2 edge(s))

### Incoming

- `equal` (46 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.test.js` (25 edge(s))
- `fetch` (17 edge(s))
- `close` (17 edge(s))
- `stringify` (13 edge(s))
- `json` (12 edge(s))
- `require` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/langfuse.js` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/substrate-actor.js` (2 edge(s))
- `currentContext` (2 edge(s))
- `floor` (2 edge(s))
- `now` (2 edge(s))
- `deepEqual` (2 edge(s))
- `split` (1 edge(s))
- `repeat` (1 edge(s))
