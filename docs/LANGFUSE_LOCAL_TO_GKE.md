# Langfuse: local (kind) → GKE — why the two shapes differ, and what keeps each honest

**Framing first, because this one is not a migration.** The FlexPrice
([`FLEXPRICE_LOCAL_TO_GKE.md`](./FLEXPRICE_LOCAL_TO_GKE.md)) and LiteLLM
([`LITELLM_LOCAL_TO_GKE.md`](./LITELLM_LOCAL_TO_GKE.md)) documents each end with the same
sentence: *the same artifacts, the same configuration, a different conveyance*. Langfuse does
not get that sentence, and faking it would be the actual bug. **Local self-hosts Langfuse v3
inside the kind cluster; GKE's default is a client of Langfuse Cloud**, and
`deploy/gcp/terraform-observability/langfuse.tf` can self-host the same chart there when an operator
asks for it (`langfuse_enabled`, off by default). So the divergence this document exists to describe is
now a *default* rather than an absolute, and what still makes it a divergence is why the default is the
hosted service:

* the pair the trace sink authenticates with already has a home in the cloud design — the
  egress sidecar's `/langfuse` route (`packages/shared-core/src/egress.js`), which exists so no
  agent container ever holds a credential (`CLAUDE.md`'s egress section);
* a self-hosted Langfuse needs **four stores** (Postgres, ClickHouse, Redis, S3) plus a web and a
  worker Deployment. Locally it borrows all four from the FlexPrice stack and from RustFS
  (§1). GKE's install borrows them the same way rather than adding a store family of its own
  (§5) — but it still adds two Deployments and a bucket for a write-mostly debug surface, so it is
  a flag and not a default;
* the trace path is a **write-mostly debug surface**. Its retention, upgrades and blob store are
  somebody else's problem on Langfuse Cloud, which is the right trade for a stack whose operator
  count is one.

What this document therefore pins is the **convergence that is real**: the same key pair, the
same OTLP sink, the same `environment`/`service.name` dimensions, and the same "ClusterIP, never
exposed" posture on both places a Langfuse host is configured in-cluster (the LiteLLM callback and the
observability release). §5 is the constraint list the cloud install was written against — still in the
imperative, because it is still the rules — and §6 records the two things a release could not reuse:
the schema-init Jobs and the blob credential.

The standing constraint from both prior tasks still applies: fleet-local/kind remains the
development path, byte-identical. **No file under `fleet-local/` changes for this work** — the
local install is consumed as the source of truth, not modified.

## 1. The local install, as it runs today

Entry point is `fleet-local/scripts/20-langfuse.sh` (64 lines), reached from the wizard at
`fleet-local/scripts/setup/s05-observability.sh` step 5b — ordered deliberately, because
`fleet-local/scripts/setup-env.sh:81-85` records that Langfuse needs substrate's RustFS (step 6)
and the `langfuse` database/bucket (step 8) to exist first:

| What | Where | Detail |
|---|---|---|
| Chart | `20-langfuse.sh:58-59` | `helm upgrade --install langfuse oci://ghcr.io/langfuse/langfuse-k8s/charts/langfuse --version 2.2.0 -f deploy/langfuse/values.yaml --timeout 10m --wait` |
| Image | `deploy/langfuse/values.yaml:8` | `3.224.1`, and the file's header says why it stops at v3: **v4 requires ClickHouse ≥ 25.12 and the cluster runs 24.x** |
| Secret | `20-langfuse.sh:11-32` | `langfuse/langfuse-stores`, created once and **kept on re-runs** — salt, encryption-key, nextauth-secret, postgres/clickhouse/s3 passwords, the admin password, and the project secret key |
| ClickHouse role | `20-langfuse.sh:40-50` | `CREATE USER IF NOT EXISTS langfuse` then `ALTER USER` (so a re-run cannot silently keep a stale password), `GRANT ALL ON langfuse.*`, `GRANT SELECT ON system.*` |
| Stores | `values.yaml:66-141` | **all four external** (`deploy: false`): Postgres `flexprice-postgresql.flexprice` db `langfuse`; Redis `flexprice-redis-master.flexprice` **db 2, no auth**; ClickHouse `flexprice-clickhouse.flexprice:8123`; S3 → `http://rustfs.ate-system.svc.cluster.local:9000`, bucket `langfuse`, `forcePathStyle: true`, credentials copied from `ate-system/kagent-rustfs-credentials` |
| Blob admission | `20-langfuse.sh:54-56` | `deploy/networkpolicy/rustfs-langfuse.yaml` — without it "OTLP ingestion hangs on S3 PUT" (the comment's words) |
| Headless init | `values.yaml:43-64` | `LANGFUSE_INIT_*` mints one org/project/user with **fixed** keys (`fleet-local`, public key `pk-lf-fleet-local`, secret key from the Secret) so the LiteLLM callback can authenticate with no UI signup; `signUpDisabled: true`, `telemetryEnabled: false` |
| Heap | `values.yaml:39-42` | `NODE_OPTIONS=--max-old-space-size=1536`: the web init (Next.js + prisma + MCP registration) OOM-crash-loops at V8's cgroup-derived default under the 2Gi limit |
| Exposure | `values.yaml:35-36` | `ingress.enabled: false` — ClusterIP only, reached by `fleet-local/scripts/port-forwards.sh:13` (`svc/langfuse-web 3000:3000`). `fleet-local/scripts/verify-e2e.sh:37-38` asserts **no** langfuse/jaeger/prometheus Ingress exists |
| Downstream | `s05-observability.sh:84-102`, `30-litellm.sh:63-74` | two consumers are minted from the same Secret: `otel-system/langfuse-otlp-keys` (the collector's `LANGFUSE_OTLP_BASIC`) and `litellm/litellm-langfuse-keys` (`LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST=http://langfuse-web.langfuse.svc.cluster.local:3000`), after which `30-litellm.sh` re-applies the release with `values-patch.yaml` so the callback chain becomes guardrail + flexprice + metadata + **langfuse** |

Three shapes worth naming, because the cloud design inherits two of them and drops one:

1. **`pk-lf-fleet-local` is plaintext in a values file and that is fine** — locally it is a
   single-user dev cluster. The same literal never appears in `deploy/gcp/`.
2. **The Secret is the credential boundary, not the values file** — same rule the LiteLLM root
   follows, and the reason `langfuse-stores` exists at all.
3. **`LANGFUSE_HOST` reaches the proxy twice locally**: as a key of `litellm-langfuse-keys`
   (`30-litellm.sh:68`) *and* through `envVars` in the patched release. On GKE it has one source
   (§2). That divergence is deliberate and is pinned (§4).

## 2. What runs on GKE instead

By default, no workload: `langfuse_enabled` is `false` in
`deploy/gcp/terraform-observability/variables.tf`, so the trace path is configuration on three
existing things:

* **The egress sidecar** (`services/proxy`) owns the `/langfuse` route
  (`packages/shared-core/src/egress.js`, `EGRESS_ROUTES.langfuse`): `auth: 'basic-pair'`,
  `usernameKey: langfusePublicKey`, `secretKey: langfuseSecretKey`, upstream
  `langfuseUpstream()` = `LANGFUSE_BASE_URL` or `https://cloud.langfuse.com`. The agent sends the
  sentinel; the sidecar builds `Authorization: Basic base64(pk:sk)` and **fails closed** when
  either half is missing (`services/proxy/src/credentials.js`) — the pair is `basic-pair`, so a
  half-present credential is a refusal, not a partial header.
* **The settings service** holds the pair: `MANAGED_ENV` maps
  `langfusePublicKey → LANGFUSE_PUBLIC_KEY`, `langfuseSecretKey → LANGFUSE_SECRET_KEY`
  (`services/settings/app/services/secrets_service.py:82-85`), the vault key set includes both
  (`app/models/secrets.py:79-84`), and both are **excluded from `BROWSER_WRITABLE_SECRET_KEYS`**
  (`:119-120`) — a tenant must not be able to repoint the platform's trace sink. `packages/shared/src/egress-secret-parity.test.js`
  pins the pair's presence in all four secret maps, and `packages/shared/src/egress.test.js:146-151`
  pins the route's identity.
* **The optional fourth thing: a self-hosted release.** `deploy/gcp/terraform-observability/langfuse.tf`
  installs chart 2.2.0 / image 3.224.1 in the `langfuse` namespace on the observability pool, with every
  sub-chart `deploy: false` — it reuses `shared-stores/fleet-postgres`, the flexprice root's
  `flexprice-clickhouse` and `flexprice-redis`, and a GCS bucket it creates itself. The credentials reach
  it as the `langfuse-stores` Kubernetes Secret that CI mirrors (four containers this root owns, four it
  copies by name from other roots), and the address it publishes is the in-cluster one:
  `langfuse_url` / `langfuse_public_base_url` are what a **cluster-internal** consumer dials. A Cloud
  Run consumer needs the optional second front (`langfuse_front_enabled`, §5), because it cannot
  resolve a Service name and swallows the failure rather than reporting it.
  §5 is the constraint list that release was written against.

* **The agent runtime** writes spans: `configureLangfuse`
  (`packages/shared/src/agent/langfuse.js`) builds a `LangfuseSpanProcessor` against
  `CONFIG.LANGFUSE.url` (which is the proxied `/langfuse` base) with the sentinel as both keys,
  sets `service.name` on the OTel resource, and flushes on a bounded budget. The pair never
  enters `OTEL_EXPORTER_OTLP_HEADERS` — `CLAUDE.md`'s rule, because a model-run `env` would print
  it.

Deployment-level inputs live in the root stack (`deploy/gcp/terraform`), and they are all
**non-secret**:

| Input | Default | Emitted as | Note |
|---|---|---|---|
| `var.langfuse_environment` | `"prod"` | `LANGFUSE_ENVIRONMENT`, always | partitions dev/staging/prod inside one managed project |
| `var.langfuse_service_name` | `"ai-fleet-agent"` | `LANGFUSE_SERVICE_NAME`, always | **new** — see §3 |
| `var.langfuse_project_id` | `""` | `LANGFUSE_PROJECT_ID`, only when set | **new** — empty keeps Analytics' `GET /api/public/projects` lookup |
| `var.langfuse_base_url` | `""` | `LANGFUSE_BASE_URL`, only when set | data-residency / self-hosted override; validated to a path-free HTTPS origin |
| `var.extra_secret_ids` | includes `langfuse-public-key`, `langfuse-secret-key` | — | the containers the pair lives in; `deploy/gcp/bootstrap.sh:212-213` seeds them, `deploy.sh:238-239` too |
| `var.managed_provider_secrets` | `{ GITHUB_TOKEN = "github-token" }` | settings env | **opt-in**: the pair is mounted on the settings service only when an operator lists it, and `deploy.sh:250-253` says so out loud when no enabled version exists |

`deploy/gcp/deploy.sh` forwards the three trace inputs as `-var`s and validates the service name
token before a plan, so an operator sets them the same way as the rest of the stack.

## 3. Parity map

| Area | Local (kind) | GKE | Status |
|---|---|---|---|
| Langfuse server | self-hosted v3 (chart 2.2.0 / image 3.224.1), web + worker, `svc/langfuse-web:3000` | the **same chart and image** when `langfuse_enabled = true`; otherwise Langfuse Cloud (`https://cloud.langfuse.com`, or `var.langfuse_base_url`) | **parity, opt-in**: the install exists and is pinned to local's pair by `langfuse-cloud.test.js`; the default stays hosted |
| Trace ingest path | OTel collector → `otlphttp/langfuse` (`deploy/flexprice/kind/otel-collector-configmap.yaml:89`) and agent SDK → `svc/langfuse-web` | agent SDK → sidecar `/langfuse` route → cloud | equivalent function, different hop count |
| Key pair custody | `langfuse/langfuse-stores` Secret (`20-langfuse.sh`), keys minted into `otel-system/langfuse-otlp-keys` + `litellm/litellm-langfuse-keys` | Secret Manager `langfuse-public-key` / `langfuse-secret-key` → settings `MANAGED_ENV` → sidecar; a self-hosted release gets the SAME pair mirrored into `langfuse/langfuse-stores` | equivalent custody principle, different store: the local installer mints, the cloud root copies by container name |
| **One home for the pair** | one Secret, three readers | **one pair of containers, two readers** (the sidecar, and LiteLLM's mirror) — `terraform-litellm` no longer creates `litellm-langfuse-keys` as a *container* | **fixed here**: it was two containers, which is the `CLAUDE.md` "a credential has one home" violation |
| LiteLLM callback host | in-cluster `langfuse-web` FQDN, from `30-litellm.sh:68` | `var.langfuse_host`, **required when `langfuse_enabled`**, no fallback | **fixed here**: the old in-cluster default resolved a Service no `deploy/gcp` root creates |
| Callback Secret keys | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST` | the two keys only — host comes through `envVars` | one source per value (the local double-write is a `--reuse-values` artifact) |
| Trace dimensions | `LANGFUSE_INIT_*` mints org/project `fleet-local`; one service name | `var.langfuse_environment` + **`var.langfuse_service_name`** (new) + optional `var.langfuse_project_id` | **closed gap**: on GKE `LANGFUSE_SERVICE_NAME` had no setter, so every workload landed under the code default |
| ClickHouse / Redis / Postgres / S3 for Langfuse | borrowed from FlexPrice + RustFS, all `deploy: false` | borrowed from the same two roots — `shared-stores/fleet-postgres`, `flexprice-clickhouse`, `flexprice-redis` db 2 — with GCS in place of RustFS, all `deploy: false` | **parity**: the local `deploy: false` shape is what §5 recorded, and the release copies it |
| UI access | `port-forwards.sh:13` → `localhost:3000` | the hosted console, or `kubectl -n langfuse port-forward svc/langfuse-web 3000:3000` for the in-cluster install; `traceUrlFor()` links a trace from the SPA (`packages/shared/src/agent/langfuse.js:360`) | equivalent function, and the same access mechanism as local once self-hosted |
| Exposure | `ingress.enabled: false`, asserted absent by `verify-e2e.sh:37-38` | no Ingress/Gateway/HTTPRoute/Certificate naming langfuse, asserted by `langfuse-cloud.test.js` for the whole root; the LiteLLM root's own ClusterIP-only rule is pinned by `litellm-infra.test.js` | **same posture by construction** |
| Org/project model | single org, single project (`fleet-local`) | one managed project holds every tenant; org/project are trace tags (`deploy/gcp/terraform/variables.tf:803-811`) | deliberate: multi-tenancy is metadata, not separate projects |
| LangSmith | retired everywhere | retired everywhere | unchanged: nothing writes LangSmith traces (`CLAUDE.md`) |

## 4. How the parity is kept (anti-drift)

`deploy/gcp/langfuse-cloud.test.js` (runs in `node --test deploy/gcp/`):

* **one install, and only in the root that owns the trace plane**: `deploy/gcp/**` Terraform may
  declare a Langfuse release in `terraform-observability/langfuse.tf` and nowhere else — another
  root would mean two chart versions and two `langfuse-web` Services for one `var.langfuse_base_url`.
  `langfuse-web` as a *dialed* address stays forbidden outside the owning root, and the only front it
  may have is the internal one that same root builds — see the `ClusterIP only` bullet below.
* **no in-cluster guess**: `langfuse-web` appears nowhere in `deploy/gcp` *code*,
  `helm.tf` renders `LANGFUSE_HOST` from `var.langfuse_host` only, and the
  `helm_release.litellm` precondition is what turns "enabled with no host" into a plan error
  instead of silently-dropped traces. (Cross-variable `validation` needs Terraform ≥ 1.9; this
  root declares `>= 1.5.0`, hence a `lifecycle` precondition — the same choice
  `terraform-flexprice/front.tf` makes for `cert_email`.)
* **one home for the pair**: exactly one root declares the two containers
  (`terraform/variables.tf`'s `extra_secret_ids`), `terraform-litellm` reads them
  (`var.langfuse_secret_ids`), and `secrets.tf` there declares no langfuse container.
* **the cloud env surface**: `locals.tf`'s `common_env` emits
  `LANGFUSE_ENVIRONMENT` / `LANGFUSE_SERVICE_NAME` unconditionally and
  `LANGFUSE_BASE_URL` / `LANGFUSE_PROJECT_ID` only when set — and the *conditionals* must match
  the variables' defaults, or a dark value becomes a shipped empty env var.
* **the doc itself**: §1's chart and image literals are parsed out of
  `fleet-local/scripts/20-langfuse.sh` and `fleet-local/deploy/langfuse/values.yaml`, so a local
  bump without a doc update fails a test.

Already pinned elsewhere, deliberately not re-tested here: the `/langfuse` route identity and
`langfuseUpstream()` default (`packages/shared/src/egress.test.js:137-156`), `basic-pair`
injection and its fail-closed half (`services/proxy/src/proxy.test.js:150-175`), the pair's
presence in all four secret maps (`packages/shared/src/egress-secret-parity.test.js:91-107`), the
sidecar→metric binding for `cred_unavailable` (`deploy/gcp/observability-config.test.js:46-61`,
which is what makes a missing Langfuse pair alertable within 300s rather than merely silent).

## 5. Self-hosting Langfuse on GKE

These were written as constraints before any cloud install existed, and
`deploy/gcp/terraform-observability/langfuse.tf` is now the thing that satisfies them. They stay in
the imperative because they are still the rules: a change to the release that breaks one of them is
the mistake this section was written to prevent, and `langfuse-cloud.test.js` + the root's own
preconditions hold three of the five. What the release had to *add* beyond this list is a
`langfuse` GCS bucket with `force_destroy = false`, Workload Identity `roles/storage.objectUser`
instead of the HMAC pair §5 assumed, and two db-init Jobs (see §6).

* **Reuse the stores; add none.** Postgres = `shared-stores/fleet-postgres` (owned by
  `terraform-litellm`, one password container — a third Postgres is the mistake
  `flexprice-postgres-password` was); ClickHouse and Redis = the flexprice root's
  `flexprice-clickhouse:8123` / `flexprice-redis:6379`, the same external pattern
  `values/base.yaml` already uses for `postgres.external.enabled: true`. Locally this is exactly
  what `values.yaml`'s four `deploy: false` blocks do.
* **Blob store = GCS, not a sixth RustFS.** The chart's `s3` section is S3-compatible, so
  `storage.aws` + the four `LANGFUSE_*_BUCKET` variables against a GCS bucket, rather than importing
  the fleet-local RustFS install (`ate-system`, `kagent-rustfs-credentials`) into a third root. The
  installed shape is the chart's native `storageProvider: gcs` with the bucket owned by
  `langfuse.tf` itself: the pod's Workload Identity is the blob credential, so no
  `langfuse-s3-access-key` container exists — an HMAC pair would be a second, longer-lived path to the
  same objects, and the only reason kind needs one is that there is no ADC in a kind node.
* **ClickHouse version gates the Langfuse version.** Both stacks pin
  `clickhouse/clickhouse-server:24.9-alpine` (`deploy/gcp/terraform-flexprice/values/base.yaml`),
  and Langfuse v4 requires ≥ 25.12 — the same wall `fleet-local/deploy/langfuse/values.yaml:2-3`
  records. A v4 install is a ClickHouse upgrade first, in the root that owns it.
* **ClusterIP only, port-forward for the UI**, and a test in `deploy/gcp/` that refuses an
  `Ingress`/`Gateway`/`HTTPRoute`/`Certificate` naming langfuse — the rule
  `litellm-infra.test.js:382-397` already enforces for the gateway, for the same reason: a second
  publicly reachable surface is a second billing/credential surface nobody is watching.
  The chart's own Service stays `ClusterIP` for the same reason the collector's does, and the front
  that `terraform-observability/front.tf` can add beside it is a *second object*: regional,
  `address_type = "INTERNAL"`, `SHARED_LOADBALANCER_VIP`, on the subnet's Cloud Run egress range and
  this pool's node tag, and never a global address or a target proxy. That is the half of the old
  "not even an internal one" rule that was relaxed in December 2026, and `langfuse-cloud.test.js`
  now pins the remainder positively instead of banning the category: one address, internal, and no
  browser path in. The UI is still reached by `kubectl -n langfuse port-forward svc/langfuse-web
  3000:3000` and `langfuse_console_url` stays at its loopback default.
* **One home for the pair, unchanged.** A self-hosted instance consumes the same
  `langfuse-public-key` / `langfuse-secret-key` containers — as *mirrors*, keys of the
  `langfuse-stores` Secret, never containers this root creates and never a value in Terraform state.
  `var.langfuse_base_url` (root stack) and `var.langfuse_host` (LiteLLM root) are the two addresses
  that move together.

## 6. Known gaps this document does not close

* **No trace data path kind→GKE.** Local traces stay local. There is no export of the kind
  cluster's Langfuse project, and none is planned — the cloud project is the record.
* **One `service.name` per deployment.** `LANGFUSE_SERVICE_NAME` is now settable (§3), but it is
  one value across every container of a stack: planner, coder and worker spans still share a
  directory. `service.name` is set once on the OTel resource from
  `CONFIG.LANGFUSE.serviceName` (`packages/shared/src/agent/langfuse.js:112`), and nothing in the
  runtime carries a per-role label into it — per-role attribution needs that marker first, not
  another variable.
* **No langfuse-specific egress metric.** The `basic-pair` refusal is counted by the generic
  `fleet_egress_cred_unavailable`, whose filter names the `decision` value rather than the prefix
  (`deploy/gcp/terraform/observability.tf`). That is sufficient to alert, and insufficient to
  answer "how many trace exports failed last week" without a Logs Explorer query.
* **`langfuse_enabled=false` on the LiteLLM root means the proxy traces nothing.** The callback
  chain excludes `langfuse` and the Secret is unmounted (`helm.tf`), so billing and guardrails
  work while traces are simply absent. That is the default, and the agent-side OTLP sink is
  unaffected — these are two different Langfuse consumers, and conflating them is how an operator
  ends up hunting for a missing trace in the wrong place.
* **The hosted project's retention, users and alerting are outside this repo.** With the flag off —
  today's state — nothing here manages a Langfuse org. `LANGFUSE_INIT_*` headless provisioning is
  fleet-local's mechanism, and `langfuse.tf` carries the same block, so a self-hosted install comes up
  with org `fleet` / project `fleet` / one admin address from `var.langfuse_admin_email`; the hosted
  project's retention, users and alerts stay vendor-managed either way.
* **The shared databases have no Langfuse schema until first boot.** Neither `../terraform-litellm` nor
  `../terraform-flexprice` creates a `langfuse` database or role: `fleet-postgres` boots with
  `POSTGRES_DB=flexprice` and the `flexprice` role, and ClickHouse's only user carrying a password is
  the `flexprice` one that same root's values file names (`SHOW USERS` on the live server answers one
  row; `default` exists implicitly with no password and *rejects* a client that sends one). So the
  release would migrate into a database that does not exist, and as a user that cannot `CREATE`.
  `langfuse.tf` closes this with two `kubectl_manifest` Jobs —
  `CREATE DATABASE IF NOT EXISTS` and `GRANT`/`CREATE USER` as the store's own admin, read from the same
  mirrored Secret — because Helm has no hook ordering that puts them before the release's migration
  container. They are `create_before_destroy` and named by the content hash of their manifest, so changing
  the credentials or the namespace replaces a Job instead of skipping a no-op one: a Job whose spec changed
  but whose name did not never runs again, and the release silently migrates into nothing.
* **A self-hosted install is reachable from the fleet control plane without any front, and from Cloud
  Run only with one.** `langfuse_url` is a ClusterIP address, so the consumers it serves for free are
  the in-cluster ones: `deploy/gcp/terraform-fleet` (the BFF's OTLP sink and Analytics reads, which is
  what the Context Inspector panel reads through) and the LiteLLM/observability workloads. A Cloud Run
  workload has no path to a ClusterIP at all, and the failure is quiet: `langfuse_logger` swallows an
  export, so the service stays healthy and no trace arrives. That is now a *choice* rather than a wall:
  `terraform-observability`'s `langfuse_front_enabled` produces `langfuse_front_base_url`, a VPC-internal
  `http://<ilb>:3000`, and `../terraform`'s `langfuse_base_url` accepts it — with the pairing that
  makes it honest, `pipeline.tf` refuses an `http://` origin on an orchestrator that has neither
  `telemetry_vpc_egress_enabled` nor `substrate_vpc_egress_enabled`. The hosted `LANGFUSE_HOST` stays
  the default until an operator sets all three, and `terraform-fleet` keeps the DNS name either way.
  With the console still unexposed, the consequence for a reader is the point of the panel:
  `docs/CONTEXT_INSPECTOR.md` — with no browser path to Langfuse, the Context Inspector is the only way
  a human reads a run, which is why every "open in Langfuse" affordance degrades to a copyable trace id
  rather than a dead anchor.

## 7. Cutover: hosted → self-hosted, in order

§5 is the constraint list and `terraform-observability/APPLY.md` §11 is the install; this section is
only the **order**, because no precondition can enforce it. Every individual step is a legal plan, and
running them out of order produces a fleet whose trace record is split in two with nothing reporting an
error. Three consumers dial one base URL and each falls back on its own: the root stack keeps
`https://cloud.langfuse.com` while `LANGFUSE_BASE_URL` is empty, `terraform-litellm` keeps whatever
`LITELLM_LANGFUSE_HOST` says (it installs nothing, so a stale value there is a reachable host with the
wrong project), and `terraform-fleet` resolves the ClusterIP name from
`OBSERVABILITY_LANGFUSE_ENABLED` alone. `langfuse_logger` swallowing an export and `langfuseUpstream()`
defaulting to the vendor are the two quiet behaviours this sequence walks around.

**0. What a cutover does not do, decided before you start.**

* Nothing is destroyed. The hosted project keeps its traces; its retention, users and alerts stay
  vendor-managed (§6), and no command below touches them.
* No history is merged. Day one in-cluster has no 30-day baseline, so the Context Inspector's `Added
  over time` series, its cache-hit figure and any alert threshold derived from the hosted project mean
  nothing until the new one has a week of turns. Write down the hosted project id first — after step 4
  nothing in this repo points at it.
* The plane's node is a permanent line item. The pool is `count = var.stack_enabled ? 1 : 0`, statically
  sized at `node_min_count` = 1 `e2-standard-4` with a 100 GiB boot disk
  (`deploy/gcp/terraform-observability/node_pool.tf`), and it is deliberately absent from
  `.github/workflows/substrate-cluster-power.yml`'s park list — a stopped pool under a zonal PVC is a
  corrupted TSDB, not a paused workload, which is what `deploy/gcp/observability-infra.test.js` pins.
  What the instance itself costs is two web/worker pods on that node (`node_pool.tf:13` calls it "another
  always-on node next to `flexprice-pool`"), one GCS bucket, and nothing else: the trace data lands in the
  Postgres/ClickHouse/Redis that already run on their own pools (§5's reuse rule), so it buys no third
  machine for the stores.

**1. Plane first, and check how it is sized.**

```bash
PROJECT=adlc-9e72f CLUSTER=substrate-multitenant ZONE=asia-south1-a
gcloud container clusters describe "$CLUSTER" --location "$ZONE" \
  --format='value(autoscaling.enabled)'    # True, or nothing — "nothing" is why node_autoscaling_enabled is false
gh variable set OBSERVABILITY_STACK_ENABLED --body true
gh workflow run deploy.yml -f observability_reconcile=true
```

**2. The stores' owners, and the pair, before the release boots.** `terraform-litellm` and
`terraform-flexprice` must already be applied: this release dials `shared-stores/fleet-postgres` and the
flexprice namespace's ClickHouse/Redis and mirrors their password containers rather than owning them.
Then mint the project pair **first**, because that ordering is not cosmetic.
`deploy/gcp/terraform-observability/values/langfuse/base.yaml:73-82` feeds
`LANGFUSE_INIT_PROJECT_PUBLIC_KEY` / `LANGFUSE_INIT_PROJECT_SECRET_KEY` from the `langfuse-public-key` /
`langfuse-secret-key` keys of the mirrored Secret, and Langfuse's headless init creates on startup only
what is absent:

* A first boot while the two containers still hold the *hosted* project's pair creates the self-hosted
  project with those same key strings — one pair valid on two instances, which is the split trace record
  this whole section exists to prevent, with every probe green and nothing to grep.
* A pair minted after the first boot is not a rotation. Init only creates, so the project keeps the key
  it was built with; rotating one later is a console operation this sequence has no step for.

```bash
rekey() {                                  # $1 = secret name; $2 = the key prefix Langfuse requires
  local S="$1" OLD
  OLD=$(gcloud secrets versions list "$S" --filter='state=ENABLED' --format='value(name)' | cut -d/ -f2)
  if [ "$(printf '%s\n' "$OLD" | grep -c .)" != 1 ]; then
    echo "$S needs exactly one enabled version before it moves; the mirror reads latest" >&2; return 1
  fi
  printf '%s%s' "$2" "$(openssl rand -hex 16)" | gcloud secrets versions add "$S" --data-file=- --project "$PROJECT"
  gcloud secrets versions disable "$OLD" --secret="$S" --project "$PROJECT"
  echo "$S: $OLD disabled, $(gcloud secrets versions list "$S" --filter='state=ENABLED' --format='value(name)' | cut -d/ -f2) live. Values not printed."
}
rekey langfuse-public-key  pk-lf-
rekey langfuse-secret-key  sk-lf-
```

The generated half stays inside the shell: `$(openssl …)` is a substitution, `printf` is a builtin so no
`exec` ever carries the value in an argv, and the pipe hands it to `--data-file=-`. `pk-lf-` / `sk-lf-` are
the prefixes the product requires, not a house style, and the value must end with no newline — hence
`printf '%s%s'`, never `echo`. **Disable, never delete**:
the disabled version is step 9's rollback, and a deleted one is a hosted project you cannot reopen. If
`versions add` reports the secret does not exist, the root stack has never seeded it — both ids are in
`deploy/gcp/terraform/variables.tf:1068`'s `extra_secret_ids` default, so merge-to-main creates them.

Now turn the install on and let CI do the rest:

```bash
gh variable set OBSERVABILITY_LANGFUSE_ENABLED --body true
gh variable set OBSERVABILITY_LANGFUSE_ADMIN_EMAIL --body you@example.com   # LANGFUSE_INIT_USER_EMAIL; empty fails the plan
gh workflow run deploy.yml -f observability_reconcile=true
```

That run mints the four containers nothing else owns — `langfuse-salt`, `langfuse-encryption-key`,
`langfuse-nextauth-secret`, `langfuse-admin-password` — **absent-only**, because a re-mint would make
already-written payloads unreadable while every probe still passed, and then mirrors the eight keys of
`langfuse-stores`. Read the admin password back by name; never paste a value into a terminal log:

```bash
gcloud secrets versions access latest --secret=langfuse-admin-password --project "$PROJECT"
```

**3. Nothing left to do in a console.** That apply is the step that used to need a browser, and it
does not: the same headless block provisions the org and the project from `var.langfuse_init_org_id` /
`var.langfuse_init_project_id` (both `fleet`) and installs the pair minted in step 2, which is the
mechanism fleet-local has always used for the same reason (§1's `Headless init` row). So the console is
for *looking*, not for provisioning:

```bash
kubectl -n langfuse port-forward svc/langfuse-web 3000:3000
```

Sign in as `OBSERVABILITY_LANGFUSE_ADMIN_EMAIL` with the password read back above. One upstream caveat
worth knowing before that login is mistaken for a broken install: headless init has been reported to give
the created user org `OWNER` but only project `VIEWER`, with `LANGFUSE_DEFAULT_PROJECT_ROLE=OWNER` as the
workaround. That report is against v4 and this install is pinned to `3.224.1` (§1), so read it as
"expect a role gap, verify the role" rather than as a step.

No project id needs to move either: `LANGFUSE_PROJECT_ID` stays empty, so Analytics resolves the project
from the pair it was handed (`packages/shared/src/agent/analytics.js:451` — `GET /api/public/projects`).
That is what makes step 4 sufficient instead of a fifth edit.

**4. Redeploy everything that reads the pair, before any address moves.** The pair is *copied* at apply
time — into `litellm-langfuse-keys` and `langfuse-stores` by the mirror steps, and into
`terraform-fleet`'s `-var=langfuse_public_key`. Step 2 moved the container; what each consumer holds is a
copy taken at its own last apply, so a re-key that no job followed leaves each of them with a key that
names a project on the other instance. Either it still dials hosted (harmless, simply not cut over) or it
dials in-cluster and is refused: the agent-side export disappears silently, the orchestrator's reads
surface as an error in the panel.

```bash
gh workflow run deploy.yml -f deploy_all=true -f observability_reconcile=true
```

`deploy_all` converges the root stack, litellm, flexprice and the fleet BFF, and deliberately **not** the
observability job — that root's flags default to false, so a forced run whose repository variables do not
name them would plan the deletion of the plane it is meant to update. Add
`observability_reconcile=true` only when a key of the mirrored `langfuse-stores` map is what moved.

**5. Three addresses, one per consumer shape — and the shape depends on who dials.**

```bash
cd deploy/gcp/terraform-observability
# (a) the root stack: Cloud Run, so it needs the FRONT, and the front needs its own inputs first.
gh variable set OBSERVABILITY_VPC_NETWORK           --body <vpc-name>
gh variable set OBSERVABILITY_CLOUD_RUN_EGRESS_CIDR --body <10.x/yy>
gh variable set OBSERVABILITY_VPC_SUBNET            --body <subnet-name>   # unless pinning OBSERVABILITY_LANGFUSE_ILB_IP
gh variable set OBSERVABILITY_LANGFUSE_FRONT_ENABLED --body true
gh workflow run deploy.yml -f observability_reconcile=true
gh variable set LANGFUSE_BASE_URL --body "$(terraform output -raw langfuse_front_base_url)"
gh variable set SUBSTRATE_VPC_EGRESS_ENABLED --body true    # or TELEMETRY_VPC_EGRESS_ENABLED
# (b) the LiteLLM proxy: a GKE Deployment, so the in-cluster name is correct and the front is a detour.
gh variable set LITELLM_LANGFUSE_ENABLED --body true
gh variable set LITELLM_LANGFUSE_HOST --body "$(terraform output -raw langfuse_public_base_url)"
# (c) the fleet BFF: also in-cluster, and already covered by OBSERVABILITY_LANGFUSE_ENABLED.
#     FLEET_LANGFUSE_HOST exists to override that, not to duplicate it.
```

Enable the front one apply *before* the address, so nothing dials an ILB that has no healthy backends.
`front.tf` refuses the front without `vpc_network` + `cloud_run_egress_cidr` (an empty
`source_ranges` is a rule that permits nothing, and a bound address nobody can route to looks like a
network problem), and `deploy/gcp/terraform/pipeline.tf` refuses an `http://` origin on a service with
neither egress flag. Whichever flag you pick, the origin must fall inside the connector's ranges —
`VPC_EGRESS_MODE=PRIVATE_RANGES_ONLY` already covers an address in the subnet.

**Never put the ClusterIP DNS name in `LANGFUSE_BASE_URL`.** It passes the validation, the plan is
clean, and a Cloud Run container cannot resolve it — the sink then writes nothing forever. It is the
right literal for `LITELLM_LANGFUSE_HOST` and the wrong one for the root stack, which is why
`terraform-observability` emits the two addresses as two outputs.

**6. `FLEET_LANGFUSE_UI_URL` goes empty, not to the new host.** There is no browser route to the
install, and a link to a ClusterIP is a dead anchor in a panel a human is reading. `docs/CONTEXT_INSPECTOR.md`
is the design consequence: with the flag empty every "open in Langfuse" affordance degrades to a
copyable trace id.

**7. Verify, cheapest check first — and note that the panel is the end-to-end test.**

```bash
kubectl -n langfuse get job,pod                                  # two db-init Jobs complete, web + worker Ready
gcloud logging read 'resource.type="cloud_run_revision" AND jsonPayload.meta.decision="no_route"' \
  --project "$PROJECT" --limit 20 \
  --format='table(timestamp, jsonPayload.meta.prefix, jsonPayload.meta.upstreamHost, jsonPayload.meta.statusClass)'
```

Then: the LiteLLM job's in-pod probe prints `langfuse /api/public/health -> 200` (the only check that
runs from the pod's own network namespace); one prompt produces a trace in the new project; and a fresh
turn in the Context Inspector shows a non-zero `Context used` with its treemap categories. Zero context
on a healthy deployment *is* the swallowed failure — go back through (5a) before suspecting the panel.
The egress decision records name the refusal without ever carrying a header, the sentinel or a key.

What a parked fleet makes unverifiable, said plainly so a red step is not read as a broken release: the
`kubectl` checks in step 7 and the optional `port-forward` in step 3 need a running node in the namespace
they target, and on this cluster the substrate pools are parked — a tainted, zero-node pool leaves
`kube-system` DaemonSets unscheduled, so `exec`/`port-forward` there fails for a reason that has nothing
to do with Langfuse. Bring the pool up for the check, or read the node over SSH. Steps 1–4 do not need
either: with the pair minted in step 2, the cutover is three `gh variable set` calls and two workflow runs,
which is why the ordering above puts the credential before the release rather than after it.

**8. Retention last, because it is the only step that deletes.** `langfuse_blob_max_age_days` (default
90, `terraform-observability/variables.tf:556`) is a GCS lifecycle backstop for the case the record
describes — deployment retired, bucket left behind. It is not the limit that will find you first. The
events Langfuse writes land in the ClickHouse the **flexprice release owns**: 5 Gi of persistence and a
1 GB server-side memory ceiling
(`deploy/gcp/terraform-flexprice/values/base.yaml:260,268`, image `24.9-alpine` at `:265`). Filling that
volume is not a Langfuse outage; it takes the shared database down for FlexPrice, LiteLLM and the fleet
control plane with it. So set the project's own retention in the console before the first busy week —
step 3 removed the console from the *provisioning* path, and this is the one write in the sequence that
still has no route around it — and treat growing `standalone.persistence.size` as a change in the root
that owns the store; a zonal PVC resize is one-way. `trace_retention` / `loki_retention` in the same root
are the plane's windows and do not govern Langfuse's stores. And the reflex "just upgrade Langfuse" is a
ClickHouse upgrade first: v4 needs ≥ 25.12, which the shared server is not (§5).

**9. Rollback is one variable and two key versions.**

```bash
gh variable delete LANGFUSE_BASE_URL
gh variable delete OBSERVABILITY_LANGFUSE_FRONT_ENABLED   # or leave it on; nothing dials it
for S in langfuse-public-key langfuse-secret-key; do
  OLD=$(gcloud secrets versions list "$S" --filter='state=DISABLED' --format='value(name)' | cut -d/ -f2 | tail -1)
  NOW=$(gcloud secrets versions list "$S" --filter='state=ENABLED'  --format='value(name)' | cut -d/ -f2)
  gcloud secrets versions enable  "$OLD" --secret="$S" --project "$PROJECT"
  gcloud secrets versions disable "$NOW" --secret="$S" --project "$PROJECT"
  echo "$S: back on version $OLD (was $NOW). Names only."
done
gh workflow run deploy.yml -f deploy_all=true
```

(`tail -1` assumes step 2 left exactly one disabled version, which its guard is there to ensure; a
container with an older disabled history needs the number read off that list rather than derived.)

`OBSERVABILITY_LANGFUSE_ENABLED` can stay true. The release keeps its data (bucket
`force_destroy = false`), the in-cluster address keeps working for the consumers that were always
in-cluster, and LiteLLM's host can go back to the vendor independently of all of it — which is the
point of the three-address step: a rollback is a reroute, not a teardown.

**What is pinned, so this section cannot rot quietly.** `deploy/gcp/langfuse-cloud.test.js` holds five
agreements that prose cannot keep by itself: `deploy/gcp/deploy.sh`'s origin gate and
`deploy/gcp/terraform/variables.tf`'s validation accept exactly the same set (they disagreed in the field —
the script refused the `http://` front origin the Terraform was widened to accept, which produces a
documented path that fails while the plan beside it succeeds); every repository variable named in steps
1–5 exists as an input in `.github/workflows/deploy.yml`, so the runbook cannot advertise a dial nobody
wired; every `terraform output -raw` line here names an output `terraform-observability` actually
declares; step 2's promise that the install provisions the key pair is the `LANGFUSE_INIT_PROJECT_*`
wiring in `values/langfuse/base.yaml`, and the mint precedes the enable in the file's own order; and
`docs/GCP_DEPLOY.md` defers to this section for the address rule instead of restating it.
