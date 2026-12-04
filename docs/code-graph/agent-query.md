# agent-query

## Overview

Community of 11 nodes

- **Size**: 11 nodes
- **Cohesion**: 0.1135
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| normalizeQuery | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 27-33 |
| queryTerms | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 35-39 |
| collectDocumentPaths | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 41-78 |
| addFile | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 44-57 |
| walk | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 60-75 |
| documentTitle | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 80-83 |
| cleanSnippet | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 85-92 |
| scoreLine | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 94-98 |
| searchDocuments | Function | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js | 101-138 |
| test:workspace document search returns bounded titled snippets and relative paths@L10 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.test.js | 10-26 |
| test:document query validation rejects empty and oversized input@L28 | Test | /Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.test.js | 28-31 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `join` (10 edge(s))
- `equal` (6 edge(s))
- `toLowerCase` (4 edge(s))
- `slice` (4 edge(s))
- `includes` (4 edge(s))
- `trim` (3 edge(s))
- `replace` (3 edge(s))
- `writeFileSync` (3 edge(s))
- `isFile` (2 edge(s))
- `isSymbolicLink` (2 edge(s))
- `has` (2 edge(s))
- `extname` (2 edge(s))
- `resolve` (2 edge(s))
- `push` (2 edge(s))
- `filter` (2 edge(s))

### Incoming

- `/Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.js` (12 edge(s))
- `equal` (6 edge(s))
- `join` (5 edge(s))
- `writeFileSync` (3 edge(s))
- `/Users/niravshah/git/symphony/packages/shared/src/agent/knowledge-search.test.js` (2 edge(s))
- `throws` (2 edge(s))
- `includes` (2 edge(s))
- `stringify` (2 edge(s))
- `repeat` (1 edge(s))
- `mkdtempSync` (1 edge(s))
- `tmpdir` (1 edge(s))
- `after` (1 edge(s))
- `rmSync` (1 edge(s))
- `mkdirSync` (1 edge(s))
- `match` (1 edge(s))
