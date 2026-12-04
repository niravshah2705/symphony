# src-normalize

## Overview

Community of 600 nodes

- **Size**: 600 nodes
- **Cohesion**: 0.2911
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| test:disabled auth skips Firebase and bodyless API GETs omit the JSON content type@L148 | Test | /Users/niravshah/git/symphony/e2e/page-loading.spec.js | 148-182 |
| parseRuntimeCsv | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 23-39 |
| at | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 27-27 |
| currentRuntimes | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 41-45 |
| packSource | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 54-61 |
| globalCatalog | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 63-111 |
| tagsFor | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.js | 64-64 |
| test:only the current row per runtime survives the CSV parse@L16 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.test.js | 16-20 |
| test:a missing runtime CSV degrades to an empty list, not a crash@L22 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.test.js | 22-24 |
| test:packSource pins only published digests@L26 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.test.js | 26-32 |
| test:the catalog serves the model-family registry to the designer@L34 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.test.js | 34-45 |
| test:the shipped catalogs carry AgentCard tags through@L47 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/global-catalog.test.js | 47-55 |
| dnsLabel | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 36-42 |
| kagentConfig | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 44-60 |
| defaultRequest | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 62-93 |
| renderAgentCrd | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 107-175 |
| createKagentClient | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 179-318 |
| enabled | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 183-185 |
| collectionPath | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 187-200 |
| list | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 202-206 |
| get | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 208-213 |
| apply | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 226-252 |
| remove | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 254-259 |
| capabilities | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 261-272 |
| publishProfile | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 275-290 |
| unpublishProfile | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 299-305 |
| status | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.js | 307-315 |
| PIN | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 11-11 |
| fakeConfig | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 13-26 |
| stubClient | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 29-37 |
| ok | Function | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 39-39 |
| test:dnsLabel produces Kubernetes-safe names and never an empty label@L43 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 43-51 |
| test:kagentConfig is inert unless enabled with an API server@L55 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 55-58 |
| test:kagentConfig accepts a token file or a kubeconfig, and fails closed on unreadable auth@L60 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 60-71 |
| test:renderAgentCrd emits a v1alpha3 Agent with an inline template@L109 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 109-120 |
| test:renderAgentCrd renders a LiteLLM-routed tenant agent with a bare model id@L144 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 144-162 |
| test:renderAgentCrd composes promptAppend into the system prompt, in declaration order@L164 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 164-175 |
| test:renderAgentCrd maps skills/plugins/tools onto the CRD shapes without leaking promptAppend@L177 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 177-186 |
| test:renderAgentCrd uses systemPromptFrom + ConfigMap only for an over-long prompt@L188 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 188-200 |
| test:renderAgentCrd reports Harness env instead of writing it into the shared Harness@L202 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 202-207 |
| test:a node publish names the Agent by its graph and node, not by the bare node id@L209 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 209-218 |
| test:renderAgentCrd rejects a profile with no prompt to compose@L220 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 220-224 |
| test:renderAgentCrd drops credential-shaped env rows and unpinned sources@L226 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 226-237 |
| test:renderAgentCrd warns about git/bucket sources that never become Ready on the actor@L239 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 239-248 |
| test:client reports kagent_not_configured when disabled, for every verb@L252 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 252-260 |
| test:unpublishProfile deletes the prompt ConfigMap along with the Agent@L262 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 262-273 |
| test:publishProfile applies the ConfigMap before the Agent it references@L275 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 275-286 |
| test:publishProfile creates on a missing object and refuses to apply an invalid spec@L288 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 288-298 |
| test:a re-publish sends the stored resourceVersion, without which a replace is a 422@L300 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 300-309 |
| test:a conflict re-reads the newer copy instead of forcing the same write through@L311 | Test | /Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js | 311-324 |

*... and 550 more members.*

## Execution Flows

- **envRow** (criticality: 0.81, depth: 11)
- **commit** (criticality: 0.81, depth: 11)
- **onMove** (criticality: 0.80, depth: 9)
- **onUp** (criticality: 0.78, depth: 7)
- **renderWorkflows** (criticality: 0.78, depth: 7)
- **childMain** (criticality: 0.75, depth: 10)
- **costTokenCreditsFromResult** (criticality: 0.73, depth: 8)
- **duplicateAgentProfile** (criticality: 0.72, depth: 7)
- **setWorkflowDefaultsSection** (criticality: 0.71, depth: 11)
- **migrateV1ToV2** (criticality: 0.71, depth: 5)
- *... and 8 more flows.*

## Dependencies

### Outgoing

- `equal` (808 edge(s))
- `deepEqual` (161 edge(s))
- `map` (149 edge(s))
- `filter` (105 edge(s))
- `ok` (85 edge(s))
- `isArray` (85 edge(s))
- `push` (81 edge(s))
- `String` (81 edge(s))
- `find` (80 edge(s))
- `includes` (77 edge(s))
- `slice` (63 edge(s))
- `stringify` (56 edge(s))
- `toISOString` (47 edge(s))
- `Number` (42 edge(s))
- `some` (41 edge(s))

### Incoming

- `equal` (808 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/store.js` (213 edge(s))
- `deepEqual` (161 edge(s))
- `ok` (85 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/workflow/store.js` (64 edge(s))
- `map` (57 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/workflow/model.js` (53 edge(s))
- `stringify` (44 edge(s))
- `find` (42 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/model-presets.js` (38 edge(s))
- `/Users/niravshah/git/symphony/services/gateway/src/routes/workflows.test.js::call` (34 edge(s))
- `/Users/niravshah/git/symphony/packages/shared-core/src/agent/kagent.test.js` (32 edge(s))
- `includes` (30 edge(s))
- `some` (30 edge(s))
- `match` (29 edge(s))
