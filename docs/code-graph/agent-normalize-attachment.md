# agent-normalize-attachment

## Overview

Community of 21 nodes

- **Size**: 21 nodes
- **Cohesion**: 0.3619
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| ConversationError | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 27-33 |
| constructor | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 28-32 |
| bound | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 36-38 |
| normalizeAttachmentRef | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 41-53 |
| normalizeAttachmentRefs | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 55-62 |
| normalizeCitation | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 65-75 |
| normalizeCitations | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 77-84 |
| normalizeAgentRef | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 94-103 |
| normalizeMessage | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 105-140 |
| normalizeMessages | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 143-151 |
| normalizeTitle | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js | 159-163 |
| test:normalizeMessages keeps only allowlisted fields per role (no mass assignment)@L15 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 15-25 |
| test:normalizeMessages validates array shape and size@L27 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 27-31 |
| test:normalizeMessages enforces role and required content@L33 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 33-37 |
| test:normalizeMessages bounds long fields@L39 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 39-42 |
| test:normalizeTitle trims/bounds and rejects empty@L50 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 50-53 |
| test:normalizeMessages keeps a bounded attachments array on user messages, omitted when absent@L55 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 55-62 |
| test:normalizeMessages rejects malformed or oversized attachment references@L64 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 64-82 |
| test:normalizeMessages keeps a bounded citations array on assistant messages, omitted when absent@L84 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 84-93 |
| test:normalizeMessages rejects malformed citations@L95 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 95-104 |
| test:normalizeMessages keeps a bounded agent reference and drops the rest@L117 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js | 117-140 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `throws` (14 edge(s))
- `equal` (10 edge(s))
- `isArray` (7 edge(s))
- `deepEqual` (7 edge(s))
- `trim` (4 edge(s))
- `String` (4 edge(s))
- `map` (3 edge(s))
- `sort` (3 edge(s))
- `keys` (3 edge(s))
- `slice` (2 edge(s))
- `test` (2 edge(s))
- `repeat` (2 edge(s))
- `fill` (2 edge(s))
- `Number` (1 edge(s))
- `isFinite` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/conversations.js` (17 edge(s))
- `throws` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/conversations.test.js` (10 edge(s))
- `equal` (10 edge(s))
- `deepEqual` (7 edge(s))
- `sort` (3 edge(s))
- `keys` (3 edge(s))
- `repeat` (2 edge(s))
- `fill` (2 edge(s))
