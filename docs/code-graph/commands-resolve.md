# commands-resolve

## Overview

Community of 106 nodes

- **Size**: 106 nodes
- **Cohesion**: 0.3535
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| topUsage | Function | /Users/niravshah/git/symphony/packages/cli/bin/adlc.js | 23-45 |
| main | Function | /Users/niravshah/git/symphony/packages/cli/bin/adlc.js | 47-72 |
| parseArgs | Function | /Users/niravshah/git/symphony/packages/cli/src/args.js | 13-46 |
| test:parses positionals@L8 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 8-12 |
| test:parses --flag value@L14 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 14-17 |
| test:parses --flag=value@L19 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 19-22 |
| test:treats a bare --flag at end of argv as boolean true@L24 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 24-27 |
| test:treats --flag followed by another --flag as boolean true@L29 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 29-33 |
| test:mixes positionals and flags in any order@L35 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 35-39 |
| test:everything after a lone -- is positional@L41 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 41-45 |
| test:empty argv yields empty result@L47 | Test | /Users/niravshah/git/symphony/packages/cli/src/args.test.js | 47-50 |
| resolveBaseUrl | Function | /Users/niravshah/git/symphony/packages/cli/src/client.js | 20-26 |
| resolveToken | Function | /Users/niravshah/git/symphony/packages/cli/src/client.js | 34-37 |
| createClient | Function | /Users/niravshah/git/symphony/packages/cli/src/client.js | 42-110 |
| headers | Function | /Users/niravshah/git/symphony/packages/cli/src/client.js | 51-55 |
| request | Function | /Users/niravshah/git/symphony/packages/cli/src/client.js | 61-107 |
| withEnv | Function | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 22-32 |
| test:resolveBaseUrl prefers the --api flag and strips trailing slashes@L34 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 34-36 |
| test:resolveBaseUrl falls back to $ADLC_API_URL@L38 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 38-42 |
| test:resolveToken reads ADLC_TOKEN from the environment only@L44 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 44-51 |
| test:request sends a bearer Authorization header when a token is set@L53 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 53-64 |
| test:request omits Authorization when no token is configured@L66 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 66-75 |
| test:request serializes a JSON body and sets Content-Type@L77 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 77-87 |
| test:request accepts caller context headers without replacing auth or version headers@L89 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 89-108 |
| test:non-2xx throws with the server error message and status@L110 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 110-122 |
| test:a network failure surfaces a reachability hint@L124 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 124-130 |
| test:every request carries the adlc version (User-Agent + X-Adlc-Version)@L132 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 132-142 |
| test:a 401 attaches a re-login hint@L144 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 144-155 |
| test:resolveToken prefers $ADLC_TOKEN, else the stored credential@L157 | Test | /Users/niravshah/git/symphony/packages/cli/src/client.test.js | 157-176 |
| jwtExpiry | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 34-43 |
| normalizeBundle | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 45-66 |
| readBundle | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 68-82 |
| operatorUrl | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 84-96 |
| requestOperator | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 108-148 |
| pendingDeploymentApproval | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 150-193 |
| run | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.js | 195-251 |
| test:operator URL permits loopback HTTP but rejects remote plaintext and embedded credentials@L8 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 8-21 |
| test:normalizeBundle accepts Codex CLI auth.json shape without retaining unrelated fields@L23 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 23-43 |
| test:operator request separates Cloud Run IAM and forwarded user identity@L45 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 45-66 |
| test:operator request supports a run-bound deployment approval path@L68 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 68-86 |
| test:deployment approval lineage is derived from the authenticated, scoped pipeline status@L88 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 88-135 |
| test:deployment approval refuses a mismatched pending scope@L137 | Test | /Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js | 137-166 |
| promptSecret | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 32-47 |
| write | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 35-37 |
| resolveInputToken | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 50-65 |
| login | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 67-102 |
| status | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 104-131 |
| logout | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 133-136 |
| run | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/auth.js | 138-144 |
| printBusiness | Function | /Users/niravshah/git/symphony/packages/cli/src/commands/business.js | 24-27 |

*... and 56 more members.*

## Execution Flows

- **run** (criticality: 0.71, depth: 4)
- **main** (criticality: 0.69, depth: 4)

## Dependencies

### Outgoing

- `equal` (61 edge(s))
- `String` (26 edge(s))
- `request` (24 edge(s))
- `trim` (21 edge(s))
- `deepEqual` (14 edge(s))
- `join` (11 edge(s))
- `test` (11 edge(s))
- `parse` (9 edge(s))
- `Number` (8 edge(s))
- `slice` (7 edge(s))
- `log` (7 edge(s))
- `stringify` (6 edge(s))
- `map` (5 edge(s))
- `push` (5 edge(s))
- `rejects` (5 edge(s))

### Incoming

- `equal` (61 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/output.js` (16 edge(s))
- `deepEqual` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/credentials.js` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/client.test.js` (13 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/commands/admin.js` (13 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/stream.js` (9 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/args.test.js` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/client.js` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/commands/auth.js` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/stream.test.js` (8 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/commands/admin.test.js` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/commands/role.js` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/commands/run.js` (6 edge(s))
- `/Users/niravshah/git/symphony/packages/cli/src/credentials.test.js` (6 edge(s))
