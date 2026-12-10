# `terraform-kagent` — the kagent platform on the substrate cluster

Installs [kagent](https://kagent.dev) — the agent platform the fleet's
`backend: 'kagent'` profiles publish to — onto the same GKE cluster the Agent
Substrate runs on. One namespace, two Helm releases, one database bootstrap.

Dark by default: `kagent_enabled = false` creates nothing at all.

Read [`APPLY.md`](./APPLY.md) before the first plan. Read
[`../../../docs/KAGENT_LOCAL_TO_GKE.md`](../../../docs/KAGENT_LOCAL_TO_GKE.md) before
changing a value, because that file is the parity record and the list of what the
cloud does differently.

## What is installed

| Object | Owner | Notes |
|---|---|---|
| `kubernetes_namespace_v1.kagent` (→ `Namespace/kagent`) | this root (`namespaces.tf`) | labeled `ate.dev/api-access=true`; `create_namespace = false` on both releases so a re-render cannot drop that label |
| `helm_release.kagent_crds` = `kagent-crds` `1.0.1` | this root | eight `api.kagent.dev` CRDs, rendered as templates rather than a `crds/` payload |
| `helm_release.kagent` = `kagent` `1.0.0` | this root | controller, UI, built-in tool server, the `kagent-default` WorkerPool |
| `kubectl_manifest.db_init_job` (→ `Job/kagent-db-init-<hash>`) and `kubectl_manifest.db_init_config` (→ its ConfigMap) | this root (`stores.tf`) | roles, database, schema grants on the shared store, then verifies both DSNs |
| `google_secret_manager_secret.kagent` = `kagent-postgres-credentials` | this root (`secrets.tf`) | four keys, no version: the values are minted by an operator (APPLY.md §2) and never enter state |
| `Secret/kagent-postgres-owner`, `Secret/kagent-postgres-readwrite`, `Secret/shared-postgres-credentials` | CI, from Secret Manager | values never enter state or HCL |
| the `RemoteMCPServer kagent-api` label | CI, re-asserted | see "What this root does not do" |

State lives under the `substrate/kagent` prefix of the fleet's Terraform bucket, in
its own root rather than inside `terraform-substrate-gke`: that root's
`gke_reconcile` job fails the entire run if its plan contains a delete
([`../../../.github/workflows/deploy.yml:1594-1607`](../../../.github/workflows/deploy.yml)),
so a stray `count` flip here would otherwise block the reconcile that owns the node
pools the actors run on. Same reasoning `terraform-velero/versions.tf:28-35` records.

## Values: one file, plus what only a variable can know

`values/kagent/base.yaml` holds the release-level decisions — the substrate client
certificate, the startup-probe migration budget, the database auth shape, the
placeholder provider, the subcharts that stay off. `helm.tf` renders the
cluster-shaped half: the three substrate endpoints, the two DSN secret refs, the role
names, the four placement maps, the images, the auth mode.

The split is not cosmetic. A list-valued key written in both sources is silently
truncated by Helm's merge (maps deep-merge, lists replace), so `kagent-infra.test.js`
re-implements the merge and fails if any list key appears twice.

## The database, and why it is not fleet-local's

fleet-local shares the substrate's bundled Postgres: database `atepg`, schema
`kagent`, logins authenticated by podcert client certificates. Making that work takes
three edits to objects the substrate installer owns — a `pg_hba.conf` line in
`postgres-config`, a `--postgres-client` argument on `podcertificate-controller`, and
an additive NetworkPolicy — and fleet-local's own `s07-kagent.sh:64-97` documents that
the first two are reverted by a rerun of the substrate step and must be re-asserted on
every install.

This root instead uses **`fleet-postgres` in `shared-stores`**, the database
[`../terraform-litellm`](../terraform-litellm/README.md) owns and exports as
`shared_postgres_host` and which [`../terraform-flexprice`](../terraform-flexprice/README.md)
already consumes across that same seam. kagent gets its own database (`kagent`), its
own pair of roles and logins, and password authentication, so:

- nothing in `ate-system` is patched, so nothing can be reverted by a substrate
  re-install — which is the direct answer to
  [`../terraform-substrate-gke/README.md:232-239`](../terraform-substrate-gke/README.md),
  "A Terraform owner for those releases would fight `helm upgrade` on every reconcile":
  there is nothing here to fight, because this root is the only owner of the objects it
  writes, and the substrate control plane on this cluster is not a Helm release at all;
- the chart's `database.postgres.clientCertificate` stays `false` (its own default), so
  no podcert projection is added to a pod that needs no certificate from that signer;
- the cost is a divergence in *where* the schema lives, recorded in
  `docs/KAGENT_LOCAL_TO_GKE.md` §2 rather than papered over.

The bootstrap Job verifies both DSNs by connecting with them. That check exists because
of fleet-local's T-15: a DSN the driver rejects at parse time otherwise surfaces as a
migration timeout on a pod that looks healthy.

## Placement

| Workload | Pool | Tolerations |
|---|---|---|
| `kagent-controller`, `kagent-ui`, `kagent-tools` | `substrate-system-node-pool` | none — the pool is untainted |
| `WorkerPool/kagent-default` workers | `substrate-worker-pool` | none — the substrate controller injects `ate.dev/sandboxClass` |

The root creates **no node pool**. `substrate-worker-pool` carries the gVisor taint
and runs `atelet`, and `substrate-system-node-pool` is the untainted control-plane
pool; both belong to `terraform-substrate-gke`. Because there is no pool object to
`depends_on`, the ordering guarantee that `terraform-litellm` gets from its own pool is
provided here by `kagent_reconcile`'s wait-for-Ready-node step — the velero precedent,
including its failure mode: on a parked pool the release sits Pending until `atomic`
rolls it back, and says nothing about why.

## Exposure: ClusterIP only, and deliberately not fronted

Every Service is ClusterIP. `ui.externalUrl` is empty. This root creates no Gateway,
no `HTTPRoute`, no `BackendTLS*` policy and no DNS record.

That is not an oversight waiting for a later change, and the reason is upstream's own,
quoted verbatim in the fleet-local policy that exists to contain it
(`fleet-local/deploy/networkpolicy/kagent-controller.yaml:1-4`): *"the kagent
controller's trusted-proxy auth parses the Bearer JWT WITHOUT verifying its signature,
so anyone who can reach :8083 could impersonate any user."* Reachability already *is*
the credential. fleet-local therefore admits `:8083` from exactly three sources — the
`kagent` namespace, `fleet-system` (BFF + oauth2-proxy), and `ate-system`/`atenet-egress`
(the T-08 bootstrap path) — and nothing else.

This install has none of those three guards: no oauth2-proxy front, no `:8083` policy,
`insecure` auth. So a load balancer in front of `kagent-controller` would not be an
unreachable-but-honest address, it would be an impersonation boundary opened to whatever
can reach the VIP. Nothing in this repository tests that decision (the substrate-front
assertions in `../substrate-internal-front.test.js` are about `ate-system`, not kagent),
which is why it is written here rather than delegated to a test.

Consequence, stated plainly: **an installed kagent is not a reachable one from Cloud
Run.** `KAGENT_API_URL` needs a transport decision that this root does not make for
you. APPLY.md §7 is the three options and what each one costs.

## Auth posture and residual risk

`config.server.auth.mode` defaults to `insecure` — the chart's own default, and the
operator's recorded decision for a platform used only from inside the cluster. The
fleet-local cluster runs `trusted-proxy` because it has an oauth2-proxy front and a
`:8083` NetworkPolicy; neither is part of this install, and `trusted-proxy` *without*
them is worse than `insecure`, because it looks like authentication while trusting a
header any in-cluster caller can write. `helm.tf` refuses that combination unless
`auth_mode_acknowledged = true`.

Two things the waiver does **not** cover, both worth reading before turning this on:

1. **The controller's RBAC.** With `watch_namespaces = []` — the default, and what
   fleet-local runs — the chart renders **ClusterRole**s whose rules include
   `get, list, watch` on `"" secrets, configmaps, services` across the whole cluster
   (`templates/rbac/reconciliation-role.yaml:54-63`). On this cluster that spans
   `substrate-credentials`, the namespace holding every organization's GitHub and LLM
   Secret. The egress-proxy doctrine says a model-generated agent must not be able to
   read a raw credential; a platform component that can read all of them, reachable
   without authentication from any pod, is the same hole through a different door.
   Set `watch_namespaces` to `kagent` plus the tenant namespaces the app provisions to
   turn those rules into Roles. It is not the default here only because those
   namespaces are created at onboarding time and a stale list is a permanent
   Forbidden loop.
2. **No NetworkPolicy of its own.** Nothing restricts who may dial `:8083` in this
   namespace. fleet-local's `deploy/networkpolicy/kagent-controller.yaml` is the
   additive policy that makes its auth mode defensible; on GKE the substrate-namespace
   policies do not reach into `kagent`, so the trust boundary is "any pod in the
   cluster". Recorded in `docs/KAGENT_LOCAL_TO_GKE.md` §4 as an accepted gap under the
   internal-only decision, not as work already done.

The upgrade path when the fleet wants real authentication is the chart's Kubernetes
TokenReview opt-in (`config.server.auth.serviceAccount.authority: kubernetes`) plus
`watch_namespaces` — not a front, and not a widened `ipBlock`.

## Secrets: names only

`secrets.tf` declares one Secret Manager container, `kagent-postgres-credentials`, and
no version of it. There is no `data "google_secret_manager_secret_version"` in this
directory, and no `set` block or literal credential anywhere in the root: whatever
holds read on the state bucket can read state, which is the rule
[`../terraform-litellm/secrets.tf:1-90`](../terraform-litellm/secrets.tf) states once
and every root repeats.

The container holds the two passwords **and** the two connection strings, because the
chart's only database input is a DSN, not parts. That duplication is closed by
verification: the bootstrap Job connects with each DSN. `kagent_reconcile` mirrors the
container into the two Kubernetes Secrets the chart reads (the chart wants two objects,
from one source). The admin login for the bootstrap Job comes from
`shared-postgres-credentials`, whose container belongs to `terraform-litellm` — this
root names it and never declares it.

## PodSecurity and the pool

`pod-security.kubernetes.io/enforce = privileged`, `audit`/`warn = restricted` —
deliberately NOT the `baseline` posture `terraform-velero`, `terraform-litellm` and
`terraform-flexprice` take, because this namespace hosts the WorkerPool's gVisor
ate-worker pods, whose chart-rendered template needs privileged-class permissions
(a `hostPath` volume, `NET_ADMIN`/`NET_RAW`/`SYS_ADMIN`, unconfined AppArmor and
seccomp). Under `baseline` those pods were refused at ReplicaSet level with
`violates PodSecurity "baseline:latest"` (observed 2026-12-10), a failure `atomic`
never reports — the platform just has no workers, ever. `warn`/`audit = restricted`
keep every privileged pod logged as a finding. The parity argument for the relaxation
is fleet-local's own namespace: kind's `kagent` carries no `pod-security/*` labels at
all, and an unlabelled namespace is exactly `privileged`.

## What this root does not do

- **It does not front kagent.** See "Exposure".
- **It does not own the `RemoteMCPServer kagent-api` label.** Upstream's template
  (`templates/toolserver-api.yaml`) renders that CR with no values hook for
  `kagent.dev/discovery=disabled`, and the only declarative route — the chart's global
  `labels` — would stamp the label on every object in the release. The chart re-applies
  the CR on every upgrade, so CI re-asserts the label after each apply, which is what
  fleet-local's `s07-kagent.sh:129-137` does for the same reason. `outputs.not_declarative`
  lists it.
- **It does not create ModelConfigs, Agents or Harnesses.** Those are per-tenant: the
  `kagent-tenant` chart in `fleet-local/deploy/charts/` is what the app installs into a
  tenant namespace, and the publish RBAC for it is
  [`../terraform-substrate-gke/kagent_rbac.tf`](../terraform-substrate-gke/kagent_rbac.tf).
  That RBAC binds per **tenant atespace** (`local.tenants`, plus
  `var.kagent_publisher_namespaces` — which `gke_reconcile` composes from
  `SUBSTRATE_ATESPACE_BY_ORG` and the repository variable `KAGENT_PUBLISHER_NAMESPACES`,
  `../../../.github/workflows/deploy.yml:1540-1543`), so this root's namespace is not one of its
  targets until an operator names it there. What this root does is make the platform those Roles
  publish INTO exist.
- **It does not patch the substrate install.** No `postgres-config`, no
  `podcertificate-controller` argument, no policy inside `ate-system`.
- **It does not enable the feature.** `KAGENT_ENABLED` and `KAGENT_API_URL` are the
  Cloud Run root's pair (`../../../docs/GCP_DEPLOY.md:453-533`), and this root turning
  green does not set them.
- **It declares no `otel_*` and no telemetry.** `terraform-observability` reads
  `kagent-ui` as a guest and its `variables.tf:336-340` sentence about "no root installs
  kagent" is now stale — that file's `kagent_namespace` still defaults to `kagent`,
  which is exactly the coupling `kagent-infra.test.js` pins.

## Known gaps

- No controller replicas beyond 1, and no PDB (`controller.pdb.enabled` stays false per
  the chart's own warning about a single replica).
- Nothing stages the kagent images into Artifact Registry, so a ghcr.io throttling event
  can fail a reconcile. `kagent_image_registry` is the knob, not a solution.
- The DSNs assume plain TCP to the shared store; if that store ever requires TLS, the
  operator-minted strings in `kagent-postgres-credentials` are the edit.
- Applied and converged by hand on `substrate-multitenant` 2026-12-11 (two blockers found
  and fixed: the namespace PSA label and the FQDN substrate endpoints — see APPLY.md §8 and
  `docs/KAGENT_LOCAL_TO_GKE.md` §6); the `kagent_reconcile` CI job went green the same day
  (run 48668364084, plan `0 create, 0 update, 0 delete`) after two further CI-only blockers
  were fixed — the un-declared k8s-side providers and the missing Job-completion wait (§9).

## Layout

```
versions.tf              backend "gcs" + the prefix and the reason this is its own root
main.tf                  providers, the gated cluster read, the composed names, the bootstrap SQL
variables.tf             every input, with the cluster fact it was read from
namespaces.tf            the namespace and the two labels that make the install work
secrets.tf               Secret Manager names, no values
stores.tf                the db-init ConfigMap and Job
helm.tf                  kagent-crds + kagent, and the three preconditions
outputs.tf               addresses, names, the non-declarative list, verify + operator actions
values/kagent/base.yaml  the release-level half of the values
terraform.tfvars.example every default, restated
APPLY.md                 ordering, minting the credentials, the two-phase apply, verification
```
