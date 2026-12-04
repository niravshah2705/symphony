# src-catalog

## Overview

Community of 24 nodes

- **Size**: 24 nodes
- **Cohesion**: 0.2374
- **Dominant Language**: typescript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:org_catalog selects what selectCatalog selects: ${label}@L96 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts | 96-99 |
| test:org_rendered and org_byo split the catalog on the byo runtimes@L102 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts | 102-109 |
| test:catalog_owned + catalog_merge reproduce the renderer for ${ids.join(',') &#124;&#124; 'the whole catalog'}@L130 | Test | /Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts | 130-152 |
| HarnessRuntime | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 49-49 |
| ByoRuntime | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 54-54 |
| ModelCatalogEntry | Class | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 65-85 |
| parseModelCatalog | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 109-127 |
| withByoCatalog | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 186-196 |
| selectCatalog | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 203-214 |
| normalizeAgentSelection | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts | 220-236 |
| ids | Function | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 19-19 |
| test:an empty selection is the whole catalog, in catalog order@L21 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 21-25 |
| test:ids the deployment does not have are dropped, not fatal@L27 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 27-31 |
| test:a selection that matches nothing falls back to the catalog@L33 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 33-39 |
| test:an empty catalog has nothing to restrict and nothing to fall back to@L41 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 41-44 |
| test:the selection does not mutate the catalog it filters@L46 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 46-50 |
| test:normalizeAgentSelection stores nothing when every catalog row is ticked@L52 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 52-58 |
| test:normalizeAgentSelection dedupes, trims, and keeps catalog ids only@L60 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 60-64 |
| test:a partial selection that misses the default row still persists@L66 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts | 66-70 |
| test:parseModelCatalog accepts the byo runtimes and keeps experimental@L16 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts | 16-29 |
| test:parseModelCatalog rejects an unknown runtime, naming all six@L31 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts | 31-36 |
| test:parseModelCatalog rejects a non-boolean experimental flag@L38 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts | 38-43 |
| test:withByoCatalog appends only the runtimes with an image@L69 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts | 69-85 |
| test:an explicit byo row in FLEET_MODELS wins over the appended one@L87 | Test | /Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts | 87-90 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `deepEqual` (20 edge(s))
- `stringify` (12 edge(s))
- `equal` (11 edge(s))
- `parse` (5 edge(s))
- `map` (5 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::bash` (4 edge(s))
- `selectCatalog` (3 edge(s))
- `includes` (3 edge(s))
- `join` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::doc` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::names` (2 edge(s))
- `split` (2 edge(s))
- `push` (2 edge(s))
- `some` (2 edge(s))
- `throws` (2 edge(s))

### Incoming

- `deepEqual` (20 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/src/index.ts` (15 edge(s))
- `equal` (11 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/test/catalog-select.test.ts` (10 edge(s))
- `stringify` (9 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/packages/shared/test/model-catalog.test.ts` (5 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::bash` (4 edge(s))
- `parse` (4 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts` (3 edge(s))
- `selectCatalog` (3 edge(s))
- `map` (3 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::doc` (2 edge(s))
- `/Users/niravshah/git/symphony/fleet-local/apps/control-plane/test/catalog-scripts.test.ts::names` (2 edge(s))
- `split` (2 edge(s))
- `throws` (2 edge(s))
