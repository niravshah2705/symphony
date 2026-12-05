# src-session

## Overview

Community of 57 nodes

- **Size**: 57 nodes
- **Cohesion**: 0.3401
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| cleanId | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 15-18 |
| requestContext | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 20-26 |
| safeSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 28-32 |
| createIdentityService | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 34-170 |
| createSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 50-74 |
| getOwnedSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 76-80 |
| processSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 82-138 |
| validateOauthState | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 140-147 |
| revokeSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 149-167 |
| createApp | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.js | 172-245 |
| service | Function | /Users/niravshah/git/symphony/services/identity-verification/src/app.test.js | 12-19 |
| test:session completes to normalized public facts without raw claim hashes@L21 | Test | /Users/niravshah/git/symphony/services/identity-verification/src/app.test.js | 21-30 |
| test:same PAN or APAAR cannot be claimed by another user@L32 | Test | /Users/niravshah/git/symphony/services/identity-verification/src/app.test.js | 32-41 |
| test:same user can rerun verification for an existing PAN claim@L43 | Test | /Users/niravshah/git/symphony/services/identity-verification/src/app.test.js | 43-50 |
| test:OAuth callback state validation fails closed@L52 | Test | /Users/niravshah/git/symphony/services/identity-verification/src/app.test.js | 52-59 |
| nowIso | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 9-11 |
| normalizeChecks | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 13-18 |
| normalizePan | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 20-23 |
| normalizeApaar | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 25-28 |
| stableHash | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 30-33 |
| claimId | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 35-38 |
| redactPan | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 40-43 |
| calculateAge | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 45-54 |
| normalizeProviderResult | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 56-110 |
| publicResult | Function | /Users/niravshah/git/symphony/services/identity-verification/src/identity.js | 112-119 |
| start | Function | /Users/niravshah/git/symphony/services/identity-verification/src/index.js | 7-15 |
| createMockProvider | Function | /Users/niravshah/git/symphony/services/identity-verification/src/provider.js | 11-32 |
| createAuthorization | Function | /Users/niravshah/git/symphony/services/identity-verification/src/provider.js | 37-39 |
| fetchVerifiedFacts | Function | /Users/niravshah/git/symphony/services/identity-verification/src/provider.js | 40-42 |
| revoke | Function | /Users/niravshah/git/symphony/services/identity-verification/src/provider.js | 43-43 |
| createDigiLockerProvider | Function | /Users/niravshah/git/symphony/services/identity-verification/src/provider.js | 34-45 |
| emptyState | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 8-10 |
| createInMemoryRepository | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 12-31 |
| createFileRepository | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 33-61 |
| load | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 38-44 |
| persist | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 46-49 |
| clone | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 63-65 |
| documentId | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 67-69 |
| FirestoreIdentityRepository | Class | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 71-172 |
| constructor | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 72-83 |
| getDb | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 85-97 |
| collection | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 99-101 |
| sessionRef | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 103-103 |
| resultRef | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 104-104 |
| claimRef | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 105-105 |
| listCollection | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 107-116 |
| read | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 118-125 |
| getSession | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 127-130 |
| getResult | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 132-135 |
| transact | Function | /Users/niravshah/git/symphony/services/identity-verification/src/repository.js | 137-171 |

*... and 7 more members.*

## Execution Flows

- **start** (criticality: 0.76, depth: 5)

## Dependencies

### Outgoing

- `String` (17 edge(s))
- `json` (17 edge(s))
- `get` (14 edge(s))
- `equal` (13 edge(s))
- `trim` (10 edge(s))
- `status` (9 edge(s))
- `next` (6 edge(s))
- `now` (6 edge(s))
- `data` (6 edge(s))
- `assign` (5 edge(s))
- `toISOString` (5 edge(s))
- `parse` (5 edge(s))
- `includes` (5 edge(s))
- `digest` (4 edge(s))
- `update` (4 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/services/identity-verification/src/identity.js` (19 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/repository.js` (17 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/app.js` (13 edge(s))
- `equal` (13 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/provider.js` (10 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/app.test.js` (5 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/repository.test.js` (5 edge(s))
- `/Users/niravshah/git/symphony/services/identity-verification/src/index.js` (4 edge(s))
- `rejects` (2 edge(s))
- `some` (2 edge(s))
- `keys` (2 edge(s))
- `includes` (2 edge(s))
- `throws` (1 edge(s))
- `getResult` (1 edge(s))
- `has` (1 edge(s))
