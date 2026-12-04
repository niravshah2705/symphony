# harness-registry-validate

## Overview

Community of 325 nodes

- **Size**: 325 nodes
- **Cohesion**: 0.2471
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| writeJson | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 28-33 |
| toPublicRegistry | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 36-49 |
| copyFileGuarded | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 52-56 |
| writeSkill | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 58-68 |
| writePlugin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 70-78 |
| writeHook | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 80-89 |
| writeMcp | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 91-95 |
| writeBundle | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.js | 103-131 |
| tmp | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 15-17 |
| buildRegistry | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 19-27 |
| walkFiles | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 29-42 |
| test:writeBundle emits dual original + generic trees@L44 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 44-64 |
| test@L63 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 63-63 |
| test:no planted secret reaches EITHER tree or registry.json@L66 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 66-78 |
| test@L76 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 76-76 |
| test:generic MCP descriptor keeps transport fields, drops secrets@L80 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 80-88 |
| test:published registry.json strips build-time sourceDir and stamps generatedAt@L90 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 90-98 |
| test@L94 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 94-94 |
| test:a symlink in a skill source is skipped, not followed@L100 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 100-122 |
| test@L121 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 121-121 |
| test:an unsafe version segment is rejected@L124 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/bundle-writer.test.js | 124-128 |
| splitFrontmatter | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 30-36 |
| stripComment | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 39-51 |
| coerceScalar | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 54-66 |
| parseInlineArray | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 69-73 |
| splitTopLevelCommas | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 76-93 |
| indentOf | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 96-99 |
| parseBlock | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 108-154 |
| parseFrontmatter | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 161-164 |
| toToolList | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 167-171 |
| skillFields | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.js | 180-192 |
| test:parses Claude-style front-matter and body@L35 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 35-41 |
| test:skillFields normalizes tools and nested Codex metadata@L43 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 43-54 |
| test:parses inline flow arrays with quoted entries@L56 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 56-60 |
| test:toToolList accepts string, comma-list and array@L62 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 62-67 |
| test:returns empty data when there is no front-matter@L69 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 69-73 |
| test:strips unquoted trailing comments but keeps # inside quotes@L75 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/frontmatter.test.js | 75-79 |
| lstatOrNull | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.js | 32-39 |
| assertContained | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.js | 72-77 |
| assertNoSymlinks | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.js | 80-90 |
| claimSkillsDirectory | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.js | 97-126 |
| safeCopyDir | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.js | 133-141 |
| tmp | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 17-19 |
| test:assertContained blocks escapes from the root@L28 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 28-33 |
| test:assertNoSymlinks refuses a symlinked entry@L35 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 35-44 |
| test:claimSkillsDirectory refuses an unmarked pre-existing dir@L46 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 46-52 |
| test:claimSkillsDirectory creates + marks a fresh dir, then reuses it@L54 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 54-60 |
| test:safeCopyDir copies a clean tree and refuses a symlinked source@L62 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/fs-guards.test.js | 62-75 |
| incompletePlugin | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/index.js | 37-51 |
| readRawRecords | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/index.js | 54-100 |

*... and 275 more members.*

## Execution Flows

- **main** (criticality: 0.70, depth: 7)
- **main** (criticality: 0.69, depth: 7)

## Dependencies

### Outgoing

- `join` (489 edge(s))
- `equal` (185 edge(s))
- `push` (74 edge(s))
- `existsSync` (69 edge(s))
- `map` (62 edge(s))
- `mkdirSync` (60 edge(s))
- `throws` (58 edge(s))
- `deepEqual` (52 edge(s))
- `includes` (45 edge(s))
- `ok` (43 edge(s))
- `readFileSync` (42 edge(s))
- `stringify` (38 edge(s))
- `String` (37 edge(s))
- `startsWith` (36 edge(s))
- `rmSync` (36 edge(s))

### Incoming

- `join` (262 edge(s))
- `equal` (185 edge(s))
- `/Users/niravshah/git/symphony/scripts/harness-registry/artifact-builder.js` (102 edge(s))
- `throws` (58 edge(s))
- `deepEqual` (52 edge(s))
- `ok` (43 edge(s))
- `/Users/niravshah/git/symphony/scripts/harness-registry/dcode-adapter.js` (41 edge(s))
- `existsSync` (38 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/registry/schema.js` (32 edge(s))
- `rmSync` (29 edge(s))
- `/Users/niravshah/git/symphony/scripts/harness-registry/artifact-builder.test.js` (29 edge(s))
- `after` (26 edge(s))
- `mkdtempSync` (23 edge(s))
- `tmpdir` (23 edge(s))
- `mkdirSync` (22 edge(s))
