# attachments-attachment

## Overview

Community of 187 nodes

- **Size**: 187 nodes
- **Cohesion**: 0.2836
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| prunePending | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 34-38 |
| buildAuthorizeUrl | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 41-51 |
| createLogin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 57-68 |
| consumeLogin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 71-79 |
| pendingCount | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 82-85 |
| normalizeTokenResponse | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 108-120 |
| postToken | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 122-147 |
| exchangeCodeForTokens | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 150-160 |
| refreshTokens | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js | 163-175 |
| prunePending | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 34-38 |
| createLogin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 44-57 |
| consumeLogin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 60-68 |
| pendingCount | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 71-74 |
| buildAuthorizeUrl | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 77-87 |
| normalizeTokenResponse | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 90-103 |
| postToken | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 105-130 |
| exchangeCodeForTokens | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 133-142 |
| refreshTokens | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js | 145-158 |
| base64url | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/pkce.js | 12-14 |
| generateVerifier | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/pkce.js | 17-19 |
| challengeFromVerifier | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/pkce.js | 22-24 |
| generateState | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/pkce.js | 27-29 |
| makeFakeStorage | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/__fixtures__/fakes.js | 11-47 |
| makeFakeFirestore | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/__fixtures__/fakes.js | 49-155 |
| chunkText | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.js | 8-24 |
| test:chunkText returns no chunks for empty/whitespace-only text@L7 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 7-11 |
| test:chunkText returns a single chunk when text fits within chunkSize@L13 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 13-17 |
| test:chunkText splits long text into overlapping windows that together cover it@L19 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 19-33 |
| test:chunkText uses default CHUNK_SIZE/CHUNK_OVERLAP when options are omitted@L35 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 35-40 |
| test:chunkText respects maxChunks and marks the result truncated@L42 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 42-47 |
| test:chunkText never infinite-loops when overlap >= chunkSize@L49 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/chunk.test.js | 49-53 |
| batchOf | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.js | 15-19 |
| embedTexts | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.js | 27-50 |
| fakeFetch | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 7-24 |
| test:embedTexts returns [] without making a request for an empty input@L26 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 26-31 |
| test:embedTexts posts one vector per input text, in order, at the configured dimension@L33 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 33-43 |
| test:embedTexts batches beyond MAX_TEXTS_PER_BATCH into multiple requests@L45 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 45-53 |
| test:embedTexts sends the sentinel token instead of the real key when EGRESS_PROXY_URL is set@L55 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 55-72 |
| test:embedTexts throws with response detail on a non-ok response@L74 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/embed.test.js | 74-77 |
| boundText | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.js | 5-11 |
| extractPdf | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.js | 13-23 |
| extractDocx | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.js | 25-29 |
| extractTxt | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.js | 31-33 |
| extractText | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.js | 40-51 |
| fixture | Function | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 9-9 |
| test:extractText(pdf) pulls the golden text out of a real PDF@L11 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 11-15 |
| test:extractText(docx) pulls the golden text out of a real DOCX@L17 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 17-21 |
| test:extractText(txt) passes UTF-8 text through verbatim@L23 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 23-27 |
| test:extractText bounds pathologically large text and marks it truncated@L29 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 29-34 |
| test:extractText rejects a non-extractable type rather than silently returning empty text@L36 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/attachments/extract.test.js | 36-39 |

*... and 137 more members.*

## Execution Flows

- **childMain** (criticality: 0.75, depth: 10)
- **getActorTemplate** (criticality: 0.71, depth: 8)
- **graphPersonaViolations** (criticality: 0.70, depth: 7)
- **setUserPersona** (criticality: 0.69, depth: 6)
- **exchangeCodeForTokens** (criticality: 0.67, depth: 2)
- **refreshTokens** (criticality: 0.67, depth: 2)
- **exchangeCodeForTokens** (criticality: 0.67, depth: 2)
- **refreshTokens** (criticality: 0.67, depth: 2)
- **ensureFreshCodexTokens** (criticality: 0.67, depth: 6)
- **ensureFreshClaudeTokens** (criticality: 0.67, depth: 6)

## Dependencies

### Outgoing

- `equal` (95 edge(s))
- `deepEqual` (24 edge(s))
- `set` (20 edge(s))
- `push` (20 edge(s))
- `String` (16 edge(s))
- `ok` (14 edge(s))
- `require` (14 edge(s))
- `from` (13 edge(s))
- `slice` (12 edge(s))
- `get` (11 edge(s))
- `now` (10 edge(s))
- `trim` (10 edge(s))
- `map` (9 edge(s))
- `match` (9 edge(s))
- `resolve` (8 edge(s))

### Incoming

- `equal` (95 edge(s))
- `deepEqual` (24 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/messaging/events.js` (24 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/store.js` (22 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/store/workspace-context.js` (21 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/claude-oauth.js` (16 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/oauth.js` (16 edge(s))
- `ok` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/gcs.js` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/model.js` (14 edge(s))
- `push` (14 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/service.js` (13 edge(s))
- `from` (12 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/model.test.js` (12 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/attachments/service.test.js` (12 edge(s))
