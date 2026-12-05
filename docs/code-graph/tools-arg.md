# tools-arg

## Overview

Community of 2 nodes

- **Size**: 2 nodes
- **Cohesion**: 0.2857
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| buildArgPairs | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/tools/docker.js | 173-179 |
| test:buildArgPairs refuses secret-looking build args@L50 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/tools/docker.test.js | 50-54 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `throws` (2 edge(s))
- `flatMap` (1 edge(s))
- `entries` (1 edge(s))
- `test` (1 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/exec.js::SECRET_KEY_RE.test` (1 edge(s))
- `String` (1 edge(s))
- `deepEqual` (1 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/docker.js` (3 edge(s))
- `throws` (2 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/tools/docker.test.js` (1 edge(s))
- `deepEqual` (1 edge(s))
