# kagent: local (kind) → GKE — what runs where, and what deliberately differs

**Framing first: this is a parity completion with one recorded divergence, not a copy.** The
local install stays the development path — `fleet-local/scripts/setup/s07-kagent.sh` plus
`fleet-local/deploy/kagent/values-base.yaml` remain runnable and remain what
`deploy/gcp/kagent-infra.test.js` cross-pins the chart versions against. What this document
records is that `deploy/gcp/terraform-kagent/` now installs the same chart at the same version on
the substrate cluster, and where the two are **not** the same and why.

The starting condition was like LiteLLM's, and worse in one way. Every consumer already assumed a
kagent plane: `deploy/gcp/terraform-substrate-gke/kagent_rbac.tf` provisions the publish RBAC,
`deploy/gcp/terraform-observability/variables.tf:336-340` scrapes `kagent-ui` as a guest, and
`docs/GCP_DEPLOY.md:456-536` wires six `KAGENT_*` inputs. On GKE there was nothing to point them
at: no namespace, no CRDs, no controller. Read against the right context
(`--context gke_adlc-9e72f_asia-south1-a_substrate-multitenant`), `helm list` there answers with
no kagent release and `kubectl get ns kagent` answers NotFound. A plan of the whole cloud stack
could be green with the platform entirely absent, because each of those consumers holds a
*hostname* or a *namespace name*, not a dependency.

> **A note on how this was measured, because the measurement was once wrong.** An earlier pass of
> this audit reported kagent as installed on GKE. It had read the **kind** cluster: the ambient
> kubectl context is `kind-flexprice-local`, and `shared-stores` does not exist there. Every fact
> below is from an explicit `--context`/`--kube-context` of the substrate cluster, re-read
> 2026-12-09.

## 1. Install surface — local versus GKE

| Area | fleet-local (kind) | GKE (`terraform-kagent`) | Same? |
|---|---|---|---|
| Chart | `kagent` **1.1.0** (s07:126) | `var.chart_version = "1.1.0"` | ✅ |
| CRD chart | `kagent-crds` **1.1.0**, installed first with `--wait` (s07:123) | `helm_release.kagent_crds`, applied in phase 1b, waited to `Established` for all eight | ✅ |
| Namespace | created by `kubectl create namespace` (s07:37) | `kubernetes_namespace_v1.kagent`, `create_namespace = false` on both releases | shape differs, name same |
| `ate.dev/api-access=true` | applied by s07:109-114 | set in `namespaces.tf` (the live `ate-api-server` policy on both clusters admits :443 on exactly this label) | ✅ |
| Values | `deploy/kagent/values-base.yaml`, one file | `values/kagent/base.yaml` + a `yamlencode` overlay in `helm.tf` (the cluster-shaped half) | split, not duplicated |
| Auth mode | `trusted-proxy` (values-base.yaml:16) | `insecure` — see §4 | ❌ recorded |
| oauth2-proxy subchart | enabled, with `40-kagent-fix.sh` re-asserting headers | `oauth2-proxy.enabled: false` | ❌ recorded |
| WorkerPool | `kagent-default`, gvisor | `kagent-default`, gvisor, `substrate-worker-pool` | ✅ name/class |
| Worker image | `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0` | `ghcr.io/agent-substrate/substrate/ateworker-gvisor:v1.0.0` | ❌ §3 |
| Sandbox guest | `config.sandboxes.guestImage` digest-pinned in `deploy/kagent/values-base.yaml` — the chart ships it empty and compile rejects an empty or tag-pinned guest | the same digest pinned in `values/kagent/base.yaml` (2026-12-24); `kagent-infra.test.js` fails a move on one plane only. The **live** release still renders `guestImage: ""` until the next apply | ✅ values, apply pending |
| Database | substrate's bundled `postgres.ate-system.svc`, database `atepg`, schema `kagent` | `fleet-postgres.shared-stores.svc`, database `kagent` | ❌ §2 |
| Login auth | podcert client certificates | passwords in the DSN | ❌ §2 |
| NetworkPolicies | `kagent-controller.yaml` (admits kagent + fleet-system + ate-system/atenet-egress on 8083) and `postgres-kagent.yaml` | none — §4 | ❌ recorded |
| RemoteMCPServer label | `s07:137` re-asserts after every install | `kagent_reconcile` re-asserts after every apply | ✅ mechanism |

The rows that read ✅ are what the two clusters agree on *by construction*, and the CI job's chart
pin plus `kagent-infra.test.js` are what stop them from agreeing only on the day this was written.
One of them is qualified: the sandbox guest now matches in the **values**, and a live GKE release
still renders `guestImage: ""` until the next apply (§5 of
[`KAGENT_1_1_0_MIGRATION.md`](./KAGENT_1_1_0_MIGRATION.md)).

**What 1.1.0 bought, and which part of it is actually used** (the in-place upgrade itself, with its
snapshot and rollback gates and the 2026-12-24 live result, is
[`KAGENT_1_1_0_MIGRATION.md`](./KAGENT_1_1_0_MIGRATION.md)). Diffing
the eight CRDs at `kagent-crds` 1.0.1 against 1.1.0 (the two charts, `helm pull` + schema walk — not
the release notes) is additive except one removal: `ModelConfig.spec.azureOpenAI.azureAdToken` is
**gone**, so a stored ModelConfig carrying it is rejected on its next write (nothing in this repo
renders it). Of what 1.1.0 added, exactly one thing is in use: `SandboxTemplate.spec.workspace` is
**live on the local cluster** (applied, prepared, and read back out of a resumed sandbox on
2026-12-24 — [`KAGENT_SANDBOX_LOCAL.md`](./KAGENT_SANDBOX_LOCAL.md) §3, §7b). Deliberately unused, on
both clusters: the same `GitWorkspaceSource` on `Agent.spec.workspace`, `EgressPolicy`
`destinations[].rules[]` + `authentication.credentialProvider` (both need a provider registered with
the egress gateway, which neither cluster has), `AgentTemplate.spec.tools[].subAgent.mode`
(`AsTool` is Go-ADK-only, so it is unimplementable on the BYO runtime images this fleet builds),
`Harness.spec.{resources,securityContext}` and `substrate.workerPoolRef.namespace`, and cross-group
`group`/`kind` on reference fields. `RemoteMCPServer.spec` is untouched between the two — the only
difference in that CRD is the ordering of `status.conditions.items.required` — which is why §4's
discovery-label workaround and the CEL refusal of `spec.tls` on an `http://` url both carry over
unchanged.

## 2. The database, and why the cloud does not use the local one

fleet-local shares the substrate's bundled Postgres. Making that work takes three edits to objects
the substrate installer owns, and s07 documents all three as things a substrate rerun reverts:

1. a `pg_hba.conf` line in `postgres-config` admitting `kagent_*_user` (the live GKE copy, re-read
   2026-12-09, contains **only** `hostssl atepg substrate_owner_user,substrate_readwrite_user all cert`);
2. a `--postgres-client=kagent/kagent-controller=kagent_owner…` argument on
   `podcertificate-controller` (absent on GKE entirely);
3. an additive `NetworkPolicy/postgres-kagent` opening `ate-system/postgres:5432` to the controller
   (the GKE `postgres` policy admits `app=ate-api-server` on the named port `postgres` and nothing else).

This root uses **`fleet-postgres` in `shared-stores`** instead — the store
`terraform-litellm` owns and exports as `shared_postgres_host`, and which `terraform-flexprice`
already consumes across that same seam. kagent gets its own database, its own two roles and two
logins, and password authentication:

- **nothing in `ate-system` is patched**, so nothing can be reverted by a substrate re-install.
  This is the direct answer to `../terraform-substrate-gke/README.md:232-239`
  ("A Terraform owner for those releases would fight `helm upgrade` on every reconcile"): the
  object of that sentence — the substrate control plane — is not a Helm release on GKE at all
  (installed by `ate-setup` static manifests), and this root writes no object it does not own;
- the chart's `database.postgres.clientCertificate` stays `false` (its own default), so the
  controller pod gains no `/run/postgres.podcert.ate.dev` projection it does not need. The
  **substrate** client cert is a different projection and stays enabled: this cluster has all four
  podcert signers published as live ClusterTrustBundles (`podidentity`, `postgres`, `servicedns`,
  `egress-mitm`);
- the DSN shape therefore is `postgresql://<user>:<pw>@fleet-postgres.shared-stores.svc:5432/kagent?sslmode=disable`.
  Copying fleet-local's podcert DSN here is the `invalid PostgreSQL connection string` failure in
  APPLY.md §8: those `sslcert`/`sslrootcert` paths do not exist in this pod, and pgx reads them at
  **parse** time;
- the bootstrap Job (`stores.tf`) creates the roles, the database, the schema and the three
  `ALTER DEFAULT PRIVILEGES` lines, then **connects with both DSNs** and prints
  `both DSNs verified`. That verification exists because of fleet-local's T-15, and `kagent_reconcile`
  refuses to proceed to the parent release without that line in the Job log.

The divergence this leaves is *where the schema lives*: `atepg.kagent` on the local cluster,
`kagent` (its own database) on the shared store. A dump taken from one cannot be restored into the
other without renaming the database and re-issuing the grants. Recorded rather than papered over.

## 3. What will not port

- **The worker image repository.** fleet-local runs
  `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0`; GKE runs
  `ghcr.io/agent-substrate/substrate/ateworker-gvisor:v1.0.0`. Same tag, different org, and the
  cloud follows **the substrate install**: the live `substrate-workers/planner-pool` WorkerPool on
  this cluster names the `agent-substrate` path, and one cluster running two builds of "v1.0.0" is
  a debugging tax nobody asked for. `var.worker_image` is the knob; a validation refuses an untagged
  or `:latest` reference, because `substrateWorkerPool.create = true` makes the chart `fail` at
  template time — which under `atomic` presents as a rolled-back release, not a validation error.
- **`trusted-proxy` auth, with its two prerequisites.** The local mode is defensible only because
  there is an oauth2-proxy front and a `:8083` NetworkPolicy. Neither is part of this install (§4),
  and `trusted-proxy` without them is *worse* than `insecure`: it looks like authentication while
  trusting a header any in-cluster caller can write. `helm.tf` refuses the combination unless
  `auth_mode_acknowledged = true`.
- **The two NetworkPolicies.** `deploy/networkpolicy/kagent-controller.yaml` and
  `postgres-kagent.yaml` are kind-cluster objects; the GKE equivalents were not written, on the
  operator's instruction that this platform is internal-only. See §4 for what that decision accepts.
- **The podcert/`pg_hba`/`setup.sql` bootstrap path.** s07 runs substrate's
  `pkg/postgressetup/setup.sql` a second time under `kagent_*` names, from a `$SUBSTRATE_WORKTREE`
  checkout. That source tree is not on the cloud path, so the grant contract is restated as
  `db_init_sql` in `main.tf` — the same contract (two NOLOGIN roles, two LOGIN users assuming them,
  `ALTER DEFAULT PRIVILEGES FOR ROLE <owner>` for TABLES/SEQUENCES/FUNCTIONS), a different mechanism
  (psql `:'var'` + `format('%I'/%L)` + `\gexec`, idempotent without a DO block).
- **The `RemoteMCPServer kagent-api` label cannot be owned declaratively.** Upstream's
  `templates/toolserver-api.yaml` renders that CR with no values hook for
  `kagent.dev/discovery=disabled`; the only chart-wide route is `global.labels`, which would stamp
  the label on every object in the release. So it is a CI re-assert on both clusters, and
  `outputs.not_declarative` says so on every green run.
- **The `kagent-tenant` chart stays out of this root entirely.** Per-tenant ModelConfigs, Agents and
  Harnesses are installed by the app into an org's atespace (`fleet-local/deploy/charts/kagent-tenant`,
  whose `ci/values-gke.yaml` is the tenant shape), and the publish RBAC for them is
  `../terraform-substrate-gke/kagent_rbac.tf`. Note that root's seam precisely: it has **no**
  `kagent_namespace` variable — its Roles bind per tenant atespace, from `local.tenants` plus
  `var.kagent_publisher_namespaces` — which `gke_reconcile` composes from
  `SUBSTRATE_ATESPACE_BY_ORG` plus the repository variable `KAGENT_PUBLISHER_NAMESPACES`
  (`deploy.yml:1564-1567`, `docs/GCP_DEPLOY.md:543-547`). Making the platform namespace a publish
  target is an edit to that repository variable, not a consequence of installing this root — and
  never a hand `terraform apply` in that root, because the next untargeted merge then plans a
  delete of those Roles and fails its destroy gate (`docs/GCP_DEPLOY.md:547-550`).
- **The platform MCP servers, `markitdown-mcp` included.** All four
  (`fleet-local/deploy/{webfetch,a2ui-tools,decision-mcp,markitdown-mcp}`) are
  `imagePullPolicy: Never` Deployments in ns `kagent` that exist only because `kind load
  docker-image` streamed them into the node, and the tenant `mcp[]` URLs
  (`packages/shared/src/index.ts` `WEBFETCH_MCP`/`A2UI_TOOLS_MCP`/`DECISION_MCP`/`MARKITDOWN_MCP`) are
  same-cluster `*.kagent.svc.cluster.local` addresses. Porting one is three edits and a decision,
  not a copy: build and push the image to a registry the cluster can pull, change the pull policy,
  and re-derive its egress `ipBlock.except` list — kind's pod/Service/node ranges are
  `10.0.0.0/8` + `100.64.0.0/10`, and a GKE pod CIDR outside those would leave the "public only"
  policy *open* to the cluster's own pods.
  `markitdown-mcp` carries one more, specific to it: it is an **unauthenticated service that fetches
  a model-chosen URL**, which is safe on kind only because nothing can ingress there and its egress
  is locked. On GKE, gap 2 below ("no NetworkPolicy in the `kagent` namespace") means any pod in the
  cluster can drive it and the metadata endpoints are real GCE ones, so ship it only after the
  namespace policy exists or the front's oauth2-proxy treatment covers it. `docs/GCP_DEPLOY.md` has
  no MCP-server section today; adding one is the follow-up, not part of this root.
- **Nothing here reaches Cloud Run.** Every Service is ClusterIP and this root creates no front,
  because an address in front of an unauthenticated controller is not a transport fix. fleet-local
  states the reason in the header of the policy that contains it
  (`fleet-local/deploy/networkpolicy/kagent-controller.yaml:1-4`): *the kagent controller's
  trusted-proxy auth parses the Bearer JWT WITHOUT verifying its signature, so anyone who can
  reach :8083 could impersonate any user.* That policy does not exist on GKE (§4), so an ILB here
  would widen an impersonation boundary rather than route around one. APPLY.md §7 is the transport
  decision, and until it is made
  `KAGENT_ENABLED`/`KAGENT_API_URL` stay unset so the capabilities endpoint answers `enabled: false`
  rather than pointing at a host nothing can dial.

## 4. Accepted gaps, under "internal only"

The operator's instruction for this change was *no auth policy, we are using it internally only*.
That covers the front and the NetworkPolicy. It does **not** cover three things, and they are recorded
rather than closed:

1. **Cluster-wide Secret read by the controller.** With `watch_namespaces = []` — the default, and
   what fleet-local also runs — the chart renders **ClusterRole**s including
   `get, list, watch` on `"" secrets, configmaps, services`
   (`templates/rbac/reconciliation-role.yaml:54-63`). On this cluster that spans
   `substrate-credentials`, the namespace holding every organization's GitHub and LLM Secret. The
   egress-proxy doctrine says model-generated code must not read a raw credential; a component that
   can read all of them, reachable unauthenticated from any pod, is the same hole through a
   different door. The fix is `var.watch_namespaces`, which turns those rules into Roles; it is not
   the default here only because tenant namespaces are created at onboarding time and a stale list
   is a permanent Forbidden loop.
2. **No NetworkPolicy in the `kagent` namespace**, so the trust boundary is "any pod in the
   cluster", combined with `config.server.auth.mode = "insecure"` and
   `grpcReflection: false` (that one is set, and is the cheap half of the surface).
3. **`markitdown-mcp`'s egress policy is not portable as written**, and the consequence of not
   noticing is worse on GKE than on kind. The fleet-local manifest excludes
   `169.254.0.0/16` because that is where AWS-style metadata lives; on GCE the same link-local
   address serves the *node's* OAuth access token
   (`…/computeMetadata/v1/instance/service-accounts/default/token`), which is scoped by the node
   pool's scopes and not by any tenant. So copying the Deployment without its NetworkPolicy turns a
   document converter into a token-theft primitive reachable from every pod in the cluster — see §3.
   `deploy/gcp/terraform` creates no such policy today, and the in-pod DNS check in `server.py` is
   not a substitute (a short-TTL record can be rebound between the two lookups).

The upgrade path when real authentication is wanted is the chart's Kubernetes TokenReview opt-in
(`config.server.auth.serviceAccount.authority: kubernetes`) **plus** `watch_namespaces` — not a
front, and not a widened `ipBlock`.

Also open, and not auth: **no staging of kagent images into Artifact Registry**, so a ghcr.io
throttling event can fail a reconcile (`kagent_image_registry` is one knob for all five image
families via `global.imageRegistry`); **no PDB and one controller replica**; and **the DSNs assume
plain TCP** to the shared store, so if that store ever requires TLS the operator-minted strings in
`kagent-postgres-credentials` are the edit (APPLY.md §2).

## 5. Credentials and vault rules

One Secret Manager container, four keys: `kagent-postgres-credentials` =
`ownerPassword`, `readWritePassword`, `ownerConnectionString`, `readWriteConnectionString`. Minted
once by `APPLY.md §2`; nothing in HCL writes a value, and there is no
`google_secret_manager_secret_version` data source in this root — the rule
`../terraform-litellm/secrets.tf` states once and every root repeats.

- The two passwords and the two DSNs in one container **is** a duplication, and it is closed by
  verification rather than by structure: the bootstrap Job connects with each DSN, so a container
  whose strings drifted from its passwords fails the Job instead of failing a migration.
- `kagent_reconcile` mirrors it into three Kubernetes Secrets (the container whole, because the Job
  needs bare passwords to create roles; plus `kagent-postgres-owner` and
  `kagent-postgres-readwrite`, because the chart's only database input is a DSN). The mirror uses
  `jq -j`, never `-r`: a trailing newline in a DSN is rejected at parse time.
- The fourth object, `shared-postgres-credentials` in `kagent`, is **referenced, not declared**: its
  container is `fleet-postgres-password`, which belongs to `terraform-litellm`.
- **No kagent credential goes into an agent container's env.** `providers.openAI.apiKey` here is
  `sk-kagent-placeholder`, not a provider key: it exists because the chart's generated default
  ModelConfig requires a key to validate, while every real call goes to LiteLLM through a
  per-tenant ModelConfig. Per-org keys stay in the settings vault
  (`organizations/{org_id}/secrets/vault`) and behind the egress proxy, exactly as they do for every
  other provider; a validation on `provider_placeholder_key` refuses a value that looks real.
- The `substrate-credentials` namespace is not a kagent secret store. If a kagent actor needs an
  org key, it goes through the actor-egress substitution like every other actor, not through a
  Secret in `kagent`. There is no fifth place for a key here.

## 6. What has and has not been verified

**Verified against the live clusters (2026-12-09), both with an explicit context:**

- kagent is absent on GKE (no namespace, no release) and present on kind (release 1.0.0 rev 8,
  crds 1.0.1 rev 4) — the starting condition of this change;
- the four podcert signers exist as live ClusterTrustBundles on GKE, which is what makes
  `controller.substrateClientCertificate.enabled = true` viable;
- the `ate-api-server` NetworkPolicy on GKE admits :443 from a namespace labeled
  `ate.dev/api-access=true`, so the label in `namespaces.tf` matches the enforcement that actually
  exists there (not only on kind);
- `shared-stores/fleet-postgres` exists on GKE with its `Retain` PVC, its
  `shared-postgres-credentials` Secret, and the `litellm-db-init-<hash>` Job whose shape
  `stores.tf` copies;
- `substrate-worker-pool` carries `ate.dev/sandboxClass=gvisor:NoSchedule` and
  `substrate-system-node-pool` is untainted; `gvisor-default` is the only SandboxConfig;
- the chart's value schema, read from `helm pull` of kagent 1.1.0 and kagent-crds 1.1.0: which keys
  exist, that `nodeSelector` is set on controller/ui/tools but read by no template, that
  `substrateWorkerPool.create` without a `workerImage` is a template-time `fail`, that the
  tool-server CR has no label hook, and that `templates/rbac/reconciliation-role.yaml` grants
  cluster-wide Secret reads.

**NOT verified:**

- **This root has never been applied to a real cluster from CI.** Nothing here was converged by
  `kagent_reconcile`; the checks that ran are `terraform init/validate/fmt -check`, a **dark** plan
  (`kagent_enabled = false` → `No changes.`) and an **enabled** plan against the live cluster data
  source (`Plan: 6 to add, 0 to change, 0 to destroy` — namespace, Secret container, two releases,
  ConfigMap, Job), plus the contract tests. A plan is not an install: the migration budget, the
  WorkerPool resolution, and the DSN verification are all first-apply claims;
- whether the controller reaches the substrate API on this cluster (APPLY.md §6 is the log check);
- whether kagent's migrations succeed against `fleet-postgres` (the store has run FlexPrice, LiteLLM
  and the substrate planes; kagent's migration set is new to it);
- the `KAGENT_API_URL` transport, deliberately unmade (§3, APPLY.md §7).

`deploy/gcp/kagent-infra.test.js` is the anti-drift gate for the pairs above: chart pins versus
s07, tfvars defaults versus module defaults, the four credential keys versus the CI mirror versus
the chart's SecretRefs, `postgres_host` versus litellm's exported FQDN, the namespace name across
three roots, the eight CRDs in the CI wait, the six resources README claims, every
`APPLY.md §N` citation, and the fact that this job is path-filtered rather than implied by
`deploy_all`.
