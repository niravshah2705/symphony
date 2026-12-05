# agent-verify

## Overview

Community of 27 nodes

- **Size**: 27 nodes
- **Cohesion**: 0.4659
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| verifyActorJwt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 246-317 |
| decodeSeg | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js | 251-251 |
| b64u | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 426-426 |
| rsaKeypair | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 428-432 |
| dropNulls | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 437-439 |
| actorToken | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 441-453 |
| forgedToken | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 456-456 |
| jwksOf | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 464-464 |
| test:verifyActorJwt accepts a well-signed token and returns its claims@L466 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 466-473 |
| test:an empty JWKS rejects a forged token instead of accepting it@L476 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 476-483 |
| test:a non-array keys payload rejects too (a JWKS endpoint answering with junk)@L485 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 485-491 |
| test:no getJwks seam is a rejection, not an unchecked pass@L493 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 493-500 |
| test:a getJwks failure surfaces as an error, not as a caller 401@L502 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 502-511 |
| test:a signature from a different key fails closed@L513 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 513-523 |
| test:an unknown kid is rejected rather than verified against any available key@L525 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 525-534 |
| test:alg:none is rejected even with a fully valid claim set@L536 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 536-543 |
| test:a missing alg header does not default to RS256@L545 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 545-554 |
| test:an HMAC token keyed with the published public JWK does not verify@L556 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 556-569 |
| test:a token with no exp is rejected: the control plane only mints short-lived ones@L571 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 571-579 |
| test:an expired token is rejected@L581 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 581-589 |
| test:an iat in the future is rejected@L591 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 591-599 |
| test:a token with no sub is rejected, so the audit identity is never empty@L601 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 601-609 |
| test:another trust domain is rejected@L611 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 611-619 |
| test:audience is matched exactly, including when aud is an array@L621 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 621-633 |
| test:a missing aud is a mismatch when the caller requires one@L635 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 635-643 |
| test:issuer is checked exactly when the caller pins one@L645 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 645-653 |
| test:malformed tokens are rejected before any key lookup@L655 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js | 655-661 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (34 edge(s))
- `stringify` (7 edge(s))
- `floor` (5 edge(s))
- `now` (5 edge(s))
- `from` (4 edge(s))
- `replace` (3 edge(s))
- `split` (3 edge(s))
- `update` (3 edge(s))
- `assign` (3 edge(s))
- `match` (3 edge(s))
- `parse` (2 edge(s))
- `toString` (2 edge(s))
- `isArray` (2 edge(s))
- `filter` (2 edge(s))
- `includes` (1 edge(s))

### Incoming

- `equal` (34 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.test.js` (25 edge(s))
- `stringify` (4 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/substrate-runner.js` (3 edge(s))
- `match` (3 edge(s))
- `floor` (3 edge(s))
- `now` (3 edge(s))
- `rejects` (1 edge(s))
- `split` (1 edge(s))
- `ok` (1 edge(s))
- `parse` (1 edge(s))
- `from` (1 edge(s))
- `digest` (1 edge(s))
- `update` (1 edge(s))
- `createHmac` (1 edge(s))
