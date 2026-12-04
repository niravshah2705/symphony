# agent-gateway

## Overview

Community of 13 nodes

- **Size**: 13 nodes
- **Cohesion**: 0.1655
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| resolveWith | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 11-26 |
| test:flagged + proxied: descriptors route via the sidecar /llmgw prefix with the sentinel@L62 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 62-88 |
| test:flag without LLM_GATEWAY_ENABLED is inert — descriptors identical to unflagged@L90 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 90-98 |
| test:flagged + non-proxied: descriptors hit the gateway directly with the workspace key@L100 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 100-106 |
| test:flagged + non-proxied without a workspace key fails with 401 (no OAuth fallback)@L108 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 108-113 |
| test:LANGSMITH_GATEWAY_URL retargets the direct gateway base (BYOC)@L115 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 115-123 |
| test:litellm: flagged + proxied routes via the sidecar /litellm prefix with the sentinel@L125 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 125-149 |
| test:litellm: langsmith gate on + litellm gate off leaves a litellm flag inert@L151 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 151-160 |
| test:litellm: gate on with no reachable upstream is inert, not an empty base URL@L162 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 162-169 |
| test:litellm: non-proxied direct run uses LITELLM_URL and the org virtual key@L171 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 171-181 |
| test:litellm: non-proxied without a minted virtual key fails 401 (never OAuth)@L183 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 183-191 |
| test:an unknown gateway selector is inert even with both gates on@L193 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 193-202 |
| test:wire id and anthropic-beta header stay untouched for non-gateway descriptors@L204 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js | 204-211 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (41 edge(s))
- `deepEqual` (8 edge(s))
- `match` (2 edge(s))
- `execFileSync` (1 edge(s))
- `resolve` (1 edge(s))
- `parse` (1 edge(s))
- `trim` (1 edge(s))
- `ok` (1 edge(s))

### Incoming

- `equal` (41 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm-gateway.test.js` (13 edge(s))
- `deepEqual` (8 edge(s))
- `match` (2 edge(s))
- `ok` (1 edge(s))
