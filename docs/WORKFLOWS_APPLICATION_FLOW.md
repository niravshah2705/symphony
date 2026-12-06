# Workflows — Application Flow

What happens between opening the canvas and a run existing in a cluster: the
read path, the write path, the gate decision, and the two publish targets.

Data shapes are in [`WORKFLOWS_DATABASE_DESIGN.md`](./WORKFLOWS_DATABASE_DESIGN.md);
who is allowed to do each step is in
[`WORKFLOWS_AUTHENTICATION.md`](./WORKFLOWS_AUTHENTICATION.md). This document is
about order and failure.

## 1. End to end

```mermaid
sequenceDiagram
    participant B as Browser (designer)
    participant G as Gateway /api/workflows
    participant S as Tenant store
    participant K as kagent (K8s API)
    participant A as Substrate (ateapi)

    B->>G: GET /api/workflows          (org header, Firebase token)
    G->>S: seedTenantFromDefaults()    (once per tenant — see §2)
    G->>S: listWorkflowsMerged()       platform lanes + this tenant's graphs, §2.1
    G-->>B: workflows, agents, scope, locked, namespace, persona, grants, gateTemplate
    B->>B: edit (debounced)
    B->>B: writeDraft(state)           LOCAL FIRST, always
    B->>S: PUT /api/workflows/:id  If-Match: <revision>
    S-->>B: 200 (new revision) | 409 + server copy | 403 workflow_locked
    B->>G: POST /:id/nodes/:nodeId/publish
    alt backend = kagent
        G->>K: apply ConfigMap (if prompt too long) then Agent CR
        K-->>B: 200 {name, namespace, created, warnings, harnessEnv}
    else backend = substrate
        G->>A: publishProfile(agent profile)
        A-->>B: 200 | 502
    end
    B->>G: POST /:id/materialize        (whole graph, into the project's namespace)
    G->>K: apply Harness + ModelConfig, then each Agent
    G->>S: putWorkflowBinding({namespace, crs[], materializedAt})
```

An **unauthenticated** `GET /api/workflows` never reaches the tenant store at all:
it answers the frozen demo projection from `workflow/demo.js` (§2.2). That route is
mounted before the authentication middleware precisely so there is one endpoint and
one response shape — the designer branches on `locked`, not on a second URL.

There is no session-long connection and no server-side autosave: every edit is
a local write plus a debounced revision-checked `PUT`, and the only deliberate
server action on the canvas is a publish.

## 2. First read of a tenant

`GET /api/workflows` seeds lazily, but lazily **once**:
`workflowGraphsSeededAt` in the tenant's main document records that the graph
collection has been initialized. An empty collection is not enough to decide —
it is also what "the operator deleted every graph" looks like — so a tenant with
the marker set is answered with its real emptiness instead of a fresh copy of
the platform examples.

```
marker null  + graphs  → keep the graphs, stamp the marker   (pre-marker install)
marker null  + empty   → copy platform examples, stamp
marker set   + empty   → stay empty                            (deliberate)
marker null  + empty + ?migrate=1 → stay empty, DO NOT stamp   (import window)
```

`?migrate=1` is sent by a browser that holds localStorage graphs it has not
pushed *and* may write. Without the deferral, lazy seeding would fill the
collection, `POST /import` would refuse it ("Tenant already has workflows"), and
a returning designer's local work could never reach the server.

### 2.1 The merged read (`?scope=all|tenant|global`)

`listWorkflowsMerged` returns the platform lanes **followed by** the tenant's own
graphs, in one list, so a global reads as if it were stored in this project — that
is the point of the global root, and nothing is copied to achieve it. Each row
carries its own verdict rather than making the view infer one:

| Row | `scope` | `locked` | `canEdit` | also carries |
|---|---|---|---|---|
| platform lane | `global` | always `true` | always `false` | `namespace`, `binding` when this project is bound to it |
| tenant graph | `tenant` | the project's lock | its negation | the same two |

Three things depend on that table, which is why the read is the only place the
decision is made:

- **A locked project locks every graph inside it**, not just the bound one.
  `assertProjectUnlocked` refuses writes to all of them, so advertising any single
  tenant graph as editable would be a lie the UI then has to walk back with a 403.
- **A binding's `overrides` are projected at read time** (§5.1), so the lane an
  operator sees is the lane the project would run — while the stored document stays
  byte-identical for every other tenant.
- A tenant document that predates the id reservation and shares a lane's id is
  dropped from the list; the platform copy wins.

`locked` at the top level is the project verdict (`isDefaultProject`, or the stored
binding), and `namespace`, `crs[]` and `materializedAt` are where the bound lane was
materialized and what the namespace therefore holds. The designer's
`workflow-sync.mjs` reads all of them from the **raw payload** before normalization, because
`canEdit`/`readOnly` do not survive the canvas model — see §3.

### 2.2 The demo read (no session)

An anonymous `GET /api/workflows` is served by `publicWorkflowsHandler`, mounted on
the bare path *before* `requireAuthenticated()`, and returns
`demoSurface()` from `packages/shared-core/src/workflow/demo.js`: the stored platform
lane (fixtures if the store has none) rewritten so every agent step runs
`backend: kagent` + `harness: claude-code`, marked `scope: 'global'`, `locked: true`,
`readOnly: true`, `canEdit: false`, `namespace: 'demo'`.

It is a **projection built in code, not a tenant**. There is deliberately no demo
organization: a writable tenant reachable by unauthenticated traffic is one
`PUT` away from one visitor's edit becoming another visitor's canvas, and a shared
demo root would put the same content in both. Nothing is provisioned in the `demo`
namespace either — a visitor sees where a lane would run and does not run it. Every
other `/api/workflows` route stays behind the auth + `workspace` permission
middleware, so the demo is readable and not writable.

## 3. The write path: local first, then debt

`public/js/workflow-sync.mjs` owns this and is the only writer the designer
calls. Four rules make it survive a flaky browser:

1. **Every edit writes the draft before any request.** The draft is
   `<orgKey>` in localStorage, keyed per organization so switching tenants
   cannot show another organization's canvas.
2. **What the server has not acknowledged is a debt** (`<orgKey>.pending`:
   dirty ids and deleted ids). The next load re-sends it revision-checked, so an
   interrupted save *resumes* instead of being rolled back by the load that
   follows it.
3. **Only graphs whose content actually changed are pushed.** Switching the
   active workflow, or reloading a tenant that already matches the draft, writes
   zero bytes. A read-only member writes nothing at all, even from a stale local
   draft.
4. **A locked graph is never queued, never deleted, and never owed.** `recordLocks`
   builds the set from the raw read payload — `canEdit`/`readOnly` do not survive the
   canvas model's normalization, so deriving it afterwards is impossible — and
   `flush`/`forget` skip it. Skipping rather than failing matters: a lane that
   became read-only after an earlier edit must not abort the writes for the graphs
   that *are* writable, and its id must not stay in `.pending` re-pushing a request
   the gateway will refuse. `isProjectLocked()` is the same rule for every graph in a
   locked project.

A `409` is surfaced as a conflict with the server copy handed back; the local
edit stays in the draft so nothing is lost while the operator decides. Last
write wins is never applied silently.

Offline is its own state: a network-shaped failure keeps the draft and stops
calling the gateway until a reload succeeds. A `401`/`403` is **not** treated as
offline — session handling owns those, and swallowing them would look like
connectivity trouble.

## 4. Gate approval

A `gate` node is the one thing on the canvas that is a question rather than a
step. Its `gateConfig` holds up to six assessment cards, each with three
checklist items, its own `threshold`, and the `passRate` it has actually
reached.

```
met(card)      = passRate != null && passRate >= threshold
passed(gate)   = every card met            (null is never met)
overall(gate)  = mean of assessed passRates
required(gate) = mean of thresholds
```

Because each card clears **its own** bar, a 100% card cannot rescue a 60% one
whose threshold is 85. The verdict is computed by `gateVerdict()` in
`public/js/workflow-gate.mjs` — a DOM-free module, deliberately, because the
gateway validates a saved gate against the same rules and the tests must read
them without a browser. The caps themselves come from
`workflow-designer-model.mjs`, which `workflow-designer-model.parity.test.mjs`
pins against the server's copy.

Seeding a new gate copies the template's criteria and thresholds but **not its
pass rates**: those are that template's own historical review, and inheriting
them would present a brand-new gate as "all 6 cards met" with an enabled approve
button. A fresh gate reads "6 cards · 6 not assessed" and stays locked.

Edge routing carries the *approval* decision only: `normalizeEdges` keeps
`outcome` (`approved` | `rejected`) on an edge whose source node is an
`approval`, and drops it everywhere else. A gate's verdict is not an edge — it
is the `passRate`/`threshold` state an approver records in `gateConfig`, which
is why the review dialog's "Allow to move further" saves rather than rewires.
The DAG guard rejects an edge that would close a cycle, so a rejection loop
returns through a node further up the graph by *adding a step*, not by creating
a cycle.

## 5. Publish to kagent

`POST /api/workflows/:id/nodes/:nodeId/publish` renders the **saved node**, not
the browser's copy and not the agent profile, because the runtime reads the
stored graph. The browser therefore saves first and refuses to render an
unsaved graph.

The Agent name is qualified as `<graphId>-<nodeId>`: `n1` is unique inside a
graph and identical across every graph, so an unqualified name would let two
workflows overwrite one another's CR.

| Stored on the node | Becomes in the CR |
|---|---|
| `id` + graph id | `metadata.name` = `<graph>-<node>` (DNS-label), `metadata.namespace` = `KAGENT_NAMESPACE` for a single-node publish — a project's materialization qualifies and relocates both, see §5.1 |
| `category` | label `fleet.agent/category` |
| `harness` | `spec.harnessRef.name` (default `my-first-harness`) |
| `systemPrompt` + each binding's `promptAppend` | `spec.template.inline.systemPrompt`, **composed** in declaration order: base, then skills, then plugins, then MCP |
| composed prompt > 60 000 chars | a `ConfigMap` named `<name>-prompts` with key `SYSTEM`, referenced by `systemPromptFrom` (the two forms are mutually exclusive in the CRD) |
| `kagentSpec.modelConfig` | `spec.template.inline.modelConfig` (default `default-model-config`) |
| `kagentSpec.skills[]` | `inline.skills[]` — surfaced as **tools**, each with its mounted `source` |
| `kagentSpec.plugins[]` | `inline.plugins[]` with the skill allowlist |
| `kagentSpec.tools[]` (`mcp`) | `inline.tools[].mcp` → `{ kind: 'RemoteMCPServer', name }`, allowlist + `requireApproval` forwarded |
| `kagentSpec.tools[]` (`subAgent`) | `inline.tools[].subAgent` → `templateRef` |
| `kagentSpec.env[]` | **reported back as `harnessEnv`**, never written onto a shared Harness implicitly |
| `kagentSpec.egressPolicyRefs[]` | the Agent's egress policy references |

kagent surfaces skills as tools; it does not append their prompts, which is why
composition happens here rather than upstream.

Publishing the same node twice is a **replace, not a second create**: the adapter
reads the stored Agent, writes back against its `resourceVersion`, and re-reads
once if that copy moved underneath it. A replace that omits the version is not a
force-write — the API server refuses it `422 must be specified for an update`, so
the read is what makes a re-publish of an already-published node work at all.
`created` in the response says which of the two paths was taken.

A publish answers:

- `200` with `{ name, namespace, created, warnings, harnessEnv }`;
- `503 kagent_not_configured` when the switch is off — an unconfigured cluster is
  inert, and `KAGENT_*` default dark;
- `502 kagent_spec_invalid` + the validator's errors when the stored binding
  cannot render (save-time shape problems are warnings; publish re-validates
  hard);
- `403 persona_denied` if the caller's persona may not run that node's category,
  checked on the single node before anything is applied.

`GET /api/workflows/kagent/capabilities` is the read that turns the typed-in
Harness / ModelConfig / RemoteMCPServer / AgentTemplate / EgressPolicy names into
the names the namespace actually holds, and it carries `api` — the discovery
answer for `api.kagent.dev` — beside the six lists (§5.2). It answers even when
kagent is off, and a refused read is
*remembered* for the session rather than retried on every inspector repaint —
retry-on-redraw measured ~3,700 requests in a single spec. "Read the cluster
again" retries on demand.

### 5.1 Per-project materialization: object naming

`POST /api/workflows/:id/materialize` and `POST /api/workflows/runtime/ensure`
(`packages/shared-core/src/workflow/materialize.js`) place a **whole graph**, not one
node, into the project's own runtime space. Two rules shape every name it emits:

- **Placement is the organization's namespace — the atespace — never a new
  `Namespace` object.** Provisioning a namespace is a cluster-admin act, and the RBAC
  this repo grants is written for the tenant namespace the root already created, so a
  project is expressed as a *name prefix inside* the namespace its organization owns.
  `projectNamespace()` resolves `SUBSTRATE_ATESPACE_BY_ORG/<orgId>` and falls back to
  `KAGENT_NAMESPACE` where no atespace is bound (local dev, single-stack install).
- **The prefix is `p<sha8>` of the project id** (`projectPrefix()`), so two projects in
  one namespace can run the same lane without colliding, and a project id that is not
  DNS-safe never reaches a `metadata.name`.

| Object | Name | Notes |
|---|---|---|
| `Agent` | `p<sha8>-<graphId>-<nodeId>` | one per `backend: 'kagent'` node |
| prompt `ConfigMap` | `p<sha8>-<graphId>-<nodeId>-prompts` | only when the composed prompt exceeds the CRD's inline limit — same rule as §5 |
| `Harness` | `p<sha8>-harness-<harness>` | one per distinct harness in the graph |
| `ModelConfig` | `p<sha8>-model-<modelFamily>` | one per distinct family; carries `apiKeySecret`/`apiKeySecretKey` **references** only |

All four carry `app.kubernetes.io/managed-by: agentix-workflows`, and the Harness
additionally carries `fleet.agent/harness` (the designer name, e.g. `claude-code`).

The CRD asymmetry is the reason `/runtime/ensure` exists at all:
`renderAgentCrd` emits an `Agent` (plus its ConfigMap) and **only references** a
Harness and a ModelConfig by name. `spec.harnessRef` pointing at an object that is
not in that namespace does not fail the apply — it produces an Agent stuck
`Ready=False / ResolvedRefs`, which is the most common failure an operator sees and
the least obvious to diagnose. So the materializer writes the referenced halves
first (`ensureTenantRuntime`, idempotent by name: `apply` converges), and the
Harness block deliberately omits any workload image tag — naming a tag would change
the runtime under a running agent, and the catalog has no digest to pin instead.
`spec.substrate.workerPoolRef` is the other name that must pre-exist (default
`kagent-default` in the tenant's atespace).

Designer harness names map onto the CRD's engine keys, and the map is short:
`claude-code → spec.engines.claude`, `codex → spec.engines.codex`,
`kagent → spec.engines.kagent`. `HARNESS_ENGINES` is the whole table, so a harness the
kagent CRD has no engine for — `deepagent`, `opencode`, `openspec`, `github-actions`,
`otel`, all of which are **substrate-side runtimes** — falls back to the `kagent`
engine key while the object keeps its designer name in `metadata.labels`
(`fleet.agent/harness`) and in its own name (`p<sha8>-harness-deepagent`). That
fallback is deliberate — refusing the node would drop a step out of a lane the
operator can still read — but it means **the engine key is not evidence of what runs**:
read the label. `workflow/materialize.test.js` ("the claude engine is named for the
CRD, not the designer") is the seam between this paragraph and
`HARNESS_OPTIONS` in `workflow-designer-model.mjs`; adding a harness to the designer
without adding it here moves that test.

The one harness that *does* have an engine key the materializer refuses to use is
`byo`: a `byo` Harness is only valid with a pinned `spec.workload.image`, which
this module deliberately never writes (see the tag sentence above). So a generic
runtime — `qoder`, `deepagent`, `deepseek`, `opencode`, `gemini` — stays on the
`kagent` engine here rather than being emitted as a `byo` Harness that no runtime
controller would accept, and the mismatch is *reported* instead:
`harnessEngineInfo` answers `mapped: false` and preflight raises
`harnessEngineUnmapped` naming `byo` and `RUNTIME_IMAGES.md`. Turning that into a
real `byo` Harness is a change to this module's output contract, not to the map.

Materializing twice is cheap and safe: `nodeFingerprint` covers exactly the fields
that reach the cluster (`refId`, `backend`, `harness`, `model`, `modelFamily`,
composed prompt, category, skills, plugins, MCP tools, egress refs) — **not** names,
positions or edges, which are designer state — and a node whose fingerprint matches
the stored binding is reported in `skipped` instead of re-applied. The hashes are
recorded on the binding's `crs[]`, which is also what makes the binding the only
record of where a project's lane actually runs. A locked project is refused
(`workflow_locked`) unless the graph it names is the one it is bound to.

The verbs this path needs in the tenant namespace are granted by
`deploy/gcp/terraform-substrate-gke/kagent_rbac.tf`; §7 of
[`WORKFLOWS_AUTHENTICATION.md`](./WORKFLOWS_AUTHENTICATION.md) covers why the subject
is a `User` and why the grant is a namespaced `Role`.

### 5.2 Preflight: what a publish needs to already exist

`POST /api/workflows/:id/preflight` runs the same render as
`POST /:id/materialize` and then **writes nothing**. It exists because a kagent
apply succeeds against a namespace that cannot run the result: `spec.harnessRef`,
`inline.tools[].mcp.server`, `templateRef`, `spec.egressPolicyRefs[]` and
`spec.substrate.workerPoolRef` are all names the CRD does not resolve, so a
missing one is a `Ready=False / ResolvedRefs` Agent sitting in the namespace
rather than an error at the moment of the click.

Everything is read off the **rendered CRs**, not off `node.kagentSpec`: a
reference that `normalizeKagentSpec` dropped is not a prerequisite, and reporting
it would send an operator looking for an object nothing points at.

| Field | Content |
|---|---|
| `graphId`, `namespace`, `prefix` | what is being checked and where the objects would be named from |
| `crds` | discovery of `GET /apis/api.kagent.dev`: `served[]`, the `storage` version, and whether the group is absent (`kagent_crd_missing`) or serves a version this render does not write (`kagent_version_mismatch`) |
| `cluster` | whether the six lists were read at all, the namespace they came from, and `problems[]` for any kind the cluster refused |
| `references` | one row per name the CRs reference — `{ name, present, nodes[] }` — for harnesses, ModelConfigs, RemoteMCPServers, AgentTemplates and EgressPolicies |
| `harnessEngines` | the engine each designer harness renders on, with `mapped` false for the fallback (§5.1) |
| `workerPool` | the pool a substrate-backed Agent names: `known` is `null` when the cluster cannot list pools, so only a cluster that *answers with a list* can call it missing |
| `promptLengths` | which node crosses the 60 000-char inline limit and therefore lives in a `ConfigMap` |
| `wouldWrite` | the full object set materialize would apply: `{ kind, name, namespace, node }`, plus `hash` on an Agent row — the same `nodeFingerprint` the write skips a node on, which is what lets the readiness table say *unchanged* / *changed since* against `binding.crs[]` instead of only *would write* |
| `issues` | `{ code, level, message, node }`, level `error` / `warning` / `info`; `ok` is "no errors" |

Two of those rows are deliberately **not** blockers: a Harness or ModelConfig the
namespace does not have carries `created: true`, because materialize writes it in
the same pass. A `RemoteMCPServer`, `AgentTemplate`, `EgressPolicy` or `WorkerPool`
is a precondition — nothing here creates it, so a publish would produce an object
that never resolves.

`capabilities()` in `packages/shared-core/src/agent/kagent.js` reads all six kinds
(`agents`, `agenttemplates`, `harnesses`, `modelconfigs`, `remotemcpservers`,
`egresspolicies`) plus the discovery document. One kind refusing — most often
`egresspolicies` on an older release — empties that one list and reports it in
`problems[]`; only a cluster that answers nothing at all is a failure, because six
empty dropdowns and an unreadable cluster are opposite facts for someone deciding
whether to type a name.

The browser renders this as **kagent readiness** in the workflow inspector
(`views/workflows.js`, `kagentReadinessSection`). It saves before asking: the
gateway preflights the stored graph, and a report on an unsaved canvas would
describe a lane nobody wrote down. The read is offered on a locked project too —
the read-only default lane is precisely the caller that needs to know which
Harness is missing before it files the request for one.

Beside it sit the two facts a designer otherwise has to guess:

- **Finalise & create in kagent** is the write the report describes
  (`POST /:id/materialize`), gated on the role rather than the graph's editability
  for the same reason publish is: placing a lane changes no graph. It saves first,
  then reports what the pass did per object — created, updated, unchanged — and
  refuses out loud when the control plane is not configured, so "nothing was
  created" is an on-screen statement rather than a silent button.
- **The objects the namespace holds** come from `binding.crs[]` +
  `materializedAt`, which the merged read now surfaces beside `namespace`. They are
  deliberately *not* the same list as `wouldWrite`: preflight is what this canvas
  would write next, the binding is what an earlier finalise wrote, and the two
  diverge the moment someone edits a card. Showing only the first is how a stale
  cluster reads as "published".

## 6. Publish to substrate

The same endpoint, `backend: 'substrate'`. Here the node contributes only its
place in the graph: an actor runs the **curated agent profile** behind
`node.refId`, so the publish calls `substrateAdapter.publishProfile(profile)`.
A missing profile is `404`, and an unconfigured substrate is
`503 substrate_not_configured`. Substrate remains the default backend, so
nothing changes for an install that never touches kagent.

## 7. Running a published agent

Publishing makes the definition exist; starting a run is a separate surface, and
it is **not a Kubernetes operation**. In kagent 1.0 a Session — a running
conversation with one Agent — is deliberately not a custom resource and does not
live in etcd: kagent's own gRPC API creates it and kagent's PostgreSQL database
tracks it. Creating, sharing and deleting Sessions, and conversing with one, are
*kagent-native* operations, authorized by kagent's own gRPC authentication —
"independent of who can `kubectl apply` an Agent" is the docs' phrasing.

Two consequences for this codebase, both easy to get wrong from the adapter's
shape alone:

- **The namespaced Role of §7 of the authentication doc cannot start a run.** It
  is the credential for publish only. A run needs a second client — kagent's
  Session API and then the A2A conversation transport — and a second identity,
  because kagent authorizes that plane itself. Nothing in `agent/kagent.js`
  speaks either protocol today, so there is no `run` route to point at.
- **The conversation addresses the Agent, not the Session.** Callers reach
  kagent's A2A gateway at HTTP `/agents/{namespace}/{name}` (gRPC carries the same
  `namespace/name` in the standard A2A `tenant` field), and the Session id is the
  A2A `contextId`: omit it and the message starts a conversation, repeat it and
  the message continues that one. So a workflow run maps to *one context per node
  execution*, which is a product decision about what the canvas does with a
  thread, not a transport detail.

Idle Sessions are deleted after `config.sessions.idleTtl` (seven days by
default), and deleting an Agent retires its definition while existing Sessions
keep the revision they pinned — so a publish-then-delete does not interrupt a
run in progress, and re-creating an Agent under the same name gives it a new
identity that cannot inherit the old one's last successful revision.

Where the endpoint should live is decided: the **gateway**, beside the publish
route, since the gateway is the control-plane HTTP origin and runs no
model-generated code. It is not implemented here because it is a different
client against a different authorization plane, not a missing line in the router.
Until it exists, the live-cluster check for a publish is direct:

```
kubectl get agents.api.kagent.dev -n <KAGENT_NAMESPACE> -o yaml
```

## 8. Failure loop, in one table

| Symptom | Cause | What the client does |
|---|---|---|
| `409 revision_conflict` | a teammate saved first | shows the conflict, keeps the local draft, offers the server copy |
| `403 persona_denied` + violations | the persona is not granted a category in the graph | writes nothing further for that graph; the violation list is the message |
| `404` on a known id | the graph belongs to another organization | same as "not found" — cross-org reads cannot exist |
| `503 kagent_not_configured` | switch off / no cluster address | the inspector keeps the binding, the button says why |
| `502` with `errors[]` | stored binding cannot render | surfaces each validator error; the graph is still saved |
| network failure | offline | draft + debt retained, writes paused until a load succeeds |
| import `skipped` | tenant already has graphs | takes the server copy; local graphs remain in the draft |

## Related documents

- [`WORKFLOWS_DATABASE_DESIGN.md`](./WORKFLOWS_DATABASE_DESIGN.md) — collections, doc shapes, caps, seeding marker
- [`WORKFLOWS_AUTHENTICATION.md`](./WORKFLOWS_AUTHENTICATION.md) — middleware chain, authz matrix, cluster RBAC
- [`SUBSTRATE_INTEGRATION.md`](./SUBSTRATE_INTEGRATION.md) — the substrate side in full
- [`GCP_DEPLOY.md`](./GCP_DEPLOY.md) — `KAGENT_*` / `SUBSTRATE_*` provisioning
