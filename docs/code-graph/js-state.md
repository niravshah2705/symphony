# js-state

## Overview

Community of 17 nodes

- **Size**: 17 nodes
- **Cohesion**: 0.3046
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| stateOf | Function | /Users/niravshah/git/symphony/public/js/actor-cards.mjs | 25-28 |
| bucketFor | Function | /Users/niravshah/git/symphony/public/js/actor-cards.mjs | 31-37 |
| attentionReason | Function | /Users/niravshah/git/symphony/public/js/actor-cards.mjs | 45-60 |
| card | Function | /Users/niravshah/git/symphony/public/js/actor-cards.mjs | 62-78 |
| buildActorCards | Function | /Users/niravshah/git/symphony/public/js/actor-cards.mjs | 88-124 |
| actor | Function | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 14-14 |
| test:every substrate actor state is classified into exactly one bucket@L16 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 16-24 |
| test:an unknown or missing state is an attention card, never a silent running one@L26 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 26-30 |
| test:running and paused read as running and paused@L32 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 32-43 |
| test:a crashed run is an attention card that says why@L45 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 45-49 |
| test:a control plane that is not answering is one attention card, not an empty grid@L51 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 51-58 |
| test:an unconfigured substrate and a missing credential say different things@L60 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 60-65 |
| test:an empty workspace says so without calling it a problem@L67 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 67-72 |
| test:a project filter is echoed back with the prefix it matched, and its caveat@L74 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 74-83 |
| test:a project filter that matched nothing is a quiet empty, not an outage@L85 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 85-91 |
| test:a malformed response degrades to one attention card instead of throwing@L93 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 93-99 |
| test:a read-only member gets the board without the verbs@L101 | Test | /Users/niravshah/git/symphony/public/js/actor-cards.test.mjs | 101-109 |

## Execution Flows

- **renderActors** (criticality: 0.71, depth: 5)

## Dependencies

### Outgoing

- `equal` (17 edge(s))
- `match` (7 edge(s))
- `includes` (5 edge(s))
- `deepEqual` (5 edge(s))
- `String` (2 edge(s))
- `ok` (2 edge(s))
- `toLowerCase` (1 edge(s))
- `isArray` (1 edge(s))
- `push` (1 edge(s))
- `unshift` (1 edge(s))
- `toUpperCase` (1 edge(s))
- `trim` (1 edge(s))
- `values` (1 edge(s))
- `filter` (1 edge(s))
- `entries` (1 edge(s))

### Incoming

- `equal` (17 edge(s))
- `/Users/niravshah/git/symphony/public/js/actor-cards.test.mjs` (12 edge(s))
- `match` (7 edge(s))
- `/Users/niravshah/git/symphony/public/js/actor-cards.mjs` (5 edge(s))
- `deepEqual` (5 edge(s))
- `ok` (2 edge(s))
- `includes` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/views/actors.js::paint` (1 edge(s))
- `values` (1 edge(s))
- `filter` (1 edge(s))
- `entries` (1 edge(s))
- `join` (1 edge(s))
- `map` (1 edge(s))
