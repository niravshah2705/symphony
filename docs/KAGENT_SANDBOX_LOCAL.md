# kagent Git-backed sandbox on the local kind cluster — apply, test, and the gates (two reach `Ready`, a third blocks the E2E)

Reproduced on `kind-flexprice-local` on 2026-12-15: a `code-runner` Agent that, per request,
is meant to create a kagent **Sandbox** from a digest-pinned gVisor pool, clone a private GitHub
repo into `/data/workspace`, run commands, and tear the sandbox down — built on the org's existing
qoder Harness (`qoder-runtime@sha256:b0ee1bc8…`) and qoder `ModelConfig`. Every object reaches
`Ready` and the CR layer is fully resolved. **The E2E clone does not run on this cluster**: the 9
sandbox tools never bind to the agent because the BYO qoder runtime never dials the controller's
`/mcp` (§7, log-measured) — the agent runs model-only here. That gap is stated, not papered over.

Everything is driven by two files:

| File | Role |
|---|---|
| `fleet-local/scripts/kagent-sandbox-local.sh` | reads the live org's Harness/WorkerPool, stamps the template, applies, pins the controller guest image, waits for `Ready` |
| `fleet-local/deploy/kagent-sandbox/sandbox-git.yaml` | the **template** (5 objects, `__TOKENS__`) — never `kubectl apply` it directly |

The rendered manifest lands in `fleet-local/build/kagent-sandbox/sandbox-git.local.yaml`
(gitignored, disposable).

## 1. Prerequisites and org-scoping

- A kind cluster with the fleet-local stack up: kagent 1.0.0 controller + CRDs 1.0.1
  (`sandboxtemplates.api.kagent.dev`, `egresspolicies.api.kagent.dev` present), Substrate
  (`ate.dev/v1` `WorkerPool`), the org onboarding done.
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
`SANDBOX_GUEST_IMAGE`, `SNAPSHOT`, `GIT_URL`, `GIT_REF`, `GIT_TOKEN`.

The apply brings up five objects, in dependency order:
`RemoteMCPServer/kagent-api` (org-ns pointer to the controller MCP) → `EgressPolicy/egress-git-*`
→ `WorkerPool/pool-sandbox-*` (digest-pinned guest) → `SandboxTemplate/repo-qoder-*` →
`Agent/code-runner-qoder-*`.

## 3. Why runtime `git clone`, not `spec.workspace`

The kagent tutorial's "bake the checkout into the template" path uses
`SandboxTemplate.spec.workspace.repositories`. **The installed CRD (kagent 1.0.0) has no
`spec.workspace`** — its spec is `{egressPolicyRefs, env, substrate, workload}` only. `kubectl`
silently prunes an unknown field, so that path yields an empty `/data/workspace` (the tutorial's
own "never reaches Ready / repo missing" failure, in disguise). This manifest reaches the same
end state the runtime-clone way: the sandbox image is qoder-runtime (it carries `git`), an
`EgressPolicy` opens the git host, and the Agent's system prompt runs
`git clone … /data/workspace` as its first sandbox step. The script warns on a CRD without
`spec.workspace` so the substitution is explicit, not silent.

**Which kagent actually has it (re-measured 2026-12-24, `kind-flexprice-local`).** The tutorial is
not wrong, it is *ahead*: Git workspace sources land upstream in **kagent v1.1.0** (released
2026-12-18, `feat: add Git workspace sources for agents and sandboxes`, PR #3345; v1.1.1 is current),
while this fleet pins chart `kagent` **1.0.0** + `kagent-crds` **1.0.1**
(`fleet-local/scripts/setup/s07-kagent.sh`, cross-pinned in `deploy/gcp/terraform-kagent` and claimed
in [`KAGENT_LOCAL_TO_GKE.md`](./KAGENT_LOCAL_TO_GKE.md) §1). The pruning is therefore silent, not
loud: the CRD is a structural schema with **zero** `x-kubernetes-preserve-unknown-fields` entries, so
`spec.workspace` is dropped at apply time and no webhook rejects it.

The same version gap kills the tutorial's credential story on both resources. A grep of the live
`sandboxtemplates` CRD for `workspace|repositories|credentialProvider|credentialRef` returns nothing,
and `egresspolicies` has no `credentialProvider` either — its only auth shape is
`spec.destinations[].authentication = {header (required), prefix, secretKeyRef, actorJwt}`. So §4's
`authentication.secretKeyRef` grant is not a simplification of the tutorial's
`credentialProvider: {name, path}`; it is the **only** credential path this CRD compiles. Note the
inverted semantics worth knowing when reading upstream: the tutorial's credential applies during
template *preparation*, whereas ours applies on every *runtime* request — which is what makes a later
`git fetch`/`push` work, and is why an `EgressPolicy` is mandatory here rather than merely recommended.

## 4. Private repo credential = egress-injected, never in env

For a private repo the script writes `Secret/git-token-<short>` holding
`basic = base64("x-access-token:<TOKEN>")` and attaches an `authorization: Basic` grant sourced
from that secret to the **primary** git-host destination in the `EgressPolicy`. The actor egress
injects the header OUTSIDE the gVisor sandbox, so the token never enters the workload env or the
frozen snapshot — this is the repo's standing egress-isolation invariant (`packages/shared` egress
docs), applied to the demo. `github.com` also opens `api.github.com`, `codeload.github.com`,
`objects.githubusercontent.com`; only the primary clone host carries the credential.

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

**Fix:** the script (a) resolves the running worker image's digest into a dedicated
`pool-sandbox-<short>` pool, and (b) patches `cm/kagent-controller` `controller.yaml`
`sandboxes.guestImage` to the digest-pinned `ghcr.io/kagent-dev/kagent/sandbox-guest@sha256:3548…`
(override with `SANDBOX_GUEST_IMAGE` if you mirror registries), restarting the controller only when
the value actually changes. `GUEST_IMAGE=` overrides the pool worker digest directly.

## 6. Model + harness reuse keeps billing on the wired path

The Agent references the org's existing `harness-qoder-<short>` and `model-qoder-<short>`, so LLM
egress/billing stay on the already-provisioned qoder/LiteLLM path; only the behavior (clone + run in
a sandbox) differs. Its `EgressPolicy` reuses `egress-qoder-<short>` (and `egress-otel-<short>`
only if that policy exists — a policy nothing references is a dead credential grant).

## 7. How to test — and the local tool-binding caveat

**Recommended path: the kagent UI** (it carries the caller creds into the agent session):

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-ui 18080:8080
# open http://localhost:18080 → agent "code-runner-qoder-1e4d68f4" (ns tenant-common)
# prompt: "clone $GIT_URL into /data/workspace, print the checked-out commit, run main.py if present"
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

## 8. Teardown

```bash
DESTROY=1 bash fleet-local/scripts/kagent-sandbox-local.sh   # deletes the agent, template, pool,
                                                             # egress, remotemcpserver (+ git secret)
```

## 9. Security note for anyone running this

The `GIT_TOKEN` you pass is written into `Secret/git-token-<short>` and injected by egress. Treat
any token pasted into a shell history or chat as exposed — **rotate it** at
github.com → Settings → Developer settings → Personal access tokens, then re-run the script with
`GIT_TOKEN=<new>`. The rendered `build/…sandbox-git.local.yaml` references the secret by name and
carries no token value.
