# Workflows — Authentication and Authorization

Every workflow request travels the same chain, and each link answers a different
question. A browser that is signed in is not automatically allowed to save; a
member of an organization is not automatically allowed to run a category.

```
Firebase token ──> principal ──> organization membership ──> store scope
                                                              └─> persona ──> category grants ──> write / publish
```

## 1. The middleware stack, and what each link proves

Mounted at `services/gateway/src/index.js:268`:

```js
app.get('/api/workflows', publicWorkflowsHandler);   // anonymous read → the demo lane, §7.2

app.use('/api/workflows',
  requireAuthenticated(),          // who is this?
  requirePermission('workspace'),  // may they use a workspace at all?
  requireOrganizationContext(),    // has a tenant been selected?
  createWorkflowsRouter({ kagentAdapter, substrateAdapter }));
```

The order is the whole mechanism: `app.get` on the exact path is matched first, so an
unauthenticated `GET /api/workflows` never reaches the stack below it, and every other
method — and every sub-path — does. There is one endpoint and one response shape, so the
designer branches on `locked` instead of carrying a second rendering path for visitors.

The store scope and the validated context come from two earlier global
middlewares, and they are the load-bearing part:

| Link | Source of truth | Failure |
|---|---|---|
| `requireAuthenticated()` | verified Firebase id token → `req.auth = { mode, role, user: { sub, email } }` | `401` |
| `requirePermission('workspace')` | `services/gateway/src/auth.js`: the level is implied by the HTTP method — `GET` needs `workspace` **read**, every mutation needs `workspace` **write**. `public/js/permissions.js` (`workflows: { domain: 'workspace', level: 'read' }`) is the browser's own minimum for showing the page — deliberately the same domain the gateway uses, so the nav entry, the route guard and the endpoint agree that a signed-out visitor may *look* (§7.2) | `401` unauthenticated, `403` signed in but not permitted |
| context validation (`context-validator.js`) | **the org service**: `GET /api/v1/me/context` called with the caller's bearer token and the requested headers; the response's validated pair is stored as `req.fleetContext` | `401` / `403 invalid_context` / `404` (pinned deployment) / `503 context_unavailable` |
| store scope (`store-context.js`) | `runWithWorkspaceContext(req.fleetContext)` selects `aifleet_workspace_<key>` | — |
| `requireOrganizationContext()` | a non-empty validated organization | `403 organization_context_required` |
| persona (`callerContext`) | `userProfiles[verified uid]` in the tenant store, default persona | — |
| grants (`graphPersonaViolations`) | tenant `personaGrants` merged over `DEFAULT_PERSONA_GRANTS` | `403 persona_denied` + `violations[]` |

**Request headers never select a backend.** `createStoreContextMiddleware`
reads only `req.fleetContext`, because the org header is attacker-controlled
until the org service has confirmed it. A forged `x-ai-fleet-organization-id`
resolves to a context the caller is not a member of, and the request stops
before any store is opened.

**The org is never taken from a body or a path.** Org scope comes from the
validated context only; a workflow id belonging to another organization does not
exist in this tenant, so the answer is `404`, not `403`. That is the cross-tenant
boundary, and it is structural rather than a check.

A pinned (per-tenant) deployment tightens this further: if the validated context
does not match the deployment's pinned organization, the request is `404` — an
org-less or removed user cannot fall through to the process's own namespace.

## 2. Persona: what it is and what it is not

`persona` is a per-user role inside one organization — `product-designer`,
`builder`, `sre`, `org-admin` — stored in the tenant's `userProfiles` keyed by
the verified uid and set either by the user (`PUT /me/persona`) or by an admin.
It is **not** the platform role (`req.auth.role`, `operator` / `admin`) and not
organization membership. Three consequences:

- A global admin (`req.auth.role === 'admin'`) bypasses persona gating and is the
  only caller that may write platform defaults. `canAdminDefaults` in the read
  payload is that same fact, used by the browser to show the controls — showing
  them is not what permits them.
- `auth.mode === 'disabled'` (local development with no Firebase) skips org
  validation and keeps the legacy root. That path exists for the local
  development profile only; a deployed gateway always authenticates.
- Persona is checked **server-side on every write**. The browser's
  persona-filtered palette is a convenience; the 403 is the boundary.

## 3. Grant table

`DEFAULT_PERSONA_GRANTS` (`packages/shared-core/src/workflow/model.js`), merged
per-tenant by `personaGrants()`:

| Persona | Allowed agent categories |
|---|---|
| `product-designer` | Requirements, Research, Source verification, Planning, Commercial strategy, Pricing, Ideation, Knowledge publishing |
| `builder` | Planning, Coding, Testing, Security, Data sanitation, Engineering, Quality |
| `sre` | DevOps / deployment, Observability, Incident triage, Compliance, Launch, Deployment, Monitoring, Support |
| `org-admin` | `null` — everything |

A tenant record `{ persona, allowedCategories }` replaces that persona's row;
`allowedCategories: null` means everything, and **no record at all means the
platform default**. Because the defaults are merged at read, an empty
`personaGrants` collection is a normal state rather than a locked-out one.

`graphPersonaViolations(graph, persona, grants)` collects every agent node whose
profile category is not granted. A graph with one forbidden node is refused in
full — a partially saved graph would let a persona persist a step it cannot run,
and the publish path would then have nothing to re-check.

## 4. Endpoint matrix

All under `/api/workflows`, all requiring an authenticated caller with a
validated organization. "Minimum standing" is the `workspace` permission level
the method implies (read for `GET`, write for anything else); "persona gate"
means `graphPersonaViolations` runs before the write.

| Method + path | Minimum standing | Additional gate | Refusals |
|---|---|---|---|
| `GET /` | read | — (lazy-seeds the tenant as a side effect) | `403 organization_context_required` |
| `GET /?migrate=1` | read | same, defers the example copy | — |
| `GET /?scope=tenant\|global` | read | picks the view; `all` (default) merges lanes in as if stored here | — |
| `GET /` **with no session** | **none** — `publicWorkflowsHandler` is mounted before `requireAuthenticated()` | answers the frozen `demoSurface()` (§7.1); reaches no tenant store, provisions nothing | never `401`: that is the point |
| `POST /` | write + **persona gate on the graph** | new graph must be runnable by the caller; a global lane's id is reserved | `400` invalid, `409 already_exists`, `409 workflow_reserved_id`, `403 persona_denied`, `403 workflow_locked` |
| `PUT /:id` | write, as above | `If-Match` revision | `409 revision_conflict` (+ server copy), `403 workflow_locked`, `404` |
| `DELETE /:id` | write | — | `404`, `403 workflow_locked` |
| `POST /:id/duplicate` | write | source may be a **platform lane** (read through the merged view); the project lock still applies | `400`, `404`, `403 workflow_locked` |
| `POST /reset` | write | re-copies platform defaults over tenant edits | `403 workflow_locked` |
| `POST /import` | write + **persona gate on each graph** | refuses while the tenant has graphs | `403 persona_denied`, `400` no valid input, `403 workflow_locked` |
| `GET /agents` | read | — | — |
| `POST /agents`, `PUT /agents/:id` | write | profile fields validated | `400` |
| `DELETE /agents/:id` | write | a platform-default id cannot be deleted | `400`, `404` |
| `GET /gate-template` | read | — | — |
| `GET /me` | read | — | — |
| `PUT /me/persona` | write (method-implied) | the persona is applied to the caller's own uid | `400` unknown persona |
| `GET /kagent/capabilities` | read | read-only; answers when kagent is off | `502 kagent_capabilities_failed` |
| `POST /agents/:id/publish` | write + persona gate on that profile | adapter enabled | `403`, `404`, `503`, `502` |
| `POST /:id/nodes/:nodeId/publish` | write + persona gate on **that node** | adapter enabled | `400` non-agent node, `403`, `404`, `503 kagent_not_configured` / `substrate_not_configured`, `502 kagent_spec_invalid` |
| `GET /defaults` | read | — | — |
| `PUT /defaults/:section` | **global admin only** | writes the platform-global root | `403 access_denied`, `400` |
| `GET /?scope=global` | read | the shared lanes alone — there is no separate `/global` **read** route, deliberately: one endpoint, one shape, so a lane and a tenant graph are rendered by the same code | — |
| `PUT /global/:id` | **global admin only** | forces `scope: 'global'` + `locked: true` on the body; `If-Match` revision | `403 access_denied`, `409 revision_conflict`, `400` |
| `POST /:id/materialize` | write | kagent adapter enabled; reads the graph through the merged view, so a default project materializes **the lane plus its own overrides**. `locked` does not refuse it: placement is not an edit of the workflow | `404`, `503 kagent_not_configured`, `502 kagent_spec_invalid`, `403 workflow_locked` (a locked project materializing a *different* graph) |
| `POST /runtime/ensure` | write | the Harness + ModelConfig half alone | `503 kagent_not_configured`, `404` |

Two of those rows need the reasoning stated, because each looks like a hole until you
see what it protects:

- **`POST /:id/materialize` is not gated by the project lock.** Locking the default
  project means its *workflow* cannot change; it does not mean the workflow cannot
  run. Materializing writes the project's own Agents/Harness in its own namespace and
  leaves the lane document byte-identical, so refusing it would deny the lock's purpose.
  What it *cannot* do is point the project at someone else's graph — that combination
  is the `403` above.
- **`PUT /global/:id` checks the global admin, not the organization admin.** An org
  admin may create any number of tenant graphs shaped like the lane; they may not move
  the lane every other tenant reads. `assertWorkflowWritable` keeps the two surfaces
  disjoint: no project-path write can reach a global id at all.

Writes that the browser must not attempt for a caller it knows is read-only:
`workflow-sync.mjs` takes `canWrite` from the caller's organization role in the
validated context — `views/workflows.js` sets it to `role === 'ORG_ADMIN'` — and
sends nothing at all when it is false: not even a migration import, not even
from a stale local draft. The server would refuse anyway; staying quiet is what
keeps a member's page from producing five graphs by opening it.

## 5. The browser never touches Firestore

There is no browser-held Firebase security rule set for these collections, and
no client SDK read of the store. The gateway is the only origin that can reach
the tenant root, and it does so inside the validated workspace. Consequences
worth stating plainly:

- the tenant store is not a public API surface and is not shaped for client
  access (its documents contain other products' records);
- `revision` / `If-Match` conflict handling lives server-side, so a second tab
  cannot win by being first to the network;
- a persona that should not exist in this organization cannot be forged, because
  the persona comes from `userProfiles[uid]` — a server-side record, not a claim
  in a header.

## 6. Secrets and the credential boundary

No workflow document, CR, or publish response carries a provider credential. The
rules that keep it that way:

- `kagentSpec.env` drops a `KEY|SECRET|TOKEN`-shaped row rather than storing it,
  and `public/js/secret-scan.mjs` warns in the editor before the save is even
  attempted.
- Model credentials live in `ModelConfig.apiKeySecret`; MCP header credentials in
  `RemoteMCPServer.headersFrom`. The workflow stores the **name** it points at.
- Harness env is *reported* (`harnessEnv`) for an operator to merge onto a
  Harness; it is never written onto a shared Harness implicitly.
- Agent containers hold the egress **sentinel only**, never a raw key —
  the platform-wide invariant in the repo's `CLAUDE.md`. The gateway is the only
  workload that receives `KAGENT_*`: it hosts the publish endpoint and runs no
  model-generated code, so planner / coder-control / coder-worker hold no
  cluster address, and a test fails if the env follows the substrate set there
  "by symmetry rather than by decision".
- `KAGENT_TOKEN_FILE` is a mounted path, not a token in an env value — the same
  reason `SUBSTRATE_TOKEN` stays out of plaintext maps: an agent `env` would
  print it.

## 7. Kubernetes RBAC for the adapter

The adapter writes `api.kagent.dev` resources using in-cluster credentials, so the
gateway's Kubernetes identity needs a **namespaced** Role, never a cluster role. One
Role per namespace, because there are now two distinct placements:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: fleet-workflows-kagent, namespace: kagent }   # or the tenant's atespace
rules:
  - apiGroups: ["api.kagent.dev"]
    resources: ["agents", "agenttemplates", "harnesses", "modelconfigs", "remotemcpservers", "egresspolicies"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
```

Scope rules behind that shape:

- The resource list is the adapter's `PLURALS` table
  (`packages/shared-core/src/agent/kagent.js`) and nothing more; `egresspolicies` is
  there because `renderAgentCrd` forwards `kagentSpec.egressPolicyRefs`. A kind in the
  adapter without a grant is a publish that 403s, which is why
  `deploy/gcp/kagent-tenant-rbac.test.js` compares the two lists rather than trusting
  either.
- `get` is not optional decoration: applying an existing object is a
  read-then-replace, because the replace must name the stored `resourceVersion`.
  `delete` covers the un-publish half, which removes the Agent and its prompt
  ConfigMap together. `configmaps` is a **core-group** rule — `renderAgentCrd` emits a
  long-prompt ConfigMap beside the Agent that references it, so without that rule the
  Agent sits `Ready=False / ResolvedRefs` rather than failing the apply.
- No `resourceNames`. A node publish writes into `KAGENT_NAMESPACE`; a project
  materialization writes into the organization's namespace with a
  `p<sha8>-<graphId>-<nodeId>` prefix that is not knowable at plan time, so an
  explicit name list could not be rendered. The namespace boundary is the control,
  which is exactly why the grant stays namespaced: org A's publisher must not be able
  to apply an Agent into org B's atespace.

### 7.1 What the repo provisions, and what it does not

`deploy/gcp/terraform-substrate-gke/kagent_rbac.tf` renders the Role **and** its
RoleBinding for every atespace in `local.kagent_grant_spaces` — the union of the
namespaces bound in `var.tenant_bindings` and the names declared in
`var.kagent_publisher_namespaces` — gated on `var.kagent_enabled` (default
`false`). Both objects fan over that one local, so a publish can never apply an
Agent into a namespace whose RoleBinding was skipped. The declared half is not
belt-and-braces: most live tenants are absent from `tenant_bindings`, because their
atespace is settled at first login by the provisioner over ateapi and this root will
not adopt a namespace it did not create. `.github/workflows/deploy.yml` fills that
list from the values of `SUBSTRATE_ATESPACE_BY_ORG`, so the grant follows the
namespace as the deployment resolves it rather than as terraform happens to own it.
The subject is a `User`, not a `ServiceAccount`: the control plane reaches GKE
through Workload Identity Federation, and the auth webhook presents the GCP service
account's email as its Kubernetes username — a `kind: ServiceAccount` subject names a
Kubernetes-native SA in the binding's own namespace, binds nothing, and still plans
clean. Empty `kagent_publisher_user` derives `substrate_token_creator_user`, the
identity the substrate workflow already federates as.

Because the grant is an identity match and not a namespace one, the acceptance check
after enabling is `kubectl auth can-i create agents.api.kagent.dev -n <atespace>
--as=<publisher-user>`. A Role in the right namespace bound to a name the webhook does
not actually present returns `yes` from nothing and `403` from the publish.

Still an operator decision, and still not written by terraform: **the credential
itself**. Nothing in `deploy/gcp` puts a Kubernetes token, kubeconfig, or provider key
into a workflow document, a plan, or an agent container's env — the grant says the
identity *may* apply Agents; the token it presents comes from the mount named by
`KAGENT_TOKEN_FILE`. `docs/GCP_DEPLOY.md` states the requirement for a cluster outside
this root, where the Role is not provisioned: until it exists, publishes against a
configured cluster answer `502` with the API server's refusal, and
`GET /kagent/capabilities` reports the same failure instead of looking unconfigured.

### 7.2 The demo read

`GET /api/workflows` with no session is the one workflow route outside
`requireAuthenticated()`. It is deliberately a **read of a projection**, not a role:

- it answers `demoSurface()` (`packages/shared-core/src/workflow/demo.js`), built from
  the shipped fixtures or the stored lane, and marked `locked`/`readOnly` with
  `canEdit: false` on every graph;
- it never touches a tenant root, so there is no org id to validate and nothing to
  leak across tenants — an anonymous caller has no workspace to be routed into;
- it provisions and mutates nothing: the `demo` namespace is reported as display state
  only, and the write routes (`POST`, `PUT`, `DELETE`, `/import`, `/reset`,
  `/:id/materialize`, `/runtime/ensure`, `/global/:id`) all stay behind
  `requireAuthenticated() + requirePermission('workspace') +
  requireOrganizationContext()`.

`publicAuthConfig()` therefore grants `publicPermissions: { workspace: 'read' }` and
`publicWorkflows: 'demo'` — the browser's `permissions.js` mirrors that so the nav
entry and the route match what the gateway will actually answer. Never widen the
public level beyond `read`: `workspace: 'write'` would put every mutating workflow
route behind nothing more than an org header.

## Related documents

- [`WORKFLOWS_DATABASE_DESIGN.md`](./WORKFLOWS_DATABASE_DESIGN.md) — where each of these facts is persisted
- [`WORKFLOWS_APPLICATION_FLOW.md`](./WORKFLOWS_APPLICATION_FLOW.md) — the request path they govern
- [`ACCESS_MODEL.md`](./ACCESS_MODEL.md) — the platform-wide role/permission model
- [`FIRESTORE_STRUCTURE.md`](./FIRESTORE_STRUCTURE.md) — store roots and backend routing
