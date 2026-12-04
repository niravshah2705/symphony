# claude-mem-guard

## Overview

Community of 50 nodes

- **Size**: 50 nodes
- **Cohesion**: 0.3525
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| call | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 36-36 |
| test:a token minted for one project verifies to that project and nothing else@L38 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 38-44 |
| test:${label} is refused@L62 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 62-66 |
| test:alg:none, a tampered signature and an expired token are refused@L69 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 69-83 |
| alg | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 70-70 |
| test:a token without a project claim authorizes nothing@L87 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 87-91 |
| test:a project argument is rewritten to the caller token, never honoured as given@L93 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 93-97 |
| test:every alternative scope selector is stripped@L101 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 101-110 |
| test:an omitted project is filled in from the token@L115 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 115-119 |
| test:a call already in its own project passes through untouched@L121 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 121-126 |
| test:an unauthenticated tools/call is refused, but discovery is not@L128 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 128-139 |
| test:tools whose scope is not an argument are refused@L144 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 144-153 |
| test:a JSON-RPC batch is refused rather than half-enforced@L155 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 155-160 |
| entry | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 164-164 |
| test:session init is pinned to the caller token and its scope arguments are dropped@L166 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 166-178 |
| test:a spool envelope is accepted for every kind and refused without a session@L180 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 180-193 |
| test:the session ledger round-trips a project and forgets an old one@L195 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 195-208 |
| captureFixture | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 212-255 |
| post | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 248-253 |
| tokenFor | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 257-257 |
| test:capture requires a caller identity on both paths@L259 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 259-272 |
| test:session init reaches the worker pinned, and ingest reaches it byte-verbatim@L274 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 274-291 |
| test:an ingest is refused for a session the caller never opened@L293 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 293-311 |
| test:an unwritable ledger refuses init rather than accepting untagged memory@L315 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 315-324 |
| test:ingest is disabled, not unauthenticated, when the worker token is absent@L326 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 326-332 |
| test:the guard refuses to start without a verification key@L336 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts | 336-343 |
| b64url | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 91-91 |
| rpcError | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 92-92 |
| mintGuardToken | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 97-103 |
| verifyGuardToken | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 107-138 |
| enforceRpcMessage | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 142-190 |
| createSessionLedger | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 217-268 |
| fileFor | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 218-218 |
| remember | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 221-226 |
| lookup | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 227-234 |
| prune | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 238-266 |
| pinSessionInitBody | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 274-281 |
| spoolSessionId | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 287-304 |
| guardConfigFromEnv | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 306-321 |
| log | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 323-323 |
| bearerToken | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 325-329 |
| readBody | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 331-340 |
| forwardHeaders | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 344-350 |
| resolveIdentity | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 354-369 |
| startGuard | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 371-533 |
| deny | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 405-413 |
| denyRpc | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 414-415 |
| relay | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 420-434 |
| plain | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 444-444 |
| toWorker | Function | /Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs | 456-462 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (59 edge(s))
- `stringify` (22 edge(s))
- `now` (10 edge(s))
- `from` (9 edge(s))
- `String` (9 edge(s))
- `parse` (9 edge(s))
- `toString` (8 edge(s))
- `join` (8 edge(s))
- `end` (7 edge(s))
- `ok` (6 edge(s))
- `writeHead` (5 edge(s))
- `catch` (5 edge(s))
- `fetch` (5 edge(s))
- `split` (5 edge(s))
- `Number` (5 edge(s))

### Incoming

- `equal` (59 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/guard.test.ts` (29 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/deploy/claude-mem/guard.mjs` (25 edge(s))
- `stringify` (12 edge(s))
- `ok` (6 edge(s))
- `match` (3 edge(s))
- `String` (3 edge(s))
- `join` (3 edge(s))
- `mkdtempSync` (2 edge(s))
- `tmpdir` (2 edge(s))
- `rmSync` (2 edge(s))
- `parse` (2 edge(s))
- `verify` (1 edge(s))
- `assign` (1 edge(s))
- `toString` (1 edge(s))
