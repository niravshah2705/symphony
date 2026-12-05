# secrets-share

## Overview

Community of 45 nodes

- **Size**: 45 nodes
- **Cohesion**: 0.4905
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| $ | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 39-39 |
| show | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 41-45 |
| fail | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 47-50 |
| boot | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 52-81 |
| initConsume | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 89-110 |
| enterConsumeMode | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 114-137 |
| route | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 141-148 |
| wireForm | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 152-165 |
| createShare | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 167-225 |
| wireExpirySelectAgain | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 227-230 |
| openShare | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 236-260 |
| reportUnreadable | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 262-264 |
| reveal | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 266-288 |
| showReadError | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 290-292 |
| renderCountdown | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 294-308 |
| tick | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 296-306 |
| wireAuth | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 312-331 |
| listShares | Function | /Users/niravshah/git/symphony/secrets/app.mjs | 333-359 |
| bytesToB64url | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 22-35 |
| b64urlToBytes | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 37-52 |
| randomBytes | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 54-58 |
| shareId | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 61-63 |
| importAesKey | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 65-67 |
| deriveAesKey | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 72-88 |
| gcm | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 90-92 |
| encryptBlock | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 95-100 |
| decryptBlock | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 102-105 |
| encryptShare | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 109-125 |
| openKey | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 128-134 |
| decryptShare | Function | /Users/niravshah/git/symphony/secrets/crypto.mjs | 136-143 |
| test:base64url roundtrip for every length mod 3, no padding@L17 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 17-24 |
| test:base64url matches Node Buffer reference encoding@L26 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 26-29 |
| test:share ids are url-safe and unguessable@L31 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 31-36 |
| test:AES-256-GCM share roundtrips under the raw key@L38 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 38-48 |
| test:wrong key material fails GCM authentication@L50 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 50-55 |
| test:passphrase mode: fragment material alone is not enough@L57 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 57-74 |
| test:PBKDF2 derivation is deterministic for identical inputs@L76 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 76-83 |
| test:plaintext over the size cap is refused before encryption@L85 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 85-90 |
| test:ciphertext stays inside the rules bound for 1 KB plaintext@L92 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 92-98 |
| test:keyCheck sentinel is what decryptShare verifies@L100 | Test | /Users/niravshah/git/symphony/secrets/crypto.test.mjs | 100-105 |
| expiryMs | Function | /Users/niravshah/git/symphony/secrets/expiry.mjs | 14-19 |
| expiresAtDate | Function | /Users/niravshah/git/symphony/secrets/expiry.mjs | 21-24 |
| test:expiry presets cover 1h / 24h / 48h / 7d@L11 | Test | /Users/niravshah/git/symphony/secrets/expiry.test.mjs | 11-17 |
| test:unknown expiry ids are refused, not silently defaulted@L24 | Test | /Users/niravshah/git/symphony/secrets/expiry.test.mjs | 24-27 |
| test:expiresAtDate adds exactly the preset to now@L29 | Test | /Users/niravshah/git/symphony/secrets/expiry.test.mjs | 29-33 |

## Execution Flows

- **createShare** (criticality: 0.70, depth: 3)
- **boot** (criticality: 0.69, depth: 5)

## Dependencies

### Outgoing

- `equal` (14 edge(s))
- `addEventListener` (6 edge(s))
- `then` (5 edge(s))
- `get` (5 edge(s))
- `catch` (4 edge(s))
- `encode` (4 edge(s))
- `collection` (4 edge(s))
- `createElement` (4 edge(s))
- `appendChild` (4 edge(s))
- `set` (3 edge(s))
- `doc` (3 edge(s))
- `repeat` (3 edge(s))
- `ok` (3 edge(s))
- `rejects` (3 edge(s))
- `throws` (3 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/secrets/app.mjs` (22 edge(s))
- `equal` (14 edge(s))
- `/Users/niravshah/git/symphony/secrets/crypto.mjs` (12 edge(s))
- `/Users/niravshah/git/symphony/secrets/crypto.test.mjs` (10 edge(s))
- `repeat` (3 edge(s))
- `ok` (3 edge(s))
- `rejects` (3 edge(s))
- `throws` (3 edge(s))
- `/Users/niravshah/git/symphony/secrets/expiry.test.mjs` (3 edge(s))
- `deepEqual` (2 edge(s))
- `/Users/niravshah/git/symphony/secrets/expiry.mjs` (2 edge(s))
- `toString` (1 edge(s))
- `from` (1 edge(s))
- `doesNotMatch` (1 edge(s))
- `catch` (1 edge(s))
