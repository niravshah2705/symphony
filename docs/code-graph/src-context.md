# src-context

## Overview

Community of 282 nodes

- **Size**: 282 nodes
- **Cohesion**: 0.3431
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| callerUid | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.js | 29-34 |
| authorizeChatTarget | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.js | 40-102 |
| requireChatAgentScope | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.js | 105-107 |
| fakeRes | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.test.js | 19-26 |
| decide | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.test.js | 28-33 |
| gate | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.test.js | 35-37 |
| GRAPH | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.test.js | 39-49 |
| inOrg | Function | /Users/niravshah/git/symphony/services/gateway/src/agent-chat-scope.test.js | 51-51 |
| authError | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 25-30 |
| authorizationError | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 32-37 |
| boundedClaim | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 39-44 |
| bearerToken | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 46-51 |
| denyAccess | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 53-61 |
| verifyFirebaseIdToken | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 83-111 |
| createAuthenticationMiddleware | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 128-157 |
| requirePermission | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 166-176 |
| requireAuthenticated | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 184-191 |
| publicAuthConfig | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.js | 194-225 |
| firebaseConfig | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 9-24 |
| verifierReturning | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 27-32 |
| req | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 35-37 |
| responseRecorder | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 38-47 |
| tick | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 48-48 |
| test:publicAuthConfig exposes only the public Firebase web config (no authz secrets)@L73 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 73-89 |
| test:publicAuthConfig surfaces the public One Tap client id when configured@L91 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 91-94 |
| test:publicAuthConfig surfaces provider availability flags + Microsoft tenant (no secret)@L96 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 96-103 |
| test:publicAuthConfig defaults google on / microsoft off when flags are absent@L105 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 105-110 |
| test:publicAuthConfig collapses to disabled when auth is off@L112 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 112-114 |
| test:disabled mode → open with full admin permissions@L118 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 118-126 |
| test:firebase: verified user → authenticated with resolved role + permissions@L128 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 128-138 |
| test:firebase: bootstrap admin email → admin role@L140 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 140-146 |
| test:firebase: `role` custom claim is honored (operator)@L148 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 148-155 |
| test:firebase: missing / invalid / unverified / out-of-domain token → PUBLIC (not denied)@L157 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 157-177 |
| test:verifyFirebaseIdToken returns a frozen identity carrying the resolved role@L179 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 179-184 |
| authed | Function | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 188-188 |
| test:requirePermission: public may READ workspace (read-only Agent home)@L191 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 191-196 |
| test:requirePermission: public WRITING workspace → 401 (prompt sign-in)@L198 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 198-206 |
| test:requirePermission: public reaching planning/settings → 401@L208 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 208-214 |
| test:requirePermission: viewer reads planning but is 403 on writes@L216 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 216-227 |
| test:requirePermission: forced write level (codex/claude/roles) blocks a read-only settings user@L229 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 229-235 |
| test:requirePermission: OPTIONS preflight is never gated@L237 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 237-241 |
| test:requireAuthenticated: any signed-in user passes regardless of role@L245 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 245-251 |
| test:requireAuthenticated: anonymous/public → 401@L253 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 253-260 |
| test:requireAuthenticated: OPTIONS preflight is never gated@L262 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 262-266 |
| resolveCallerOrg | Function | /Users/niravshah/git/symphony/services/gateway/src/billing-access.js | 43-78 |
| requireBillingCaller | Function | /Users/niravshah/git/symphony/services/gateway/src/billing-access.js | 81-89 |
| billingTrustedHeaders | Function | /Users/niravshah/git/symphony/services/gateway/src/billing-access.js | 92-100 |
| callerReq | Function | /Users/niravshah/git/symphony/services/gateway/src/billing-access.test.js | 23-31 |
| stubOrgMe | Function | /Users/niravshah/git/symphony/services/gateway/src/billing-access.test.js | 33-41 |
| test:an org admin resolves to the trusted org + role header pair@L43 | Test | /Users/niravshah/git/symphony/services/gateway/src/billing-access.test.js | 43-58 |

*... and 232 more members.*

## Execution Flows

- **resolveOrgMembership** (criticality: 0.71, depth: 3)

## Dependencies

### Outgoing

- `equal` (288 edge(s))
- `json` (94 edge(s))
- `deepEqual` (74 edge(s))
- `String` (66 edge(s))
- `status` (60 edge(s))
- `trim` (54 edge(s))
- `asyncHandler` (31 edge(s))
- `map` (29 edge(s))
- `includes` (24 edge(s))
- `get` (23 edge(s))
- `next` (22 edge(s))
- `isArray` (21 edge(s))
- `push` (21 edge(s))
- `ok` (20 edge(s))
- `toLowerCase` (17 edge(s))

### Incoming

- `equal` (288 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/index.js` (115 edge(s))
- `deepEqual` (74 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/pipeline-admission.js` (42 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/pipeline-admission.test.js` (29 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/auth.test.js` (26 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/request-context.js` (22 edge(s))
- `ok` (20 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/auth.js` (16 edge(s))
- `rejects` (16 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/request-context.test.js` (16 edge(s))
- `throws` (15 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/eula.test.js` (15 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.js` (15 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/stream-token.js` (15 edge(s))
