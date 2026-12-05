# e2e-agent

## Overview

Community of 19 nodes

- **Size**: 19 nodes
- **Cohesion**: 0.2451
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| json | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 5-11 |
| authConfig | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 36-50 |
| apiRecord | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 52-65 |
| callLabel | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 67-69 |
| isShellRequest | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 71-75 |
| isTenantPrivateRequest | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 77-89 |
| installFirebaseAssets | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 91-102 |
| settlePublishedWork | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 105-109 |
| installSignedOutHarness | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 111-172 |
| resetRequests | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 170-170 |
| openPublicAgent | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 174-183 |
| sendAgentRequest | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 185-189 |
| describe:anonymous Firebase Agent boundary@L191 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 191-247 |
| test:public Agent hydrates without tenant state requests or 401 auth churn@L192 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 192-201 |
| test:public knowledge search uses only the reviewed documentation endpoint@L203 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 203-217 |
| test:public implementation intent stays read-only and explains that sign-in is required@L219 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 219-235 |
| test:direct Agent jobs navigation is hidden and gated for a public visitor@L237 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 237-246 |
| installExpiringSessionHarness | Function | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 279-340 |
| test:parallel application-auth failures expire an authenticated session once and stop private loading@L342 | Test | /Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js | 342-367 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `expect` (27 edge(s))
- `locator` (12 edge(s))
- `startsWith` (8 edge(s))
- `evaluate` (6 edge(s))
- `toEqual` (6 edge(s))
- `filter` (6 edge(s))
- `toBeVisible` (5 edge(s))
- `map` (5 edge(s))
- `toBe` (5 edge(s))
- `setItem` (4 edge(s))
- `route` (4 edge(s))
- `fulfill` (3 edge(s))
- `goto` (3 edge(s))
- `toBeTruthy` (3 edge(s))
- `ok` (3 edge(s))

### Incoming

- `expect` (22 edge(s))
- `/Users/niravshah/git/symphony/e2e/anonymous-agent.spec.js` (15 edge(s))
- `locator` (10 edge(s))
- `toEqual` (6 edge(s))
- `filter` (6 edge(s))
- `map` (5 edge(s))
- `toBe` (5 edge(s))
- `evaluate` (5 edge(s))
- `toBeVisible` (4 edge(s))
- `goto` (2 edge(s))
- `toBeTruthy` (2 edge(s))
- `ok` (2 edge(s))
- `toHaveCount` (2 edge(s))
- `poll` (2 edge(s))
- `toHaveText` (1 edge(s))
