# billing-config

## Overview

Community of 33 nodes

- **Size**: 33 nodes
- **Cohesion**: 0.2534
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| configMapKeyValues | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 80-96 |
| validateForBoot | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 106-145 |
| isLocalDev | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 147-151 |
| describe | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 154-166 |
| has | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 155-155 |
| assertTemporalReachable | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 176-192 |
| fail | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js | 183-186 |
| RESERVED | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 9-9 |
| loadWith | Function | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 18-28 |
| test:disabled config validates to mode=off with nothing set at all@L38 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 38-44 |
| test:enabled-but-empty config is refused and names every missing field at once@L46 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 46-55 |
| test:a complete local config validates to mode=enforced@L57 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 57-60 |
| test:the stack config-map key is refused on either plane@L62 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 62-69 |
| test:one key shared by both planes is refused: a split with one key is not a split@L71 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 71-74 |
| test:a supplier state code outside 01-37 is refused rather than defaulting to IGST everywhere@L76 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 76-83 |
| test:insecure defaults are refused outside a local deployment@L85 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 85-91 |
| test:NODE_ENV=production is not a local deployment@L93 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 93-103 |
| test:describe() reports which planes exist and never echoes a key@L105 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 105-113 |
| describe@L107 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 107-107 |
| test:a missing trailing slash is stripped so paths never double up@L115 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 115-118 |
| test:configMapKeyValues reads the compose env file without exposing anything else in it@L120 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 120-133 |
| test:a compose env file that does not exist is not an error@L135 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 135-139 |
| test:Temporal reachability fails on a closed port instead of hanging@L141 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js | 141-148 |
| boundedEnv | Function | /Users/niravshah/git/symphony/packages/shared-core/src/config.js | 145-149 |
| boolEnv | Function | /Users/niravshah/git/symphony/packages/shared-core/src/config.js | 153-159 |
| buildFirebaseAuthConfig | Function | /Users/niravshah/git/symphony/packages/shared-core/src/config.js | 191-261 |
| test:buildFirebaseAuthConfig: disabled by default (local, open)@L52 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 52-54 |
| test:buildFirebaseAuthConfig: firebase mode derives issuer/audience/authDomain@L56 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 56-62 |
| test:buildFirebaseAuthConfig: fails closed on missing project/api key and in production@L64 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 64-69 |
| test:buildFirebaseAuthConfig: One Tap client id from either env alias (public)@L268 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 268-273 |
| test:buildFirebaseAuthConfig: provider flags default google on / microsoft off@L275 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 275-280 |
| test:buildFirebaseAuthConfig: reads AUTH_MICROSOFT_ENABLED and Microsoft tenant (either alias)@L282 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 282-290 |
| test:buildFirebaseAuthConfig: rejects a non-boolean provider flag@L292 | Test | /Users/niravshah/git/symphony/services/gateway/src/auth.test.js | 292-297 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (18 edge(s))
- `buildFirebaseAuthConfig` (12 edge(s))
- `throws` (11 edge(s))
- `trim` (8 edge(s))
- `push` (7 edge(s))
- `ok` (7 edge(s))
- `includes` (7 edge(s))
- `toLowerCase` (7 edge(s))
- `join` (6 edge(s))
- `String` (5 edge(s))
- `deepEqual` (5 edge(s))
- `keys` (4 edge(s))
- `assign` (4 edge(s))
- `freeze` (4 edge(s))
- `stringify` (3 edge(s))

### Incoming

- `equal` (18 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.test.js` (15 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/billing/flexprice-config.js` (12 edge(s))
- `buildFirebaseAuthConfig` (12 edge(s))
- `throws` (11 edge(s))
- `ok` (7 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/auth.test.js` (7 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/config.js` (6 edge(s))
- `deepEqual` (5 edge(s))
- `includes` (5 edge(s))
- `join` (4 edge(s))
- `keys` (2 edge(s))
- `assign` (2 edge(s))
- `rejects` (2 edge(s))
- `resolve` (1 edge(s))
