# js-route

## Overview

Community of 33 nodes

- **Size**: 33 nodes
- **Cohesion**: 0.1617
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| json | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 7-13 |
| defaultPreparedBusiness | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 15-48 |
| mockAgentWorkspace | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 50-296 |
| test@L126 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 126-126 |
| openAgent | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 298-303 |
| routeRequest | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 305-309 |
| openRail | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 313-316 |
| test:greetings and unsafe scam requests stay on non-mutating routes@L318 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 318-338 |
| test:business requests evaluate first, then prepare on demand, rendering the staged decision rail and metric tones@L348 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 348-389 |
| test:knowledge requests report typed memory, documents, and workspace matches@L391 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 391-412 |
| test:build requests run a guided project -> planner flow with human-in-the-loop steps@L414 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 414-437 |
| test:conversation history: sending lazily creates a thread that survives reload, plus new chat and delete@L439 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 439-471 |
| test:a send that outlives a navigate still lands in the thread rail once persistence completes@L473 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 473-508 |
| test:a persistence failure surfaces a visible error and a working retry@L510 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 510-538 |
| test:clicking "+ New chat" while already on the unsent new thread resets compose state@L540 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 540-562 |
| test:rapid re-entry into "+ New chat" never leaves the composer stuck disabled@L564 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 564-594 |
| test:remember phrasing surfaces a confirm-before-save memory draft@L596 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 596-612 |
| test:troubleshooting requests combine diagnostic checks with retained log signals@L614 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 614-653 |
| test:implementation drafts require project selection and explicit approval before task creation@L655 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 655-702 |
| installFakeSpeechRecognition | Function | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 706-729 |
| test:mic dictation button has a distinct accessible name from Send@L731 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 731-738 |
| test:dictation button degrades gracefully when the browser has no SpeechRecognition@L740 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 740-755 |
| test:a successful dictation appends the transcript to the composer@L757 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 757-770 |
| test:a denied microphone permission surfaces a toast and leaves the composer usable@L772 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 772-784 |
| test:attaching a file before any conversation exists shows a helpful toast and never calls the service@L786 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 786-797 |
| test:attaching a file after sending a message uploads it and shows a ready chip@L799 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 799-813 |
| test:removing an attachment deletes it server-side and the chip disappears@L815 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 815-829 |
| test:dropping a file directly onto the composer uploads it@L831 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 831-848 |
| test:a rejected file oversize check surfaces a toast and never calls the service@L850 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 850-862 |
| test:the "Ask about files" affordance stays hidden until an attachment is ready, then answers with citations@L864 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 864-885 |
| test:the Repository rail follows the conversation pipeline run and links its pull request@L891 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 891-962 |
| test:the Repository rail states that a thread with no pipeline run has no branch yet@L966 | Test | /Users/niravshah/git/symphony/e2e/agent-workspace.spec.js | 966-975 |
| route | Function | /Users/niravshah/git/symphony/public/js/omnibox-router.mjs | 56-59 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `expect` (158 edge(s))
- `locator` (106 edge(s))
- `getByRole` (35 edge(s))
- `toContainText` (33 edge(s))
- `toBeVisible` (31 edge(s))
- `request` (25 edge(s))
- `click` (24 edge(s))
- `toHaveCount` (23 edge(s))
- `toHaveURL` (13 edge(s))
- `postDataJSON` (11 edge(s))
- `toHaveLength` (11 edge(s))
- `split` (10 edge(s))
- `push` (9 edge(s))
- `toHaveAttribute` (9 edge(s))
- `method` (8 edge(s))

### Incoming

- `expect` (154 edge(s))
- `locator` (102 edge(s))
- `getByRole` (33 edge(s))
- `toContainText` (33 edge(s))
- `/Users/niravshah/git/symphony/e2e/agent-workspace.spec.js` (31 edge(s))
- `toBeVisible` (30 edge(s))
- `toHaveCount` (23 edge(s))
- `click` (22 edge(s))
- `toHaveURL` (13 edge(s))
- `toHaveLength` (11 edge(s))
- `/Users/niravshah/git/symphony/public/js/omnibox-router.mjs::classifyOmniboxIntent` (9 edge(s))
- `toBeEnabled` (7 edge(s))
- `toHaveAttribute` (7 edge(s))
- `split` (6 edge(s))
- `request` (6 edge(s))
