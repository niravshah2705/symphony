# js-legal

## Overview

Community of 21 nodes

- **Size**: 21 nodes
- **Cohesion**: 0.2073
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| pushText | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 5-10 |
| normalizeLegalLink | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 16-32 |
| closingParenthesis | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 34-47 |
| inlineTokens | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 49-124 |
| parseLegalInline | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 126-128 |
| listLine | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 130-144 |
| isThematicBreak | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 146-149 |
| isTableStart | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 151-155 |
| tableCells | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 157-159 |
| startsBlock | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 161-167 |
| parseLegalMarkdown | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 173-274 |
| appendInline | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 276-309 |
| appendBlock | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 311-367 |
| renderLegalMarkdown | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.mjs | 370-383 |
| descendants | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 41-43 |
| textOf | Function | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 45-48 |
| test:parses the restricted legal Markdown block and inline vocabulary@L50 | Test | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 50-83 |
| test:accepts navigational URLs and rejects executable or ambiguous destinations@L85 | Test | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 85-108 |
| test:renders semantic nodes while leaving raw markup inert and unsafe links unlinked@L110 | Test | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 110-141 |
| test:renders a pipe table into thead and tbody cells@L154 | Test | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 154-175 |
| test:a pipe line without a divider row stays a paragraph@L177 | Test | /Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs | 177-180 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `append` (16 edge(s))
- `push` (16 edge(s))
- `trim` (16 edge(s))
- `createElement` (15 edge(s))
- `equal` (15 edge(s))
- `map` (10 edge(s))
- `test` (8 edge(s))
- `startsWith` (7 edge(s))
- `slice` (6 edge(s))
- `match` (6 edge(s))
- `deepEqual` (6 edge(s))
- `setAttribute` (4 edge(s))
- `indexOf` (4 edge(s))
- `String` (3 edge(s))
- `replace` (3 edge(s))

### Incoming

- `equal` (15 edge(s))
- `/Users/niravshah/git/symphony/public/js/legal-markdown.mjs` (14 edge(s))
- `/Users/niravshah/git/symphony/public/js/legal-markdown.test.mjs` (7 edge(s))
- `deepEqual` (6 edge(s))
- `map` (6 edge(s))
- `ok` (3 edge(s))
- `filter` (2 edge(s))
- `includes` (2 edge(s))
- `match` (2 edge(s))
- `/Users/niravshah/git/symphony/public/js/views/legal.js::renderLegalDocument` (1 edge(s))
- `readFileSync` (1 edge(s))
- `every` (1 edge(s))
