# agent-gateway-sdk

## Overview

Community of 5 nodes

- **Size**: 5 nodes
- **Cohesion**: 0.1429
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| workspace | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js | 15-19 |
| test:claude-agent-sdk gateway run uses ANTHROPIC_AUTH_TOKEN + gateway base + wire model@L21 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js | 21-52 |
| test:claude-agent-sdk litellm-gateway run uses Bearer virtual key + /litellm base + BARE model@L54 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js | 54-87 |
| test:claude-agent-sdk non-gateway run keeps the OAuth env and bare model@L89 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js | 89-112 |
| test:codex-sdk gateway run targets the gateway base with the openai/ wire model@L114 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js | 114-147 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/runtimes.js::executeAgentRuntime` (4 edge(s))
- `mkdtempSync` (1 edge(s))
- `join` (1 edge(s))
- `tmpdir` (1 edge(s))
- `after` (1 edge(s))
- `rmSync` (1 edge(s))

### Incoming

- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/harness-llmgw.test.js` (5 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/runtimes.js::executeAgentRuntime` (4 edge(s))
