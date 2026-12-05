# src-docs

## Overview

Community of 20 nodes

- **Size**: 20 nodes
- **Cohesion**: 0.4390
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| docsAllowed | Function | /Users/niravshah/git/symphony/services/gateway/src/swagger.js | 18-21 |
| readDocsHeader | Function | /Users/niravshah/git/symphony/services/gateway/src/swagger.js | 24-28 |
| isApiDocsEnabled | Function | /Users/niravshah/git/symphony/services/gateway/src/swagger.js | 35-37 |
| createApiDocsGate | Function | /Users/niravshah/git/symphony/services/gateway/src/swagger.js | 42-52 |
| serveSwaggerJson | Function | /Users/niravshah/git/symphony/services/gateway/src/swagger.js | 57-67 |
| describe:swagger API docs gating@L14 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 14-94 |
| describe:docsAllowed (pure decision)@L15 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 15-34 |
| it:always allows in local dev regardless of header@L16 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 16-20 |
| it:requires a non-empty header in cloud@L22 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 22-26 |
| it:denies in cloud when the header is missing, empty, or whitespace@L28 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 28-33 |
| describe:readDocsHeader@L36 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 36-52 |
| it:reads via Express req.get()@L37 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 37-40 |
| it:falls back to req.headers when get() is absent@L42 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 42-45 |
| it:returns empty string for null/undefined/blank requests@L47 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 47-51 |
| describe:isApiDocsEnabled@L54 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 54-63 |
| it:is enabled in the local/dev test environment@L58 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 58-62 |
| describe:API_DOCS_HEADER constant@L65 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 65-70 |
| it:is the expected lowercase header name@L66 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 66-69 |
| describe:Fleet endpoints are documented@L72 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 72-93 |
| it:declares a Fleet tag@L79 | Test | /Users/niravshah/git/symphony/services/gateway/src/swagger.test.js | 79-81 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (20 edge(s))
- `json` (3 edge(s))
- `status` (2 edge(s))
- `next` (1 edge(s))
- `trim` (1 edge(s))
- `get` (1 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/swagger.json::swaggerDocument` (1 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/swagger.test.js::it:documents GET ${path} with Bearer auth and the organization header@L83` (1 edge(s))
- `ok` (1 edge(s))
- `some` (1 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/swagger.js::API_DOCS_HEADER.toLowerCase` (1 edge(s))

### Incoming

- `equal` (20 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/swagger.js` (10 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/index.js` (2 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/swagger.test.js` (1 edge(s))
- `ok` (1 edge(s))
- `some` (1 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/swagger.js::API_DOCS_HEADER.toLowerCase` (1 edge(s))
