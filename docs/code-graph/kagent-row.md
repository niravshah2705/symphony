# kagent-row

## Overview

Community of 17 nodes

- **Size**: 17 nodes
- **Cohesion**: 0.2545
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| row | Function | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 32-47 |
| toCsv | Function | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 49-52 |
| select | Function | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 55-88 |
| test:mode=all resolves every row, and only the current row gets :latest@L97 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 97-107 |
| test:the skill track names the pin only: no :latest, and skill_path travels@L109 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 109-114 |
| test:a baseline identical to the head selects nothing@L116 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 116-122 |
| test:every way a row can move selects that row and only that row@L124 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 124-139 |
| move | Function | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 125-129 |
| test:a change inside a pack directory selects that pack@L141 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 141-147 |
| test:a change to anything that composes every bundle selects every row@L149 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 149-174 |
| test:the skill track is inert here, and vice versa@L176 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 176-193 |
| test:what reaches no bundle byte is inert@L195 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 195-210 |
| test:an unrecognized path rebuilds everything@L212 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 212-218 |
| test:the reasons add up when a row moved and a pack input changed@L220 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 220-226 |
| test:--only narrows the selection and still catches a typo@L228 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 228-233 |
| test:a mangled manifest fails the run instead of publishing nothing quietly@L235 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 235-239 |
| test:mode=changed with no baseline manifest resolves the whole thing@L241 | Test | /Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js | 241-247 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `deepEqual` (23 edge(s))
- `equal` (13 edge(s))
- `join` (8 edge(s))
- `map` (7 edge(s))
- `split` (4 edge(s))
- `slice` (3 edge(s))
- `writeFileSync` (3 edge(s))
- `trim` (3 edge(s))
- `filter` (3 edge(s))
- `match` (3 edge(s))
- `repeat` (3 edge(s))
- `pop` (2 edge(s))
- `ok` (2 edge(s))
- `mutate` (1 edge(s))
- `padEnd` (1 edge(s))

### Incoming

- `deepEqual` (23 edge(s))
- `/Users/niravshah/git/symphony/deploy/kagent/select-published-rows.test.js` (21 edge(s))
- `equal` (13 edge(s))
- `match` (3 edge(s))
- `map` (3 edge(s))
- `repeat` (3 edge(s))
- `ok` (2 edge(s))
- `pop` (1 edge(s))
- `slice` (1 edge(s))
- `filter` (1 edge(s))
- `readdirSync` (1 edge(s))
- `join` (1 edge(s))
- `startsWith` (1 edge(s))
