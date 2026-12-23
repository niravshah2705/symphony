# `terraform-flexprice` — the FlexPrice billing platform, on GKE, from state

This root installs and reconciles the same FlexPrice stack that
`scripts/flexprice-helm.js` installs into a `kind` cluster on a workstation. It
does not create the cluster: it reads the existing `substrate-multitenant`
cluster (`../terraform-substrate-gke`) with a data source and installs into it,
the same way `../terraform-litellm` installs the LiteLLM proxy into that cluster.
That sibling root also owns the Postgres this stack boots against — see
"The database is not here" below.
The side-by-side mapping of every local
script step to its GKE counterpart — and the deliberate deviations — is
[`docs/FLEXPRICE_LOCAL_TO_GKE.md`](../../../docs/FLEXPRICE_LOCAL_TO_GKE.md);
the local dev stack itself is unchanged and stays the measured shape
([`deploy/flexprice/README.md`](../../flexprice/README.md)).

**Gate first, because it governs everything below.** `docs/FLEXPRICE_AGPL_MEMO.md`
is *NOT CLEARED for production*. Nothing in this root cuts a tenant over: the
root stack's `FLEXPRICE_ENABLED` is the conjunction of `flexprice_enabled` and
`flexprice_billing_cutover_enabled`, and the cutover variable defaults to `false`
(`../terraform/variables.tf`). So this module can build, probe and exercise a
real staging billing platform while **no organization's money moves**. Making it
bill a tenant is a separate, deliberate change with counsel behind it, not a
missing `vars.` entry.

One honest wrinkle in that framing, which is why the memo's §4.3 is the section to
read before opening the gate: this root does not install the chart byte-for-byte,
it installs a *staged* one (next section). The chart itself is this repo's tracked
copy — `flexprice/infrastructure/helm/flexprice`, the same 1.12.1 tree the local
kind install runs — and the staging edits are packaging metadata and scheduling
knobs rather than product logic. No patched byte is committed here — only the
transform and the sha256 of its output — but "is a manifest edit a modification
under AGPL" is a legal question, not an engineering one. It is recorded as question
4 in the memo's §7 and it is a reason the cutover stays a separate switch.

## What is installed

Three `helm_release`s of one chart in one namespace, plus two `kubectl_manifest`
Jobs, plus the front. They are three because a single install puts the migration
Job's pre-install hook ahead of the ClickHouse/Kafka Services its `wait-for-*`
init containers probe, and a cold cluster deadlocks — the header of
`scripts/flexprice-helm.js` records exactly
that, and solves it by re-installing one release four times. Terraform solves it
with `depends_on` instead, which lets each release's values stay stable:

| Release | Enables | Renders |
|---|---|---|
| `flexprice-infra` | the three stores (`clickhouse`/`kafka`/`redis`), `dataProtection.retainStorage`, the ServiceAccount | ClickHouse, Kafka, Redis StatefulSets + Services, the `flexprice-retained` StorageClass, the SA — **no Postgres** (`postgres.external.enabled: true`, see "The database is not here") |
| `flexprice-migration` | `migration.enabled=true`, `asHook=false` | the `-migration` ServiceAccount + the one-shot migration Job, and Temporal's `default` namespace bootstrap Job |
| `flexprice-app` | `api`/`consumer`/`worker` | the three app Deployments and `flexprice-api` |

Three stores, not four: the metadata database is not this root's to render, and the
migration Job's `wait-for-postgres` init container therefore dials a Service that
another root creates. That is a cross-root ordering, not a chart one, and CI holds it:
`flexprice_reconcile` declares `needs: [changes, litellm_reconcile]`
(`APPLY.md` §3).

Each release renders a name exactly once, so `helm.sh/resource-policy` cannot
conflict across them, and `fullnameOverride: flexprice` keeps every object name
identical to the local stack. Two details make that hold rather than merely look
tidy: the namespace bootstrap Job is a *hook* and belongs only to the release that
sets `temporalConfig.bootstrapNamespaces` (the migration one) — a second release
setting it would render the same Job name twice — and `templates/tests/` is not
part of an install manifest at all, so the chart's health-test pod is never an
object Terraform has to own. Objects the chart does not render at all — the
`temporal` **database**, and the hand-rolled Temporal **Deployment + Service** —
are owned here as `kubectl_manifest` (`extras.tf`).

All three run with `atomic`, `cleanup_on_fail`, `wait` and `timeout=900`. Those
four are what retire the script's `healPendingRelease()` and its per-phase pod
recreate dance; their cost is that a failed apply leaves nothing in-cluster to
inspect, which is why `APPLY.md` tells you to have CI dump pod status and events.
The migration release adds `wait_for_jobs`: `--wait` on its own does not treat a
completed Job as ready, and that release is nothing but Jobs.

## The database is not here

FlexPrice's metadata Postgres and LiteLLM's spend log are **one** server, and it is
owned by `../terraform-litellm`: a StatefulSet `fleet-postgres` in its own namespace
`shared-stores`. This root therefore ships `postgres.external.enabled: true` in
`values/base.yaml`, which is not a preference but the chart's off-switch —
`templates/infra/postgres.yaml` renders its Service + StatefulSet only when BOTH
`postgres.external.enabled` and `postgresql.enabled` are false. The reasons the split
is worth the extra root are in that README; the ones that land here:

* **One address, one source.** `flexprice.postgresHost` prefers
  `.Values.env.FLEXPRICE_POSTGRES_HOST` over `postgres.host`, and that same helper is
  what the migration Job's wait containers dial — so `var.postgres_host` is injected as
  an env pair (`FLEXPRICE_POSTGRES_HOST` / `FLEXPRICE_POSTGRES_READER_HOST`) into
  **all three** releases rather than written into the values file.
* **One password.** The Secret Manager container here is retired: `flexprice-secrets`
  keeps the key name `postgres-password`, because that is what the chart's templates
  reference literally, but CI fills it from the sibling root's
  `fleet-postgres-password`. Rotation is one edit.
* **`terraform destroy` here cannot take the database down.** That is the point of
  `shared-stores` as the ownership boundary: re-installing or destroying this root
  must not be able to delete the tables an LLM gateway is still writing.

`../terraform-litellm/APPLY.md` §1 covers the ordering and the one-time relocation of
an existing `flexprice-postgres` install (`pg_dumpall` → shared → restore, which no
plan should be able to trigger). The two roots' names are pinned against each other by
`deploy/gcp/litellm-infra.test.js`; the flexprice-side half by
`deploy/gcp/flexprice-infra.test.js`.

## What we stage, and why it is honest

The chart is **not** installed byte-for-byte. `scripts/flexprice-stage-chart.js`
derives a staged copy from the tracked chart
(`flexprice/infrastructure/helm/flexprice`, the same source
`scripts/flexprice-helm.js` installs locally) at every build and does its parts:

1. **Strips `dependencies:` and deletes `Chart.lock`.** The four subchart deps
   (bitnami postgresql/kafka/redis + temporal) are all conditioned off in this
   values shape, and Helm refuses to install a chart whose deps are not vendored.
   This is what `flexprice-helm.js` already does locally; it is a packaging fact,
   not a fix.
2. **Verifies the probe windows are values-driven.** The chart moved them into
   `.Values.infra.probes` at 1.12.1, so a `helm_release`'s values can widen them
   and staging leaves `templates/infra/*.yaml` untouched — the widening lives in
   `values/base.yaml`, mirroring `deploy/flexprice/helm/values-kind.yaml`
   (20/6 timeout/failure). Staging fails rather than guessing past a *partial*
   seam, and a chart that reverted to hardcoded literals would re-expose the old
   failure: on a busy node a cold Postgres loses a 3-5 s exec-probe race, gets
   SIGTERM'd mid-`dbmate`, and `backoffLimit: 0` fails the whole migration.
   (Text-editing a values-driven field is precisely what made the local cluster's
   every `helm upgrade` a four-database cold start; the §2 render check in
   `APPLY.md` is the guard.)
3. **Injects global placement into `postgres`/`kafka`/`redis`.** The node pool is
   tainted `fleet.dev/dedicated=flexprice:NoSchedule`, so a pod must both select
   and tolerate it. Those three templates expose **no** placement key (unlike
   `clickhouse.standalone.*`, `api.*`, `migration.*`, which do), so without this
   the databases would be Pending and only the app pods would land.

The staged chart's `sha256` is recorded in `deploy/flexprice/VERSION` next to the
image digest and chart version. If you are reviewing this and the sha does not
match what CI pushed, you are deploying templates nobody re-derived.

`var.chart_version` is `1.12.1+fleet.3` rather than `1.12.1`, and the build
metadata suffix is the point: Helm resolves a chart by name and version, so a
staged chart published under the untouched upstream version would be
indistinguishable from one pulled from elsewhere — and `helm list` in a live
namespace is where that difference stops being visible. The staging script
rewrites `version:` in `Chart.yaml` to match, so the packaged chart, the registry
entry and the `helm_release` all carry the same claim about what it is.

## Two things that are not enforced by a plan

* **Registering Temporal's `default` namespace.** At this commit the chart's own
  bootstrap Job does it, which is why the module sets
  `temporalConfig.bootstrapNamespaces` rather than shipping a Job. **If you bump
  the chart and that disappears**, the symptom is not a crash: the app starts, and
  the worker crash-loops with

  ```text
  ensure temporal server schedules: describe temporal schedule
  "credit-grants-processing": Namespace default is not found.
  ```

  A missing namespace is a *silent* data-plane failure — every scheduled
  grant/credit job is refused at describe time — so it is worth checking
  `temporal operator namespace list` after any chart bump.
* **Changing an immutable StatefulSet field** (volume templates, `serviceName`,
  `selector`). No Terraform provider flags fix that; it needs destroy-and-recreate
  of the PVC or pool. `APPLY.md` gives the sequence. Never automate it.
* **Proving a new image actually migrated.** `templates/jobs/migration.yaml` hashes
  `flexprice.env` *plus* `<repository>:<tag | .Chart.AppVersion>` into the Job's
  name, and this chart's `appVersion` is the constant `1.0.0`. So the tag is load
  bearing: `var.image_tag` empty means the Job name moves only when the config
  moves, and a release that changes the image but nothing else re-uses a completed
  Job and skips its versioned migrations — with `/health` still answering 200,
  because `/health` does not read the schema. CI therefore derives the tag from the
  digest it just pushed (`flexprice-helm.js` never had to care; it was always a
  fresh install).

## PodSecurity: `baseline`, not `restricted`

`restricted` refuses the postgres, redis, kafka and temporal pods outright (they
run as uid 0 or need `SETGID`/`CHOWN`). The namespace therefore enforces
`baseline` and only `warn`/`audit` at `restricted` — and the same posture is set on
`shared-stores` by the sibling root, so the database that is no longer rendered here
is not silently less hardened either. This is a real reduction
compared with the cluster default and it is documented rather than hidden: the
alternative is a namespace where the databases cannot start.

## Storage and the zonal reality

`dataProtection.retainStorage=true` makes the chart create the
`flexprice-retained` StorageClass (`pd.csi.storage.gke.io`, `pd-standard`,
`Reclaim=Retain`, `WaitForFirstConsumer`) and claim it for every component
through `flexprice.componentStorageClass`, with `helm.sh/resource-policy: keep` on
the PVCs. Terraform deliberately does **not** also declare that class: one object
with two owners is a conflicting field manager.

The plan said "regional class"; on `asia-south1-a` a regional PD StorageClass is
not available on a zonal cluster, so this is `pd-standard` and that deviation is
intentional. The type is `pd-standard`, not `pd-ssd`: it is ~4x cheaper per
GiB-month (HDD-backed, with IOPS scaling with volume size — acceptable for these
metadata-scale claims for now: 5Gi ClickHouse, 5Gi Kafka, 1Gi Redis; move to
`pd-balanced` with the same swap if they prove too slow). StorageClass `parameters` are immutable — a helm upgrade that changes
them fails unless the class object is deleted first — and existing PVs keep their
old disk until migrated; the procedure is
[`docs/GCP_PD_STANDARD_MIGRATION.md`](../../../docs/GCP_PD_STANDARD_MIGRATION.md).
Sizes mirror the local shape (CH 5Gi, Kafka 5Gi, Redis 1Gi). The
Postgres claim is not in that list: the shared database's volume is
`var.postgres_size` (20Gi, expand-only) on **that** root's own `fleet-retained`
class, declared in `../terraform-litellm/stores.tf`. Two StorageClasses, because one
class with two Terraform owners is a conflicting field manager — and
`deploy/gcp/flexprice-infra.test.js` fails if this root ever declares one named the
same.

## Node pool

`flexprice-pool`, autoscaled **min 1** / max 3, `e2-standard-4`. Min 1 is not an
oversight: a parked pool cannot serve a cold Kafka/ClickHouse quorum and the
StatefulSets have nowhere else to land. It is also the reason the pool name must
never appear in `.github/workflows/substrate-cluster-power.yml`'s
`SUBSTRATE_NODE_POOL` / `SUBSTRATE_SYSTEM_NODE_POOL` — the substrate pools sleep
at 03:00, and a parked pool holding a quorum does not come back as a quorum.
`deploy/gcp/flexprice-infra.test.js` pins that absence rather than trusting it.
The cost of all this is a fourth always-on node on a cluster whose other pools
sleep — and a fifth once `../terraform-litellm` is applied, since the gateway runs on
its own pool for the same reason (that pool is where the shared Postgres schedules).
Review both against the cluster's power budget before leaving this running.

## Secrets

Four Secret Manager **containers** of this root's own, plus one it reads: the
`postgres-password` key of `flexprice-secrets` is mirrored from the sibling root's
`fleet-postgres-password`, so `local.flexprice_shared_secret_ids` is kept separate
from `local.flexprice_secret_ids` and CI iterates the merge. The container
`flexprice-postgres-password` is **retired** rather than kept as an alias: one
credential in two containers is two rotation paths, and a version bump applied to
only one of them is a half-applied rotation that surfaces as an auth failure on the
side nobody restarted. None of them hold
versions in state, the same rule `../terraform-substrate-gke/agentgateway.tf`
follows. CI reads the
enabled versions and applies the Kubernetes Secret `flexprice-secrets`
out-of-band; `secrets.existingSecret` in `values/base.yaml` points the chart at
it. The plane API keys are minted by `scripts/flexprice-provision.js`, never by
Terraform — a key Terraform creates is a key whose rotation is a plan.

`roles/secretmanager.secretVersionManager` is the CI writer role, not
`secretAdmin` or a custom `secretVersionAdd` binding: `secretVersionAdd` is not
bindable at the secret level, so the intuitive grant is the one that fails.

### Where the keys come from

`flexprice-api-key-keys` is **not** a list of API keys. The server hashes whatever arrives in
`x-api-key` and looks the digest up, so the document is a map keyed by that hash:

```json
{
  "<sha256 of the raw key, lowercase hex>": {
    "tenant_id": "00000000-0000-0000-0000-000000000000",
    "user_id": "00000000-0000-0000-0000-000000000000",
    "name": "fleet-ingest",
    "is_active": true
  }
}
```

Three consequences, which is why this is written down rather than left to the shape of the
example:

* The raw key never appears in the file, so the file is not the place to look for it, and a
  document that maps **tenant id → raw key** — the intuitive reading of the name — authenticates
  nothing. Every call answers `401 Unauthorized` with the stack entirely healthy, which is the
  failure this section exists to prevent. `deploy/gcp/flexprice-infra.test.js` pins the shape.
* The hash is of the raw bytes, with no trailing newline: `printf '%s' "$KEY" | shasum -a 256`.
  A trailing newline is invisible in every log and reads as a different key.
* `tenant_id` must equal the `FLEXPRICE_ENVIRONMENT_ID` the caller sends, and that is the one
  seeded tenant the migration creates (`APPLY.md` §2). `scripts/flexprice-bootstrap.js` computes
  this map for the local stack; `fleet-gcp/scripts/setup/s08-flexprice-seed.sh` prints the
  derivation for the cloud container.
* Rotating a key (`scripts/flexprice-provision.js --rotate-keys`) invalidates its digest, so the
  re-mint and a new version of this map are **one** change. A rotation that only touches the
  caller leaves the old hash serving nothing.

## Public front and the one DNS record

`front.tf` renders the whole front only when `var.ingress_hostname` is non-empty,
so the module is deployable dark: regional static address, a **namespaced
Issuer**, Certificate, `Gateway` (443 + 80, because HTTP-01 must have a plain-HTTP
listener to land on) and an `HTTPRoute` to `flexprice-api:80` on Envoy Gateway
class `eg`.

Its own namespaced `Issuer` is not redundancy. The cluster's shared
`letsencrypt-prod` ClusterIssuer has `solvers[].http01.ingress`-style parentRefs
that name `substrate-ingress` and `agentgateway` only, so a certificate owned here
would never be handed a solver — issuance would sit `Pending` with no error.

**You create one A record:** `flexprice.archagentix.com` (or whatever
`var.ingress_hostname` is) → the `flexprice_ingress_ip` output, in
`var.region`, TTL 300. Nothing in this repo writes Cloud DNS, so issuance stays
`Pending` until that record resolves. `terraform output flexprice_dns_hint`
prints the line to give your registrar.

No Workload Identity: there is no `FLEXPRICE_S3_*`/GCS event storage in this
shape, so nothing reaches a Google API and `serviceAccount.perComponent` stays
false. The only Google IAM grant is `roles/artifactregistry.reader` on the node
Service Account, for the pull.

## Layout

```text
versions.tf        providers + partial gcs backend (init with prefix=substrate/flexprice)
main.tf            data source for the existing cluster; endpoint/CA/token; 3 k8s providers
variables.tf       every input, with the rationale inline
node_pool.tf       flexprice-pool (min 1)
namespaces.tf      flexprice namespace + PodSecurity labels
secrets.tf         four Secret Manager containers + the shared postgres-password read
values/base.yaml   the cloud twin of deploy/flexprice/helm/values-kind.yaml
helm_infra.tf      release 1: the three stores + StorageClass + SA (no Postgres)
helm_migration.tf  release 2: migration Job + namespace bootstrap
helm_app.tf        release 3: api / consumer / worker
extras.tf          the temporal database + the Temporal Deployment/Service
registry.tf        the two Artifact Registry repos + the APIs this root needs
iam.tf             node SA pull access
front.tf           address / Issuer / Certificate / Gateway / HTTPRoute
outputs.tf         ingress IP, base URL, dns hint, release + secret inventory
terraform.tfvars.example  the defaults an operator copies, pinned against variables.tf
APPLY.md           runbook: ordering, first apply, failure reading, destroy limits
```
