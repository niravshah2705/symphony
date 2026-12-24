# kagent Git-backed sandbox on the local kind cluster — apply, test, and the gates (two reach `Ready`, a third blocks the E2E)

First reproduced on `kind-flexprice-local` on 2026-12-15 against kagent **1.0.0**: a `code-runner`
Agent that, per request, creates a kagent **Sandbox** from a digest-pinned gVisor pool, gets a GitHub
repo at `/data/workspace`, runs commands, and tears the sandbox down — built on the org's existing
qoder Harness (the script reads that image digest off the live Harness, so it moves:
`qoder-runtime@sha256:b0ee1bc8…` on 2026-12-15, `…@sha256:825ed43a…` on 2026-12-24) and qoder
`ModelConfig`. The fleet now pins chart **1.1.0** + CRDs **1.1.0**, the release that added the baked Git
workspace this demo uses by default (§3). Re-run against 1.1.0 on 2026-12-24: the CR layer and every
object reached `Ready` — `SandboxTemplate Ready=True (Prepared)`, `Agent Ready=True (ActorTemplate golden
snapshot is ready)`, `spec.workspace` survived the apply and produced a snapshot that already holds the
checkout (§3, §7b) — but **the model-driven E2E still does not run**: `invoke_agent` returns
`TASK_STATE_FAILED` / *Harness runtime execution failed*, so the agent never reaches a tool call. What
that means changed, though: the blocker is now the harness actor coming up, not proof about tool binding,
and the sandbox itself is fully usable through the controller's MCP API (§7b). Both halves are stated,
not papered over.

Everything is driven by two files:

| File | Role |
|---|---|
| `fleet-local/scripts/kagent-sandbox-local.sh` | reads the live org's Harness/WorkerPool, detects the workspace capability, stamps the template, applies, pins the controller guest image, waits for `Ready` |
| `fleet-local/deploy/kagent-sandbox/sandbox-git.yaml` | the **template** (5 objects, `__TOKENS__`) — never `kubectl apply` it directly |

The rendered manifest lands in `fleet-local/build/kagent-sandbox/sandbox-git.local.yaml`
(gitignored, disposable).

## 1. Prerequisites and org-scoping

- A kind cluster with the fleet-local stack up: kagent 1.1.0 controller + CRDs 1.1.0
  (`sandboxtemplates.api.kagent.dev` carrying `spec.workspace`, `egresspolicies.api.kagent.dev`
  present), Substrate (`ate.dev/v1` `WorkerPool`), the org onboarding done. `setup/s07-kagent.sh`
  installs those pins and asserts the `spec.workspace` field exists, so a stale chart cannot leave
  this demo silently pruning the checkout. On a cluster that already runs 1.0.x, upgrade it in place
  first: [`KAGENT_1_1_0_MIGRATION.md`](./KAGENT_1_1_0_MIGRATION.md).
- The org's **qoder Harness** exists in the namespace and its `WorkerPool` is up. Default org is
  `1e4d68f4-4434-43f0-a970-4634fcde0723` → namespace `tenant-common`,
  `harness-qoder-1e4d68f4`, `model-qoder-1e4d68f4`, source pool `pool-common`,
  snapshot root `s3://ate-snapshots/1e4d68f4-4434-43f0-a970-4634fcde0723/`.
- Object names are org-scoped with the 8-char org short (`…-qoder-1e4d68f4`, `egress-git-1e4d68f4`,
  `pool-sandbox-1e4d68f4`) to match onboarding's `tenant-common` convention.

The script discovers the live image / pool / snapshot / serviceAccount / sandboxClass from the
org's Harness and source pool rather than hardcoding them, so a re-deployed org never leaves the
manifest pointing at a stale digest.

## 2. Run it

```bash
# public repo, default org
bash fleet-local/scripts/kagent-sandbox-local.sh

# private repo: the token is injected by the egress policy, never into the workload env
GIT_URL=https://github.com/you/private.git GIT_REF=main GIT_TOKEN=ghp_xxx \
  bash fleet-local/scripts/kagent-sandbox-local.sh

# render only (no apply) / tear down
APPLY=0 bash fleet-local/scripts/kagent-sandbox-local.sh
DESTROY=1 bash fleet-local/scripts/kagent-sandbox-local.sh
```

Knobs (env): `KUBE_CONTEXT`, `NAMESPACE`, `ORG_ID`, `HARNESS`, `MODEL_CONFIG`, `SANDBOX_IMAGE`,
`WORKER_POOL`, `SANDBOX_POOL`, `SANDBOX_POOL_REPLICAS` (default 2), `GUEST_IMAGE`,
`SANDBOX_GUEST_IMAGE`, `SNAPSHOT`, `GIT_URL`, `GIT_REF`, `GIT_TOKEN`, and `WORKSPACE`
(`auto` = bake when the CRD supports it, `1` = require the baked path and fail if unavailable,
`0` = force the runtime clone).

The apply brings up five objects, in dependency order (six for a private repo: the git `Secret` is
applied first, before the template that references it):
`RemoteMCPServer/kagent-api` (org-ns pointer to the controller MCP) → `EgressPolicy/egress-git-*`
→ `WorkerPool/pool-sandbox-*` (digest-pinned guest) → `SandboxTemplate/repo-qoder-*` →
`Agent/code-runner-qoder-*`.

## 3. The baked `spec.workspace` path, and the clone fallback that stays

kagent **v1.1.0** (released 2026-12-18, `feat: add Git workspace sources for agents and sandboxes`,
PR #3345; v1.1.1 is current) added `SandboxTemplate.spec.workspace.repositories`. Fleet-local pins
chart `kagent` **1.1.0** + `kagent-crds` **1.1.0** (`fleet-local/scripts/setup/s07-kagent.sh`,
cross-pinned in `deploy/gcp/terraform-kagent` and claimed in
[`KAGENT_LOCAL_TO_GKE.md`](./KAGENT_LOCAL_TO_GKE.md) §1), so the tutorial's "bake the checkout into
the template" path is what this demo uses by default — **and that is now measured on a live cluster, not
just offline**: after the 2026-12-24 upgrade the applied `SandboxTemplate` kept its `spec.workspace`
block, the preparation process was handed `--workspace-source={"url":…}` / `--workspace=/data/workspace`,
and a sandbox resumed from the resulting snapshot already contained the checkout (§7b, and
[`KAGENT_1_1_0_MIGRATION.md`](./KAGENT_1_1_0_MIGRATION.md) §3). The script renders, between `env:` and
`substrate:`:

```yaml
spec:
  workspace:
    repositories:
      - url: "https://github.com/octocat/Hello-World.git"
        ref: "HEAD"
        credentialRef: { name: git-token-<short>, key: authorization }  # private repos only
```

Preparation clones that repository directly into `/data/workspace` **before** the golden snapshot is
frozen, so the checkout is part of the snapshot the sandbox resumes from. The Agent's system prompt
follows the same decision: on the baked path it is told the workspace is already there and to confirm
it with `git -C /data/workspace rev-parse HEAD` instead of cloning again.

**Why the runtime `git clone` path is still in the template.** One reason is a choice, the other is
the reason it must not be deleted. `WORKSPACE=0` selects it deliberately — for a ref the CRD will not
accept, a scheme other than plain HTTPS, or a repository that must be cloned *after* the snapshot.
But it is also the only safe reading of a **pre-1.1.0** cluster, where the same block is not rejected
but *removed*: the `sandboxtemplates` CRD is a structural schema with **zero**
`x-kubernetes-preserve-unknown-fields` entries, so an unknown `spec.workspace` is pruned at apply,
`kubectl` reports success, and the sandbox boots with an empty `/data/workspace` — the tutorial's
"never reaches Ready / repo missing" failure in disguise. So the script asks the cluster, not a
version string:

```bash
kubectl get crd sandboxtemplates.api.kagent.dev -o jsonpath=\
'{.spec.versions[*].schema.openAPIV3Schema.properties.spec.properties.workspace}'   # empty == no baked workspace
```

The probe is a captured exact schema path, not `kubectl ... -o yaml | grep -q workspace:`: the script
runs under `set -o pipefail`, so a grep exiting on its first match can kill kubectl mid-write and turn
a present field into a silent "absent" (the trap `setup/s07-kagent.sh` documents for its own gates), and
a whole-object grep would also match the word `workspace` inside field descriptions.

`WORKSPACE=auto` (the default) bakes when the field exists and clones when it does, `WORKSPACE=1`
demands the baked path and **dies** with the fix (bring `kagent-crds` to ≥ 1.1.0 via setup step 7)
rather than silently downgrading, `WORKSPACE=0` forces the clone. Each branch prints which path it
took. Both blocks render through the same two template tokens — `__WORKSPACE_BLOCK__` (empty in clone
mode) and `__WORKSPACE_PROMPT__` — so a template edit cannot leave the manifest and the prompt
disagreeing about whether the checkout exists.

The CRD's own constraints are pre-checked in the script so a bad input names the field instead of
surfacing a CEL error at apply: `repositories` takes **at most one** entry and each entry **requires**
`url` + `ref`; `url` must match `^https://[^[:space:]@?#]+$` (no `user:token@`, no query) up to 2048
chars; `ref` must match `^[A-Za-z0-9][A-Za-z0-9._/-]*$` up to 256 (a branch, tag, or full commit SHA —
not `refs/pull/1/head`, which is a `WORKSPACE=0` case). And at most one of `credentialRef` /
`credentialProvider` may be set. The second of those is the tutorial's shape and stays unused here on
purpose: it names a provider **registered with the egress gateway**, which this cluster has none of —
see §4.

The same `GitWorkspaceSource` also landed on **`Agent.spec.workspace`** in 1.1.0, with the identical
item schema; the difference is only whose workspace gets baked (the agent's own harness workspace vs
the sandbox's `/data/workspace`). This demo declares it on the SandboxTemplate because the repository
is what the sandbox runs, and leaves the Agent field unset — the two are independent sources, not one
inherited from the other.

## 4. Private repo credential = two paths, both outside the sandbox

A private repository needs credentials **twice, at different times, in different formats** — and the
reason both are worth reading carefully is that a mistake in either is not a validation error. The
schema is structural with no `additionalProperties: false` and no `x-kubernetes-preserve-unknown-fields`,
so a `credentialRef` that YAML attaches to the wrong level is *pruned*: the apply succeeds, nothing
rejects the object, and the failure only shows up later as a preparation that could not authenticate.
The script builds the block at the repository item's own indent for exactly that reason (the comment
at `kagent-sandbox-local.sh` records it).

| Secret key | Value stored | Read by | Authorizes |
|---|---|---|---|
| `authorization` | complete header value, `Basic <b64>` | `SandboxTemplate.spec.workspace.repositories[].credentialRef` | the preparation checkout, and nothing after it |
| `basic` | bare base64 of `x-access-token:<TOKEN>` | `EgressPolicy.spec.destinations[].authentication.secretKeyRef` (+ `prefix: "Basic "`) | every runtime request — `git fetch`, `git push`, `api.github.com` |

The script writes both keys into the one `Secret/git-token-<short>`: `credentialRef` demands the
*complete* Authorization value, while egress `secretKeyRef` stores the bare base64 and prepends the
prefix itself. Same token, two encodings, hence two keys.

Both are substituted by the **actor egress outside the gVisor sandbox**, so the token never enters the
workload env, the `GIT_URL` the agent runs, or the frozen snapshot — the repo's standing
egress-isolation invariant (`CLAUDE.md` §3), applied to the demo. `github.com` also opens
`api.github.com`, `codeload.github.com`, and `objects.githubusercontent.com`; only the primary clone
host carries the credential.

Consequences worth keeping in mind when editing:

- An `EgressPolicy` is **mandatory on both paths**, not a leftover of the clone workaround —
  `credentialRef` authorizes nothing after preparation, so a baked-workspace sandbox that later
  `git fetch`es needs the egress grant. Conversely a `WORKSPACE=0` run needs only `basic`; the script
  still writes `authorization`, which is harmless and keeps one `GIT_TOKEN=…` invocation valid under
  either value.
- On 1.1.0 the credential *source* is no longer k8s-only: `destinations[].authentication` gained
  `credentialProvider {name, path}` (alongside the new `rules[]`, 1–16 placeholder-header injections
  per destination) and so did the workspace repository item. Both need a provider registered with the
  egress gateway, and kagent explicitly does not validate that the provider or credential exists — a
  wrong name is a runtime auth failure, not an apply failure. This demo therefore stays on
  `Secret`-sourced credentials, which are checkable with `kubectl`.
- The `credentialRef` CEL rule is `has(self.name) && self.name != '' && self.key != '' &&
  (!has(self.optional) || !self.optional)` — an `optional: true` reference is rejected, so a
  credential-bearing workspace cannot quietly prepare without one.

## 5. The two non-obvious gates between "applied" and `Ready`

Both cost real debugging time; both are baked into the script/template now.

### 5a. 🔴 WorkerPool must carry the `kagent.dev/worker-pool-*` discovery labels

**Symptom:** `SandboxTemplate` stuck at `Ready=False (Preparing: Waiting for the prepared sandbox
snapshot)`, and `ate-api-server` logs, every ~20 s:

```
Failed to reconcile actor template, requeueing … err="while resuming golden actor:
workflow failed at step AssignWorker: no worker has room for the actor"
```

**Cause:** the golden snapshot's `ActorTemplate` selects its worker by
`worker_selector.match_labels = {kagent.dev/worker-pool-name, kagent.dev/worker-pool-namespace}`.
kagent discovers a pool by those two **metadata labels** (the same pair `pool-common` carries —
`fleet-local/deploy/tenant-common/pool.yaml:26-31`). A WorkerPool created without them matches zero
workers, and the substrate surfaces "zero matching workers" as "no worker has room." Scaling
`replicas` alone does NOT fix it — the selector never points at the pods regardless of count.

**Fix:** stamp the labels onto the pool metadata (template + script now do this):

```yaml
metadata:
  name: pool-sandbox-<short>
  labels:
    kagent.dev/worker-pool-name: pool-sandbox-<short>
    kagent.dev/worker-pool-namespace: <ns>
```

After adding them the SandboxTemplate flips to `Ready=True (Prepared)` on the next reconcile
(≈15 s). The `replicas: 2` default is belt-and-braces so a single 1 CPU / 1 Gi golden actor always
has a home while its worker pod boots.

### 5b. 🔴 Sandbox guest image must be digest-pinned

**Symptom:** `SandboxTemplate` `Ready=False (PreparationFailed: … sandbox workload and guest
images must be pinned by sha256 digest)`.

**Cause:** two images are involved and both must be `@sha256`, not a tag: (1) the pool's
`workerImage` (`pool-common` runs a tag `…:v1.0.0`, which Harnesses tolerate and sandboxes reject),
and (2) the controller's `config.sandboxes.guestImage`, which the chart installs **empty** (no
packaged default). An empty or tag-pinned guest rejects every SandboxTemplate compile.

**Fix:** two places, and the split matters. A fresh install pins it declaratively:
`fleet-local/deploy/kagent/values-base.yaml` sets
`config.sandboxes.guestImage: ghcr.io/kagent-dev/kagent/sandbox-guest@sha256:fd736fb7…` (the 1.1.0
guest digest, matching the controller image chart 1.1.0 renders) so `setup/s07-kagent.sh` produces a
controller that can compile a SandboxTemplate with no patch round. The digest lives in the install
values rather than only in a runtime patch so a later `helm upgrade --reuse-values` cannot revert it.
For a release installed before that — or a drifted ConfigMap — the script is the repair path: it
(a) resolves the running worker image's digest into a dedicated `pool-sandbox-<short>` pool, and
(b) patches `cm/kagent-controller` `controller.yaml` `sandboxes.guestImage` to the same digest
(override with `SANDBOX_GUEST_IMAGE` if you mirror registries), restarting the controller only when
the value actually changes. `GUEST_IMAGE=` overrides the pool worker digest directly.

## 6. Model + harness reuse keeps billing on the wired path

The Agent references the org's existing `harness-qoder-<short>` and `model-qoder-<short>`, so LLM
egress/billing stay on the already-provisioned qoder/LiteLLM path; only the behavior (clone + run in
a sandbox) differs. Its `EgressPolicy` reuses `egress-qoder-<short>` (and `egress-otel-<short>`
only if that policy exists — a policy nothing references is a dead credential grant).

## 7. How to test — and the local tool-binding caveat

> **Version caveat for everything measured below.** The `Ready` states, the CLI failures and the
> tool-binding diagnosis in this section were measured against kagent controller **1.0.0** + `kagent`
> CLI **1.0.0** on 2026-12-15. After the pins moved to 1.1.0 the section was re-run (2026-12-24) and
> **only part of it could be re-measured**: `invoke_agent` for `code-runner-qoder-1e4d68f4` now returns
> `TASK_STATE_FAILED` / *Harness runtime execution failed* (twice, deterministically) before any turn
> runs, so the tool-enumeration evidence below — a model turn that listed its tools and was missing the
> 9 `*_sandbox` ones — was **not** reproducible on 1.1.0 and stays a 1.0.0 measurement. What *is* newly
> established on 1.1.0 is that the failure is upstream of MCP: the cluster's agent-side `ActorTemplate`s
> were requeuing every 20s (`no worker has room for the actor`, and for a sibling `wakeup probe for
> "kagent" never returned 200 within 30s`) right after a cold boot, so the harness actor never got to
> the point where it could or could not dial `/mcp`. Do not upgrade-and-assume this gap moved: nothing
> in the 1.1.0 CRD diff addresses trusted-proxy MCP discovery either. Meanwhile the **sandbox half is
> fully drivable without the harness** — see §7b — which is how the baked workspace got proven.

**Recommended path: the kagent UI** (it carries the caller creds into the agent session):

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-ui 18080:8080
# open http://localhost:18080 → agent "code-runner-qoder-1e4d68f4" (ns tenant-common)
# baked workspace (WORKSPACE default): "print the checked-out commit in /data/workspace,
#   show its git log, run main.py if present"
# clone fallback (WORKSPACE=0):        "clone $GIT_URL into /data/workspace, print the
#   checked-out commit, run main.py if present"
```

**`kagent sandbox` CLI — the verbs exist, the auth does not (measured 2026-12-24).** A first glance at
the installed binary (`/usr/local/bin/kagent`, `{"kagent_version":"1.0.0","git_commit":"a08cde7"}`) makes
this look like the obvious test route: `kagent sandbox templates`, `create TEMPLATE --request-id ID --ttl`,
and `exec ID -- COMMAND [ARG...]` (whose `--cwd` already defaults to `/data/workspace`) are all present.
Against this controller every one of them fails at the transport's first hop:

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-controller 8083:8083 &
kagent sandbox templates -n tenant-common --api-url http://localhost:8083
# Error: rpc error: code = Unauthenticated desc = invalid credentials
kagent agent list -n tenant-common --api-url http://localhost:8083    # same
# controller log: "/kagent.api.v1.SandboxTemplateService/ListSandboxTemplates" grpc_code=Unauthenticated
```

It is not a sandbox-only quirk (`agent list` fails identically) and not an identity-selection problem
(`--user-id` changes nothing). `trusted-proxy` demands a Bearer JWT carrying the `email` claim, and the
CLI has no way to be given one: `kagent config view --component cli` exposes only
`connection.{apiUrl,gatewayUrl,namespace,userId,timeout}` — no token, key-file, or credential path, and
no `KAGENT_*` environment override exists in the binary. So the CLI cannot drive a trusted-proxy
controller at all. The UI path above works because kagent-ui's nginx fronts oauth2-proxy and supplies the
identity header; the raw-MCP curl below works only because it hand-forges the JWT. Do not spend time on
the CLI until either the chart gains a `server.auth.mode` it can satisfy or it grows a token flag.

**CLI over MCP** — this controller runs `server.auth.mode=trusted-proxy`, so raw `curl` to
`/mcp` needs a forwarded JWT carrying the `email` claim (`alg:none` is accepted over loopback —
you are the trusted proxy). MCP args must nest under `params.arguments` (the flat shape returns
`unknown tool ""`). Then `create_session` returns a **string** `session_id` that `invoke_agent`
takes as a string:

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-controller 8083:8083 &
JWT=<forged alg:none JWT: {"email":"admin@example.com","exp":…}>
curl -s -X POST http://localhost:8083/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H "authorization: Bearer $JWT" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_session","arguments":{"agent":{"name":"code-runner-qoder-1e4d68f4","namespace":"tenant-common"}}}}'
# then invoke_agent with {"session_id":"<string>","message":"…"}
```

> **Caveat, re-measured with logs on 2026-12-15.** Driving `invoke_agent` via the CLI above runs
> the model turn correctly, but the agent has **0 sandbox tools**, so `create_sandbox` /
> `start_sandbox_process` never bind and the git-clone step cannot execute. The earlier draft blamed
> the trusted-proxy auth hop; the egress-gateway and controller logs **disprove that** and pin the
> real cause.
>
> During a turn the qoder actor dials `kagent-controller.kagent.svc:8083` through the
> `substrateEgress` gateway, and the gateway logs the calls as **HTTP 200** — but only for
> `/kagent.runtime.v1.TaskStoreService/{UpdateTask,SettleTask}`. **There is no `/mcp` request from
> the actor at all** (not a 401, not any attempt). The model's own tool enumeration confirms it: the
> live list carries its local MCP meta-tools (`mcp_list`, `mcp_get`, `mcp_call`) and the standard
> agent-builder set, and explicitly *none* of the 9 `*_sandbox` tools the Agent's
> `tools[].mcp.server: kagent-api` references. So the failure is not "the actor reached `/mcp` and
> was rejected" — it is that **the qoder BYO runtime never initiates control-plane MCP discovery**,
> and the only other path (controller-side discovery, which would push the tool list down) is
> `kagent.dev/discovery=disabled` precisely because the controller dialing its own loopback `/mcp`
> carries no forwarded JWT → `DiscoveryFailed … calling "initialize": Unauthorized` (measured).
> Neither half binds the tools, and this is a **kagent-1.0.0 seam between a trusted-proxy controller
> and a BYO harness**, not a CR misconfiguration: the CR layer is fully healthy — every condition is
> `True` including `ResolvedRefs` (the controller resolved the `kagent-api` reference and all 9 tool
> names) and `Ready` (golden snapshot), the pool boots, the template compiles.
>
> **What would actually close it (both out of scope for a single-org demo):** (a) make the controller
> trust its own loopback `/mcp` so server-side discovery succeeds — a *shared* `kagent-controller`
> auth change that affects every tenant; or (b) hand the BYO harness a dialable `kagent-api` MCP
> server entry whose `Authorization` the substrate egress injects with an actor JWT the controller
> `/mcp` accepts (an `actorJwt.audiences`/harness-config change — the CRD reserves only
> `kagent-runtime`, so `kagent-bootstrap`/`substrate-gateway` are legal audience values, but the qoder
> runtime still has to be told to dial the server, which is a runtime-image/harness change). Adding
> `spec.actorJwt` to our own `tenant-common/kagent-api` alone does not help: with discovery disabled
> the runtime receives no server entry to attach the token to, and the logs show it never dials
> `/mcp` regardless. Until one of those lands, this sandbox runs **model-only** on this cluster — the
> agent reasons and can shell inside its own worker, but cannot drive the sandbox tool surface.

The repo's proven MCP run in [`SUBSTRATE_KAGENT_LOCAL.md`](./SUBSTRATE_KAGENT_LOCAL.md) §7 drove a
**model-only** agent (`org-nirav-worker` → LiteLLM mock); it never called `create_sandbox`, so a
passing §7 does NOT imply the sandbox-tool path is wired.

### 7a. This agent is deliberately NOT in the fleet SPA — and labels cannot fix that

Drive it from the **kagent UI** (`svc/kagent-ui`), not the Fleet product UI. The Fleet "agents/models"
picker is *never* a `kubectl get agents` by label: `GET /api/orgs/:orgId/projects/:projectId/models`
(`apps/control-plane/src/routes/chat.ts`) renders `chatModels` = the live `config.modelCatalog`
∩ non-`experimental` rows ∩ the model ids parsed back out of the **onboarding record**
(`onboarding_states.agent.result.agentNames`, via `agentModel(name)`, which only understands the
shape `agent-<model>-worker[-<token8>]`). See `apps/control-plane/src/onboarding/availability.ts`,
`steps/agent.ts`, and `names.ts:167,206-229`. Tenancy labels (`fleet.local/org-id`,
`kagent.dev/tenant`, …) are stamped by the `kagent-tenant` Helm chart and are used elsewhere (Secrets
/egress status), but **no listing path selects Agents by them** — so adding labels to a hand-created
Agent does not make it appear.

The direction of the filter is what makes a DB-only fix impossible: `chat.ts:52` passes
`config.modelCatalog` as the universe and the tenant's `available` set only **intersects** it
(`catalog.filter(...).filter(m => installed.has(m.id))`). `available` can *remove* rows, never *add*
one. So no edit to `onboarding_states`, the org row, or the cluster can surface a model the global
`FLEET_MODELS` catalog does not already list — the picker's domain is fixed at BFF boot. A
"targeted, single-org, don't-touch-the-shared-catalog" route therefore **cannot** reach the Fleet SPA:
visibility there necessarily requires a (shared, checked-in) `FLEET_MODELS` row. The intended demo
answer is the **kagent UI** (which *is* a plain per-namespace `kubectl get agents`), not the Fleet SPA.

Consequence: this script's `code-runner-qoder-1e4d68f4` — created out-of-band, no `agent-*-*worker*`
name, no catalog row, not in the onboarding record — is invisible to the Fleet SPA by construction, and
that is intended for a demo. To make a sandbox/code-runner agent a *first-class* tenant agent you must
go through the product path, not `kubectl apply`: (1) add a non-experimental `FLEET_MODELS` row
(`deploy/bff/configmap.yaml`) with a unique `id` + valid `runtime`/`model`; (2) let the `kagent-tenant`
chart render `agent-<id>-worker-<token8>` (the chart registers `webfetch`, `a2ui-tools`,
`markitdown-mcp`, plus `claude-mem`/`decision` when wired — each behind its own `pluginOn()` gate, so
the first three arrive by default (claude-mem additionally needs `claudeMemUrl`, decision a
`decisionHook` catalog row) and any of them can be declined per org. The first two are then *bound*
on every template; `markitdown-mcp` is registered-but-unbound so a workflow opts in, and that second
shape is exactly what a sandbox tool server would want. Either way it needs a constant in
`packages/shared/src/index.ts`, a `PLUGIN_CATALOG` row for the gate, an entry in the `mcp[]` render
list, and — only if agents should inherit it — one in `templates[].mcp`);
(3) re-run the workflow+agent onboarding steps so the record is written; (4) still resolve the §7
trusted-proxy tool-binding gap. That is a multi-tenant onboarding change, so it is scoped out here.

### 7b. The sandbox tools DO bind — over the controller's own MCP endpoint

§7's gap is about the **harness** binding sandbox tools into a model turn. It does not mean the sandbox
is undrivable: the controller exposes all 27 tools to any MCP client that presents the forwarded JWT, and
that path was proven end-to-end on kagent **1.1.0** on 2026-12-24 without a model call, so it is the
route to use while §7 stands — and the route that verified `spec.workspace` (§3):

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-controller 8083:8083 &
JWT=<forged alg:none JWT, same as §7>
# tools/list -> create_sandbox, start_sandbox_process, read_sandbox_outputs, read_sandbox_file,
# write_sandbox_file, kill_sandbox_process, suspend/resume/get/list_sandbox(es), delete_sandbox
curl -s -X POST http://localhost:8083/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H "authorization: Bearer $JWT" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_sandbox","arguments":{
       "namespace":"tenant-common","template":"repo-qoder-1e4d68f4","request_id":"ws-proof-1","ttl_seconds":600}}}'
#   -> state RUNTIME_STATE_READY, i.e. it resumed from the golden snapshot rather than booting
```

`create_sandbox` requires `namespace` + `template` + a **`request_id`** (an idempotency key the tool
schema demands — a retried call with the same key returns the same sandbox); `start_sandbox_process`
takes `command` as an **argv array** and says so in its schema: use `["sh","-c","…"]` when you need
shell syntax, and outputs come back as `stdout_base64`/`stderr_base64` from `read_sandbox_outputs`.
What this proved about the workspace: the new sandbox had `README` + `.git` in `/data/workspace`,
`git rev-parse HEAD` = `7fd1a60b01f91b314f59955a4e4d4e80d8edf11d`, `remote -v` = the template URL, and
file mtimes in the **preparation** minute — so the checkout came from the snapshot, not from a clone the
sandbox performed. Full command sequence and the failure modes:
[`KAGENT_1_1_0_MIGRATION.md`](./KAGENT_1_1_0_MIGRATION.md) §3b. One schema quirk worth knowing before you
script against it: `list_sandboxes` accepts **no** `namespace` argument (`additionalProperties: false`, so
passing one returns `unexpected additional properties ["namespace"]` and the tool result is an error, not a
list) — it scopes by the caller's identity, and after `delete_sandbox` it correctly returns
`{"sandboxes":[]}`.

## 8. Teardown

```bash
DESTROY=1 bash fleet-local/scripts/kagent-sandbox-local.sh   # deletes the agent, template, pool,
                                                             # egress, remotemcpserver (+ git secret)
```

## 9. Security note for anyone running this

The `GIT_TOKEN` you pass is written into `Secret/git-token-<short>` (both keys, §4) and injected
outside the sandbox. On the baked-workspace path there is one more reader than the clone path had:
the controller's preparation step resolves `credentialRef` and uses that header for its own clone, so
the Secret must exist **before** the SandboxTemplate compiles and it must stay in the namespace for as
long as a new instance may be prepared from that template. It never lands in the snapshot — the
checkout does, the header does not. Treat any token pasted into a shell history or chat as exposed —
**rotate it** at github.com → Settings → Developer settings → Personal access tokens, then re-run the
script with `GIT_TOKEN=<new>`. The rendered `build/…sandbox-git.local.yaml` references the secret by
name and carries no token value.
