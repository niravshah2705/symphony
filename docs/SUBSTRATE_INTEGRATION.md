# Agent Substrate Integration (the execution substrate)

This document covers how [Agent Substrate](https://github.com/agent-substrate/substrate)
is wired in as **the only execution substrate** (the custom Cloud Run harness is
retired), how
authentication stays managed (raw credentials never enter the actor), and how the
**one shared guardrail spec** drives Substrate's egress, namespace and credential
rendering.

> **Migration completed 2026-11.** `agentPattern` has exactly one accepted value,
> `substrate`; stored `cloudrun` values are coerced to it. The planner / coder /
> tester Cloud Run services, their Dockerfiles and their terraform are deleted —
> the orchestrator service dispatches every run and hosts the actor callback.

## 1. Three orthogonal "how the agent runs" concepts

Do not confuse these — each is a separate persisted key:

| Concept | Key | Values | Where enforced |
|---|---|---|---|
| Harness / SDK | `agentRuntime` | deepagent, claude-agent-sdk, codex-sdk, … | `packages/shared/src/agent/harnesses/registry.js`, admission in `services/gateway/src/pipeline-admission.js` |
| Reasoning pattern | `workflowPattern` | plan/act/reflect, … | `packages/shared/src/agent/harnesses/contract.js` |
| **Execution substrate** | **`agentPattern`** | **`substrate`** (only; legacy `cloudrun` coerces) | `packages/shared/src/agent/pattern-router.js` |

Every agent run dispatches to Substrate; `agentRuntime` still selects *what*
executes inside the actor.

## 2. What runs where

- **Backend** drives Substrate over a **gRPC client to `ateapi`**
  (`packages/shared-core/src/agent/substrate.js`) — no `kubectl-ate` /
  `ate-setup` at runtime. Protobuf framing lives in
  `packages/shared-core/src/agent/grpc-wire.js`.
- **Sandbox = gVisor (runsc)** on a dedicated, tainted node pool. The `SandboxConfig`
  gvisor runtime class is installed by the platform, so this module does **not**
  define its own RuntimeClass.
- **Per-run ephemeral actor**: each planning run creates an actor from an
  `ActorTemplate`, dispatches the prompt, then `finally` suspends + deletes it
  (honoring `substrateActorTtlMs`).
- **Data plane**: the prompt is POSTed to `substrateIngressUrl` with header
  `ate-target-actor: <atespace>/<actor>` + `authorization: Bearer <actorJwt>`;
  the atenet-router forwards to the actor image's actor-mode route
  `POST /internal/plan/run` (`packages/shared/src/agent/substrate-actor.js`,
  mounted by `services/orchestrator/src/substrate-actor-entry.js`),
  which verifies the actor JWT against the ate-idp-server JWKS and runs
  planning in-process via `executeAgentRuntime`. Mounted only when
  `SUBSTRATE_ACTOR_MODE=true` + `SUBSTRATE_JWKS_URL` are set, so a normal
  orchestrator deployment 404s on this path.

## 3. Managed authentication / credential injection

The invariant from [`CLAUDE.md`](../CLAUDE.md) holds: **no raw third-party
credential ever enters the actor env.** The flow is:

```
settings vault (KMS envelope)  ──S2S──▶  substrate Secrets (substrate-credentials ns)
        └─ packages/shared-core/src/secrets/s2s-resolver.js (single secret source)
                                          │
                    credential provider {"name":"k8s.io"} reads them ──▶ egress gateway
                                          │  (injects on the outbound call, outside the sandbox)
                                     actor process  ──  sees only the sentinel, never the key
```

Before **any** credential is injected, the bundled `k8s.io` provider ships an
**empty default-deny namespace policy** — the atespace must be granted read of
the credentials namespace. Two pieces do this:

1. **Terraform** (`substrate.tf`): a `Role` (`secrets get/list/watch`) +
   `RoleBinding` whose subject is the `atenet-egress` service account in
   `ate-system`, scoped to the `substrate-credentials` namespace only.
2. **Backend** (`syncSubstrateSecrets` in
   `packages/shared-core/src/agent/substrate-runner.js`): writes the per-org
   Secrets and the read grant, **fingerprint-only** (`***REDACTED***`, sha256
   prefix) — the return value never contains a raw value. It throws if no
   `applyManifest` seam is injected (so a misconfigured deploy fails closed).

Actor identity: `mintActorJwt` (audience-scoped, expiring), verified in
`verifyActorJwt` against the `ate-idp-server` JWKS — the rejection names are
malformed / expired / `audience_mismatch` / `issuer_mismatch` /
`actor_subject_unexpected`. `sub` is what the control plane mints
(`actor/<atespace>/<name>`, `cmd/ateapi/internal/controlapi/actor.go:592`), and the
route binds that atespace to the space the ActorTemplate was created for, so a
verified token from a neighbouring tenant cannot run here.

### 3.1 Two egress boundaries, and which one owns a key

Everything above describes **actor egress** (see
[`GLOSSARY.md`](../GLOSSARY.md)). It is a second boundary alongside the Cloud Run
**egress proxy** sidecar (`services/proxy`), and conflating them is how a key ends
up with two rotation paths:

| | Cloud Run egress proxy | Substrate actor egress |
|---|---|---|
| Substitution point | loopback sidecar, inside the container's network namespace | the substrate gateway, outside the gVisor sandbox |
| Credential source | settings S2S → vault, per call | k8s Secrets in `substrate-credentials`, pushed by `syncSubstrateSecrets` |
| Route table | `EGRESS_ROUTES` (`packages/shared-core/src/egress.js`) | the guardrail `CredentialProviderPolicy` scopes |
| Today | every provider key the run uses | `ghcr-pull-and-clone`, `image-registry-creds`, `openrouter-api-key` |

The `openrouter-api-key` row is the seam to close, not a design: model traffic
belongs behind a **model gateway** (agentgateway's `/agentgw` route is the seam
that exists for it), so that actor egress narrows to registry-pull and clone
credentials, which are not LLM spend. That re-pointing lands with the substrate
root's `agentgateway.tf`; until then a substrate run's LLM calls are injected at
this boundary and are **not** covered by the `/agentgw` route, which ships dark —
no client-side base URL points at it, and an unconfigured
`AGENTGATEWAY_PROXY_UPSTREAM` fails closed with a 502 rather than defaulting onto
someone else's gateway.

## 4. Shared unified guardrail spec

One structured object (`packages/shared-core/src/guardrails/spec.js`) persisted
in `settings.guardrailSpec`, rendered per pattern by
`packages/shared-core/src/guardrails/consumers.js`:

- `buildAtenetEgressPolicy(spec)` → Substrate actor `EgressPolicy` rules
  (+ `denyByDefault`, `denyCidrs` — `169.254.169.254/32` is always denied).
- `buildNamespaceNetworkPolicy(spec)` → per-atespace `NetworkPolicy`.
- `buildCredentialProviderPolicy(spec)` → which Secrets the atespace may read
  (`spec.credentials.scopes`: `github` → `ghcr-pull-and-clone`,
  `openrouter` → `openrouter-api-key`, `image-registry` → `image-registry-creds`).

`GET /api/agent/guardrail` returns the normalized spec plus a `preview`
`{atenetEgress, namespacePolicy, credentialProvider}`; `POST` normalizes +
validates + persists. `tools.allowlist` / `denyAll` also feed pipeline admission.

## 5. Enabling it (operator steps)

The **`ate-system` control plane is NOT installed by Terraform** — its images are
ko-built (no static manifests). Install it with the upstream installer once the
pool exists, then apply the module's stable infra pieces.

**Prerequisite: GKE 1.37+ on the control plane AND every node pool.** Substrate
v1.0.0 needs the `certificates.k8s.io` PodCertificate APIs
(`clustertrustbundles`, `podcertificaterequests`), which GKE only serves from
1.37. On 1.36 the install dies minutes in: `podcertcontroller` CrashLoops with
`neither v1 nor v1beta1 PodCertificateRequest is served` and the deploy times out
waiting for the `podidentity.podcert.ate.dev:identity:primary-bundle` trust
bundle. REGULAR tops out at 1.36 for now; switch the channel and upgrade, e.g.
```bash
gcloud container clusters update CLUSTER --release-channel=extended
gcloud container clusters upgrade CLUSTER --master --cluster-version=1.37.1-gke.XXXX
for p in $(gcloud container node-pools list --cluster CLUSTER --format='value(name)'); do
  gcloud container clusters upgrade CLUSTER --node-pool="$p" --cluster-version=1.37.1-gke.XXXX
done
```
The preflight reports this as the `GKE 1.37+ control plane and nodes` row.

1. Set the substrate repo variables and enable the flag so the pool + namespaces
   get created:
   ```bash
   gh variable set SUBSTRATE_ENABLED          --body "true"
   gh variable set SUBSTRATE_NODE_POOL        --body "substrate-worker-pool"
   gh variable set SUBSTRATE_INGRESS_HOSTNAME --body "substrate.<your-domain>"   # optional, see §5.1
   ```
2. Run **Deploy to GCP** with `gke_reconcile` (see §7 for the first-apply note).
3. Install the control plane with the **Substrate control plane
   (preflight / install)** workflow — see §5.2. It replaces the old "run the
   installer from a workstation with a substrate checkout" step; the only thing
   a workstation is still needed for is reading the upstream GKE guide, since
   GKE-specific setup (PD/Filestore CSI already on, snapshot class) comes from
   this module. Run preflight first and read the table — it names the missing
   prerequisite, and a `workflow_dispatch` workflow only becomes dispatchable
   once it is on the default branch (§5.2).
   ```bash
   gh workflow run "Substrate control plane (preflight / install)" -f mode=preflight
   gh workflow run "Substrate control plane (preflight / install)" -f mode=install
   ```
4. In **Settings → Models & runtime → Execution substrate** (bottom card of that
   section), pick the `substrate` pattern, set `substrateUrl` (ateapi gRPC
   endpoint) and `substrateIngressUrl`, and edit the shared guardrails. The card
   needs a `settings` **write** permission — see §10 if the panel is missing.

### 5.1 Serving it on a public hostname (`substrate.archagentix.com`)

> **The hostname is public; the front is not.** `substrate_front_internal` defaults **true**
> (2026-12), so this address resolves — inside the VPC only — to a fixed internal L4 VIP
> (`substrate-ip-internal`, host 21 of the front carve) rather than a public static IP. Three of the
> mechanics below are therefore the *rollback* branch, not the live one: the **A record at
> bmctech.in** becomes an operator step with a private answer instead of a public one, the
> **HTTP-01 / port-80** dance this section is mostly about disappears entirely, and so does the
> `Certificate` — a VPC VIP is unreachable to Let's Encrypt, and DNS-01 would need a Cloud DNS zone this
> root does not manage, so the TLS Secret `substrate-server-external-tls` is placed and renewed by hand.
> The name/value
> asymmetry of the two Service fields (cause 10 in the status doc) is unchanged and now binds through
> `local.substrate_front_address_name` / `_address_ip`. Everything below is kept as written because it
> is the reason the rollback branch is shaped the way it is; the cutover, the two out-of-repo
> prerequisites, and the issuer/parentRef coupling are in
> [`SUBSTRATE_INTERNAL_FRONT.md`](./SUBSTRATE_INTERNAL_FRONT.md).

`SUBSTRATE_INGRESS_HOSTNAME` turns on the data-plane front: a dedicated static IP
(`substrate-ip`), a cert-manager certificate, an Envoy `Gateway` + `HTTPRoute` in
`ate-system`, and `BackendTrafficPolicy`s that lift Envoy's default request timeout
so one streaming planning POST stays open for the whole run.

Two things make the hostname usable rather than decorative:

- **Its own Envoy data plane.** One IP per front: a Gateway that shares another
  front's class-level `EnvoyProxy` would fight it for the same address, so
  `substrate.tf` renders a per-Gateway
  `EnvoyProxy substrate-proxy-config` (in `ate-system`, so `parametersRef` needs no
  ReferenceGrant) bound to the front address — `substrate-ip-internal`, host 21 of the
  front carve, by default (`var.substrate_front_internal`), or `substrate-ip` on the
  rollback branch — and points `spec.infrastructure.parametersRef` at it.
- **A control-plane route.** The orchestrator reaches ateapi over gRPC, and ateapi only
  listens in-cluster. Set `SUBSTRATE_CONTROL_PLANE_PUBLIC=true` to also publish a
  path-prefixed route for `/substrate.ateapi.v1.Control` →
  `${SUBSTRATE_ATEAPI_SERVICE}:${SUBSTRATE_ATEAPI_PORT}` (defaults corrected to `api:443`) on
  the same hostname. **This is the only way `substrateUrl` can be a URL at all** — the
  hostname now resolves inside the VPC, so the flag name is stale and the exposure is
  in-VPC rather than internet-wide — **and it adds no caller authentication**. The
  remaining risk after the cutover is therefore anything that can reach the subnet, not the
  whole internet; a fully private alternative is still blocked on three things (§4.3 and
  pending 2 of the status doc): `Service api` is headless, it serves TLS, and no
  `BackendTLSPolicy` exists in this repo.

The route matches on path prefix because that is exactly what the client puts on the
wire — `substrate.js` sends `:path = /substrate.ateapi.v1.Control/<Method>` over HTTP/2,
and `http2.connect()` upgrades to TLS for an `https://` `substrateUrl`. So the plain
hostname (no `:8443`) is the correct value; Envoy terminates TLS and forwards the
`/substrate.ateapi.v1.Control/*` prefix to ateapi's gRPC port.

Then:

```bash
gh variable set SUBSTRATE_INGRESS_HOSTNAME       --body "substrate.archagentix.com"
gh variable set SUBSTRATE_CONTROL_PLANE_PUBLIC   --body "true"   # only if you accept the caveat above
gh variable set SUBSTRATE_FRONT_DNS_TLS_READY    --body "true"   # ONLY after you resolved the name and placed the TLS Secret
```

`SUBSTRATE_FRONT_DNS_TLS_READY` is an assertion, not a feature flag: the internal front's address
resource refuses to plan without it, because that same plan releases the public `substrate-ip` — and this
root creates no DNS record and no `Certificate` for the internal branch, so there is nothing for Terraform
to verify. Set it only once (1) the name answers `10.10.0.21` to your VPC clients, and (2) `ate-system`
holds a `kubernetes.io/tls` Secret named `substrate-server-external-tls` with a leaf for that hostname. The
token-minting Role and RoleBinding in
`substrate.tf` are gated on the front alone (`local.substrate_token_minter_enabled`), not on
`SUBSTRATE_CONTROL_PLANE_PUBLIC`: the `substrate-access` Job mints through the *data-plane* front,
so a flag that only removes the control-plane route must not delete the grant underneath it.

Apply, read the IP back from the `substrate_ingress_ip` output. On the internal branch
`substrate_ingress_dns` prints **nothing to create, because nothing is created for you**: `archagentix.com`
is served by `ns1/ns2.bmctech.in`, not Cloud DNS, so both the answer and the certificate are yours to place
and to renew. On the public rollback branch the record stays an
operator step too, and with no record there is nothing to reach the front and nothing to validate.

#### The certificate is the chicken, the front is the egg

A `Gateway` whose **only** listener references a Secret that does not exist yet is
not built at all: Envoy Gateway logs `failed to process TLS SecretRef for gateway`,
the `Gateway` reports `Programmed=False reason=AddressNotAssigned`, and there is no
Envoy Deployment, Service or load balancer — so HTTP-01, which connects to port 80
of that front, can never reach it. That is the state the front builds itself into,
and a port-80 listener is what gets out of it: Envoy Gateway will happily build a
data plane for the listeners that are valid, so `substrate-ingress` comes up on 80,
solves the challenge, and 443 joins the Service once
`substrate-server-external-tls` exists. Verified on the live cluster: the listener
alone took the Gateway from `Programmed=False` to an Envoy Deployment plus a
LoadBalancer Service on `substrate-ip` with `PORT(S) = 80`, while the `https`
listener still reported `ResolvedRefs=False InvalidCertificateRef`.

`AddressNotAssigned` has a second cause, and it is the one that actually bit this
front: `networking.gke.io/load-balancer-ip-addresses` must carry the reserved
address's **name** (`substrate-ip`), while the deprecated `loadBalancerIP` field
must carry its **value** (`34.14.188.214`) — and while that field is deprecated, a
Service that sets *both* is its own failure: GKE logs `MixedStaticIP` and the
in-place external→internal conversion churns. The internal front now renders the
name annotation alone. GKE forwards the annotation string
into the forwarding rule's `address` field, which validates against an
address-name regex, so an IP literal there is a `400 Invalid value for field
'address'` from `SyncExternalLoadBalancer` — no forwarding rule, `EXTERNAL-IP
<pending>`, and the same `Programmed=False reason=AddressNotAssigned`. Both
fields take "the IP", which is why they get confused; the fix is one attribute,
not both. The tell is that everything else looks fine: DNS resolves to the
reserved address, `gcloud compute addresses describe substrate-ip` reports
`RESERVED` (held and unbound — if a front had stolen it you would see `IN_USE`),
the certificate is Ready, and the Envoy pods are Running. Check the forwarding
rule before believing any capacity or certificate story.

**Update from the internal-front cutover:** those two fields are no longer both
rendered. GKE warns on a Service that sets them together — `MixedStaticIP — Found
both .Spec.LoadBalancerIP and the address-name annotation; consider using the
annotation only` — and the first cutover apply then sat in
`DeletingLoadBalancer → UnexpectedlyRemovedFinalizer gke.networking.io/l4-ilb-v2 →
SyncLoadBalancerFailed 409 OPERATION_CANCELED_BY_USER` for ~9 minutes with the
Gateway at `AddressNotAssigned`, because the in-place external→internal conversion
had two sources naming the address. The internal front (the default) is now pinned by
the annotation's NAME alone and renders no `loadBalancerIP`; the value field survives
only on the public rollback branch, where it is still the documented pin. The rule
itself stands: **name in the annotation, value in the field** — a front that needs
both is one address spelled two ways, and one way is now enough.

Two manifests carry that through:

- **A port-80 `http` listener** on `substrate-ingress`. `substrate-http-redirect`
  sends everything else on it to `https://…:443` with a 301, and the actor and
  control-plane routes pin `sectionName: https`, so no actor traffic ever
  terminates in plaintext. The redirect cannot swallow the challenge: Envoy Gateway
  orders routes by match precedence (`internal/gatewayapi/sort.go` — Exact > Regex >
  PathPrefix, and a `/` prefix is scored as zero characters), and the solver path is
  an Exact match.
- **`local.acme_solver_parent_refs`** (substrate.tf, consumed by both
  `ClusterIssuer`s) lists both fronts **while the front is public**. cert-manager's
  `gatewayHTTPRoute` solver
  creates one HTTPRoute carrying every `parentRefs` entry, and an unprogrammed
  parent still Accepts it, so the challenge answers on whichever front the A record
  resolves to — including an operator who points the hostname at the agentgateway
  front instead of `substrate-ip`. The issuer used to be pinned to a single front,
  which silently made every substrate challenge depend on that one front. On the
  internal branch `substrate-ingress` is **dropped** from this list: the solver is
  shared with `agentgateway.tf`, so a stale parentRef there would keep pushing
  substrate's challenge onto a front that no longer serves port 80.

So the sequence is one step, not a dance: apply → create the **A record for
`substrate_ingress_ip`** → cert-manager issues and the `https` listener lights up.
Watch it with `kubectl -n ate-system get gateway substrate-ingress -o wide`
(`PROGRAMMED=True` + an address) and `kubectl -n ate-system get certificate`; the
Service gains `443` in the same minute the Secret lands.

On the internal branch that paragraph is the rollback branch's sequence. The live one has no
issuance step at all: point the name at the VIP, place `substrate-server-external-tls` in
`ate-system` yourself, set `substrate_front_dns_tls_ready=true`, apply. This root creates no
`Certificate` on that branch, so `kubectl -n ate-system get certificate` should show none, and
renewal is a calendar entry rather than a reconciler — the leaf the public front inherited runs to
**2027-02-07**. The `secretName` keeps the word `external`
because renaming it during a cutover forces a re-issue window on top of a re-address; rename it later.

Because every one of those manifests lives in `ate-system` and the apply runs
**before** the installer, `substrate.tf` creates that namespace itself whenever a
hostname is requested (`kubernetes_namespace_v1.substrate_system`). Without it the
apply dies on `namespaces "ate-system" not found` and there is no front at all; with
it, the installer's own `kubectl apply` of the namespace merges into Terraform's.
Leave `SUBSTRATE_INGRESS_HOSTNAME` unset and the installer stays the sole owner.

| Settings field | Value for `substrate.archagentix.com` |
|---|---|
| `substrateUrl` | `https://substrate.archagentix.com` with `SUBSTRATE_CONTROL_PLANE_PUBLIC=true` (gRPC rides the `/substrate.ateapi.v1.Control` prefix); otherwise the in-cluster `ateapi.ate-system.svc:8443`, reachable only from inside the VPC |
| `substrateIngressUrl` | `https://substrate.archagentix.com` |
| `substrateAtespace` | **must be a space this deployment has already declared** — i.e. listed in `SUBSTRATE_ALLOWED_ATESPACES`, pinned as `SUBSTRATE_ATESPACE`, or a value in `SUBSTRATE_ATESPACE_BY_ORG`. Anything else is dropped by `resolveSubstrateAtespace`, which then resolves from the binding table by organization id. Nothing is derived from the *text* of an org id any more, and once a deployment declares more than one space an organization that is not bound **throws** instead of landing in `tenant-a`. A per-tenant stack does not need this field: the provisioner pins `SUBSTRATE_ATESPACE` from the deployment slug. `GET /api/agent/substrate/status` echoes what was resolved; the runner creates the atespace over ateapi (`CreateAtespace`/`GetAtespace`) if missing |
| `substrateWorkerPool` | **the name of the `WorkerPool` custom resource** the actors land on. ate-controller stamps `ate.dev/worker-pool=<WorkerPool name>` onto the pool's worker pods and the ate API matches the template's `workerSelector` against those pod labels — no node label participates in placement. `substrate.tf` also copies the same string onto the GKE node pool as `ate.dev/worker-pool`, purely so the pool is recognizable in `kubectl get nodes`. It is `var.substrate_worker_pool_label` (default `planner-pool`), `DEFAULT_WORKER_POOL` in `packages/shared-core/src/agent/substrate.js`, `substrate_worker_pool` in `deploy/gcp/terraform/variables.tf` and the install workflow's `SUBSTRATE_WORKER_POOL` fallback: four defaults, one value, and `deploy/gcp/substrate-env.test.js` fails if they drift. Blank falls back to `planner-pool`. A pool that is selected but never *created* is §5.3 |
| `substrateActorTemplate` | `planner` |
| `substratePlannerImage` | the substrate actor image (`deploy/gcp/Dockerfile.substrate-actor`) **pinned by digest** (`name@sha256:…`) — `upsertActorTemplate` throws on a tag, so use the digest the stack is on |
| `substrateTimeoutMs` | per-call gRPC deadline; `60000` is the default. Keep it under the Cloud Run / ingress budget of the calling service |
| `substrateActorTtlMs` | how long the per-run actor survives before the power path suspends/reaps it; `120000` default. Below the actor's resume cost is wasted |

The node label is a one-off, and it does not place actors (see the row above) — but
`gcloud container node-pools update --node-labels` rolls the pool's nodes, so do it
while the pool is parked (the power workflow scales it to zero overnight). The taint
that does matter, `ate.dev/sandboxClass=gvisor:NoSchedule`, is updated the same way and
is what §5.3's WorkerPool pods tolerate automatically.

### 5.2 Installing `ate-system` from CI

`.github/workflows/substrate-control-plane.yml` runs the upstream installer, so
no workstation needs a substrate checkout or a Go toolchain.

It is a separate workflow, on purpose: dispatching **Deploy to GCP** on a branch
runs that workflow's path filters, and a branch touching `services/orchestrator/**` or
`public/**` would rebuild and redeploy those Cloud Run services **from the
unmerged branch**. A control-plane preflight must never be able to ship app code.

The installer's images are ko-built from its own checkout, which is why Terraform
cannot vendor them — but `--image-repo` + `--image-tag` make it install the
published release images instead of building any, so the runner needs no ko, no
Docker and no registry push. The **manifests still come from the checkout**, so
the clone is pinned to the same revision the images carry.

| Mode | What it does | Mutates? |
|---|---|---|
| `preflight` | Reports every prerequisite PASS/FAIL (worker pool, snapshot bucket **and its region**, transfer GSA, `ate-system`, existing `ate.dev` CRDs, Envoy Gateway + cert-manager CRDs, whether the substrate front is `Programmed` and on which address, whether the CI identity may create **and label** the front's static address, whether `ate-system` already holds the `substrate-server-external-tls` Secret the internal front serves and how long its leaf runs (the manual prerequisite, skipped when `substrate_front_internal` is off), and whether the release images actually exist at the pinned tag **for the requested dataplane** (an `agentgateway` install never resolves `envoy-dataplane`, so asking for it would fail the row on a good tag), which dataplane the `atenet-router` / `atenet-egress` pods are *actually* running versus what this run asks for, how the pinned revision compares to fleet-local's, and whether the live postgres claim matches `SUBSTRATE_POSTGRES_STORAGE_SIZE` or is about to be deleted and re-provisioned) and prints the exact `ate-setup` command install mode will run | No |
| `install` | After the same report: provisions the GCS snapshot bucket + IAM through substrate-gke's `setup-gcp`, clones substrate at the pinned tag, and runs `deploy ate-system` | Yes (creates `ate-system`) |

Before the first install, three rows read FAIL by design — the snapshot bucket,
the transfer GSA and `ate-system` itself are things `install` mode creates. The
rows that matter are the pool and the CRDs: `install` refuses on those. Preflight
always exits 0 and records every row: Actions runs a bare `run:` as `bash -eo
pipefail`, so a failing check inside a command substitution would otherwise abort
the step at the first FAIL — an advisory report that dies is worse than no report.

The image row is not a formality: `deploy ate-system` resolves every tag it is
about to use to a digest before deploying anything, and one missing image (the
installer needs all of them under one tag, `envoy-dataplane` included) otherwise
surfaces after the checkout and Go build, tens of minutes in.

`install` refuses to proceed if `SUBSTRATE_ENABLED` is not `true`, the worker pool
does not exist, or the Envoy Gateway CRDs are missing — installing a control plane
onto a cluster that cannot run actors produces a namespace of CrashLooping pods and
no error worth reading later.

The static-IP row is a `testIamPermissions` call, not a role-name guess: in this job the
caller *is* `GCP_DEPLOYER_SA`, so it tests the identity that will run the apply. Ask about
`compute.addresses.setLabels` as well as `create`, because `google_compute_address` labels
the address in a second call once it exists — a role with only `create` gets past the first
verb and 403s on the second, leaving the address half-made. Both live in the
`substrateStaticIpAdmin` custom role that `deploy/gcp/bootstrap.sh` creates and keeps
current; `roles/compute.viewer`, which the deployer has always had, can read the addresses
but cannot make one.

**Registration comes from the default branch.** GitHub will not dispatch a
`workflow_dispatch` workflow whose file is absent from `main`, so the branch that
*introduces* it cannot test-drive it: validate such a change by running its read-only
steps against a local cluster context, then dispatch for real after the merge. Once the
file is on `main`, `--ref <branch>` does run that branch's copy — which is how later
edits to this workflow get validated before merging them.

Repo variables it reads (all optional; defaults shown):

| Variable | Default | Why |
|---|---|---|
| `SUBSTRATE_VERSION` | latest upstream release | Pins checkout **and** image tag together. Unset prints a warning each run — pin it once the cluster is live. The preflight compares it to fleet-local's pin, which is a file in this repository, and records a FAIL row when they differ (§Data plane and revision parity) |
| `SUBSTRATE_IMAGE_REPO` | `ghcr.io/agent-substrate/substrate` | Release images; a mirror works if it holds every image the install needs |
| `SUBSTRATE_SNAPSHOT_BUCKET` | `ate-snapshots-<project>` | ate-setup refuses to deploy ate-api-server on GKE without a bucket, and it will not create one — the workflow runs `setup-gcp create bucket` for you, in the **cluster's** region (`setup-gcp`'s own `--region` default is us-west1, and it rejects an existing bucket elsewhere) |
| `SUBSTRATE_SANDBOX_CLASSES` | `gvisor` | `gvisor,microvm` additionally stages guest assets into `<bucket>-assets` |
| `SUBSTRATE_ATENET_DATAPLANE` | `envoy` (which is also ate-setup's own default) | Which image terminates actor traffic in `atenet-router` / `atenet-egress`: `envoy` or `agentgateway`. **fleet-local is on `agentgateway`** — the substrate chart installs it unprompted (`images.agentgateway` in its computed values), so reaching parity is this variable plus an `install` run, never an edit to the workflow (§Data plane and revision parity below) |
| `SUBSTRATE_CREDENTIAL_PROVIDER` | `{"name":"k8s.io"}` | The zero-trust path: the bundled Secrets provider plus a NetworkPolicy admitting only the egress gateway |
| `SUBSTRATE_INGRESS_SPIFFE_IDS` | `spiffe://cluster.local/ns/ate-system/sa/atenet-client` | Unset means **no** client may reach actors through the router |
| `SUBSTRATE_POSTGRES_STORAGE_CLASS` | unset (cluster default) | Set `dynamic-rwo` if the bundled postgres PVC will not attach to your node machine type |
| `SUBSTRATE_POSTGRES_STORAGE_SIZE` | `50Gi` | Size of the bundled postgres claim. Upstream hardcodes `500Gi` in `manifests/ate-install/postgres/postgres.yaml` and ate-setup has no flag for it, so the workflow rewrites that file in the checkout before installing. **A bound PVC cannot shrink**: if the live claim is a different size, the install deletes the `postgres` StatefulSet and `data-postgres-0` with it (the `dynamic-rwo` StorageClass is `reclaimPolicy: Delete`, so the disk goes too). atespace and actor metadata are rebuilt on the next app run; snapshots in GCS survive. The preflight reports the mismatch before it happens |
| `SUBSTRATE_ROLLOUT_TIMEOUT` | `10m` | Cold-start image pulls on a just-created pool are slow; the installer default is 60s |
| `SUBSTRATE_WORKER_POOL` | `planner-pool` | Name of the `WorkerPool` the install step creates (§5.3). Must equal what the orchestrator sends as `workerSelector` — the same string as `substrate_worker_pool` in Terraform and `DEFAULT_WORKER_POOL` in `substrate.js` |
| `SUBSTRATE_WORKER_NODE_POOL` | `substrate-worker-pool` | The GKE node pool the WorkerPool's `nodeSelector` pins workers to; `var.substrate_node_pool_name` in `terraform-substrate-gke` |
| `SUBSTRATE_WORKER_POOL_REPLICAS` | `2` | How many idle worker pods stay ready. Each advertises a 2 CPU / 4Gi per-actor ceiling, so this is the concurrent-sandbox budget of the pool |
| `SUBSTRATE_REPO_URL` / `SUBSTRATE_GKE_REPO_URL` | upstream GitHub URLs | Only change these to mirror or to pin a fork |

The snapshot transfer service account is fixed to substrate-gke's default name,
`ate-snapshot-transfer`; if you override `SNAPSHOT_TRANSFER_GSA_NAME` there, the
preflight's GSA row and the installer flag will disagree.

#### Data plane and revision parity with fleet-local

A read of both clusters (2026-12-09) found the GKE control plane and the kind reference are
**not the same build**. None of the differences is a defect in this repository's code: each
is a default nobody overrode, in a workflow that never named the switch.

| | fleet-local (`kind-flexprice-local`) | GKE (`substrate-multitenant`) |
|---|---|---|
| Install mechanism | Helm `substrate` + `substrate-crds` charts at 1.0.1, over an `ate-setup` bootstrap | `ate-setup deploy ate-system` from a checkout at the `SUBSTRATE_VERSION` tag |
| Revision | `ghcr.io/kagent-dev/substrate/*@v1.0.1` | `ghcr.io/agent-substrate/substrate/*@v1.0.0` — the **org** is cosmetic (both registries carry `v1.0.1`, probed 2026-12-09); the **revision** is not |
| atenet data plane | `cr.agentgateway.dev/agentgateway:v1.7.0@sha256:60216aaf…`, one container per pod | `atenet:v1.0.0` + `envoy-dataplane:v1.0.0`, two containers per pod |
| Egress credential config | ConfigMap `atenet-egress-agentgateway-config`, whose `substrateEgress` policy injects an actor's bootstrap `Authorization` header (T-08; it is why `kagent-controller-ingress` must admit the `ate-system/atenet-egress` pods) | ConfigMap `atenet-egress` (envoy) — no agentgateway policy object exists |
| Preview gates | `PerTemplateSnapshotLocation`, `GoldenEgressPolicy` (`fleet-local/deploy/substrate/values-kind.yaml`) | none: the workflow passes no `--preview` |
| Bundled credential provider | `kubernetes-secrets:v1.0.1` | `kubernetes-secrets:v1.0.0` — same design, one revision behind |

Two consequences worth holding onto before anyone debugs an actor by analogy:

- **A GKE actor-bootstrap stall is not fleet-local's T-08.** The local remedy widens a
  NetworkPolicy to admit the agentgateway egress pods; on the envoy data plane an actor's
  traffic never traverses such a pod, so the same symptom has a different cause.
- **`GoldenEgressPolicy` is off on GKE**, so nothing there exercises the injection path the
  reference cluster relies on. Leaving `PerTemplateSnapshotLocation` off is harmless: the
  workflow passes `--snapshot-location` explicitly, which is the setting that gate replaces.

Switching the data plane does **not** conflict with the credential provider: `ate-setup`
patches a `credentialProviders:` block into the agentgateway egress config for every
provider it is given (`patchAgentgatewayEgressInject`,
`cmd/ate-setup/internal/steps/overlay.go`), and kind runs the bundled `k8s.io` provider
beside agentgateway today. Expect `ate-setup`'s flag help for `--credential-provider` to say
*"A provider requires `--atenet-dataplane=envoy`"* — that sentence is stale against both the
code and the reference cluster, but it is what you will read if a provider install fails.
The one genuinely envoy-only flag is `--experimental-additional-egress-extproc-service`,
which configuration loading refuses under `agentgateway`; nothing in this fleet passes it.

To move the cluster, in this order:

```bash
gh variable set SUBSTRATE_ATENET_DATAPLANE --body agentgateway
gh variable set SUBSTRATE_VERSION --body v1.0.1                 # optional: same revision as the reference
gh workflow run substrate-control-plane.yml -f mode=preflight    # read the dataplane + revision rows first
gh workflow run substrate-control-plane.yml -f mode=install
```

`install` rolls `atenet-router` and `atenet-egress` (the egress deployment restarts whenever
its providers change), so in-flight actor connections drop and reconnect: run it between
harnesses, or while the power workflow has the pools parked. The `--atenet-dataplane` flag is
passed explicitly even at its default, because the command printed in the job summary is what
an operator re-runs by hand, and a silent default there is how a rehearsal installs the other
data plane.

What this does **not** close: the two preview gates (no `--preview` flag exists in the
workflow, and adding it is a separate decision about actor egress policy on a multi-tenant
cluster), and the agentgateway image itself, which is pinned by digest inside each release's
own manifests — so it moves with `SUBSTRATE_VERSION` and with nothing else. `install` mode
prints that pin after the checkout, since no repo variable can tell you which build landed.

### 5.3 The WorkerPool — the object that makes a sandbox exist

`ate-setup install ate-system` brings up the control plane and installs the
`workerpools.ate.dev` CRD, and **stops there**. A WorkerPool is a user-managed
object: upstream creates one only for `--demo`, and nothing in this repo did until
the install workflow's `Create the WorkerPool` step. So an install can report
complete success while no actor is placeable — the symptom is a run that never
leaves the queue, with a control plane that looks healthy and a
`no worker available` scheduling message that names nothing a human can act on.

Four things have to line up; the first three each broke here at least once:

1. **The pool must exist, and be named what the orchestrator selects.** ate-controller
   stamps `ate.dev/worker-pool=<WorkerPool name>` on the pool's worker pods; the ate
   API matches the ActorTemplate's `workerSelector` against those labels
   (`cmd/ateapi/internal/scheduling/scheduling.go`, comparing `worker.GetLabels()`).
   `substrate.js` sends `{ate.dev/worker-pool: <pool>}` for both the template and the
   actor, so `metadata.name` of the CR is the coupling — not a node label.
2. **The node pool's taint must be one atelet tolerates.** The contract is
   `ate.dev/sandboxClass=<class>:NoSchedule`. atelet tolerates that key for any value,
   and ate-controller adds the class's own toleration to every worker pod
   (`applySandboxClassToleration`). A privately-named taint like
   `substrate.ate.dev/workers=true` repels both, so even a node that exists hosts
   neither atelet nor workers and can never run a sandbox. `substrate-env.test.js`
   pins the key, the value, and that the workflow does not hand-write a second
   toleration for it.
3. **Worker limits are the per-actor ceiling, not resource usage.** `spec.template`
   `limits` are what the ate scheduler books an actor against; `requests` are what
   kube-scheduler packs nodes by. The ActorTemplate defaults to 1000m / 1Gi
   (`upsertActorTemplate`), so limits below that place nothing. The step sets
   2 CPU / 4Gi per worker.
4. **The nodes underneath must be a CPU series gVisor can resume on, with disk for
   the snapshots.** `substrate_machine_type` is `n4-standard-4` on `COS_CONTAINERD`:
   the docs exclude "machine series that run on mixed CPU architectures" (that is
   E2) for nodes that resume snapshots, and require COS for ComputeClass plus the
   `gc_thresh*` / inotify sysctls the installer tunes. The series the docs name,
   `c3-standard-4`, does not exist in `asia-south1-a` — only `-lssd` variants —
   which is why this is N4 and why the storage class stayed `dynamic-rwo` (the
   design doc maps N4/C4 to `dynamic-rwo`; `premium-rwo` was the C3 answer). Worker
   boot disks get their own `substrate_worker_disk_size_gb` /
   `substrate_worker_disk_type` instead of the shared `disk_size_gb`, because actor
   snapshots stage on that disk under `/var/lib/ate/snapshots` and a full boot disk
   fails resume rather than evicting a pod. The type is `hyperdisk-balanced`, not a
   Persistent Disk: **N4 supports no PD type at all** — `pd-standard`, `pd-balanced`
   and `pd-ssd` are all listed unsupported for the series — so a pd-balanced worker
   disk failed at instance creation, after a clean plan, with
   `[UNSUPPORTED_OPERATION] pd-balanced disk type cannot be used by n4-standard-4
   machine type`. That is why the pool sets GKE's `boot_disk` block rather than the
   sibling `disk_type` / `disk_size_gb` fields, which only speak Persistent Disk, and
   why `provisioned_iops` / `provisioned_throughput` are passed only for a
   `hyperdisk-*` type (GKE rejects them on PD). Both stay at GKE's free 3000 IOPS /
   140 MiB/s baseline. Hyperdisk also escapes the quota that made this pool's disk
   size a problem: `pd-balanced` and `pd-ssd` — including the `dynamic-rwo` volume
   behind the bundled Postgres — all spend the region's one `SSD_TOTAL_GB` (500),
   which is how the 500Gi claim starved everything next to it, but a 100 GB
   `hyperdisk-balanced` worker disk measured 2026-11-10 left `SSD_TOTAL_GB` untouched
   at 50/500, and `asia-south1` reports no Hyperdisk capacity quota among its 113
   regional metrics. So `substrate_max_nodes = 4` is a cost and `CPUS` bound today,
   not a disk-quota one; the arithmetic `max_nodes × substrate_worker_disk_size_gb ≤
   450` only bites again if the disk type goes back to a PD one.

Capacity is demand-driven: the WorkerPool's worker pods are the only thing that pulls
`substrate-worker-pool` off zero nodes, so a pool parked below its autoscaling minimum
recovers as soon as a WorkerPool with `replicas > 0` exists. The preflight's
`WorkerPool created` / `worker node pool placement` rows report all of this before an
install rather than after a silent queue.

```bash
kubectl get workerpools.ate.dev -A
kubectl -n substrate-workers get pods -l ate.dev/worker-pool=planner-pool -o wide
kubectl -n ate-system get pods -l app=atelet -o wide    # one per worker node, or the taint is wrong
```

#### Parking and restoring: the one place a pool's bounds are read

Three pools, and their numbers are written down four times:
`terraform-substrate-gke/variables.tf` (the module), `substrate-recreate.sh` (the restore's
fallback when no snapshot answers), `substrate-cluster-power.yml` (the start half of the
stop/start cycle), and `deploy/gcp/substrate-pool-bounds.test.js`, which asserts all three
agree. Nothing else pins them, so the test is the pin.

| pool | module | restore default | power start | measured 2026-12-09 |
|---|---|---|---|---|
| `substrate-node-pool` (tenant) | 2 / 8 | 2 / 8 | 2 / 8 | **0 nodes**, 0 pods, MIG `targetSize` 0 |
| `substrate-system-node-pool` (add-ons) | 1 / 3 | 1 / 3 | 1 / 3 | running, 46 pods |
| `substrate-worker-pool` (actors) | 1 / 4 | 1 / 4 | 1 / 4 | running, 12 pods |

State, config and the NodePool API agreed on every bound when this was measured; the drift
was not in the numbers but in the code that reads them back.

**GKE's JSON omits a zero-valued scalar.** A pool parked with `--min-nodes 0 --max-nodes 0`
(autoscaling still on) answers:

```json
{"autoscaling": {"enabled": true, "locationPolicy": "BALANCED"}}
```

— neither `minNodeCount` nor `maxNodeCount`. That single fact is why three consumers had to
change, and why the rule is "an omitted bound under an enabled autoscaler **is zero**":

- `deploy.yml`'s `gke_reconcile` bounds step read `.autoscaling.minNodeCount //
  .initialNodeCount // 0` (and `// 1` on the ceiling). `initialNodeCount` is the size a pool
  was *created* at, the one number a parked pool must not be read back as: both the system
  and worker pools report `initialNodeCount 1`, so a stop followed by a reconcile planned the
  add-on node straight back — the thing that step's own comment says it exists to prevent.
  The tenant pool has no `initialNodeCount` at all (it was created autoscaled), so its
  ceiling fell through to `1`: a parked tenant pool came home capped at one node instead of
  eight, quietly, until the next morning's start run. The step now reads the bounds or
  announces a pool with no autoscaler; `substrate-pool-bounds.test.js` runs the step against
  a `gcloud` fixture rather than matching its text, because the old chain reads correct.
- `substrate-cleanup.sh` recorded `.autoscaling.minNodeCount` straight, so a parked pool
  landed in `pools.json` as `null`, which the restore reads as "the snapshot did not say"
  and replaces with its default: **a stop, a cleanup and a restore un-parked the pool**. It
  now writes `0` under an enabled autoscaler and keeps `null` for a pool that genuinely has
  no bounds.
- `substrate-recreate.sh` needs no rule of its own — it takes whatever the snapshot says —
  but it now takes the *WorkerPool* too. `pools.json` carried `pools.{worker,primary,system}`
  only, while the restore read `.workerPool.name`, `.workerPool.replicas` and
  `.workerPool.workerImage`: three reads with no writer, so every restore reproduced the
  baked `planner-pool` / `2` / pinned image instead of the pool that was running. The
  cleanup captures the CR while the object still exists, and the test assembles the real
  document from the cleanup's own jq and walks all 28 read paths.

**The worker image version is the same version question as the control plane.** The restore
pinned `ateworker-gvisor:v1.0.0` literally, so an operator who set `SUBSTRATE_VERSION` to
`v1.0.1` and then restored the pools got a `v1.0.1` control plane supervising a `v1.0.0` ate
worker, with nothing printing the mismatch. `WORKER_IMAGE_TAG_DEFAULT` is now composed from
`${SUBSTRATE_IMAGE_REPO}/ateworker-gvisor:${SUBSTRATE_VERSION}` the way
`substrate-control-plane.yml` composes the installer's image, `substrate-nodepools.yml`
passes both variables into the job, and the report prints which source the tag came from. A
snapshot that carries a `workerPool` record still wins: the composition is the fallback.

**The tenant pool is reported, not asserted.** Nothing runs on
`substrate-node-pool` (0 pods; the platform add-ons are on the system pool, actors on the
worker pool), but the module still declares `primary_nodes`, so an absent pool is drift the
next `gke_reconcile` plans as a create. The `--with-primary`-absent branch used to print that
a terraform apply would re-create it — a claim about the state file, made while the script had
the cluster right there. It now probes `gcloud container node-pools describe` and says which
of the two is true, including the bounds the apply would use. *Why the live pool sits at
`min 2` with zero nodes* is an operator-side question this row does not answer: the fleet's
power schedules are gated on `SUBSTRATE_CLUSTER_AUTOSTOP` and every one of them was `skipped`
at measurement time, so nothing in CI parked it.

`substrate-nodepools.yml` (manual dispatch, `action=cleanup|recreate`) is the CI path for the
same two scripts; `substrate-cluster-power.yml` §9 is the daily park/start cycle.

### 5.4 Rotating the control-plane bearer

§5.3 makes a pool exist; this makes a *caller* exist. `api` in `ate-system` admits exactly
one credential — ConfigMap `ate-api-authentication` names one jwtProvider: issuer
`https://container.googleapis.com/v1/projects/<project>/locations/<zone>/clusters/<cluster>`,
audience `api.ate-system.svc`, subject `system:serviceaccount:ate-system:ate-client`. So the
only bearer it accepts is a Kubernetes **projected service-account token**, which only the
cluster's own API server mints, and the planner runs on Cloud Run. Something with cluster
access has to mint on its behalf and hand the result over before it expires. That is
`.github/workflows/substrate-token-rotate.yml` plus Secret Manager.

```bash
kubectl -n ate-system create token ate-client \
  --audience=api.ate-system.svc --duration=43200s
```

**The job.** A six-hour cron plus `workflow_dispatch`, authenticating as the same CI
deployer identity **Deploy to GCP** uses (no new credential introduced). It runs exactly the
mint above, decodes the JWT's own `iss`/`aud`/`sub`/`exp` and fails the run if they are not
what ateapi will check, publishes with `gcloud secrets versions add --data-file=…`, then
re-probes the live control plane through the public hostname with the version it just
published and requires `grpc-status: 0`. That last step is what makes a green run mean *the
caller can authenticate right now*, rather than *something was written*.

The token is never printed, never an argv, and never a variable: a projected SA JWT is
longer than the 256 characters `::add-mask::` can register, so masking is not the control —
not echoing is. kubectl's stdout goes straight to a `umask 077` temp file and
`--data-file` reads it from there. The probe sends the bearer through `curl --config` for
the same reason (`ps` would show a `-H` value).

**Why 12 hours against a 6-hour cadence.** GKE will mint far longer — a 7-day `--duration`
was accepted when the ceiling was probed. The short lifetime is deliberate: this bearer
creates and deletes actors and mints actor JWTs, so a leaked one should expire by itself.
The gap between lifetime and cadence is the outage budget — **two missed runs of slack** —
and it is needed because GitHub runs *scheduled* workflows from the **default branch's**
copy and does not guarantee their start time. Consequence: **the rotator is live only after
merge.** Until this file is on the default branch nothing rotates anything, and
`credentialConfigured: false` from a branch is expected, not a bug.

**Storage and grants** (`deploy/gcp/terraform/substrate_token.tf`, in the **root** stack, so
`deploy.yml`'s terraform job applies it — not `gke_reconcile`): the secret container plus
exactly two bindings, `roles/secretmanager.secretAccessor` for `settings-sa` and
`roles/secretmanager.secretVersionManager` for `gh-deployer`, both scoped to this one secret
so holding them grants no visibility into the provider keys the same service account mounts.
Terraform creates the container and never writes a **value** — the rotator fills it, the same
rule `secrets.tf` follows. Two things were learned the expensive way here:

- The writer role is **not** `roles/secretmanager.secretVersionAdd`, tempting as that reads.
  The extra fine-grained version roles bind only to a *version*, which a publisher cannot
  address before the version exists, and the apply said so:
  `Role roles/secretmanager.secretVersionAdd is not supported for this resource`.
  `secretVersionManager` is the smallest role Secret Manager accepts at secret scope, and it
  genuinely matches the job — the rotator reads its version back to send the probe frame, so
  it needs `versions.access` as well as `versions.add`.
- Minting is not delegated to `roles/container.admin` implying something. GKE's RBAC model
  does not promise that an IAM role implies a Kubernetes rule, so that shortcut breaks in a
  03:00 CI run rather than at apply. `terraform-substrate-gke/substrate.tf` renders a
  `Role`/`RoleBinding` granting one verb — `create` on the **`serviceaccounts/token`
  subresource** (`get`/`create` on `serviceaccounts` is a different permission and leaves
  `kubectl create token` at a 403 that reads like a missing role), pinned by
  `resourceNames: ["ate-client"]` so the job cannot mint the installer's own privileged
  accounts. The subject is `kind: User` with the deployer's email, because a GCP service
  account arriving through Workload Identity Federation is presented with its email as its
  Kubernetes **username**; a `kind: ServiceAccount` subject names only an in-cluster SA and
  binds nothing.

**Why resolved per request rather than env-mounted.** `substrateApiToken` is a managed key
(`services/settings/app/models/secrets.py`) held out of `BROWSER_WRITABLE_SECRET_KEYS` — an
org admin who could write it could point our control-plane client at a token of their
choosing — and it is the only managed key resolved at request time:
`services/settings/app/core/secret_manager.py` reads `versions/latest` over REST with ADC
(no new SDK, and it never puts the payload in an exception) while `secrets_service.py`
memoises it for `SUBSTRATE_ATEAPI_TOKEN_TTL_SECONDS` (default **300**). The reason is Cloud
Run: container env is frozen at start, so a 12-hour bearer mounted as an env would be served
stale — and rejected as expired — for days. 300 s is what tracks a 21600 s rotation. Two
behaviours matter when tuning it: a failed Secret Manager read yields the key **absent**,
never an error, so an outage degrades to `credentialConfigured: false` instead of a 500 on
`/internal/s2s/managed-secrets`; and a non-numeric or non-positive TTL falls back to 300.
Lower it to recover from an outage sooner; never raise it past the cadence.

**Callers.** `resolveSubstrateApiToken()` (`packages/shared-core/src/agent/substrate.js`)
resolves per run/request, deliberately uncached, in order: caller-supplied value → the store
/ non-proxied managed overlay → the S2S managed path (`fetchS2sSecrets`), and hands the
result to `grpcCall` as `options.token`. `runPlanningOnSubstrate` resolves **once per run**
and threads that one value into every RPC, so a run cannot straddle a rotation with half its
calls authenticated. The client fails closed **before opening a socket** when nothing
resolved — an unauthenticated call answers `16 / missing bearer token`, which reads as a
broken cluster rather than the missing managed secret it is — and `withCredentialHint` turns
a returned 16 into a message naming `substrateApiToken`. `SUBSTRATE_TOKEN` survives only as
the local-dev/test fallback and is still never a repo variable or an agent env.

**Invariant to preserve:** `substrateApiToken` is **not** synced into the actor's
`substrate-credentials` namespace. `syncSubstrateSecrets` reads `githubToken`,
`openrouterApiKey` and `imageRegistryPassword` by name and nothing else; adding this key
would copy a cluster-privileged bearer into a namespace reachable by sandbox workload, which
is the exact exfiltration path the egress boundary exists to close.

| Task | How |
|---|---|
| First-time setup | Deploy to GCP's terraform job creates the secret + both grants and the mint Role, then **dispatch the rotator once by hand**; the cron takes over |
| Rotate now | `gh workflow run substrate-token-rotate.yml` — also the recovery after a missed schedule |
| Prove without the app | the `kubectl create token` mint above, then the probe the job's last step runs |
| Retire | drop the cron trigger and revoke both bindings; disable the secret's versions rather than deleting them, which keeps the audit trail |

Inputs that matter: `GCP_PROJECT_ID` / the WIF provider + deployer SA (who mints),
`SUBSTRATE_CLUSTER_NAME` / `SUBSTRATE_CLUSTER_ZONE` (whose issuer is trusted — the job
checks `iss` against it), `SUBSTRATE_INGRESS_HOSTNAME` (what the closing probe dials),
`SUBSTRATE_ATEAPI_AUDIENCE`, `SUBSTRATE_TOKEN_SECRET`, `SUBSTRATE_TOKEN_DURATION`. No token
value is ever any of them.

### 5.5 Plugin and skill mounts (the read-only artifact an Actor attaches)

A pack is data the golden-snapshot Actor mounts, not a process it starts:

- **Agent Plugins 1.0.0 bundle** → `AgentTemplate.spec.plugins[].source.oci`,
  with an explicit `skills:` allowlist (attaching does not enable anything).
- **Standalone skill** → `AgentTemplate.spec.skills[].{name, source.oci,
  source.path}`, ≤50 entries, no allowlist and no root `plugin.json` — the
  mounted directory name *is* the skill name.

Both sources must be **digest-pinned**. The golden-snapshot Actor fetches a `git`
or `bucket` source itself and has no egress policy, so it dies with
`GoldenActorCrashed`; a bare tag is rejected outright. The image is `FROM
scratch`, which is why a pack's toolchain requirements (`python`, `uv`, `git`)
belong in the harness runtime image rather than in the mount. Inside the
sandbox the artifact is read-only, so anything a skill writes (a graph cache, an
audit report) goes to the workspace or a declared `requirements.writablePaths`
entry.

The pipeline, the manifest shape and the version rules are
[PLUGIN_SUPPORT_MATRIX.md](./PLUGIN_SUPPORT_MATRIX.md); the four CRs are rendered
by `packages/shared-core/src/agent/registry/agent-crset.js` and committed as
`deploy/kagent/<pack>/<pack>-<cli>.yaml`.

## 6. Key files


- `packages/shared-core/src/agent/substrate.js` — ateapi gRPC client (control plane).
- `packages/shared-core/src/agent/substrate-runner.js` — credential bridge + per-run
  actor lifecycle (`runPlanningOnSubstrate`) + `verifyActorJwt`.
- `packages/shared-core/src/agent/grpc-wire.js` — protobuf framing primitives.
- `packages/shared-core/src/secrets/s2s-resolver.js` — single managed secret source.
- `packages/shared-core/src/guardrails/{spec,consumers}.js` — unified spec + per-pattern renderers.
- `packages/shared/src/agent/pattern-router.js` — `dispatchPlanning` (substrate is the only pattern).
- `services/orchestrator/src/routes/agent.js` — `/agent/substrate/*` and `/agent/guardrail` routes.
- `packages/shared/src/agent/substrate-actor.js` — actor-side `POST /internal/plan/run` (only mounted when `SUBSTRATE_ACTOR_MODE=true`).
- `packages/shared/src/agent/substrate-jwks.js` — cached JWKS fetcher used by the actor route.
- `deploy/gcp/terraform-substrate-gke/substrate.tf` — pool, namespaces, snapshots, ingress
  and the `serviceaccounts/token` Role that lets the rotator mint the bearer (§5.4).
- `deploy/gcp/terraform/substrate_token.tf` — the `substrate-ateapi-token` secret plus
  the writer (rotator) and reader (settings) grants.
- `.github/workflows/substrate-token-rotate.yml` — mints, publishes and verifies the
  control-plane bearer (§5.4).
- `services/settings/app/core/secret_manager.py` — reads the *latest* secret version on
  demand over REST, so a rotating bearer is served fresh instead of being pinned into
  the container env at deploy time.
- `public/js/views/settings.js` — pattern selector + guardrails panel.

### Actor-mode env vars (set on the substrate ActorTemplate's container)

| Var | Purpose |
|---|---|
| `SUBSTRATE_ACTOR_MODE=true` | Mounts the `/internal/plan/run` route; a normal orchestrator deployment does not register it. |
| `SUBSTRATE_JWKS_URL=https://<ate-idp-server>/jwks.json` | Required. Without it the route returns 503 and refuses every request. |
| `SUBSTRATE_ACTOR_JWT_AUDIENCE` | Terraform default `substrate-router`; must match the `aud` the runner mints. Required: there is no code-side fallback. |
| `SUBSTRATE_ACTOR_JWT_ISSUER` | Terraform default `https://idp.ate-system.svc`, the `iss` claim ate-idp-server stamps (`installdefaults.ActorJWTIssuer`). Required, and the route answers `503 actor_issuer_unconfigured` without it. |

`SUBSTRATE_ACTOR_JWT_ISSUER` replaced a name that used to be
`SUBSTRATE_TRUST_DOMAIN`, described as the SPIFFE trust domain an actor token is
checked against. No actor token carries a SPIFFE ID: `actor.go:592` mints
`sub = actor/<atespace>/<name>`, `installdefaults.AteletTrustDomain`
(`cluster.local`) is the domain of the **platform Pod** certificates — what
`SUBSTRATE_INGRESS_SPIFFE_IDS` above legitimately names — and the actor
**certificate** SAN domain is `substrate-actor.local`
(`internal/resources/spiffe.go`). So the row was unfalsifiable, and a `cluster.local`
default read as a chosen value. What the token does carry is `iss`, so the deployment
declares that instead, and the atespace the retired row purported to bind comes from
`sub`.

## 7. CI

`.github/workflows/deploy.yml` `gke_reconcile` passes substrate vars only when the
corresponding repo variable is set (unset leaves the module default = disabled).
The hostname front (§5.1) is likewise opt-in through `SUBSTRATE_INGRESS_HOSTNAME`,
`SUBSTRATE_ATEAPI_SERVICE`, `SUBSTRATE_ATEAPI_PORT` and
`SUBSTRATE_CONTROL_PLANE_PUBLIC` — the last has no default in the workflow, so the
public control-plane route never appears unless asked for.
`.github/workflows/substrate-control-plane.yml` is the other substrate workflow:
it is `workflow_dispatch`-only and touches no Cloud Run service and no Terraform
state, so it can be run from a branch without deploying anything (§5.2). It shares
`concurrency.group: substrate-cluster-power` with the power workflow so an install
never races a scale-to-zero.

It **reads the live substrate node-pool bounds back** and feeds them as
`substrate_min/max_nodes`, so a reconcile cannot silently start a pool the power
workflow parked (the same read-back covers the system pool, which
`substrate-cluster-power.yml` also parks last). That workflow parks/wakes the
substrate pool in lockstep when `SUBSTRATE_NODE_POOL` is set.

The **first apply with `substrate_enabled = true` shows the new resources as
`create`** (pool, namespaces, snapshot class, ingress) — this is expected and does
**not** destroy anything, so it passes the destroy gate. Do not set
`gke_allow_destroy` for it.

`.github/workflows/substrate-token-rotate.yml` (§5.4) is the third substrate workflow
and the only scheduled one. It gets its **own** `concurrency.group:
substrate-token-rotate` with `cancel-in-progress: false`: a rotation publishes and then
re-reads the version it just wrote to prove the application will accept it, so
interrupting one mid-flight can leave the newest version unproven — which is exactly
what a silent credential expiry looks like from the outside.
It deliberately does not join `substrate-cluster-power` — minting a token needs the
control plane *up*, and the power workflow is what takes it down.

The kubectl RBAC it needs (`substrate_ate_client_token_role`) renders from the
`terraform-substrate-gke` module, so it exists only where the substrate cluster state
does; the workflow itself touches no Terraform state. It is also gated on the same
`substrate_control_plane_public` switch as the route it authorizes, which keeps the
default deployment from granting a cloud identity the right to mint actors in a space
nobody exposed.

## 8. Verification

- Unit (`npm test`): protobuf golden frames, `normalizeGuardrailSpec` /
  `validateGuardrailSpec`, `resolveSubstrateAtespace`, `syncSubstrateSecrets` leaks
  no raw token, `pattern-router` branch table, `verifyActorJwt` vs fixture JWKS.
  The `grpcCall` `options.transport` seam fakes the control plane in lifecycle tests.
- Staging actor smoke: status SERVING + gvisor present; secrets-sync creates a
  `substrate-credentials` Secret + read grant; run a trivial prompt → actor READY →
  streamed result; **inside the actor** `curl 169.254.169.254` is DENIED and
  OpenRouter:443 ALLOWED with a gateway-injected credential while actor env has
  **no** key; actor SUSPENDED+DELETED after TTL.
- The hostname (§5.1), before touching the Settings card. Run these **from inside the VPC** —
  a `gke-debug-pod`, or a Cloud Run job on Direct VPC egress — because the address is an internal
  VIP and a laptop `dig`/`curl` now proves nothing either way:
  ```bash
  kubectl -n ate-system get gateways substrate-ingress -o wide   # Programmed + address = the front's IP
  kubectl -n ate-system get envoyproxies substrate-proxy-config
  kubectl -n ate-system get httproutes substrate-actors substrate-control-plane
  kubectl get svc -A -l gateway.envoyproxy.io/owning-gateway-name=substrate-ingress
  kubectl -n ate-system get secret substrate-server-external-tls \
    -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -subject -enddate   # the name matches, and note the date
  kubectl -n ate-system get certificate   # empty on the internal branch by design — no Certificate is created there
  dig +short A substrate.<your-domain>       # inside the VPC: the VIP your own answer points at, not a public IP
  curl -sI https://substrate.<your-domain>/  # reply from atenet-router, not a TLS error
  ```
  Envoy names the front `envoy-<namespace>-<gateway>-<hash>` and stamps the owning
  Gateway on it; the agentgateway front lives in its own namespace, so expect the
  substrate one beside its own
  `EnvoyProxy` in `ate-system`. A `Gateway` stuck on `Programmed=False` with no
  address means the Envoy Service could not bind its reserved address
  (`substrate-ip-internal`, or `substrate-ip` on the rollback branch). Three causes, in
  the order worth checking: the `parametersRef` name/namespace pair; then the
  `networking.gke.io/load-balancer-ip-addresses` annotation — it must hold the
  address *name*, and an IP literal there fails the forwarding-rule create
  (`SyncExternalLoadBalancerFailed … Invalid value for field 'address'`) while
  DNS, the certificate and the pods all still read healthy; then, for an internal
  front, whether the address exists at all — `substrate_front_dns_tls_ready=false` fails the
  *plan* rather than the front, so a `Programmed=False` with `substrate-ip-internal`
  showing `RESERVED` is a binding problem, and one showing *nothing* is the apply never
  having run. `kubectl describe
  svc` on that Envoy Service shows the event; `gcloud compute addresses describe
  substrate-ip-internal --region=asia-south1` shows `RESERVED` for "held, never bound".

### 8.1 Substrate can create a sandbox — end-to-end check

Run this after the install workflow and before pointing any organization at the
`substrate` pattern. Each step names what it proves:

```bash
# 1. Control plane landed: ateapi/atenet-router/atelet/ate-idp-server pods Running,
#    ate.dev CRDs present.
kubectl -n ate-system get deploy,sts,svc
kubectl get crd | grep ate.dev

# 2. A WorkerPool exists, is named what the orchestrator selects, and has a Ready
#    worker on a node atelet also runs on (see §5.3 — the pool is not installed
#    by ate-setup, and a tainted-with-the-wrong-key node hosts no atelet).
kubectl get workerpools.ate.dev -A
kubectl -n substrate-workers get pods -l ate.dev/worker-pool=planner-pool -o wide
kubectl -n ate-system get pods -l app=atelet -o wide
kubectl get nodes -L ate.dev/worker-pool -L cloud.google.com/gke-nodepool
kubectl get sandboxconfigs.ate.dev -o wide 2>/dev/null || kubectl api-resources --api-group=ate.dev

# 3. The certificate is issued so the https listener serves (needs the A record
#    for substrate_ingress_ip; see §5.1).
kubectl -n ate-system get certificate substrate-server-tls
curl -sI https://substrate.<your-domain>/          # 301/404 from the front, not a TLS error

# 4. The control plane answers over the public route.
GW=https://platform.archagentix.com
curl -s $GW/api/agent/substrate/status | jq .substrate   # expect connected: true

# 5. One real sandbox lifecycle, one API call (§11): ensure→create→dispatch→teardown.
curl -s -X POST $GW/api/agent/substrate/run -H 'content-type: application/json' \
     -d '{"prompt":"summarize this repo in five bullets"}' | jq

# 6. While it runs, watch the actor appear on a labelled worker node as a
#    gVisor sandbox, then get torn down after substrateActorTtlMs.
kubectl get pods -A -o wide -w | grep -i actor
```

Pass criteria: step 4 reports `connected: true`; step 5 streams a result; step 6
shows the actor pod scheduled on a node labelled `ate.dev/worker-pool`, running
under `runsc`, and disappearing after the TTL. A step-5 failure that names a
missing atespace/worker pool is the §5.1 field table, not a broken install.

## 9. Known limits / risks

- Pre-1.0 upstream: ateapi proto field numbers and CRD schemas can drift — pinned
  in `substrate.js` against the tracked `.proto`.
- gVisor runsc must be available on the pool's node image; plain containers are
  unsupported. Cloud Hypervisor microVM is the fallback.
- Actor cold-start / resume latency must fit inside the dispatching stage's request
  budget; measure on staging before defaulting orgs to `substrate`.
- The control-plane bearer (§5.4) is a *deployment* dependency, not a config one: the
  rotator only schedules once merged, and its kubectl permission only exists after a
  `terraform-substrate-gke` apply. Until both land, every ateapi call fails closed with
  the credential hint instead of silently trying anonymous — which reads as "the
  control plane is down" in the status tile.

## 10. Operator access — why the panel can be missing

Three independent gates, checked in this order:

1. **RBAC.** The full Settings page is the only one that carries the tiles. It renders
   only when the session holds `settings` at `write`
   (`public/js/views/settings.js` — `canWriteGlobal`); otherwise
   `renderScopedPolicySettings` replaces it and the substrate tiles are never in the DOM.
   Server-side the same permission guards the routes behind it
   (`/api/settings`, `/api/agent` in `services/gateway/src/index.js`), so a 403 there
   means the UI would be lying. The role resolves through `resolveRole`
   (`packages/shared-core/src/authz.js`): `AUTH_ADMIN_EMAILS` bootstrap → the Firebase
   `role` custom claim → `AUTH_DEFAULT_ROLE` (unset ⇒ `viewer`, which is `settings: read`
   only and therefore cannot see or save the panel). Check a live session with
   `GET /api/auth/me` — it returns the resolved `{ role, permissions }`.
   As of 2026-11-05 the shared gateway runs with `AUTH_ADMIN_EMAILS=niravshah2705@gmail.com`
   and `AUTH_DEFAULT_ROLE=viewer`, so that account resolves to `admin` /
   `settings: write` and is not blocked at this gate.
2. **Settings read path.** `GET /api/settings` must expose `agentPattern` and every
   `substrate*` key (`publicSettings` in `services/orchestrator/src/routes/settings.js`).
   It exposed none of them while `POST /api/agent/substrate/pattern` happily persisted
   them, so the UI fell back to `cloudrun` on each load and the "Substrate configuration"
   card — gated on the active pattern being `substrate` — never appeared, making a
   correctly saved install look absent. Regression:
   `services/orchestrator/src/routes/settings.substrate.test.js`.
3. **Local install.** A `node_modules` older than the Langfuse migration aborts the whole
   stack at boot with `Cannot find module '@langfuse/client'`
   (`packages/shared/src/agent/analytics.js`), which also blocks `npm run test:e2e`.
   Run `npm install` before concluding the feature is missing.

`GET /api/agent/substrate/status` (the card's "Check control plane" button) also threw
`ReferenceError: Cannot access 'status' before initialization`: the actor list was gated
on `status_ok(status)` inside the same `const [status, actors] = await Promise.all([…])`
destruction that defines `status`, so every operator saw an error string instead of a
health line. Status is now awaited first and the actor list fetched only once connected.
Regression: `services/orchestrator/src/routes/agent.substrate.test.js`.

## 11. Loading one sandbox by hand

There is no "launch actor" button — the lifecycle is intentionally one API call, and the
actor is torn down in its `finally`:

```bash
GW=https://platform.archagentix.com      # or http://127.0.0.1:1456 locally
curl -s $GW/api/agent/substrate/status                          # control plane + actors
curl -s -X PUT $GW/api/agent/substrate/secrets/sync -d '{}' \
     -H 'content-type: application/json'                        # fingerprint-only preview
curl -s -X POST $GW/api/agent/substrate/run -H 'content-type: application/json' \
     -d '{"prompt":"summarize this repo in five bullets"}'      # ensure→create→dispatch→teardown
```

Unprovisioned pieces on the shared deployment today, each of which the run call surfaces
as an error rather than a silent no-op:

- `SUBSTRATE_ENABLED=true` and `SUBSTRATE_NODE_POOL=substrate-worker-pool` are set, and
  the pool exists (tainted, and labelled `ate.dev/worker-pool=planner-pool` by
  `substrate.tf` since the label is what the selector matches) — so `substrate.tf` is in plan.
- The front **is** serving `substrate.archagentix.com`, and after this cutover it serves it from
  inside the VPC. The earlier note here — that the A record still resolved to the previous box's
  address (34.14.137.62), so HTTP-01 answered nothing and `substrate-server-external-tls` had never
  been issued — was stale as of 2026-12-08: the operator repointed the record at bmctech.in, the
  certificate is `READY=True` with a Let's Encrypt chain valid to 2027-02-07, and the `https`
  listener resolves (§5.1, and the same correction in
  [`SUBSTRATE_INTERNAL_FRONT.md`](./SUBSTRATE_INTERNAL_FRONT.md)). Worth recording because the stale
  paragraph invited someone to "fix" a DNS record that was already correct — and because that
  nameserver fact (`ns1/ns2.bmctech.in`, not Cloud DNS) is exactly why this root has no issuer it can
  reach the name with: HTTP-01 needs a reachable port 80 and DNS-01 would need a Cloud DNS zone, so the
  internal branch ships no `Certificate` and the Secret is operator-owned (§DNS-01 in
  [`SUBSTRATE_INTERNAL_FRONT.md`](./SUBSTRATE_INTERNAL_FRONT.md)). The public
  `substrate-ip` (34.14.188.214) is released by the cutover apply; from that apply on the name must
  answer `10.10.0.21` to VPC clients by the operator's own record, and no public record should point at
  the released address.
- `SUBSTRATE_VERSION` is pinned to `v1.0.0` (checkout + image tag together, §5.2), and
  `SUBSTRATE_ATENET_DATAPLANE` is unset — so GKE installs the **envoy** data plane while the
  fleet-local reference installs agentgateway. The revision, the data plane, and the preview
  gates that differ are measured in §5.2 *Data plane and revision parity*; read that before
  debugging an actor bootstrap failure on GKE with the local T-08 remedy.
- The `ate-system` control plane is never installed by Terraform; it lands when the
  **Substrate control plane (preflight / install)** workflow runs with `mode=install`
  (§5 step 3, §5.2).
- Neither Cloud Run service carries `SUBSTRATE_URL` / `SUBSTRATE_INGRESS_URL`, so
  `configured: false` until the Settings store supplies them.
- `POST /api/agent/substrate/run` passes no `applyManifest` seam, so a credential the
  guardrail spec **grants** cannot be written (Secret CRUD is not an ateapi RPC, and no
  Cloud Run workload in this stack has a k8s client). The run refuses before it creates
  an atespace or an actor, and names the scopes it needed. A credential the spec does not
  grant is not an error: it is withheld and reported as `substrate.credentialWithheld`.
  Until a cluster-side applier exists, apply the `substrate-credentials` Secret out of band,
  or smoke against an organization whose vault resolves nothing.
- `PUT /api/agent/substrate/secrets/sync` has the same missing seam and now answers it the
  way the run path does: **`503 credential_sync_incomplete`** carrying the thrown reason and
  the fingerprint-only state — not the `200 { ok: true, sync: { pending: true } }` it returned
  for a swallowed throw. `pending` was the defect: it reads as queued, nothing was ever
  queued, and the operator found out from the actor's origin-side auth error two hops away.
  Nothing in `public/js` or `e2e/` called the route, so no caller had to move.
- **Two grants share the word "grant", and only one is Terraform's.** `substrate.tf` owns the
  RBAC one (`substrate-credential-reader`: the `atenet-egress` ServiceAccount may
  `get/list/watch` Secrets in the credentials namespace). The other is the credential
  provider's own gate — a `{ atespace, allowedNamespaces }` entry in the
  `k8s-credential-provider-namespace-policy` ConfigMap, which `--namespace-policy-file`
  mounts, or the Helm value `credentialProvider.namespacePolicies` where an installer owns the
  list (fleet-local: `clients/substratePolicy.ts`, serialized through
  `withSubstratePolicyWrite`; GKE: the upstream `ate-setup`, which leaves `policies: []` until
  someone edits it). A correct Secret in a namespace the policy does not name injects
  nothing, so the entry is a hard prerequisite and a control-plane re-install resets it.
  `syncSubstrateSecrets` therefore *reports* that entry as `grant` and sets `grantApplied:
  false` unless the caller passes a `grantCredentialRead` seam: it is one shared list that
  every tenant would read-modify-write, and no per-run credential sync owns it. The applier
  seam is handed `Secret` objects only — the earlier `kind: 'CredentialProviderReadGrant'`
  was a fabricated object no client could apply, so the second half of the path looked done.
  One further requirement on an applier: these manifests carry only the keys they own, so it
  must merge rather than replace (the same reason `onboarding/steps/key.ts` patches instead of
  applying — a verbatim apply deletes data keys the manifest omits).
- One credential namespace is one tenant. The Secret names are the upstream gateway's
  (`ghcr-pull-and-clone`, `openrouter-api-key`, `image-registry-creds`), so they cannot carry an
  org token, and `namespaces.tf` creates a single credentials namespace with a single reader Role
  deliberately. Two organizations syncing there overwrite each other, and both atespaces then
  read whichever credential landed last — that is a cross-tenant credential, not a name
  collision. Isolation is the `namespace` argument, which needs the cluster objects to match: a
  namespace per tenant, its policy entry, and a reader Role inside it. fleet-local already
  provisions the first two per tenant (`onboarding/steps/namespace.ts` creates the namespace and
  merges its policy entry, and seeds no Secret itself — the credential material is operator
  supplied); the GKE root templates neither, so its single shared namespace stands as
  single-tenant until it does.

## 12. A2A: the seam exists, nothing is behind it

`agentgateway.tf` puts an `a2a` listener on 8081 that admits no routes, no backends and no
agent cards, and the placeholder deliberately stops there instead of shipping a discoverable
surface. An agent card is a *discovery* document — a stable, cacheable URL a peer resolves
before it decides to call you — so the only party in this stack with anything to advertise is
**the orchestrator**: it is the one workload that already answers the two questions a peer would
ask. It can say who is calling, because `verifyActorJwt`
(`packages/shared-core/src/agent/substrate-runner.js`) resolves a bearer to a SPIFFE identity
and rejects anything outside the cluster trust domain, and it can say what a run cost, because
the dispatcher meters `usage`/`costUsd`/`traceId` for the org that admitted it. A card would
therefore point at the orchestrator's run contract behind the gateway front, authenticated by a
per-org virtual key — not at an actor. **Actor-local A2A is out of scope for a reason that is
structural, not editorial**: an actor is an ephemeral gVisor container that
`runPlanningOnSubstrate` suspends and deletes in the same request's `finally`, so its address
under the atenet-router (`<atespace>/<actor>`, decided by the `ate-target-actor` header) is
reachable only for the seconds one run lasts. A card naming it would be a URL that 404s minutes
later and that an external party caches anyway — and cross-tenant, it is worse than stale,
because a resolver that outlives the run is pointing at a slot the next run's actor fills. The
third reason is the cheapest to miss: there is no second party. plan-stage↔code-stage is Pub/Sub plus
Firestore stage commands, and putting a gateway-fronted A2A hop in the middle of that adds a
credential boundary and a trace span without adding a counterpart to talk to. Turning the seam
on is therefore a decision with three prerequisites — a card publisher, a cacheable address
that survives its own discovery, and a peer — none of which exists yet. Until then the
deny-by-absence listener is the honest end state, and flipping its
`allowedRoutes.namespaces.from` is the reviewable signal that someone finally has all three.
