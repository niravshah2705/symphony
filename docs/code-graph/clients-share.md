# clients-share

## Overview

Community of 21 nodes

- **Size**: 21 nodes
- **Cohesion**: 0.4539
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| ShareDoc | Class | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 24-30 |
| ShareStore | Class | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 34-37 |
| b64urlToBytes | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 39-44 |
| decryptBlock | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 46-49 |
| decryptShare | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 55-71 |
| firestore | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 74-82 |
| defaultStore | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 84-94 |
| read | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 86-89 |
| burn | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 90-92 |
| consume | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts | 100-107 |
| b64url | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 10-10 |
| encryptShare | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 12-21 |
| enc | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 16-16 |
| store | Function | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 23-32 |
| test:consume decrypts a raw share and burns it@L36 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 36-41 |
| test:a wrong key material fails the keyCheck and never burns@L43 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 43-49 |
| test:tampered ciphertext is rejected by GCM auth@L51 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 51-55 |
| test:a pbkdf2 share is refused (no server passphrase) and not burned@L57 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 57-62 |
| test:a missing or already-burned share reads as a dead link@L64 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 64-67 |
| test:a malformed share id never touches the store@L69 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 69-71 |
| test:decryptShare enforces the 256-bit key length@L73 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts | 73-76 |

## Execution Flows

- **orgRoutes** (criticality: 0.72, depth: 4)

## Dependencies

### Outgoing

- `rejects` (6 edge(s))
- `getRandomValues` (5 edge(s))
- `deepEqual` (3 edge(s))
- `from` (2 edge(s))
- `doc` (2 edge(s))
- `collection` (2 edge(s))
- `importKey` (2 edge(s))
- `set` (1 edge(s))
- `delete` (1 edge(s))
- `test` (1 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts::ShareStore.read` (1 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts::ShareStore.burn` (1 edge(s))
- `decrypt` (1 edge(s))
- `decode` (1 edge(s))
- `byteLength` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/secret-share.test.ts` (11 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/clients/secretShare.ts` (10 edge(s))
- `rejects` (6 edge(s))
- `getRandomValues` (3 edge(s))
- `deepEqual` (3 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/src/routes/orgs.ts::orgRoutes` (1 edge(s))
- `equal` (1 edge(s))
- `slice` (1 edge(s))
- `endsWith` (1 edge(s))
