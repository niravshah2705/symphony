# js-llm

## Overview

Community of 28 nodes

- **Size**: 28 nodes
- **Cohesion**: 0.1740
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| llmGatewayFlag | Function | /Users/niravshah/git/symphony/public/js/api.js | 54-59 |
| refreshAccessToken | Function | /Users/niravshah/git/symphony/public/js/api.js | 74-77 |
| readJson | Function | /Users/niravshah/git/symphony/public/js/api.js | 79-85 |
| errorCode | Function | /Users/niravshah/git/symphony/public/js/api.js | 89-92 |
| getApiBase | Function | /Users/niravshah/git/symphony/public/js/api.js | 100-103 |
| notifyAuthenticationRequired | Function | /Users/niravshah/git/symphony/public/js/api.js | 144-148 |
| request | Function | /Users/niravshah/git/symphony/public/js/api.js | 150-232 |
| shouldRetryAuth | Function | /Users/niravshah/git/symphony/public/js/auth-retry.mjs | 17-19 |
| shouldNotifyAuthenticationRequired | Function | /Users/niravshah/git/symphony/public/js/auth-retry.mjs | 31-33 |
| test:shouldRetryAuth: 401 with authentication_required is retryable@L14 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 14-16 |
| test:shouldRetryAuth: 401 on /auth/me is retryable even without a code@L18 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 18-20 |
| test:shouldRetryAuth: connected-tool 401 (other code) is NOT retryable@L22 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 22-24 |
| test:shouldRetryAuth: 403 access_denied is NOT retryable@L26 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 26-28 |
| test:shouldRetryAuth: 500 is NOT retryable@L30 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 30-32 |
| test:shouldRetryAuth: 2xx is NOT retryable@L34 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 34-36 |
| test:shouldRetryAuth: tolerates a missing argument@L38 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 38-40 |
| test:shouldNotifyAuthenticationRequired: app-auth 401 with a token provider notifies@L46 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 46-53 |
| test:shouldNotifyAuthenticationRequired: app-auth 401 without a token provider does not notify@L55 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 55-62 |
| test:shouldNotifyAuthenticationRequired: anonymous provider-less identity 401 does not notify@L64 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 64-71 |
| test:shouldNotifyAuthenticationRequired: signed-in identity 401 notifies@L73 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 73-80 |
| test:shouldNotifyAuthenticationRequired: unrelated provider 401 never notifies@L82 | Test | /Users/niravshah/git/symphony/public/js/auth-retry.test.mjs | 82-89 |
| loadConfiguration | Function | /Users/niravshah/git/symphony/public/js/auth.js | 66-97 |
| readLlmGatewayFlag | Function | /Users/niravshah/git/symphony/public/js/llm-gateway.mjs | 22-34 |
| storage | Function | /Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs | 6-12 |
| test:an organization-scoped toggle wins over the global one@L14 | Test | /Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs | 14-22 |
| test:pinning one tenant does not route its siblings@L24 | Test | /Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs | 24-31 |
| test:anything that is not a known mode is dropped, never forwarded@L33 | Test | /Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs | 33-41 |
| test:unavailable storage answers "no flag" rather than throwing into the request path@L43 | Test | /Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs | 43-47 |

## Execution Flows

- **initializeAuthentication** (criticality: 0.76, depth: 4)

## Dependencies

### Outgoing

- `equal` (20 edge(s))
- `set` (7 edge(s))
- `String` (3 edge(s))
- `delete` (3 edge(s))
- `fetch` (3 edge(s))
- `Boolean` (3 edge(s))
- `json` (2 edge(s))
- `accessTokenProvider` (2 edge(s))
- `has` (2 edge(s))
- `getItem` (2 edge(s))
- `toLowerCase` (2 edge(s))
- `trim` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/llm-gateway.mjs::LLM_GATEWAY_MODES.includes` (2 edge(s))
- `replace` (1 edge(s))
- `dispatchEvent` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/public/js/api.js` (207 edge(s))
- `equal` (20 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth-retry.test.mjs` (12 edge(s))
- `/Users/niravshah/git/symphony/public/js/llm-gateway.test.mjs` (5 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth-retry.mjs` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth.js` (1 edge(s))
- `/Users/niravshah/git/symphony/public/js/auth.js::initializeAuthentication` (1 edge(s))
- `/Users/niravshah/git/symphony/public/js/llm-gateway.mjs` (1 edge(s))
- `ok` (1 edge(s))
- `toLowerCase` (1 edge(s))
- `trim` (1 edge(s))
- `/Users/niravshah/git/symphony/public/js/llm-gateway.mjs::LLM_GATEWAY_MODES.includes` (1 edge(s))
- `stringify` (1 edge(s))
