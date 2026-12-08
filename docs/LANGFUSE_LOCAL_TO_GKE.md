# Langfuse: local (kind) → GKE — why the two shapes differ, and what keeps each honest

**Framing first, because this one is not a migration.** The FlexPrice
([`FLEXPRICE_LOCAL_TO_GKE.md`](./FLEXPRICE_LOCAL_TO_GKE.md)) and LiteLLM
([`LITELLM_LOCAL_TO_GKE.md`](./LITELLM_LOCAL_TO_GKE.md)) documents each end with the same
sentence: *the same artifacts, the same configuration, a different conveyance*. Langfuse does
not get that sentence, and faking it would be the actual bug. **Local self-hosts Langfuse v3
inside the kind cluster; GKE is a client of Langfuse Cloud.** Nothing in `deploy/gcp` installs
Langfuse, and the reason is not that nobody got to it:

* the pair the trace sink authenticates with already has a home in the cloud design — the
  egress sidecar's `/langfuse` route (`packages/shared-core/src/egress.js`), which exists so no
  agent container ever holds a credential (`CLAUDE.md`'s egress section);
* a self-hosted Langfuse needs **four stores** (Postgres, ClickHouse, Redis, S3) plus a web and a
  worker Deployment. Locally it borrows all four from the FlexPrice stack and from RustFS
  (§1). On GKE that would be a sixth workload family whose only consumer is a debug surface,
  installed into a cluster whose billing and inference paths are already converging on
  `shared-stores/fleet-postgres`;
* the trace path is a **write-mostly debug surface**. Its retention, upgrades and blob store are
  somebody else's problem on Langfuse Cloud, which is the right trade for a stack whose operator
  count is one.

What this document therefore pins is the **convergence that is real**: the same key pair, the
same OTLP sink, the same `environment`/`service.name` dimensions, and the same "ClusterIP, never
exposed" posture on the one place a Langfuse host is ever configured in-cluster (the LiteLLM
callback). Plus the record of what a future install must reuse, so it is a decision and not a
rediscovery (§5).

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

No workload. The trace path is configuration on three existing things:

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
| Langfuse server | self-hosted v3 (chart 2.2.0 / image 3.224.1), web + worker, `svc/langfuse-web:3000` | **none — Langfuse Cloud** (`https://cloud.langfuse.com`, or `var.langfuse_base_url`) | **deliberate divergence**: the thesis of this document |
| Trace ingest path | OTel collector → `otlphttp/langfuse` (`deploy/flexprice/kind/otel-collector-configmap.yaml:89`) and agent SDK → `svc/langfuse-web` | agent SDK → sidecar `/langfuse` route → cloud | equivalent function, different hop count |
| Key pair custody | `langfuse/langfuse-stores` Secret (`20-langfuse.sh`), keys minted into `otel-system/langfuse-otlp-keys` + `litellm/litellm-langfuse-keys` | Secret Manager `langfuse-public-key` / `langfuse-secret-key` → settings `MANAGED_ENV` → sidecar | equivalent custody principle, different store |
| **One home for the pair** | one Secret, three readers | **one pair of containers, two readers** (the sidecar, and LiteLLM's mirror) — `terraform-litellm` no longer creates `litellm-langfuse-keys` as a *container* | **fixed here**: it was two containers, which is the `CLAUDE.md` "a credential has one home" violation |
| LiteLLM callback host | in-cluster `langfuse-web` FQDN, from `30-litellm.sh:68` | `var.langfuse_host`, **required when `langfuse_enabled`**, no fallback | **fixed here**: the old in-cluster default resolved a Service no `deploy/gcp` root creates |
| Callback Secret keys | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST` | the two keys only — host comes through `envVars` | one source per value (the local double-write is a `--reuse-values` artifact) |
| Trace dimensions | `LANGFUSE_INIT_*` mints org/project `fleet-local`; one service name | `var.langfuse_environment` + **`var.langfuse_service_name`** (new) + optional `var.langfuse_project_id` | **closed gap**: on GKE `LANGFUSE_SERVICE_NAME` had no setter, so every workload landed under the code default |
| ClickHouse / Redis / Postgres / S3 for Langfuse | borrowed from FlexPrice + RustFS, all `deploy: false` | n/a (no install). Constraints recorded in §5 for anyone who changes that | n/a |
| UI access | `port-forwards.sh:13` → `localhost:3000` | the hosted console; `traceUrlFor()` links a trace from the SPA (`packages/shared/src/agent/langfuse.js:360`) | equivalent function, different host |
| Exposure | `ingress.enabled: false`, asserted absent by `verify-e2e.sh:37-38` | no object to expose; the LiteLLM root's own ClusterIP-only rule is pinned by `litellm-infra.test.js` | **same posture by construction** |
| Org/project model | single org, single project (`fleet-local`) | one managed project holds every tenant; org/project are trace tags (`deploy/gcp/terraform/variables.tf:803-811`) | deliberate: multi-tenancy is metadata, not separate projects |
| LangSmith | retired everywhere | retired everywhere | unchanged: nothing writes LangSmith traces (`CLAUDE.md`) |

## 4. How the parity is kept (anti-drift)

`deploy/gcp/langfuse-cloud.test.js` (runs in `node --test deploy/gcp/`):

* **the SaaS thesis is structural**: no `deploy/gcp/**` Terraform may declare a Langfuse
  workload, release, store or front — the day someone installs one, this document's §3 needs
  rewriting in the same commit rather than two quarters later.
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

## 5. If a stack ever self-hosts Langfuse on GKE

The recorded decisions, so the next person starts from constraints instead of a blank root:

* **Reuse the stores; add none.** Postgres = `shared-stores/fleet-postgres` (owned by
  `terraform-litellm`, one password container — a third Postgres is the mistake
  `flexprice-postgres-password` was); ClickHouse and Redis = the flexprice root's
  `flexprice-clickhouse:8123` / `flexprice-redis:6379`, the same external pattern
  `values/base.yaml` already uses for `postgres.external.enabled: true`. Locally this is exactly
  what `values.yaml`'s four `deploy: false` blocks do.
* **Blob store = GCS, not a sixth RustFS.** The chart's `s3` section is S3-compatible, so
  `storage.aws` + the four `LANGFUSE_*_BUCKET` variables against a GCS bucket in
  `../terraform`, rather than importing the fleet-local RustFS install (`ate-system`,
  `kagent-rustfs-credentials`) into a third root.
* **ClickHouse version gates the Langfuse version.** Both stacks pin
  `clickhouse/clickhouse-server:24.9-alpine` (`deploy/gcp/terraform-flexprice/values/base.yaml`),
  and Langfuse v4 requires ≥ 25.12 — the same wall `fleet-local/deploy/langfuse/values.yaml:2-3`
  records. A v4 install is a ClickHouse upgrade first, in the root that owns it.
* **ClusterIP only, port-forward for the UI**, and a test in `deploy/gcp/` that refuses an
  `Ingress`/`Gateway`/`HTTPRoute`/`Certificate` naming langfuse — the rule
  `litellm-infra.test.js:382-397` already enforces for the gateway, for the same reason: a second
  publicly reachable surface is a second billing/credential surface nobody is watching.
* **One home for the pair, unchanged.** A self-hosted instance consumes the same
  `langfuse-public-key` / `langfuse-secret-key` containers; `var.langfuse_base_url` (root stack)
  and `var.langfuse_host` (LiteLLM root) are the two addresses that move together.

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
* **The hosted project's retention, users and alerting are outside this repo.** Nothing here
  manages a Langfuse org, and `LANGFUSE_INIT_*` headless provisioning is a fleet-local idea only.
