# agent-stream

## Overview

Community of 57 nodes

- **Size**: 57 nodes
- **Cohesion**: 0.3896
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| statusOf | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js | 37-40 |
| codeOf | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js | 42-45 |
| isRetryableStreamError | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js | 52-62 |
| runWithRetry | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js | 70-83 |
| test:an OpenAI in-stream error (APIError with no status) is retryable@L10 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 10-16 |
| test:transient HTTP statuses (429, 500, 503, 529) are retryable@L18 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 18-22 |
| test:deterministic client errors (400, 401, 404) are NOT retryable@L24 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 24-31 |
| test:dropped-connection error codes are retryable@L33 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 33-36 |
| test:an ordinary error with no signal is not retryable@L38 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 38-41 |
| apiStreamError | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 45-49 |
| test:runWithRetry returns the first success without retrying@L51 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 51-56 |
| test:runWithRetry retries once then succeeds (retries=1)@L58 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 58-69 |
| test:runWithRetry gives up after exhausting retries and rethrows@L71 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 71-78 |
| test:runWithRetry does not retry a non-retryable error@L80 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 80-90 |
| test:runWithRetry with 0 retries never retries@L92 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 92-96 |
| makeStream | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js | 128-134 |
| streamRetryLogger | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 31-40 |
| withClaudeIdentity | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 314-330 |
| ClaudeChatModel | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 341-365 |
| _generate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 346-353 |
| _streamResponseChunks | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 354-361 |
| _streamChatModelEvents | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 362-364 |
| ContextManagedChatOpenAI | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 453-543 |
| _buildSummarizer | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 477-490 |
| _summarizer | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 491-494 |
| _summarize | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 495-500 |
| _prepareMessages | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 501-510 |
| _generate | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 511-518 |
| _streamResponseChunks | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 519-526 |
| _streamChatModelEvents | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 527-529 |
| withConfig | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 530-542 |
| RetryingChatOllama | Class | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 555-570 |
| _streamResponseChunks | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/llm.js | 563-569 |
| messageType | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 44-50 |
| contentToText | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 53-58 |
| toolCallsOf | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 61-64 |
| messageCharLength | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 67-73 |
| estimateTextTokens | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 76-79 |
| estimateMessageTokens | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 82-85 |
| totalTokens | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 88-90 |
| serializeMessageForSummary | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 93-110 |
| splitForBudget | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 119-139 |
| cost | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 120-120 |
| trimMessagesForBudget | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 147-152 |
| mapSummarize | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 159-182 |
| flush | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 163-168 |
| summarizeMiddle | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 189-199 |
| prepareMessages | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js | 207-225 |
| est | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.test.js | 16-16 |
| buildConvo | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.test.js | 20-30 |

*... and 7 more members.*

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `equal` (14 edge(s))
- `strictEqual` (9 edge(s))
- `push` (7 edge(s))
- `ok` (6 edge(s))
- `Number` (5 edge(s))
- `isArray` (5 edge(s))
- `join` (5 edge(s))
- `deepStrictEqual` (5 edge(s))
- `startsWith` (4 edge(s))
- `slice` (4 edge(s))
- `repeat` (4 edge(s))
- `isFinite` (3 edge(s))
- `max` (3 edge(s))
- `rejects` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js::streamWithRetry` (3 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.js` (23 edge(s))
- `equal` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.test.js` (13 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/lmstudio-context.test.js` (9 edge(s))
- `strictEqual` (9 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm-retry.js` (7 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/llm.js` (7 edge(s))
- `ok` (6 edge(s))
- `deepStrictEqual` (5 edge(s))
- `rejects` (3 edge(s))
- `includes` (3 edge(s))
- `startsWith` (2 edge(s))
- `push` (1 edge(s))
- `deepEqual` (1 edge(s))
- `some` (1 edge(s))
