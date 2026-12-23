# LiteLLM: local (kind) → GKE — what runs where, and what keeps them identical

**Framing first: this is a parity completion, not a cutover.** The local stack stays
the development path — `fleet-local/deploy/litellm/` remains the dev shape, s03 and
`scripts/30-litellm.sh` stay runnable and measurable, and the three Python drift
tests in that directory keep passing with no cloud account
([`fleet-local/deploy/litellm/test_litellm_values.py`](../fleet-local/deploy/litellm/test_litellm_values.py)).
What this document records is that `deploy/gcp/terraform-litellm/` now runs **the
same chart at the same version with the same values** as the kind install.

The starting condition differed from FlexPrice's. FlexPrice already had a GKE side
with gaps; **LiteLLM had no GKE side at all.** Every consumer already dialed
`http://litellm.litellm.svc.cluster.local:4000/v1` —
`deploy/gcp/terraform-substrate-gke/agentgateway.tf:161`,
`deploy/gcp/terraform-substrate-gke/examples/kagent-litellm-harness.yaml:73`,
`packages/shared-core/src/agent/registry/agent-crset.js:66`,
`packages/shared-core/src/workflow/materialize.js:195` — and on GKE that address
resolved to nothing: no `helm_release`, no Service, no database. A `terraform plan`
of the whole cloud stack could be green with the LLM path entirely absent, because
the gateway's upstream is a hostname variable rather than a dependency. "The local
environment is migrated to GKE" therefore could not be said of the one component
**every** model call crosses. This change makes it true, and pins it.

What GKE changes is the *conveyance* (state, image supply, the database's owner,
storage class, node pool, Secret custody) and what stays byte-comparable is the
*configuration*: the callback chain, the guardrail flags, the cost margins, the
model list, the probe and resource shapes.

## 1. The local script deployment, as it runs today

Entry points, in order (the fleet-local wizard, `fleet-local/scripts/`):

| Step | Command | What it does |
|---|---|---|
| s03 | `fleet-local/scripts/setup/s03-litellm.sh` | the fresh install. Nine things in one file: namespace `litellm`; **compat aliases** `flexprice-postgresql` + `flexprice-redis-master` ExternalName Services plus a psql-only `flexprice-postgresql` StatefulSet (line 43–70) so older scripts keep finding names the current chart no longer renders; four Secrets created inline (`litellm-postgres` copied from `flexprice-secrets`, `litellm-masterkey` generated once, `litellm-fleet-secrets` from `OPENROUTER_API_KEY` + the step-2 FlexPrice key, `litellm-fleet-admin` created **empty**); `CREATE DATABASE litellm` by `kubectl exec` into flexprice's Postgres; the `litellm-callback` ConfigMap via `sync_litellm_callbacks`; the offline `llm-mock`; then `helm upgrade --install litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 -f deploy/litellm/values-base.yaml` |
| s03 (re-patch guard) | same file, line 223 | if `litellm-langfuse-keys` already exists, re-applies `values-patch.yaml` with `--reuse-values` — because a values-base-only upgrade **replaces** the callback list and silently turns tracing off while billing keeps working |
| 5 (later) | `fleet-local/scripts/20-langfuse.sh` then `fleet-local/scripts/30-litellm.sh` | Langfuse needs the RustFS bucket that arrives with substrate, so the langfuse half of the chain is wired after step 6, not in s03: it mints `litellm-langfuse-keys` (public/secret/host) and `helm upgrade --reuse-values -f values-patch.yaml` |
| iterate | `fleet-local/scripts/30-litellm.sh [--callbacks-only]` | the patch path for an existing release. `--callbacks-only` pushes `/callbacks/*` and restarts the pod, because the chart's `checksum/config` hashes `configmap-litellm.yaml` **only** (`litellm-helm 1.109.1`, `templates/deployment.yaml:30`) — a Python-only edit otherwise renders a byte-identical Deployment and the proxy keeps the modules it imported at boot |
| guards | `fleet-local/deploy/litellm/callback-files.sh`, `helm-guard.sh` | one file list, two ConfigMap writers (s03 and 30); and `clear_stale_migration_job` — the chart's migration Job has a fixed name `litellm-migrations`, `envVars` reaches its pod template, and that template is immutable (`fleet-local/docs/TROUBLESHOOTING.md` T-26) |
| BYOK | `fleet-local/scripts/fixes/t36-openrouter-byok.sh` | per-tenant keys move into LiteLLM's own credential store (`byok-<orgToken>` deployments), sealed with `LITELLM_SALT_KEY`; the management key that mints them stays out of the pod (`litellm-fleet-admin` is absent from `environmentSecrets`) |
| mock | `fleet-local/deploy/litellm/llm-mock.yaml` + `llm-mock-server.py` | `http://llm-mock:8000/v1` behind the `mock-gpt` model entry, so the guardrail's canned reply is measurable end to end |
| drift | `python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'` | `test_litellm_values.py` (a flag declared only in values-base never reaches a `--reuse-values` release), `test_topic_guardrail.py`, `test_usage_guardrail.py`, `test_flexprice_callback.py` |
| verify (gate) | `fleet-local/scripts/verify-usage-gate.sh` | read-only walk of the wallet gate on kind, in the order a request crosses it: callback ConfigMap → rendered chain → `USAGE_GUARDRAIL_*` flags → the bearer on both ends (sha256 prefix only, never the value) → the route dialed **from inside the proxy pod** → the decision record → the posture. A green cluster with a dark gate is a legitimate state, so it exits non-zero only on a FAIL and prints the remediating `scripts/NN-*.sh` for each. `ORG_UUID=<uuid>` asserts a real verdict; `SHOW_LOG=1` echoes the gate's own lines |

The configuration lives in `fleet-local/deploy/litellm/values-base.yaml` (208 lines,
no plaintext credential anywhere) plus `values-patch.yaml` (the langfuse + guardrail
delta), and there is **no Ingress**: the proxy is ClusterIP `litellm:4000` and every
caller is in-cluster.

## 2. The GKE conveyance

`deploy/gcp/terraform-litellm/` (its `README.md` and `APPLY.md` are canonical; the
normal path is the `litellm_reconcile` job in
`.github/workflows/deploy.yml`, triggered by changes to
`deploy/gcp/terraform-litellm/**`, `fleet-local/deploy/litellm/**` or
`deploy/billing/credit-rates.yaml`):

* **One `helm_release` of the upstream chart** (no staging: litellm-helm needs no
  template edits, unlike the patched flexprice chart), name `litellm`, namespace
  `litellm`, `ClusterIP` port 4000 — so the FQDN every consumer hardcodes is now
  *produced* rather than assumed.
* **`values/litellm/base.yaml` is the merged result** of the local base ⊕ patch.
  Fleet-local needs two `helm` invocations because Langfuse arrives later; a
  `helm_release` is one apply, so the divergence between cloud and local is a
  closed, named allowlist rather than a re-run ordering an operator must remember.
* **This root owns the database both stacks use.** `stores.tf` renders
  `fleet-postgres` (StatefulSet + Service) in its own namespace `shared-stores`, and
  a name-hashed Job creates the `litellm` database. `../terraform-flexprice` sets
  `postgres.external.enabled = true`, so the flexprice chart renders no Postgres of
  its own and dials this one. `terraform-litellm` must apply **first** (§5).
* `callbacks.tf` renders `ConfigMap/litellm-callback` **from the repo's own files**
  (the same eight that `callback-files.sh` lists, including
  `deploy/billing/credit-rates.yaml`), and `helm.tf` stamps
  `podAnnotations: {fleet.dev/callbacks-sha256}` — the cloud answer to the
  checksum gap that forces local's `--callbacks-only`.
* `secrets.tf`: four Secret Manager containers, names only, no versions in state;
  CI mirrors them into the five Kubernetes Secrets the deployment mounts.
* `registry.tf` + CI: the `lts` tag is mirrored into Artifact Registry under a
  content-derived tag, because the chart renders `image: <repository>:<tag>` and
  has **no `image.digest` key** (`templates/deployment.yaml:56,169`).
* `node_pool.tf`: dedicated `litellm-pool`, tainted
  `fleet.dev/dedicated=litellm:NoSchedule`, `node_min_count >= 1`, never named by
  `.github/workflows/substrate-cluster-power.yml`.
* `front.tf` **does not exist.** No Ingress, Gateway, Certificate or static IP, and
  `deploy/gcp/litellm-infra.test.js` refuses any of them.

## 3. Parity map — every local config area versus its GKE counterpart

| Area | Local (kind, scripts) | GKE (terraform + CI) | Status |
|---|---|---|---|
| Chart | `oci://ghcr.io/berriai/litellm-helm` **1.109.1**, installed by s03 and 30 | **same repository/chart/version**, `var.chart_repository` + `var.chart_name` + `var.chart_version`; nothing staged, no `+fleet.N` | **equivalent, pinned by test** (`litellm-infra.test.js` compares the joined string with the s03 literal) |
| Proxy image | `image.tag: lts` (moving pointer), built once upstream, `IfNotPresent` | same AR path, but CI resolves `ghcr.io/berriai/litellm:lts` to its manifest-list digest and re-publishes as `ci-<digest12>`; `var.image_tag` still defaults to `lts` so a hand plan reads like local | equivalent bytes, cloud is **immutable by construction** (local can silently move) |
| Database | flexprice's `flexprice-postgres`, reached through the `flexprice-postgresql` ExternalName alias; `litellm` DB via `kubectl exec … createdb` | `fleet-postgres.shared-stores` (this root), `db.endpoint` + `database: litellm`, DB created by `litellm-db-init-<hash>` Job with `GRANT` | deliberate deviation: **one owner for the store two roots dial** |
| Redis | `REDIS_HOST: flexprice-redis-master.flexprice…` (bitnami master/replica), `redis.enabled: false` | `REDIS_HOST: flexprice-redis.flexprice…` (the flexprice root's plain Service — the same alias s03 creates), `redis.enabled: false` | equivalent (same alias s03 applies, different reason it is needed) |
| Callback chain | base: topic guardrail → wallet guardrail → flexprice_logger → fleet_metadata; patch appends `langfuse` (lists are **replaced** on merge) | `local.litellm_callback_chain` — two complete lists chosen by `var.langfuse_enabled`; never an overlay of a partial list | equivalent, and the local footgun is structurally impossible |
| Callback code | `sync_litellm_callbacks` from `callback-files.sh`, written by two scripts | `callbacks.tf` `localMap` over the same paths, digest in `podAnnotations` | **equivalent, pinned by test** (cloud list == `callback_file_specs()`) |
| Restart-on-callback-edit | `30-litellm.sh --callbacks-only` restarts by hand, because `checksum/config` covers only `configmap-litellm.yaml` | the annotation digest changes → rollout, automatically | equivalent, different trigger |
| Secrets material | `kubectl create secret` inline from `deploy/flexprice/.env` + `openssl rand`, "create once, never overwrite a rotation" | three SM containers this root owns, plus two it only reads (the Langfuse pair, owned by `../terraform`) → CI mirror step; Terraform never holds a value | equivalent shape, different custody |
| `LITELLM_SALT_KEY` | generated in s03, kept on re-runs; without it BYOK rows seal under `PROXY_MASTER_KEY` | one of the five `litellm-fleet-secrets` keys, in that Secret **and nowhere else** | equivalent, pinned by the key-list test |
| `litellm-fleet-admin` (OpenRouter management key) | exists, created empty, deliberately **not** in `environmentSecrets` | **not created at all** on cloud | safe deviation: the runtime provisioner clones every SM container, so an inference-key-minting credential must not land next to model-generated code. Per-org workspace minting is therefore a local/operator path until the settings vault carries it |
| `llm-mock` (mock-gpt upstream) | Deployment + Service + ConfigMap from `llm-mock.yaml` | not installed; the `mock-gpt` model entry survives (the guardrail answers with `mock_response` and never dials it) | **gap, recorded** (§6) |
| Langfuse | step 5 after substrate/RustFS exists | `var.langfuse_enabled` adds the callback + mounts `litellm-langfuse-keys` **from the root stack's two containers**, and `var.langfuse_host` is required with no default; this root **does not install Langfuse** | opt-in, and deliberately a client of the hosted service — see [`LANGFUSE_LOCAL_TO_GKE.md`](LANGFUSE_LOCAL_TO_GKE.md) and APPLY.md §5 |
| Guardrail flags | 7 `TOPIC_GUARDRAIL_*` + 10 `USAGE_GUARDRAIL_*` in base **and repeated** in patch (else `--reuse-values` drops them) | same 17, once, in `values/litellm/base.yaml`; both gates ship `ENABLED: "false"` / `MODE: shadow` | **equivalent, pinned by test** — and the duplication requirement disappears with the two-step upgrade. the bearer has no owner on GKE (§6) |
| Cost margins | `cost_margin_config` (global 99.0, openrouter 104.5) + `credit_rates.py` reading `deploy/billing/credit-rates.yaml` | byte-identical block; `callbacks.tf` renders **the same file** into the ConfigMap | equivalent: one rate card, not a fourth copy |
| `store_model_in_db` / `drop_params` / `router_settings.num_retries: 1` / `model_list` | values-base | same, including `claude-sonnet-4` → `openrouter/anthropic/claude-sonnet-4.6` and `openrouter/*` | **equivalent, pinned by test** (identical leaves outside the allowlist) |
| Probes | `startupProbe.failureThreshold: 90` — the kind node cannot cold-boot inside the chart's 300s (T-25: `import litellm` ≈ 53s of page-cache I/O) | `30` (the chart default) | deliberate deviation: on a cloud Persistent Disk (`pd-standard`) a proxy needing 450s is broken, and masking that costs the restart it would have caused |
| Migration hook | chart default `ttlSecondsAfterFinished: 120` + `clear_stale_migration_job` (T-26) | same TTL **declared** in base.yaml, plus `hooks.helm.enabled = true` / `hooks.argocd.enabled = false` (the chart ships the opposite pair for GitOps) | equivalent, and the immutable-template dance is replaced by expiry |
| Resources | `requests.memory: 1Gi`, **no limit** (measured 967Mi RSS / 1.27Gi peak; T-12 BestEffort OOM drain) | identical | equivalent (the measurement is the cluster's, the reasoning is portable) |
| Scheduling | shared single kind node, no taints | dedicated tainted pool, min 1; excluded from `substrate-cluster-power.yml` by test | deliberate deviation |
| Namespace hardening | kind default posture | `PodSecurity: baseline` enforce, `restricted` audit — the postgres pod needs `CHOWN` as uid 999 | deliberate deviation, documented |
| Exposure | ClusterIP only, no Ingress | ClusterIP only, no Ingress; the seam is `agentgateway_llm_upstream_host = litellm.litellm.svc.cluster.local` | **equivalent, and enforced** (a test fails on any public front object) |
| Store names local invented for compatibility | `flexprice-postgresql` ExternalName + psql-alias StatefulSet | not needed: the cloud name *is* the name both roots dial | local-only scaffolding, correctly not migrated |

## 4. How the parity is kept (anti-drift)

`deploy/gcp/litellm-infra.test.js` (runs in `npm test`, 21 tests):

* **values twin**: cloud `values/litellm/base.yaml` must equal the **merge** of
  local `values-base.yaml` ⊕ `values-patch.yaml` leaf-for-leaf, except for the
  allowlist of eight divergences, each with a written reason (image tag, db
  endpoint, `REDIS_HOST`, `environmentSecrets`, the callback list, the startup
  probe, the two `migrationJob` keys). A new local flag that the cloud file
  forgets fails the run with the key name and both values — which is the exact
  class of bug `test_litellm_values.py` exists for locally.
* **chart pin**: `var.chart_version` must equal the literal s03 installs, and
  `chart_repository`/`chart_name` must compose to the string s03 pulls.
* **nothing is staged**: no litellm staging script may appear; the cloud installs
  the upstream chart, so a patched fork would silently break the "same templates"
  claim.
* **callbacks**: the ConfigMap key list must equal `callback_file_specs()` parsed
  out of `callback-files.sh`, and the digest must reach `podAnnotations`.
* **cross-root FQDN**: this root's `postgres_full_name` must equal
  `terraform-flexprice`'s `var.postgres_host` default and the rendered
  `db.endpoint` — two roots cannot see each other's plan, so the agreement lives
  in a test.
* **one owner**: the flexprice root must not declare the shared StorageClass,
  Service or StatefulSet, and the two roots' StorageClasses must differ.
* **CI**: the paths filter, the three dispatch inputs, `flexprice_reconcile`'s
  `needs: [changes, litellm_reconcile]`, the mirror step's digest read-back, the
  secret step's `jq -j` + non-empty-by-name checks, and the verify step's
  `/health/liveliness` + 401/403 assertions are all asserted against the workflow
  text, because a job that stops running is indistinguishable from a stack that is
  healthy.
* **the retired shapes stay retired**: `deploy/gcp/terraform/litellm.tf` (the old
  Cloud Run gateway) and the `/litellm` egress prefix must not come back
  (`kagent-litellm-tenant.test.js`), and this root declares no Secret material.
* **the runbook is part of the contract**: every `APPLY.md §N` a `.tf` comment or a CI
  failure message cites must resolve to a real heading, and APPLY.md must carry the
  four container names, the `jq -j` rule and the claim name `data-fleet-postgres-0`.
  The operations this root cannot automate (the image mirror, a restore, a volume
  growth, a StatefulSet recreate against retained data) are only safe if they are
  written down where the plan points.
* **the tfvars examples do not lie**: every key in either root's
  `terraform.tfvars.example` must still be a variable that root declares, and every
  one whose module default is non-empty must carry that default. This is the gate
  that would have caught flexprice's example pinning `1.10.0+fleet.1` after the chart
  moved, and `postgres_size` after the database moved to this root — an operator
  copies that file, so a stale line becomes a plan, not a typo.

Bumping the chart therefore forces, in one commit: the s03 literal,
`var.chart_version`, the CI `LL_CHART_VERSION`, and any values the new chart
requires. `deploy/gcp/terraform-litellm/APPLY.md` §3 records the image half of that
(the mirror), §6 the failure shapes.

## 5. Declaring an environment live (sequence)

Local (unchanged, always available): `s01 → s02 → s03 → (substrate) → 20-langfuse →
30-litellm → t36-openrouter-byok`, verified by `scripts/verify-e2e.sh:147`, which
fails when a proxy pod has no `LANGFUSE_*` in `envFrom`.

GKE, first time (details in `deploy/gcp/terraform-litellm/APPLY.md`):

1. `terraform-substrate-gke` applied (the cluster must exist; this root only reads it).
2. `litellm_plan_only` dispatch → greenfield plan is creates-only.
3. Seed the three Secret Manager containers this root owns (APPLY.md §2; CI refuses to
   mint values, and fails on an empty key **by name**). The Langfuse pair is seeded by
   `../terraform`, not here — APPLY.md §2 records why, and §8 is the runbook for the
   container this root used to create.
4. Apply — CI mirrors the image (§3), seeds the namespaces, mirrors the Secrets, then
   applies. **Then** run `terraform-flexprice`; its migration Job now waits on
   `shared-stores/fleet-postgres`.
5. Wire the consumers, which this root cannot do: set
   `agentgateway_llm_upstream_host = "litellm.litellm.svc.cluster.local"` in
   `terraform-substrate-gke`, and give the kagent ModelConfigs
   `terraform output -raw litellm_internal_url` as `api_base`.
6. Operator: BYOK/management-key material per `README.md` — `litellm-fleet-admin`
   has no cloud container by design.
7. CI's "Verify the gateway answers" is the GKE counterpart of the local rollout
   check: StatefulSet ready, db reachable (`psql -d litellm -Atc 'SELECT 1'`),
   Deployment ready, ClusterIP non-`None`, `/callbacks` carries the eight files,
   `/health/liveliness` 200 with no key, `/v1/models` **401/403** (a 200 there is an
   open proxy, not a convenience), and `flexprice_callback.flexprice_logger` present
   in the rendered `/etc/litellm/config.yaml`.

A green apply is not proof the metering works. The ingest read-back (one call →
one FlexPrice usage row with the right credit count) is
`scripts/flexprice-usage-verify.js`, and must be run before trusting any cloud
usage number — a callback that prices 0 is invisible to every liveness check by
design, which is the same failure mode FlexPrice's bulk-metering zero had.

## 6. Known gaps this doc does not close

* **No `llm-mock` on GKE.** `mock-gpt` stays in the model list (the guardrail never
  dials it: `mock_response` short-circuits), but the canned-reply path cannot be
  measured end to end in the cloud, and `TOPIC_GUARDRAIL_MODE: enforce` should not
  be flipped there until a mock upstream exists or the rewrite target changes. The
  same applies to `USAGE_GUARDRAIL_MODE`, which rewrites to the same model.
* **The wallet gate has a URL on GKE and no bearer.** `USAGE_GUARDRAIL_API_URL` points at
  `fleet-bff.fleet-system.svc.cluster.local:8080`, which `terraform-fleet/workload.tf` does
  install (one Deployment, one Service, `FLEET_ROLE = "all"`), and `/internal/usage-gate` is
  mounted for that role by `servesUsageGate` — so the address is real on both stacks. What is
  missing is the credential: `scripts/50-bff-spa.sh` mints `FLEET_USAGE_GATE_TOKEN` locally and
  `scripts/30-litellm.sh` copies it into `Secret/litellm-usage-gate`, and no terraform root or CI
  mirror step does either on GKE. `terraform-fleet` would take it as a third entry in
  `var.shared_secret_ids` (operator-seeded, like the three it already reads) and the litellm job's
  mirror step (`deploy.yml`, the `litellm-fleet-secrets` block) would create
  `litellm-usage-gate` with key `token` from the same container. Until then the read answers 401,
  the state degrades to `unknown`, and the default fail mode is `open`, so the call proceeds —
  visible as `"cache": "error"` in the decision record, but not enforcement. That is why the gate
  ships `ENABLED: "false"` on both stacks.
* **Both of the failure modes above are quiet, which is the shape to watch for.** The local
  install carried two such defects for a merge before a cluster read-back found them: the patch
  wrote the ten flags but not the `volumes`/`volumeMounts` lists, and Helm replaces a list on
  merge, so `USAGE_GUARDRAIL_API_TOKEN_FILE` named a path nothing mounted; and step 5 minted the
  bearer through `openssl rand -hex 32 | base64`, which encodes openssl's own newline, so the
  server expected 65 bytes against the client's 64. Either one is a 401, and a 401 under
  `fail_mode=open` with `MODE: shadow` is indistinguishable from a gate that is simply off. So the
  list duplication is now held by a test that compares every top-level list between the two values
  files, the mint is `printf '%s' … | base64` (and the read is `.trim()`ed), and the read-back that
  found them — `scripts/verify-usage-gate.sh`, which the same investigation produced — checks the
  mount, both byte lengths, and a live route read rather than the rendered YAML.
* **No per-org OpenRouter workspace minting on cloud.** Without
  `litellm-fleet-admin` the control plane cannot mint/revoke tenant inference keys
  from GKE; BYOK (a key the owner pasted, sealed into LiteLLM's credential store)
  works and needs nothing here.
* **This root does not install Langfuse** — `langfuse_enabled` wires a callback and
  a Secret, not a server. `var.langfuse_host` therefore has no default: enabled with no
  host fails the plan (APPLY.md §5), because once it fell back to the fleet-local
  in-cluster Service and the result was healthy probes with zero traces — `langfuse_logger`
  drops a failed export rather than raising.
* **No data path local→cloud.** A fresh `litellm` database is minted per
  environment, and for an *existing* FlexPrice install the shared-database move is
  `pg_dumpall` → `shared-stores` → restore (APPLY.md §1); this root never restores.
* **The gateway seam is still an operator variable.** `agentgateway_llm_upstream_host`
  defaults to `""` (agentgateway is dark by default), so a fresh cluster has a
  working proxy that nothing routes through until step 5 above is done. The
  `gw.virtualkey` writer that would mint per-org keys through it is unimplemented
  (`services/org/app/services/environment_service.py`).
* **`secret/litellm-secrets` (`LITELLM_MASTER_KEY`) is not created here.**
  `materialize.js:195` names it for per-tenant agent namespaces; that Secret belongs
  to the kagent tenant wiring, not to this root, and the two key names
  (`masterkey` here, `LITELLM_MASTER_KEY` there) are not interchangeable.
