# FlexPrice: local (kind) → GKE — what runs where, and what keeps them identical

**Framing first: this is a parity completion, not a cutover.** The local stack
stays the development path — `deploy/flexprice/` remains the dev shape, the kind
install and the compose spike stay live and measurable
([`deploy/flexprice/README.md`](../deploy/flexprice/README.md)), and every
finding in `docs/FLEXPRICE_FINDINGS.md` keeps being re-checkable with no cloud
account. What this document records is that `deploy/gcp/terraform-flexprice/`
now runs **the same artifacts with the same configuration** as the local kind
install — one chart tree, one env map, one extras shape — so the sentence "the
local environment is migrated to GKE" is provable rather than aspirational.

What GKE changes is the *conveyance* (state, registry, storage class, node pool,
public front) and what stays byte-comparable is the *configuration*. The money
gate is unchanged either way: `flexprice_billing_cutover_enabled` defaults
`false` (`deploy/gcp/terraform/variables.tf`), and until
`docs/FLEXPRICE_AGPL_MEMO.md` clears, nothing on GKE bills an organization.

## 1. The local script deployment, as it runs today

Entry points, in order (the fleet-local wizard, `fleet-local/scripts/setup/`):

| Step | Command | What it does |
|---|---|---|
| 0 | `npm run billing:flexprice:bootstrap` (repo root, `scripts/flexprice-bootstrap.js`) | pins the checkout to `deploy/flexprice/VERSION` (v2.1.48 / 21524530), generates `deploy/flexprice/.env` with real secrets (mode 0600, never printed), builds `flexprice-app:phase0` |
| s01 | `fleet-local/scripts/setup/s01-kind.sh` | creates the kind cluster + nginx ingress (retained across steps) |
| s02 | `fleet-local/scripts/setup/s02-flexprice.sh` | runs `npm run billing:flexprice:helm` (`scripts/flexprice-helm.js`): nine idempotent phases — `preflight secrets chart infra dbinit temporal migration app verify` — staging the **tracked chart** `flexprice/infrastructure/helm/flexprice` (1.12.1, preferred over the checkout copy) into `helm/build/`, then `npm run billing:flexprice:provision` (mints this cluster's keys into `.env`), then applies `fleet-local/deploy/ingress/flexprice-api.yaml` → `http://api.flexprice.local` |
| s02 (extras) | applied by the script, kubectl-owned | `deploy/flexprice/helm/extras/01-db-init.yaml` (the `temporal` database the chart never creates) and `extras/02-temporal.yaml` (one `temporalio/auto-setup` Deployment + `flexprice-temporal-frontend` Service; the script registers the `default` namespace in the foreground) |
| s09 | `fleet-local/scripts/seed-flexprice.sh` | idempotent **configuration** seed via the API: the two usage meters (`ai-llm-token-credits`, `actor-compute-credits` from `fleet-local/deploy/flexprice/meters.json`), the PAYG plan + three INR prices (`prices-plan.json`), `wallet_topup_config` INR minimum, `invoice_config.auto_complete_purchased_credit_transaction`, and publishes `FLEXPRICE_PLAN_ID` into `fleet-bff-config` + restarts the BFF |
| s04/s05 | `deploy/flexprice/kind/` | not FlexPrice workloads: snapshots of the pre-existing `otel-system` Prometheus/OTel configmaps that actor-billing reads depend on (verified, not deployed) |
| fixes | `scripts/fixes/t30-selfhost-uis.sh` | optional inspection UIs: `flexprice.local` (separate `flexprice-front` image) + Temporal UI. The chart ships no dashboard |
| e2e | `fleet-local/scripts/verify-e2e.sh` | asserts the flexprice hosts and the ingest→query round-trip per org |

The configuration itself lives in `deploy/flexprice/helm/values-kind.yaml`
(the Helm twin of `deploy/flexprice/compose.yaml`'s `x-app` anchor) plus
`env`/`secretEnv` — one `FLEXPRICE_*` env var per config leaf, secrets only as
keys of the pre-created `flexprice-secrets` Secret.

## 2. The GKE conveyance

`deploy/gcp/terraform-flexprice/` (README + APPLY.md there are canonical; the
normal path is the `flexprice_reconcile` job in
`.github/workflows/deploy.yml`, triggered by changes to
`deploy/gcp/terraform-flexprice/**`, `deploy/flexprice/**` or
`scripts/flexprice-*`). The job reconciles on all of those, but it **rebuilds the
image only when an artifact input moved** — `deploy/flexprice/VERSION`, the tracked
chart copy, or `scripts/flexprice-stage-chart.js` — because a module edit cannot
change a byte of the binary and a rebuild would mint a new content-derived tag,
renaming the migration Job for a no-op. Otherwise it plans against the image the
stack is already running (or builds if there is nothing to resolve):

* Three `helm_release`s of one staged chart in namespace `flexprice`:
  `flexprice-infra` (three stores + StorageClass + SA — **no Postgres**, see the
  Stores row in §3) → `kubectl_manifest` extras →
  `flexprice-migration` (migration Job + Temporal `default`-namespace bootstrap
  Job) → `flexprice-app` (api/consumer/worker). The split exists because a
  single install deadlocks a cold cluster (migration pre-install hook ahead of
  the ClickHouse/Kafka Services); the local script solves the same problem by re-installing
  one release per phase. `fullnameOverride: flexprice` keeps every object name
  identical to the local stack.
* `values/base.yaml` is the cloud twin of `values-kind.yaml` — and since this
  change the two `env` maps are **key-for-key, value-for-value identical**,
  pinned by `deploy/gcp/flexprice-infra.test.js` (see §4).
* `extras.tf` reproduces the two local `extras/` manifests: the `temporal`
  database Job and the hand-rolled Temporal Deployment/Service.
* `node_pool.tf`: dedicated `flexprice-pool` (e2-standard-4, min 1 / max 3,
  tainted `fleet.dev/dedicated=flexprice:NoSchedule`); the staging injects
  select+tolerate into the three templates that expose no placement keys.
* `secrets.tf`: four Secret Manager containers of its own, plus the shared
  `fleet-postgres-password` it reads (no versions in state); CI mirrors
  them into the same `flexprice-secrets` Kubernetes Secret the chart is pointed at.
* `front.tf` (only when `ingress_hostname` is set): static IP + namespaced
  Issuer + Certificate + Envoy-Gateway `Gateway`/`HTTPRoute` → `flexprice-api:80`.

## 3. Parity map — every local config area versus its GKE counterpart

| Area | Local (kind, scripts) | GKE (terraform + CI) | Status |
|---|---|---|---|
| Chart | tracked `flexprice/infrastructure/helm/flexprice` **1.12.1**, staged (deps stripped) by `flexprice-helm.js` | **same tree**, staged by `scripts/flexprice-stage-chart.js` as `1.12.1+fleet.3`, pushed to Artifact Registry OCI, pinned via `var.chart_version` | equivalent |
| App image | built from pinned v2.1.48 commit, `flexprice-app:phase0`, `pullPolicy: Never`, `kind load` | same commit built by CI into Artifact Registry, content-derived tag + digest pinned (`var.image_tag`/`var.image_digest`), `IfNotPresent` | equivalent (same bytes, registry conveyance) |
| App config | `values-kind.yaml` `env` + `secretEnv` | `values/base.yaml` `env` + `secretEnv` — identical maps | **equivalent, pinned by test** (was: missing `FLEXPRICE_BULK_METER_USAGE_TRACKING_ENABLED`, the silent-zero-metering switch) |
| Infra probes | `infra.probes` values (20/6), chart 1.12.1 seam | same `infra.probes` block in `base.yaml`; staging verifies the seam rather than patching templates | equivalent |
| ClickHouse system logs | bounded by chart 1.11.0–1.12.1 (`systemLogs` defaults on) | same chart → bounded from first boot | equivalent (was: absent on the 1.10.0 cloud chart; upgrade path in APPLY.md §2 drops the `_0` orphans) |
| Stores | postgres 15.3, clickhouse 24.9-alpine, cp-kafka 7.7.1 (KRaft, fixed clusterId), redis 7.2-alpine, one replica each — all chart-owned in ns `flexprice` | **three** stores at identical images/ids (sizes per cloud: requests equal, limits raised), and the Postgres is `fleet-postgres` 15.3 in `shared-stores`, owned by [`terraform-litellm`](../deploy/gcp/terraform-litellm/README.md) and dialed through `FLEXPRICE_POSTGRES_HOST` | deliberate deviation: one metadata DB for FlexPrice + LiteLLM, with one owner |
| Storage | `standard` (kind local-path), `retainStorage: false` — "the cluster is the backup" | chart-owned `flexprice-retained` SC (`pd-standard`, `Reclaim=Retain`, WaitForFirstConsumer), `helm.sh/resource-policy: keep` on PVCs; the Postgres claim is 20Gi on the *other* root's `fleet-retained` class | deliberate deviation (durability is the point in the cloud) |
| Temporal | `extras/02-temporal.yaml` (kubectl-owned) + script-registered `default` namespace | `extras.tf` Deployment/Service + chart bootstrap Job (`temporalConfig.bootstrapNamespaces` in the migration release overlay) | equivalent, different owner of the same objects |
| temporal database | `extras/01-db-init.yaml` Job | `extras.tf` Job | equivalent |
| Migration | script phase, one release re-installed per phase, `asHook` default | separate `flexprice-migration` release, `asHook: false`, `wait_for_jobs`; Job name hashes env+tag | equivalent (steps identical: postgresSetup/clickhouse/kafka/seed on, ent/verify off) |
| Secrets material | `deploy/flexprice/.env` (gitignored) → `flexprice-secrets` Secret by the script | four owned plus one shared Secret Manager container → CI mirrors into the same Secret name/keys (the `postgres-password` key now comes from `fleet-postgres-password`) | equivalent shape, different custody |
| Plane keys | `npm run billing:flexprice:provision` (writes `.env`) | operator runs `scripts/flexprice-provision.js` once the front exists (APPLY.md step 2); root stack stores them as `flexprice-api-key-ingest` / `-money` | operator step, same script |
| Meters/plan/prices | `scripts/seed-flexprice.sh` (fleet-local PAYG plan) + `scripts/flexprice-seed-tiers.js` (dormant tier ladder) | `scripts/flexprice-provision.js` creates the meter catalog + `fleet-catalog` prices; per-org customer/wallet seeding is the billing service's path; tiers stay deliberately unenabled | equivalent intent, cloud naming per provision.js |
| Front | nginx `Ingress` `api.flexprice.local` (+ `--resolve` in scripts) | `front.tf`: Envoy Gateway, TLS, one A record `flexprice.archagentix.com` (human creates; nothing writes Cloud DNS) | equivalent function, dark until `ingress_hostname` is set |
| Scheduling | shared single kind node, no taints | dedicated tainted pool, min 1 (quorum can't park); excluded from `substrate-cluster-power.yml` by `flexprice-infra.test.js` | deliberate deviation |
| Namespace hardening | default kind PSP posture | `PodSecurity: baseline` (enforce), `restricted` warn/audit — `restricted` refuses uid-0 databases | deliberate deviation, documented |
| Release shape | one release `flexprice`, toggled per phase | three releases, disjoint `enabled` overlays, same rendered names | equivalent end state |
| Inspection UIs | `t30-selfhost-uis.sh`: `flexprice.local` + Temporal UI | chart `frontend: false`; the fleet SPA remains the operator UI; port-forward Temporal if ever needed | **not migrated, by design** |
| `wallet_topup_config` INR min + `invoice_config.auto_complete_purchased_credit_transaction` | written by `seed-flexprice.sh` (the BFF recharges with `PURCHASED_CREDIT_INVOICED` top-ups) | not written | local-only: cloud recharge settles with `PURCHASED_CREDIT_DIRECT` (`services/billing/src/recharge-settle.js`), which finalizes without that flag |
| Telemetry contract | `deploy/flexprice/kind/` configmap snapshots (otel-system) | the agentic telemetry plane (`deploy/gcp/terraform-observability`), which **reads these two snapshots' metric names** rather than restating them; the root stack's log-based metrics (`deploy/gcp/terraform/observability.tf`) stay the money path | separate conveyance, not this module — mapped in [`OBSERVABILITY_LOCAL_TO_GKE.md`](./OBSERVABILITY_LOCAL_TO_GKE.md) |

## 4. How the parity is kept (anti-drift)

`deploy/gcp/flexprice-infra.test.js` (runs in `npm test`):

* **env twin test**: the `env` key sets of `values-kind.yaml` and `values/base.yaml`
  must be identical, and every shared key must carry the same value — an env key
  missing on one side silently takes the image default (that is exactly how the
  bulk-metering zero worked). `secretEnv` must match key-for-key too.
* **probe windows**: both files must widen all four services to 20/6 via the
  `infra.probes` values seam.
* **chart supply chain**: `patched_chart_source` must be the tracked
  `flexprice/infrastructure/helm/flexprice`; `var.chart_version` must equal the
  `patched_chart_version` recorded in `deploy/flexprice/VERSION`; and the
  recorded `patched_chart_sha256` is **recomputed** by staging the tracked tree
  in-process — a chart edit that forgets to re-record the sha fails on the spot.
* **CI mirror**: every `secretEnv` target key must be one deploy.yml writes; the
  API-key map must name the seeded tenant; and the `SECRET_KEYS` pair list must
  equal `local.flexprice_k8s_secret_ids` — the merge of the four owned containers
  and the shared `fleet-postgres-password`, so a key that quietly stops being
  filled is a test failure rather than a pod in `CreateContainerConfigError`.
* **no second owner of the database**: `values/base.yaml` must keep
  `postgres.external.enabled: true` with no `postgres.internal` block, must not name
  the sibling root's `fleet-retained` class, and `var.postgres_host` must default to
  `fleet-postgres.shared-stores.svc.cluster.local`. The address half of that pin lives
  in `deploy/gcp/litellm-infra.test.js`, which compares this root's default against
  that root's rendered Service name — neither plan can see the other.
* **the operator's input file matches the module**: `terraform.tfvars.example` may
  name no variable this root does not declare, and every key with a non-empty default
  must carry that default — an example that drifted behind a bump is how a copied file
  pins the old chart. That gate is in `deploy/gcp/litellm-infra.test.js`, because it is
  the same rule for both roots and the shared-database contract lives there.

Bumping the tracked chart therefore forces, in one commit: the CI
`FLEXPRICE_CHART_VERSION`, the `chart_version` default, the copy in
`terraform.tfvars.example`, the VERSION lines, and any values changes the new chart
demands. APPLY.md §5 lists the three silent failures to re-check at every bump
(bootstrap Job, placement keys, probes seam).

## 5. Declaring an environment live (sequence)

Local (unchanged, always available): `bootstrap → s02 → provision → s09 seed →
verify-e2e`.

GKE, first time (details in APPLY.md):

1. `terraform-litellm` applied first — it owns the shared Postgres this stack boots
   against (APPLY.md §0).
2. `flexprice_plan_only` dispatch → greenfield plan is creates-only.
3. Seed the four owned Secret Manager containers + confirm `fleet-postgres-password`
   exists (operator material; CI refuses to mint).
4. Apply (CI does repos → namespace → releases, in order, `atomic` + wait).
5. Operator: `scripts/flexprice-provision.js` against the front — mints the two
   plane keys, creates meters and the `fleet-catalog` prices; stage the keys into
   `flexprice-api-key-ingest` / `flexprice-api-key-money` (root stack job).
6. Root stack: set `flexprice_base_url` / `flexprice_environment_id` (+
   supplier GST fields) — billing/admin/gateway consume them; the stack boots
   with FlexPrice **on** but the **cutover gate closed** until counsel clears
   the AGPL memo.
7. CI's "Verify the stack answers" is the GKE counterpart of the local `verify`
   phase: rollouts, Temporal namespace describe, `/health` 200, unauthenticated
   `/v1/meters` → 401. The ingest read-back (post an event, see it through the
   meter) is `scripts/flexprice-usage-verify.js` / the spike's
   `pipeline-health` shape, and must be run before trusting any cloud usage
   number — the zero-metering failure is invisible to liveness checks by design.

## 6. Known gaps this doc does not close

* **No data path kind→GKE.** A fresh FlexPrice database is minted per environment;
  local volumes are dev state and stay that way. There is also no migration
  *out* of the GKE module yet (APPLY.md §6).
* **The metadata Postgres is now a cross-root dependency.** `terraform-litellm` owns
  it, so this root cannot be applied first on a cold cluster, and growing that volume
  is `var.postgres_size` + a live-PVC patch over there, not a plan here (that root's
  APPLY.md §4). For an install that already has a `flexprice-postgres` StatefulSet, the
  move to `shared-stores` is a manual `pg_dumpall` → restore; nothing in either root
  triggers a restore.
* The ClickHouse `systemLogs` bounds are a chart default; `backgroundPoolSize: 2`
  assumes the cloud `limits.cpu: 2` — revisit if the CH pool sizes move.
* Tier-ladder enablement (`flexprice-seed-tiers.js --enable`) is a product
  decision gated behind the same memo, not a deploy step.
