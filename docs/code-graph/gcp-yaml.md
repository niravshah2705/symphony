# gcp-yaml

## Overview

Community of 7 nodes

- **Size**: 7 nodes
- **Cohesion**: 0.1771
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| read | Function | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 16-16 |
| test:config.yaml carries no secret values and no DB/master-key wiring@L61 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 61-72 |
| test@L69 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 69-69 |
| test:the gateway is internal-only and the upstream URL lives on the sidecar only@L123 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 123-138 |
| test:the app overlay puts config.yaml where Terraform points CONFIG_FILE_PATH@L168 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 168-182 |
| test:CI builds and rolls all three LiteLLM images as one unit@L184 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 184-215 |
| test:litellm image tags follow the fleet per-service fallback@L217 | Test | /Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js | 217-246 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `match` (14 edge(s))
- `ok` (6 edge(s))
- `equal` (4 edge(s))
- `includes` (3 edge(s))
- `doesNotMatch` (2 edge(s))
- `replace` (2 edge(s))
- `readFileSync` (1 edge(s))
- `join` (1 edge(s))
- `entries` (1 edge(s))
- `matchAll` (1 edge(s))

### Incoming

- `match` (14 edge(s))
- `/Users/niravshah/git/symphony/deploy/gcp/litellm-config.test.js` (11 edge(s))
- `ok` (6 edge(s))
- `equal` (4 edge(s))
- `includes` (3 edge(s))
- `doesNotMatch` (2 edge(s))
- `replace` (2 edge(s))
- `entries` (1 edge(s))
- `matchAll` (1 edge(s))
