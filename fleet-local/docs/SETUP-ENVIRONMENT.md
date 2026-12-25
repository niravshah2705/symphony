# fleet-local — final environment setup

Generated 2026-11-21 from the working cluster after T-01…T-14 were resolved.
One entry point reproduces the whole stack on a fresh machine:

```bash
cd fleet-local
scripts/setup-env.sh --list      # the step map
scripts/setup-env.sh             # steps 1..11, all idempotent
scripts/setup-env.sh --from 6    # resume after an interruption
DRY_RUN=1 scripts/setup-env.sh   # print the plan, run nothing
```

Step **7b** is the one that must exist before a tenant does: it makes the shared namespace
(`tenant-common` + `pool-common` + `sa-common` + that namespace's substrate credential gate)
once, for the whole cluster. Onboarding a shared-mode org only *verifies* those four and
fails closed if any is missing, so a fresh cluster that stops before 7b cannot half-create
an org. Standalone, it is `bash scripts/setup/s07b-shared-tenant.sh` — idempotent.

Design rules held throughout: **helm-first** wherever a chart exists; the
existing per-phase scripts (`scripts/00…50`, `seed`, `verify-e2e`, `fixes/*`)
are called unchanged — `setup/` only orchestrates; **no plaintext credential**
in any file, values or commit (secrets are generated inline or fetched from
in-cluster Secrets / `deploy/flexprice/.env`, never printed).

## Prerequisites (host)

| Needs | For step | |
|---|---|---|
| docker, kind ≥0.33, kubectl, helm, node 22 | all | `brew install kind kubernetes-cli helm node mkcert` |
| `npm run billing:flexprice:bootstrap` once at repo root (generates `deploy/flexprice/.env`) | 2 | real secrets, mode 0600, values never printed. On a rebuild where `.env` was lost, the live cluster can regenerate it (values from `flexprice-secrets` + the raw API key from the litellm deployment env, verified against the key-map hash) |
| `FLEXPRICE_CHECKOUT` in `.env` must point at a tree at the `deploy/flexprice/VERSION` pin (`21524530`, v2.1.48) | 2 | newer trees break chart staging (lint fails on the un-strippable subchart deps); keep your `main` checkout untouched and add `git worktree add --detach ~/git/flexprice-pinned-<sha> <sha>` |
| `OPENROUTER_API_KEY` exported (optional) | 3 | online models; mock-gpt works without |
| go ≥1.24 + substrate checkout `~/git/ate/substrate` | 6 | the `ate-setup` bootstrap (installer fetches tag v1.0.1 itself) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` exported; `mkcert -install` done | 8 | GCP **Web** client from the Firebase project; redirect URIs `https://app.fleet.dev/oauth2/callback` + `https://kagent.fleet.dev/oauth2/callback` |
| **Hosted GKE only:** `gcloud` authed + `FLEET_GCP_PROJECT` (+ `FLEET_GKE_CLUSTER`/`FLEET_GKE_LOCATION`) exported, `KUBE_CONTEXT` on the fleet GKE cluster | 10 | binds BFF→Firestore Workload Identity for the Credentials-tab BYOK consume; **not needed on kind** — the step self-detects and no-ops there. See [`AUTH-CONFIGURATION.md`](./AUTH-CONFIGURATION.md) §7 |

### Windows (Git Bash + WSL2/Docker Desktop)

There are **two independent setup trees** — nothing is branched inside a single
script, so a Windows change can never alter the macOS/Linux path:

| Tree | Orchestrator | Step scripts | Host helpers |
| --- | --- | --- | --- |
| macOS / Linux | `scripts/setup-env.sh` | `scripts/setup/sNN-*.sh` | `scripts/setup/_common.sh` (no Windows code) |
| Windows | `scripts/windows/setup-env.sh` | `scripts/windows/setup/sNN-*.sh` | `scripts/windows/setup/_common.sh` (hosts file, `python`, `cygpath`, winget hints) |

`scripts/windows/` additionally holds `00-prereqs.sh`, `kagent-sandbox-local.sh`,
`install-substrate-local.sh` (Windows variants of the scripts the steps call) and
the two PowerShell wrappers below. Only genuinely host-neutral tooling is shared:
repo-root `scripts/flexprice-*.js`, and `scripts/{10-ingress-oauth,20-langfuse,
30-litellm,40-kagent-fix,50-bff-spa,seed-flexprice,verify-e2e,kind-metrics-install}.sh`,
which contain no OS-specific logic.

1. **Elevated one-time host prerequisites** — enables WSL2 +
   VirtualMachinePlatform, installs Docker Desktop + Git/Node/kubectl/helm/kind/
   mkcert/jq/Go/Python via winget, writes the hostnames to
   `C:\Windows\System32\drivers\etc\hosts`, and runs `mkcert -install`:

   ```powershell
   powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\prereqs.ps1
   ```

   Reboot if it reports that Windows features were enabled, then start **Docker
   Desktop** and wait for "Engine running". Docker must be in **Linux container
   mode** (kind cannot run Windows containers). Ports 80/443 must be free on the
   host (step 1 warns if another listener holds them). The script is idempotent;
   re-run it if `mkcert`/hosts need to be applied after installing tools.

2. **Full stack setup** — from PowerShell (or Git Bash), with
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (step 8) and optionally
   `OPENROUTER_API_KEY` (step 3) exported in the same shell:

   ```powershell
   powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\setup-env.ps1
   ```

   The wrapper starts Docker Desktop if needed, runs `npm install`, generates
   `deploy\flexprice\.env` once via `billing:flexprice:bootstrap` (then stops
   that compose stack so port 18080 is free for the kind install), and runs
   `scripts/windows/setup-env.sh` in Git Bash. Arguments are forwarded, so
   `--list`, `--from N`, `--step N` and `--dry-run` work the same as on Unix:

   ```powershell
   powershell -ExecutionPolicy Bypass -File fleet-local\scripts\windows\setup-env.ps1 --from 6
   ```

   Git Bash only (no PowerShell):

   ```bash
   bash fleet-local/scripts/windows/setup-env.sh --list
   ```

Windows notes:

- The Windows step tree is a copy with Windows-specific anchors; when a macOS/Linux
  step changes, port the change to `scripts/windows/setup/` deliberately.
- The resolver reads `C:\Windows\System32\drivers\etc\hosts`; Git Bash's
  `/etc/hosts` is a separate sample file and is not used. If a setup script
  warns it cannot edit the hosts file, run `prereqs.ps1` elevated.
- `mkcert -install` must trust the local CA in the Windows certificate store;
  run it from an elevated terminal once.
- Keep the repo-root `.gitattributes` (`* text=auto eol=lf`, CRLF only for
  `*.ps1`/`*.cmd`/`*.bat`). Git for Windows defaults to `core.autocrlf=true`, and
  a CRLF checkout is not cosmetic here: `deploy/flexprice/compose.yaml` bind-mounts
  `migrations/postgres/init-temporal-db.sh` into the postgres image, where a CRLF
  shebang fails as exit 127, and the substrate installer pipes
  `pkg/postgressetup/setup.sql` into `psql` while `ate-setup` `go:embed`s manifests.
  `npm run billing:flexprice:bootstrap` detects CRLF on the mounted paths and rewrites
  its own temp checkout (it warns rather than touching a user-owned checkout);
  `scripts/windows/install-substrate-local.sh` clones with `core.autocrlf=false`.
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are required by step 8 unless the
  `fleet-system/google-oauth` Secret already exists in the cluster. They may instead
  live in the gitignored `fleet-local/.env` (same file step 3 reads for
  `OPENROUTER_API_KEY`), which the shared `load_fleet_env` helper in `setup/_common.sh`
  reads and strips CR/LF from — step 8 calls it *before* its own credential guard, because
  that guard runs before `00-prereqs.sh` and would otherwise abort on a shell that never
  exported the variables even though the values are on disk. That is the practical handoff
  when setup runs from a shell you do not control.
- Memory is the binding constraint, not CPU. WSL2 gives Docker Desktop half the host
  RAM by default, so a 16 GB laptop yields a ~7.4 GiB kind node, and this stack's
  *requests* (substrate + flexprice + observability + kagent + litellm) are at that
  level while `kubectl top node` shows ~69% actual use. Step 6 therefore trims the
  bundled `ate-system/postgres` request from 1Gi to 256Mi (it idles near 80Mi; its 2Gi
  limit is untouched), and the node still lands around 93% reserved — which is not enough
  for steps 5b/9/9b (Langfuse alone wants 768Mi x 2). Raise the VM in
  `%USERPROFILE%\.wslconfig` (`[wsl2] memory=12GB`) and restart Docker Desktop *before*
  step 5b rather than after a pod goes Pending: allocatable went 7624Mi → 11968Mi with the
  kind cluster, every PVC and the kubeconfig fully intact — **no cluster recreate needed**.
  Expect ~2 minutes of stale `Unknown`/`Error` pod phases right after the restart; they
  self-heal. Alternatively run fewer tenants on the shared pool (see Capacity guardrails).
- To resume after a failure, pass `--from <step>` to `setup-env.ps1` (same
  step numbers as the table below).

## The steps

| # | Step | Tool | What it does |
|---|---|---|---|
| 1 | kind + edge | `setup/s01-kind.sh` | `kind create cluster` from `deploy/setup/kind-config.yaml` (single node `kindest/node:v1.37.0` — substrate needs the 1.37 PodCertificate API; host `0.0.0.0:80/443` → node hostPort) then **helm** `ingress-nginx` 4.10.1 (controller v1.10.x) from `deploy/setup/ingress-nginx-values.yaml`: `allow-snippet-annotations=true` (header-strip snippets depend on it), `hostPort.enabled`, `watch-ingress-without-class` (legacy flexprice Ingresses). |
| 2 | Flexprice | `setup/s02-flexprice.sh` → repo root `npm run billing:flexprice:helm -- --verbose` | the 9-phase kind install (`deploy/flexprice/helm/values-kind.yaml`, pinned checkout chart, locally built image + `kind load`), then `billing:flexprice:provision` mints this cluster's API keys into `.env`. The fleet meter/plan **seed runs in step 9** (`seed-flexprice.sh` reads the key from the `litellm-fleet-secrets` Secret). Ends by applying `deploy/ingress/flexprice-api.yaml` (`api.flexprice.local` over nginx — the old cluster had it only ad-hoc; no flexprice.local UI host exists because the pinned chart ships no frontend, the fleet SPA is the UI). |
| 3 | LiteLLM | `setup/s03-litellm.sh` | **helm** `oci://ghcr.io/berriai/litellm-helm:1.109.1` with `deploy/litellm/values-base.yaml` — the live release shape with every plaintext key **removed**: postgres creds copied inline from `flexprice-postgresql`; `litellm-masterkey` generated once; `litellm-fleet-secrets` (OpenRouter + Flexprice keys) via `environmentSecrets`; `masterkeySecretName` points the chart at the generated Secret. Also applies `llm-mock` + the `litellm-callback` ConfigMap (flexprice_callback, fleet_metadata, fleet_identity). Baseline callbacks = flexprice + fleet hook only; a **re-run** on a cluster that already has Langfuse re-applies `values-patch.yaml` (the langfuse half) automatically — `values-base.yaml` is a full values set and would otherwise switch tracing off again, see T-20. |
| 4 | metrics-server | `setup/s04-metrics.sh` | **helm** metrics-server 3.14.0 with `--kubelet-insecure-tls --kubelet-preferred-address-types=InternalIP` (kind kubelet cert/name — without these, no metrics, ever). |
| 5 | observability | `setup/s05-observability.sh` | `otel-system` ns + the two billing-contract ConfigMaps from `../../deploy/flexprice/kind` (verified by `scripts/kind-metrics-install.sh` — their count-connector/scrape filters decide whether `fleet.actor_compute` data exists) + `deploy/observability/otel-system.json` (digest-pinned collector 0.163.2, Jaeger 2.22, Prometheus v3.15.1; **ClusterIP only — no Ingress by design**, use `scripts/port-forwards.sh`; **`OTEL_REPLICAS=0`** installs the three workloads at zero replicas instead of deleting them, which is the durable way to reclaim their ~1 GiB on a small node — an imperative `kubectl scale` is undone by the next run of this step, and while it is off the guard reports the stack disabled rather than the contract broken (see T-12). Then **Langfuse** (`20-langfuse.sh`) + the litellm langfuse half (`30-litellm.sh`) — but Langfuse needs the `langfuse` postgres/ClickHouse dbs + RustFS bucket that step 8 creates, so on a fresh cluster this part defers to **5b** (the orchestrator re-runs s05 after step 8; the first pass skips it with a warning when the stores are absent). |
| 6 | Substrate | `setup/s06-substrate.sh` | runs the canonical installer `../../flexprice/docs/install-substrate-local.sh`: substrate-crds **helm**, the `ate-setup` bootstrap (signer CA pools + podcertificate-controller + actor-id pools + postgres + agentgateway egress mitm), DB roles/secrets, substrate chart. Then the fleet overlay `deploy/substrate/values-kind.yaml` via `helm upgrade --reuse-values --force-conflicts`: bootstrapOwners = kagent-controller SA, router ingress allowlist, `namespacePolicies` for kagent and `tenant-common` (both committed infrastructure — see step **7b**), `preview: [PerTemplateSnapshotLocation, GoldenEgressPolicy]`. A **dedicated**-mode tenant's own `tenant-<uuid>` entry is appended per-org by BFF onboarding — never pre-added here, and a shared-mode org never writes this release at all. |
| 7 | kagent | `setup/s07-kagent.sh` | **helm** kagent-crds 1.1.0 + kagent 1.1.0 with `deploy/kagent/values-base.yaml` (trusted-proxy auth + `userIdClaim: email`, substrate apiEndpoint/router + client cert, `substrateWorkerPool` gVisor image, digest-pinned `config.sandboxes.guestImage`, UI forwarded-header allowlist). It ends by asserting the installed `sandboxtemplates` CRD carries `spec.workspace` — the reason the pin is 1.1.0 (git workspace sources, upstream PR #3345) — and fails closed if it does not. Before the install it bootstraps the kagent database on the shared substrate postgres (setup.sql under `kagent_*` names + the two podcert DSN Secrets), re-asserts two things `ate-setup` owns outside helm (signer `--postgres-client` allowlist for the kagent SA, and the `kagent_*_user` pg_hba line — hot-reloaded by the postgres tls-reloader), applies `deploy/networkpolicy/postgres-kagent.yaml` (opens :5432 — the chart-owned postgres policy admits ate-api-server only), labels the ns `ate.dev/api-access=true` (substrate :443 gate), and labels the `kagent-api` RemoteMCPServer `kagent.dev/discovery=disabled` (trusted-proxy gives controller self-discovery no token). After: `deploy/networkpolicy/kagent-controller.yaml` — **load-bearing** and now including the T-08 entry (ate-system + app=atenet-egress on :8083, or every actor golden-build dies on the bootstrap call). Full defect trail: TROUBLESHOOTING T-15 items 8-15. |
| 7b | shared tenant namespace | `setup/s07b-shared-tenant.sh` | **Runs before any org exists.** Applies `deploy/tenant-common/namespace.yaml` (`tenant-common`, labelled `ate.dev/api-access=true`, `kagent.io/tenancy=shared`, and deliberately **no** `fleet.local/org-id` — it belongs to no tenant) and `deploy/tenant-common/pool.yaml` (`sa-common` + `pool-common`, whose `workerImage` is read from the live kagent release's `substrateWorkerPool` so it tracks step 7 instead of drifting). Then asserts the substrate `namespacePolicies` list contains `tenant-common` and the pool is ready. Idempotent, and **shared-mode onboarding never creates or deletes anything here**: an org consumes this namespace or fails closed with a message naming this script. |
| 8 | certificates | `setup/s08-certificates.sh` → `00-prereqs.sh` | `fleet-system/google-oauth` Secret, mkcert TLS Secret `fleet-local-tls` (app.fleet.dev + kagent.fleet.dev), `/etc/hosts`, `fleet_control` + `langfuse` postgres dbs, ClickHouse `langfuse` db, RustFS `langfuse` bucket. |
| 9 | services | `setup/s09-services.sh` | `10-ingress-oauth.sh` (two oauth2-proxies, upstream mode `--set-authorization-header --set-xauthrequest`, TLS Ingresses, nginx snippet enable) → `40-kagent-fix.sh` (re-assert patch — no-op after s07 — + stale-Agent cleanup + NP) → `50-bff-spa.sh` (arm64 BFF image, kind load, inline Secret from in-cluster Secrets) → `seed-flexprice.sh` (meters/plan/backdated prices). Then **browser**: login at https://app.fleet.dev → create an org by **name**, one **harness × model**, the **plugins/MCP** ticks and an optional system prompt (see [Per-org agent selection](#per-org-agent-selection)) — the form asks no pool question; `POST /api/orgs` derives it → 9-step wizard (that is onboarding, not cluster setup). On a cluster where step 7b never ran the derived answer is *dedicated*, and the creation says so in its notes rather than failing; an explicit `dedicatedPool: false` from a script is the case that gets the 409 naming `s07b-shared-tenant.sh`. |
| 10 | GCP identity + auth docs | `setup/s10-gcp-identity.sh` | **Hosted GKE only** — binds the `fleet-system/fleet-bff` k8s SA to a dedicated GCP SA (`fleet-bff-firestore`) via Workload Identity so the BFF's Firestore Admin SDK (the Credentials-tab BYOK consumer) can read + burn `secret_shares` in the platform project, with a narrow `firestore.documents.get`+`.delete` custom role. No key file is mounted (GKE mints the token); it sets `fleet-bff-config.SECRETS_FIRESTORE_PROJECT` and restarts the BFF. On a **kind** context it detects the non-GKE `providerID` and no-ops (the encrypted consume path is inert; the tab's status read still works off k8s Secrets). Inputs via env: `FLEET_GCP_PROJECT` (+ `FLEET_CLUSTER_PROJECT` if the DB and cluster differ); run it after step 9. See [`AUTH-CONFIGURATION.md`](./AUTH-CONFIGURATION.md) §7. The step also carries the auth documentation: [`AUTH-CONFIGURATION.md`](./AUTH-CONFIGURATION.md) — every hop, header, claim and guard of the Google-OAuth → trusted-proxy → actor chain. |
| 11 | e2e gate | `setup/s11-verify.sh` | `verify-e2e.sh` (12-point gate) + the headless wake recipe below. |

## Re-running a step after a code change (local redeploy)

The step list above is a **bootstrap** path. Once the cluster exists, the cheapest
converging action depends on which half of the stack moved; measured on the
`kind-flexprice-local` node (Apple silicon, single worker):

| You changed | Run | Wall clock | Why that shape |
| --- | --- | --- | --- |
| A LiteLLM callback (`deploy/litellm/*.py`, `../../deploy/billing/credit-rates.yaml`) | `scripts/30-litellm.sh --callbacks-only` | **~80 s** | Re-applies `litellm-callback` and bounces the proxy: no helm upgrade, so no `litellm-migrations` Job and one boot instead of two. |
| The helm half (`deploy/litellm/values-*.yaml`) | `scripts/30-litellm.sh` | ~2 min | `--reuse-values -f values-patch.yaml`, one rollout. |
| Step-3 config as a whole (fresh cluster, or `values-base.yaml`) | `scripts/setup/s03-litellm.sh` | **~4.5 min** | It upgrades twice on purpose: `values-base.yaml` (full set) then `values-patch.yaml --reuse-values`, because base otherwise drops the langfuse half — and each `--wait` pays a full proxy boot, plus the ~4 min `litellm-migrations` Job. That double boot is why the base run costs what it costs, not a stall. |
| BFF code (`apps/`, `packages/`) | `scripts/50-bff-spa.sh` | ~4 min | `docker build` of `deploy/bff/Dockerfile` (≈883 MB image) + `kind load docker-image`, which streams the whole tarball into the node because the image is not present there. **kind-only**: it targets `KCTX`/`KUBE_CONTEXT` (default `kind-flexprice-local`) and refuses any non-kind context, because it publishes the mutable `fleet-bff:local` tag — see TROUBLESHOOTING T-32. Do not pipe it to `tail`: the pipeline's exit status is `tail`'s, and the script's `set -e` then protects nothing. |
| BFF config only (`deploy/bff/{configmap,secret}.yaml`) | `kubectl --context kind-flexprice-local apply -f … && kubectl --context kind-flexprice-local -n fleet-system rollout restart deploy/fleet-bff` | **~20 s** | No rebuild: the image is unchanged, only what it reads. The context is typed here rather than inherited, for the reason T-32 records. |

**There is no image-registry fast path on this cluster.** `kind-registry` exists as a
container on the `kind` network, but the node's containerd is not configured for it —
`/etc/containerd/config.toml` has no `registry:5000`/`localhost:5000` endpoint, no
`config_path`, and there is no `/etc/containerd/certs.d` — and `setup/s01-kind.sh` never
passes a `containerdConfigPatches` block. So `docker push` to it would not make the image
schedulable, and `kind load` remains the only transfer. Wiring it up is a step-1 change
(cluster recreate), not a script tweak.

**The trap in the first row is the reason that flag exists.** litellm-helm renders
`checksum/config` on the pod template, but it hashes `configmap-litellm.yaml` only
(`litellm-helm 1.109.1`, `templates/deployment.yaml:30`). `litellm-callback` is built
outside the chart by both `scripts/30-litellm.sh` and `setup/s03-litellm.sh`, so a
Python-only edit re-applied through either of them renders a byte-identical Deployment:
helm exits successfully, kubelet refreshes the file under `/callbacks`, and the proxy keeps
running the modules it imported at boot. The edit looks applied and is not. A restart is
the only thing that makes a callback change take effect.

## Chat topic governance (LiteLLM guardrail)

Fleet chat is meant to be about building the application. `deploy/litellm/topic_guardrail.py`
is an `async_pre_call_hook` on the LiteLLM proxy that steers an off-topic turn (news, weather,
sports, small talk) to a canned reply **without spending a provider call**, governed by the
deterministic rules in `deploy/litellm/topic-policy.json`.

**It ships off and in shadow.** `TOPIC_GUARDRAIL_ENABLED: "false"` means the hook returns the
request byte-identical, and `TOPIC_GUARDRAIL_MODE: "shadow"` records a verdict without changing
the request. Turn it on in that order:

```bash
# 1. deploy the code half + the flags (values changed, so a full step-3 run, not --callbacks-only;
#    it also clears the immutable migrations job that otherwise fails the upgrade — T-26)
scripts/30-litellm.sh
# 2. shadow, every harness: read what WOULD be blocked, change nothing users see
source deploy/litellm/helm-guard.sh && clear_stale_migration_job kubectl litellm
helm -n litellm upgrade litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 \
  --reuse-values --set envVars.TOPIC_GUARDRAIL_ENABLED=true \
  --set envVars.TOPIC_GUARDRAIL_MODE=shadow --set envVars.TOPIC_GUARDRAIL_SCOPE=all \
  --timeout 15m --wait
# ...chat from the browser for a day, then (see "The decision record needs its own sink"):
# NOTE the pod lookup: the chart labels the migrations pod app.kubernetes.io/name=litellm too,
# so `kubectl logs deploy/litellm` picks it and errors "container litellm is not valid for pod
# litellm-migrations-…". Read the proxy pod, named by its ReplicaSet owner.
source deploy/litellm/helm-guard.sh
POD=$(litellm_proxy_pod kubectl litellm)
kubectl -n litellm logs "$POD" -c litellm --since=24h \
  | grep -o '"decision": "[a-z_]*"' | sort | uniq -c          # would_block vs allow vs passthrough
kubectl -n litellm logs "$POD" -c litellm --since=24h \
  | grep '"decision": "would_block"' | grep -o '"matched_rule": "[^"]*"' | sort | uniq -c
# 3. enforce only the harnesses you have measured, then repeat step 2 with MODE=enforce
#    and SCOPE=harness-list.
```

The knobs, all in `deploy/litellm/values-{base,patch}.yaml` (both files, always — see the drift
note below):

| Flag | Meaning |
| --- | --- |
| `TOPIC_GUARDRAIL_ENABLED` | `true` only on the exact string; anything else is the kill switch. |
| `TOPIC_GUARDRAIL_MODE` | `shadow` = record `would_block`, serve normally. `enforce` = intercept. |
| `TOPIC_GUARDRAIL_SCOPE` | `harness-list` = only the runtimes below. `all` = every caller, agents included. |
| `TOPIC_GUARDRAIL_HARNESSES` | **Runtime names**, comma-separated: `kagent,claude`. Not `chat`/`omnibox`, and not `codex` (see coverage). Enforce `kagent` first — the mocked `claude` leg answers a stream request with a JSON document (see the measurement below). |
| `TOPIC_GUARDRAIL_FALLBACK` | `allow` = denylist (only the block list is steered). `block` = allowlist (an unmatched prompt is steered too). |
| `TOPIC_GUARDRAIL_POLICY_FILE` | Default `/callbacks/topic-policy.json`, re-read on mtime — edit the policy, run `--callbacks-only`, no image rebuild. |
| `TOPIC_GUARDRAIL_FALLBACK_MODEL` | Default `mock-gpt`; the intercepted call is answered from `mock_response`, which never opens a provider connection. |

**Why `HARNESSES` holds runtimes and not screens.** On the kagent → LiteLLM leg the harness
arrives as the virtual key's `metadata.fleet_harness`, which `apps/control-plane/src/onboarding/steps/key.ts:64`
stamps with the **catalog entry's runtime**; `x-fleet-harness-id` is `harnessFor()` — also a runtime
(`a2a/facade.ts:196-200`) — and rides only the control-plane → kagent hop, because the claude and
codex ModelConfigs render no `defaultHeaders` at all (`tenant-values.ts:305-321`). A list of product
words matches nothing and the gate reads enabled while governing nothing. `test_litellm_values.py`
asserts the configured names against `HARNESS_RUNTIMES` in `packages/shared/src/index.ts`, so a
runtime rename trips the gate instead of silently disabling it. `qoder` is deliberately absent: it
dials `api.qoder.sh`, never this proxy (`byoDialsTenantLitellm`).

**What the gate does NOT see.** It only governs a turn whose model call reaches this proxy, which
means the kagent / claude / codex legs (`GET /api/orgs/:o/projects/:p/models` → the AGUI run →
`a2a/facade.ts` → the tenant's ModelConfig → here). Three gaps follow, and each is deliberate:

- the **qoder** leg dials `api.qoder.sh` with its own credential (`byoDialsTenantLitellm`), so it
  cannot be policed from this pod at all;
- the **BYO coding runtimes** (deepagent, deepseek, opencode, gemini) do reach LiteLLM but stay out
  of the default `HARNESSES` list, because a chat topic policy applied to an agent doing repository
  work rejects real tasks; and the **codex** leg is out of the gate on a second, harder axis: it runs
  `apiFormat: responses` (`tenant-values.ts:321`), so its call type is `aresponses` with the text on
  `input` rather than `messages`, and `_CHAT_CALL_TYPES` deliberately excludes it — `SCOPE=all` will
  *not* police a codex turn, and `test_responses_wire_is_outside_the_gate` pins that. The two wires
  this gate does read are OpenAI chat-completions and Anthropic `/v1/messages` (verified against
  `CallTypes` in the installed proxy, because a wrong name here fails silently rather than loudly);
- the main repo's own chat path answers some turns before any model call — `classifyIntent` in
  `services/orchestrator/src/routes/agent.js:280`, with `general` going to
  `localIntelligence.enrichInput` at `:304`. That traffic is not in this proxy's scope today; if it
  is ever moved onto LiteLLM, this gate needs re-scoping rather than assumed coverage.

Off-topic turns that never reach a provider already spend nothing, so those gaps cost billing, not
governance. The consequence to state plainly: **this guardrail is not the whole enforcement story**
— coverage is exactly "model calls that route here, from the runtimes you listed".

**The intercepted call must not bill.** `mock_response` synthesizes a completion with fabricated
token counts, and the billing callback reads the model from the standard logging payload, which is
snapshot **before** the hook runs — so a naive intercept would invoice the real model's card for
tokens that were never generated. `topic_guardrail` therefore stamps
`metadata.fleet_topic_guardrail = "intercepted"` on the payload (correlated by `litellm_call_id`,
same technique as `fleet_metadata.py`) and `flexprice_callback._to_event` drops any event carrying
it, logging `flexprice_skip_intercepted`. Two layers backstop it: `mock-gpt` has an explicit zero
rate card (`deploy/billing/credit-rates.yaml:144-149`) and `_card_is_free` suppresses a free-on-purpose
model outright. Proof: `POST /v1/chat/completions {"model":"mock-gpt","mock_response":"CANNED-PROBE"}`
returns a completion with synthetic usage and Flexprice records **zero** new events across it
(`deploy/flexprice/meters.json` meters only the `ai.usage` event).

**MEASURED — the streaming Anthropic wire (2026-12-07, live proxy, `enforce` + `SCOPE=all`).**
`mock_response` short-circuits every shape that this gate reads, proven through the proxy route and
not just the library:

| Request | Result |
| --- | --- |
| `POST /v1/chat/completions` `stream:true` | real SSE `chat.completion.chunk` deltas carrying the policy reply |
| `POST /v1/messages` `stream:true` | the policy reply — **delivered as a single JSON `type: message` document, not an event stream** |
| `POST /v1/messages` `stream:false` | `{"content":[{"text":<reply>,"type":"text"}],"usage":{…}}` |
| `POST /v1/messages` on-topic ("build a weather app with a REST API endpoint") | not intercepted: the request went to the provider (which is a separate problem — see the key note below) |

So the LiteLLM half of the open question is closed: an intercepted claude turn never opens a
provider connection and never returns an error. What remains is a **client** question. The mocked
Anthropic leg answers a `stream: true` request with `application/json`, so an SDK caller that
insists on SSE (`anthropic` python `messages.stream()`) has to tolerate a non-event-stream body.
Decide that against your own client before setting `MODE=enforce` with `claude` in the list; the
safe path is to enforce `kagent` first (its wire streams the mock properly) and hold `claude` in
shadow. `test_litellm_values.py` and `test_topic_guardrail.py` do not cover this — it is a
measurement, and it is the reason `claude` ships in the shadow list rather than an enforce list.

Probe, if you want to re-measure it on a new image tag:

```bash
# 1. an envVars change requires the migrations job cleared first (T-26), or helm fails on
#    `Job.batch "litellm-migrations" is invalid: spec.template: … field is immutable`
source deploy/litellm/helm-guard.sh && clear_stale_migration_job kubectl litellm
# 2. temporary enforce, all callers
helm -n litellm upgrade litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 --reuse-values \
  --set envVars.TOPIC_GUARDRAIL_ENABLED=true --set envVars.TOPIC_GUARDRAIL_MODE=enforce \
  --set envVars.TOPIC_GUARDRAIL_SCOPE=all --set envVars.TOPIC_GUARDRAIL_HARNESSES=kagent \
  --timeout 15m --wait
MK=$(kubectl -n litellm get secret litellm-masterkey -o jsonpath='{.data.masterkey}' | base64 -d)
kubectl -n litellm port-forward svc/litellm 14000:4000 &
curl -sN http://127.0.0.1:14000/v1/messages -H "x-api-key: $MK" -H 'anthropic-version: 2023-06-01' \
  -H content-type:application/json -d '{"model":"claude-sonnet-4","max_tokens":64,"stream":true,
  "messages":[{"role":"user","content":"what is the weather today?"}]}' | head -20
# expect: the policy reply text, in an Anthropic message body. An HTTP error here is the signal
# to drop `claude` from HARNESSES before enforcing.
kill %1
```

Then put the flags back to the shipped defaults (`ENABLED=false`, `MODE=shadow`,
`SCOPE=harness-list`) with `scripts/30-litellm.sh`, which clears the stale job and re-applies
`values-patch.yaml` for you.

**The decision record needs its own sink.** `grep '"decision"'` over the pod logs returns nothing
at all if `topic_guardrail`'s logger is left inheriting the proxy's: measured in-process, the root
logger is `WARNING` with **no handlers**, so an INFO record falls to `logging.lastResort` (whose
floor is WARNING) and is silently discarded — the gate intercepts, replies, and writes no
measurement, which reads identically to "no traffic was evaluated". The module therefore owns a
stdout handler at INFO with `propagate = False` (see the comment at its `logger =` line), and
`TestDecisionSink` pins it by asserting `isEnabledFor(INFO)` **with the root logger reset to the
live configuration** — `assertLogs` installs its own handler and forces the level, which is exactly
why 46 passing tests missed this. If you move the record to `verbose_proxy_logger` or drop the
sink, shadow mode stops being measurable.

**An expired provider key is visible here.** During the same measurement the on-topic control
request failed with `OpenrouterException … "API key expired"` (401) for model group
`claude-sonnet-4`. Off-topic turns still answered with the canned reply — because they never reach
the provider — while every real call failed. That is the gate working as designed and the tenant
secret (`OPENROUTER_API_KEY` in `secret/litellm-fleet-secrets`) needing rotation; mint a fresh
OpenRouter key and re-run `scripts/setup/s03-litellm.sh` before concluding the proxy is broken.

**Fail-open, on purpose.** A missing `TOPIC_GUARDRAIL_POLICY_FILE`, malformed JSON, or an
uncompilable rule logs `decision=policy_error` (or `uncompilable_rule`) and lets the request
through — this proxy carries every model call in the stack, so closing on a config typo would take
down all agent runs to police chat topic. The failure is alertable rather than quiet, and
`test_malformed_json_allows_and_does_not_escape` pins that the raw error text never reaches a
client. A policy with **no** block rules is rejected outright: that shape means every rule is an
allow rule, i.e. an accidental gate that never fires.

**Two values files, one flag set.** `scripts/30-litellm.sh` upgrades with
`--reuse-values -f values-patch.yaml` and never re-reads `values-base.yaml`, so a flag added only
to the base silently never reaches a running release; and Helm **replaces** lists while it
**merges** maps, so the `callbacks:` list must be repeated in full in the patch.
`test_litellm_values.py` compares the `TOPIC_GUARDRAIL_*` key sets and the callback chains across
both files — run it with the rest of the suite:

```bash
python3 -m unittest discover -s fleet-local/deploy/litellm -p 'test_*.py'
```

## Tenant naming: three modes

An organisation is named by its **uuid**, never by a typed slug: `orgs.slug = orgs.id`,
the UI asks only for a display name, and the slug column survives so the pre-uuid orgs
stay readable. Which names land in the cluster is **detected from the row** by
`modeFor()` in `apps/control-plane/src/onboarding/names.ts` — there is no mode column to
drift — and every consumer (onboarding, offboarding, the chat/A2A facade, and
`scripts/fixes/_naming.sh`) derives from that one module:

| | legacy | shared (default) | dedicated (`orgs.dedicated_pool`) |
|---|---|---|---|
| namespace | `org-<slug>` | `tenant-common` | `tenant-<uuid>` |
| WorkerPool | `org-<slug>` | `pool-common` | `pool-<uuid>` |
| ServiceAccount | `org-<slug>-pool` | `sa-common` | `sa-<uuid>` |
| helm release | `<slug>-kagent-tenant` | `kagent-<uuid8>` | `kagent` |
| LiteLLM Secret | `litellm-<slug>-<project>` | `secrets-litellm-<uuid8>` | `secrets-litellm` |
| model / template / agent / mcp | `<slug>-<kind>-<name>` | `<kind>-<name>-<uuid8>` | `<kind>-<name>` |
| snapshot root | `…/<slug>` | `…/<uuid>` | `…/<uuid>` |
| who provisions ns + pool + SA + gate | onboarding | **cluster setup (step 7b) — never onboarding** | onboarding |

Detection order: `projects.agent_namespace` starting `org-`, or `slug !== id`, is legacy;
otherwise `orgs.dedicated_pool` is dedicated; otherwise shared. So the three orgs already
in a live cluster keep their names byte-for-byte with no backfill, and a new org gets its mode
once, at creation — from the **server**, not the form. `POST /api/orgs` takes `dedicatedPool` only
from an API caller that means it (`scripts/tenant-onboarding.py`); the New-organisation dialog asks
for one harness, the servers it may dial and a system prompt, and the route falls back to dedicated
when `sharedTenantStatus()` reports no `tenant-common`, appending that fact to `setupNotes` so the
page states what it created rather than silently choosing for the operator.

The `<uuid8>` token exists **only** in shared mode, and it is load-bearing: kagent
resolves `spec.workerPoolRef` and `spec.harnessRef` by *name inside their own namespace*,
so a shared namespace necessarily shares one WorkerPool — and two releases with identical
object names in one namespace do not fail, the second `helm upgrade --install` **adopts**
the first org's agents, templates and Secret. Names, not labels, are the ownership
boundary there. `fleet.local/org-id` is the cross-tenant index (Qoder PAT rotation
discovers tenants by that label, never by Secret name) and, in shared mode, the only
deletion boundary: a teardown removes the release, the Secret, and `deleteAll` over every
CR kind the chart renders, selected by that label.

**Shared capacity is shared compute, not a shared credential.** A shared-mode tenant is a
*capacity* choice: its actors run on `pool-common` in a namespace that also holds every other
shared tenant's Secret, so physical isolation is gone. What that does **not** automatically grant
is API access, and on `kind-flexprice-local` that was measured rather than assumed:

```
kubectl auth can-i list secrets -n tenant-common --as=system:serviceaccount:tenant-common:sa-common   # no
kubectl auth can-i get  secrets -n tenant-common --as=system:serviceaccount:tenant-common:sa-common   # no
kubectl auth can-i list secrets -n org-aaa       --as=system:serviceaccount:tenant-common:sa-common   # no
```

`sa-common` is the `template.serviceAccountName` of `pool-common`, the worker pod mounts the
default projected `kube-api-access-*` token, and **no RoleBinding or ClusterRoleBinding names that
service account at all** — so the token a shared-mode worker carries authorises nothing. The
credential substitution never uses it either: the gateway injects per-actor Secrets from outside
the sandbox. Two things this measurement does *not* cover, stated so nobody reads more into it
than was checked: whether the actor's gVisor bundle even sees that projected token, and whether an
actor's network namespace can reach the API server. Treat shared mode as isolated *by default
configuration*, not by a policy that has been asserted and tested — if you bind anything to
`sa-common`, that assumption ends. Use dedicated mode when you want the namespace boundary itself
to carry the claim; the chart README's
[Isolation you do not get](../deploy/charts/kagent-tenant/README.md#isolation-you-do-not-get)
section states what is and is not enforced, and `scripts/verify-e2e.sh` section 15 proves
the cluster-owned objects survived a teardown. Selection shrinks the surface in either mode: an agent
an org declined at creation has no Harness and no `EgressPolicy` in the namespace at all
([Per-org agent selection](#per-org-agent-selection)), so a subset org is granted strictly less
outbound surface than an all-ticked one.

## Model catalog & chat model selection (P6)

The chat model list is **configuration**: `FLEET_MODELS` (JSON array of
`{id,label,model,default?}`) in ConfigMap `fleet-system/fleet-bff-config`
(`deploy/bff/configmap.yaml`; default seed = mock-gpt, claude-sonnet-4,
`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`). One entry per model, the
`default` one is the chat default. The BFF parses it at boot
(`parseModelCatalog` in `@fleet-local/shared`), so: edit → `kubectl apply -f
deploy/bff/configmap.yaml` → `rollout restart deploy/fleet-bff`.

Effects of an entry (all derived, nothing hardcoded per model):
- onboarding wizard step 4–5 renders a ModelConfig, AgentTemplate and Agent per entry **of the
  org's own catalog** ([below](#per-org-agent-selection)), with the names the org's mode gives (`<slug>-agent-<id>-worker`,
  `agent-<id>-worker-<uuid8>`, or `agent-<id>-worker`); a catalog id longer than
  `MAX_MODEL_ID_LENGTH` (38) cannot be named in shared mode, so `assertNamesFit` refuses
  it at boot instead of partway through an onboarding run;
- LiteLLM org/team/key `models` get every catalog `model` **plus the `openrouter/*`
  wildcard** (`litellmModelList`), so new OpenRouter models need no key re-mint;
- `GET /api/orgs/:o/projects/:p/models` feeds the SPA dropdown **from that org's catalog**, so the
  picker can never offer an Agent the namespace does not have; the browser's run
  (`POST /api/agui/orgs/:o/projects/:p/agent`) carries the catalog id on
  `forwardedProps["fleet.dev/model"]` and the A2A wire on
  `message.metadata["fleet.dev/model"]` — a NEW conversation binds to that model's
  agent, an EXISTING one stays on the agent it started with (checkpointed actor).

Entries may set `"runtime":"claude"` (P7): the agent compiles on the kagent
`claude` Harness (claude-harness image, digest-pinned) and gets an
**Anthropic-provider** ModelConfig at the LiteLLM root URL — base URL + model flow through the CR,
the tenant key is injected as `x-api-key` by the egress gateway (never present in any CR or env),
and `defaultHeaders` attribution is replaced by key-based org/team attribution.
Entries may set `"runtime":"codex"` (P8): the agent compiles on the kagent `codex` Harness
(image omitted → the release-bundled codex-harness digest) with an **OpenAI-provider** ModelConfig
forced to `apiFormat: responses` and `defaultHeaders` dropped (codex rejects them); the key is
likewise egress-injected. New harness + provider block render automatically via `FLEET_MODELS` —
no code change to add another entry.
Entries may set `"runtime":"qoder"`: there is no kagent `qoder` runtime, so the agent compiles on a
kagent **`byo`** Harness — `workload.image` = `QODER_RUNTIME_IMAGE` (**must** be `@sha256`-pinned; the
CRD rejects a tag and `src/config.ts` refuses to boot on one) and `workload.command` = the image
ENTRYPOINT. **Qoder dials Qoder, not LiteLLM**: the ModelConfig carries `baseUrl` =
`QODER_MODEL_BASE_URL` (default `https://api.qoder.sh`) and a Qoder-native model id, and the agent binds
an **`EgressPolicy`** whose `authentication` replaces the `authorization` header with the tenant Secret
key `QODER_API_KEY` on every call — kagent's documented per-call substitution, so the credential never
enters the Actor. That substitution needs an **exact** origin, so it rides on `QODER_BEARER_ORIGINS`
(default `https://openapi.qoder.sh,https://center.qoder.sh` — the two hosts that send a bearer token)
while `QODER_GRANT_ORIGINS` (`https://*.qoder.sh,https://*.qoder.com`) is granted **without**
authentication: the model call's `Authorization` is a value the CLI signs locally, and rewriting it
breaks the request it signs.
Because `Harness.spec.env` has no `valueFrom`, the Harness carries only an **inert job-token envelope**
in `QODER_JOB_TOKEN` (`{"token":"kagent-egress-placeholder","expireTime":<far future>}`): qodercli parses
it and logs in without calling `/api/v1/jobToken/exchange` at all, which is the property that lets the
gateway substitute the value. `src/config.ts` names the env; `_helpers.tpl` rejects a literal that
carries a real `jt-`/`jrt-`/`pt-` token.

The only other name `tenant-values.ts` puts on that harness is **`QODER_ASK_TOOLS`** — the qodercli
rules whose tool calls park for a human answer instead of auto-allowing (default
`AskUserQuestion`, rendered only when the operator names a list, and an explicit empty value
restores the unattended run). It is a policy knob rather than a credential, so it follows the same
`value:`-only rule above for a different reason: nothing secret is in it, and it must not look as
though it were. The pause it produces is live-only (the CLI process holds it), which is why the
catalog marks the qoder row `hitl: "live"` and `parseModelCatalog` refuses the `durable` claim for
it; see `docs/HARNESS_CAPABILITY_MATRIX.md`.

**Every other BYO runtime mounts on the same `byo` door and reaches LiteLLM instead of a vendor.**
`BYO_RUNTIMES` in `packages/shared` is the list — `qoder, deepagent, deepseek, opencode, gemini` —
and `byoDialsTenantLitellm(runtime)` is the one predicate saying which of them dial the
tenant LiteLLM (all but `qoder`). Set `<RUNTIME>_RUNTIME_IMAGE` (empty by default, **must** be
`@sha256`-pinned) and `src/config.ts` appends the catalog entry and derives the rest of that runtime's
spec — `command` from `<RUNTIME>_ADAPTER_COMMAND` (default `/usr/local/bin/<runtime>-runtime`, the image
ENTRYPOINT) and the env names from `<RUNTIME>_MODEL_KEY_ENV` / `<RUNTIME>_MODEL_BASE_URL_ENV` (defaults
`OPENAI_API_KEY` / `OPENAI_BASE_URL`); `tenant-values.ts` renders the `byo` Harness from the same table,
so a new runtime is a CSV row plus a digest pin and nothing is spelled per-name anywhere. Override a
derived name only where a build disagrees.

One shared **`litellm`** `EgressPolicy` serves them all: the ADK document carries a model id and headers
but **no key**, and no translator compiles one for a `byo` image, so the Actor is handed the inert
`kagent-egress-placeholder` in the key env and the LiteLLM root in the base-URL env, and the gateway
substitutes the tenant's own virtual key — Secret key `key` — on the exact in-cluster origin
(`new URL(LITELLM_URL).origin`). `_helpers.tpl` allows `key` on that origin alone, so the same Secret key
can never be handed to a third-party host; `values.yaml`'s credential-name list passes the inert value
through and rejects any real one.

What then differs per runtime is whether its image can read the bundle, and that is what the
`experimental` flag records:
- `deepagent` settled a turn through exactly this path on the live cluster, so its row is offered like any other.
- `deepseek` is gated on its image, not on a turn: a build whose argv stops at `--profile headless` boots,
  streams, and fails `MISSING_CREDENTIAL` for the provider route that profile ships with, so nothing dials
  the LiteLLM origin until a published image carries the profile patch.
- `opencode` settled a turn through exactly this path: its digest is the `rebuild: all` dispatch of the
  branch that added the ADK reader (`go/harness/internal/adkconfig` + `config.Load`), and a tenant's
  `message:stream` came back `COMPLETED` with the model's own answer for the row's Nemotron id.
- `gemini` reads the bundle and dials the tenant LiteLLM's **GenAI** route (`/v1beta/models/<name>`), which
  only matches a model group with a single name segment. The row's `openrouter/nvidia/…:free` id has three,
  so the request lands on an admin route: `experimental` until the tenant has a single-segment alias.
- `pi`, `kilo` and `goose` were removed on 2026-12-05 — each had a measured provider fix (recorded in
  [`docs/RUNTIME_IMAGES.md`](../../docs/RUNTIME_IMAGES.md)), and the Harness/ModelConfig/Agent triplet each
  row added per tenant cost more setup time than the coverage was worth.

Two keys live in the tenant Secret and only one of them is long-lived. The operator seeds
**`QODER_PAT`** (`scripts/fixes/t32-qoder-harness.sh`, Secret → stdin, never argv). The control plane —
never the Actor — exchanges that PAT for a 24h job token and writes the result into **`QODER_API_KEY`**
(`src/clients/qoder.ts`), plus the refresh token into `QODER_REFRESH_TOKEN`. `src/credentials/qoderTokens.ts`
keeps it current: onboarding mints once before `helm upgrade --install`, and `startQoderTokenLoop()`
renews inside the last `QODER_TOKEN_SKEW_SECONDS` (default 6h) of the 24h life over `refresh`, falling
back to `exchange` only when the refresh is rejected. Expiry state lives on the Secret's annotations
(`fleet.local/qoder-token-expires-at`, `…-refresh-expires-at`, `…-synced-at`), so a BFF restart needs no
table. A disabled org stops rotating and keeps its Secret; a Secret with no PAT is skipped.

**Existing tenants do not pick a catalog change up by themselves** — run
`scripts/fixes/t26-tenant-model-catalog.sh` (idempotent; team/key model list +
helm upgrade + wait Ready + `projects.agent_name` → default worker). T-15 item 27
records the API/shell traps it navigates. It is **merge, not mirror**, and **per org**: the values
document is rendered **inside the BFF container** by
`apps/control-plane/src/tools/render-tenant-values.ts` — the same `buildTenantValues()` that
`onboarding/steps/workflow.ts` runs for a new org, over the `orgs.agent_ids`-restricted catalog —
so a sync run and an onboarding run cannot disagree. Only the names that document owns are
replaced, so a declined agent stays gone, and the request carries `excludeByo`: a BYO row's image,
egress substitution and Secret key reference are left exactly as the release has them, because
restamping one from a sync run is how it loses a PAT seed. The document's own names are
cross-checked against `scripts/fixes/_naming.sh` before anything mutates. For a **single** new
runtime, use
`scripts/fixes/t32-qoder-harness.sh` instead: it merges the qoder harness/model/template/agent/egress
into `helm get values` rather than mirroring `FLEET_MODELS`, so values a release carries that no code
renders (org-test's probe harness `custom-claude`) survive — and it **skips** an org whose
`agent_ids` declined qoder, since seeding one makes an object the platform's own values document does
not declare. `ORG_FILTER` is **required**
there: without it the seed would write one operator `QODER_TOKEN` into every org's Secret,
and in shared mode those Secrets sit side by side in `tenant-common`. Pass the org's slug —
which for a new org is its uuid (`fp "select slug from orgs where name='Demo';"`). Both
scripts take every name from `scripts/fixes/_naming.sh`, the bash mirror of `names.ts`, and every
catalog decision from `scripts/fixes/_catalog.sh`, the bash mirror of `selectCatalog` +
`tenant-values.ts`, so
legacy, shared and dedicated tenants resolve correctly; a Secret that is not found is now an
error rather than a silent skip. It seeds `QODER_PAT` from `QODER_TOKEN` and asks the BFF-owned mint path for the job token, pre-flights with
`helm template`, and reports — never fails on — the new Harness, EgressPolicy and Agent conditions.

## Per-org agent selection

The create dialog asks **one harness, one model, and the plugins/MCP servers that org should have**
— no row list, no pool question — and the catalog row is *derived* from that answer by
`deriveCatalogSelection` (`packages/shared/src/index.ts`), so nobody has to choose among a mapping
row's twins (`qoder` vs `qoder-a2ui` vs `-mcp` vs `-decision`) at creation. The dropdowns are fed by
`GET /api/onboard/create-options`, which renders `config.modelCatalog` — so there is no static list in
the bundle to track `deploy/bff/configmap.yaml`. The answer is stored once on the org row:
`orgs.agent_ids text[] NOT NULL DEFAULT '{}'`. **It is a restriction, not a snapshot** — `{}` means
"the whole catalog", so a caller that sends no selection stores nothing and a model added to
`FLEET_MODELS` later still reaches that org. That is also why an empty explicit selection is
unsubmittable: empty means unrestricted server-side, the opposite of the intent, so the SPA refuses
it and onboarding always has at least one Agent to attach. A derived one-row create is the exception
that proves the rule — it stores the single id rather than `{}`, because the operator did choose.

One derived value carries the decision, and every consumer computes it from the row rather than
reading `config.modelCatalog` — so no step can render an Agent another step waits on:

```ts
selectCatalog(config.modelCatalog, org.agent_ids)   // packages/shared: catalog order, unknown ids
                                                   // dropped, total-miss → the whole catalog
```

- **`workflow`** renders the subset, which removes a declined row's ModelConfig, AgentTemplate,
  Agent, BYO Harness **and** its EgressPolicy together — `tenant-values.ts` derives every optional
  block from the catalog it is handed. A subset org therefore has **strictly less outbound surface**
  than an unrestricted one: fewer granted origins, and fewer Secret keys the gateway will substitute.
- **`agent`** waits only on the subset (each non-experimental row costs a golden-snapshot build, which
  is the reason to decline rows in the first place); the rest appear under *skipped*.
- **`attach`** picks the default from the subset, so declining `mock` — the catalog's `default` row —
  binds `projects.agent_name` to the first row the org *has*, not to an Agent that was never rendered.
- **`GET /models` and the A2A facade** resolve the subset, so the dropdown matches the namespace and a
  turn on a declined `modelId` is a `400 unknown_model`.

Deliberately **not** narrowed: the LiteLLM team and key allow-list (`key.ts`, `project.ts`) stay on the
full deployment catalog. A declined model is unreachable because no Agent exists for it, and granting
one back later then needs no LiteLLM round-trip.

The dialog picks once; the **Harness tab** is the edit surface afterwards (`HarnessConfigForm` →
`PUT /api/orgs/:id/onboard-config`), and it writes the same `OrgOnboardConfig` the create answer
derived — which is why re-onboarding an org reflects a later change instead of needing
`t26`/`t32`. Two guards keep the two surfaces honest: a create that names an id the cluster does not
have is a `400` listing both the unknown ids and the valid ones (the `400` is for callers that send
`agents` — the scripts and an operator's curl — not for the dialog, which renders this deployment's
own rows), and
`apps/control-plane/test/catalog-scripts.test.ts` pins `scripts/fixes/_catalog.sh` (the bash mirror of
`selectCatalog` + the ownership rules) against `selectCatalog` and `buildTenantValues` — because a sync
that read `FLEET_MODELS` alone would re-provision exactly the agents the operator declined. Symptom-side
notes: TROUBLESHOOTING T-23.

---

**What one captured 1.1.92 turn shows** (mitmproxy in kagent's substitution semantics: a placeholder
bearer in the actor, the real `jt-…` rewritten at the gateway, the body never touched). The gate is
`17*23` → the assistant answers `391` with every response 200, and a negative control that substitutes a
bogus token returns `401 {"code":"TOKEN_EXPIRE"}` — so the credential is genuinely required and genuinely
never visible inside the Actor:

| Origin | Path | Authorization | Policy |
|---|---|---|---|
| `openapi.qoder.sh` | `/api/v1/userinfo`, `/sash/api/v1/metrics/events` | `Bearer jt-…` | authenticated |
| `center.qoder.sh` | `/algo/api/v5/service/region/endpoints`, metrics | `Bearer jt-…` | authenticated |
| `api1\|api2\|api3.qoder.sh` (elected) | `/algo/api/v2/model/list`, `…/agent_chat_generation`, `…/business/finish` | `Bearer COSY.<envelope>`, derived locally | granted, no authentication |
| `api2/center.qoder.sh` | `/algo/api/v1/ping` | none | granted |

`/api/v1/jobToken/exchange` must **not** appear in the egress log: a `jt-…` never exchanges, and seeing
that line means the actor is holding a PAT again. Three things the capture does not clear: qodercli
bootstraps DNS through Aliyun HTTPDNS (`203.107.1.1`), which the policy **denies** ("actor egress policy
denied destination") and the CLI recovers from, so that address stays ungranted — a public resolver, not
a Qoder origin; `api2.qoder.sh /otel/v1/logs` answers `401` because the CLI's own telemetry bearer is
sent to an origin that is granted without substitution, so the export is refused and the turn is unaffected;
and one `center.qoder.sh /algo/api/v2/config/getDataPolicy` answers
`403 {"code":"101","message":"Signature invalid"}` even with a real PAT in the actor, so it predates the
substitution. The same shape reproduces in-cluster: after a `t32` run against a control-plane-minted
`jt-…`, `test-agent-qoder-worker` reached `Ready=True` and the headless probe's turn came back with
`agent_chat_generation`, `userinfo` and `region/endpoints` all `200` and no `jobToken/exchange` line.
The catalog entry no longer carries `"experimental": true` (the canary above is what cleared it), so the
row appears in `/models` and a new conversation dials `<org>-agent-qoder-worker`; the cost is that
onboarding now *waits* on that agent too. Re-flag the row — in `FLEET_MODELS` or in
`QODER_CATALOG_ENTRY` — to go back to rendered-but-not-offered. That matters because of one boot flake
to fix in the adapter, not the chart:
`go/harness/qoder/internal/driver/driver.go:45` validates the install by running
`qodercli --version` under a 15 s budget, and that call is network-dependent (~5 s on an open network),
so a denied lookup inside the sandbox can end the restore with `validate qodercli install: signal: killed`
— the ADK supervisor retries and the Agent comes up, but the check should not be able to fail a boot.
Read that evidence with `kubectl -n ate-system logs deploy/atenet-egress --since=10m | grep -E 'qoder\.sh' | grep -Ev ' 2[0-9][0-9] '`
(the pod is a Deployment replica, so a bare `pod/atenet-egress` name does not exist).

## Headless wake probe (step 11, no browser)

Proves the full chain end-to-end: OAuth-less MCP call → controller trusted-proxy
JWT → egress tunnel bootstrap → actor Restore → LLM → Checkpoint.

```bash
kubectl --context kind-flexprice-local -n kagent port-forward svc/kagent-controller 18083:8083 &
# self-signed JWT is ACCEPTED by design (trusted-proxy does not verify signatures —
# the :8083 NetworkPolicy is the control):
# header {"alg":"RS256"}; claims iss=https://accounts.google.com, email=<you>, exp=+1h
# then MCP-over-SSE: initialize -> notifications/initialized -> tools/list ->
# invoke_agent {"agent":{"namespace":"org-aaa","name":"aaa-agent-mock-worker"},"message":"..."}
#   — a shared-mode org instead: {"namespace":"tenant-common","name":"agent-mock-worker-<uuid8>"}
```

Expected: `Atelet/Restore` ~10–15 s (cold, from golden snapshot), model 200 OK,
`TASK_STATE_COMPLETED`, `Atelet/Checkpoint` ~1–2 s. Reuse the JWT + session-id
snippets from `scripts/fixes/t08-egress-np-fix.sh` + docs/NEXT-ACTIONS.md ("Headless
wake verified 10:12 UTC").

**P7/P8 headless harness probe** — `NS=<namespace> bash scripts/fixes/t28-claude-harness-probe.sh <agent>`
(both are required arguments now — object names depend on the org's naming mode, so a
default namespace would probe an agent that is not there; resolve them with
`. scripts/fixes/_naming.sh; resolve_tenant_names <orgId> <slug> <dedicated>; NS=$TENANT_NS`
and `$(tenant_agent <catalog-id>)`; `EXPECT=<token> WIRE=<messages|responses>`
picks the reply token and the LiteLLM route to grep — use `WIRE=responses` for codex agents) does the
whole thing headlesslyover the A2A JSON-RPC contract (`POST /agents/{ns}/{name}`, `SendStreamingMessage`,
`A2A-Version: 1.0`): port-forwards the controller, mints the self-signed JWT, streams the
reply, and greps the LiteLLM logs. Expected: reply `P7-CLAUDE-HARNESS-OK` (duplicated text
is normal — artifact arrives both incrementally and on the final task) and a
`POST /v1/messages … 200` line proving the Claude-Code runtime called LiteLLM's Anthropic
wire. T-15 item 29 records the wire-shape traps.

## Agent internet access — webfetch MCP (P9)

Agents have **no raw egress**; web read access is one shared MCP tool server:
`mcp-server-fetch` behind supergateway as **streamable-HTTP** (`deploy/webfetch/`,
Deployment+Service `webfetch.kagent.svc:8087`) — the only MCP transport all three
harnesses speak. A **NetworkPolicy** restricts that pod to public 80/443 + DNS
(all private/link-local ranges excepted), so a model-chosen URL can never pivot
into LiteLLM/Flexprice/substrate/k8s-internal. The tenant chart renders one
`RemoteMCPServer` CR per org (`<slug>-mcp-webfetch` / `mcp-webfetch-<uuid8>` /
`mcp-webfetch`, new `mcp:` values block) and
`templates[].mcp` binds it on every catalog agent; `workflow.ts` and t26 pass it
always-on for local. Bring it up / re-verify with
`bash scripts/fixes/t29-agent-web-access.sh` (build+load image → apply+restart →
socket-level SSRF proof → direct MCP `fetch_url` handshake → BFF rebuild + t26 →
t28 probe with `PROMPT=… EXPECT=P9-WEBFETCH-OK` on one agent per harness).
T-16 records the transport choice, the Debian-trixie-npm trap, and the
`exec -i` / `node -e` argv gotchas.

## Document conversion — markitdown MCP (t38)

`bash scripts/fixes/t38-markitdown.sh` puts a document-to-Markdown tool in front of every
harness: `deploy/markitdown-mcp/` builds a streamable-HTTP FastMCP server on
`markitdown-mcp.kagent.svc.cluster.local:8089/mcp`, one platform-wide Deployment in ns `kagent`
next to `webfetch` (:8087) and `a2ui-tools` (:8000). Bring the siblings up the same way with
`t29-agent-web-access.sh` and `t35-a2ui-tools.sh`.

Steps, in order: host unit tests → image build + `kind load` → apply the manifest → socket-layer
SSRF proof from the pod → the MCP contract from the BFF pod → zombie/thread check → BFF rebuild +
`t26` → cluster-side assertions → the opt-in round trip. `SKIP_TURN=1` stops before the round trip,
which never leaves a tenant patched.

**It is a wrapper we authored, not upstream's `markitdown-mcp`.** That package (0.0.1a9) exposes
`convert_uri(uri)` and hands the URI to MarkItDown, which fetches it with a redirect-following
`requests` session that validates no address and accepts `file:`/`data:` — an SSRF plus
local-file-read primitive on a pod with no authentication. Here the server owns the fetch, so the
only parameter is `url`, every redirect hop is re-validated, and MarkItDown only ever sees an
in-memory buffer. Pinned MarkItDown is **0.1.10** (upstream commit
`06dd724d5ea980f03a25de87a02f5d25c68addd3`) with the `pdf,docx,pptx,xlsx,xls,outlook` extras —
so `.msg` works, and audio/YouTube/Azure Document Intelligence deliberately do not (the Azure
extras would POST tenant documents to Azure, and the egress policy would *not* catch that, because
Azure endpoints are public).

**The contract, as an agent meets it.** There is no plugin bundle and therefore no SKILL.md: the
rules ride in the protocol — `initialize`'s `instructions` string plus the tool's own docstring.
`convert_to_markdown(url, filename?, max_chars?)` accepts a public http(s) URL, follows at most 3
redirects, caps the body at 20 MiB and the output at 200 000 characters (ceiling 500 000), and
answers each failure with a code the caller can act on: `unsupported_scheme` (`file:`, `data:`),
`blocked_host` (private/loopback/link-local/`*.svc.cluster.local`), `unsupported_port`,
`credentials_in_url`, `invalid_url`, `dns_failure`, `too_many_redirects`, `http_status`, `response_too_large`,
`fetch_failed`, `unsupported_format`, `resource_limit`, `convert_timeout`, `conversion_failed`,
`invalid_max_chars`. Truncated output is a **success** with a `[truncated: …]` marker, so the agent
asks for a section instead of giving up.

**Why egress is public-only:** `deploy/markitdown-mcp/markitdown-mcp.yaml` denies the pod every
private CIDR at the data plane. The in-pod DNS check is the cheap layer and it is
TOCTOU-vulnerable to a short-TTL rebinding; the NetworkPolicy is the one that cannot be raced. The
same file sets `automountServiceAccountToken: false` — a pod that parses attacker-chosen bytes has
no business holding cluster credentials.

**Registered by default, bound on opt-in.** `MARKITDOWN_MCP` lives with the other platform servers
in `packages/shared/src/index.ts` and is gated by `pluginOn(MARKITDOWN_MCP.name)` like webfetch and
a2ui-tools, so a fresh tenant renders a `RemoteMCPServer` named `<prefix>mcp-markitdown-mcp` with
`timeout: 120s` unless its harness config declines the "Document conversion" plugin. What makes it
different is the *other* half: it is absent from `templates[].mcp`, where webfetch and a2ui-tools
are bound — a conversion pulls a whole public document into context, so a workflow decides that, not
the platform. To opt a template in:

```bash
# the workflow-node path (what the designer writes; kagent.js compiles it to spec.tools[]):
#   kagentSpec.tools[] = { kind: "mcp", server: "<prefix>mcp-markitdown-mcp" }
# the server name is discoverable in the designer's MCP picker (workflows.js reads the CRs).

# or bind one live template by hand, for a probe only — t26 will re-render it away:
CR=$(kubectl --context kind-flexprice-local -n org-test get remotemcpserver \
      -o jsonpath='{.items[*].metadata.name}' | tr ' ' '\n' | grep markitdown)
TPL=$(kubectl --context kind-flexprice-local -n org-test get agent test-agent-nemotron-worker \
      -o jsonpath='{.spec.template.ref.name}')
kubectl --context kind-flexprice-local -n org-test patch agenttemplate "$TPL" --type=json \
  -p="[{\"op\":\"add\",\"path\":\"/spec/tools/-\",\"value\":{\"mcp\":{\"server\":{\"kind\":\"RemoteMCPServer\",\"name\":\"$CR\"}}}}]"
```

Redeploy after an edit: `server.py` or `Dockerfile` → `bash scripts/fixes/t38-markitdown.sh`
(steps 1-6 are enough if you only want the pod, i.e. skip 7 onward); `MARKITDOWN_MCP` or the
`mcp[]` render list → the BFF image must be rebuilt *before* `t26`, because the render runs inside
the BFF pod — see `t37b-qoder-decision.sh:8-10`. T-30 covers the failures.

**This does not serve the upload path, and should not be wired to it by analogy.** An attached file
still goes through `packages/shared-core/src/attachments/{types.js,extract.js}` (Node, mammoth +
pdf-parse), because that code holds bytes the agent never had and this server can only fetch a URL.
If uploads ever gain `xlsx`/`pptx`, the honest shape is a `SUPPORTED_ATTACHMENT_TYPES` entry plus an
HTTP call to this service for a URL the upload already published — and keep the two caps separate:
this server's are 20 MiB in / 200k chars out, the attachment pipeline's are
`MAX_ATTACHMENT_BYTES` / `MAX_EXTRACTED_TEXT_CHARS`. Sharing one number would silently change the
other path's behavior.

## Self-hosted billing UIs — Flexprice dashboard + Temporal (t30)

The Flexprice chart ships no frontend and `temporalio/auto-setup` no web UI;
`bash scripts/fixes/t30-selfhost-uis.sh` adds both over the existing nginx
ingress (hosts from `00-prereqs.sh`, no port-forward needed):

- **http://flexprice.local** — `flexprice/flexprice-front` (pinned `v2.0.22`,
  cloned to `~/git/flexprice-front-pinned-v2.0.22`) built by
  `deploy/uis/flexprice-ui/Dockerfile`: multi-stage vite build with
  `--build-arg VITE_API_URL=http://api.flexprice.local/v1` **and**
  `--build-arg VITE_APP_ENV=self-hosted` (Vite inlines env at BUILD time —
  container env cannot change it), served as static files by nginx.
  `VITE_APP_ENV` is not cosmetic: without it the SPA defaults to `APP_ENV.Local`
  and the login button calls the Supabase **mock** client — toast "Authentication
  is not configured for this deployment", with no HTTP request to the backend at
  all (T-17.11). Step 2 compares the image's `/build-info.json` stamp against the
  intended args and rebuilds on mismatch, so a stale image cannot keep serving
  the old choice.
  Verify it the way a user does (real browser, not curl):
  `node scripts/fixes/t30-ui-login-check.mjs admin@flexprice.dev "$(grep
  ^FLEXPRICE_UI_PASSWORD= .env | cut -d= -f2-)"` (needs
  `npx playwright install chromium` once; T-17.12).
  Login `admin@flexprice.dev`; password is generated on first run into
  gitignored `fleet-local/.env` as `FLEXPRICE_UI_PASSWORD` — the chart seeds
  `auths.token` as plaintext but Login does bcrypt-compare, so t30 step 4
  rewrites it with pgcrypto `crypt()` (T-17.4).
- **Onboarding wizard pre-answered (t30 step 5).** A fresh login otherwise stops
  at "Welcome to Flexprice — Just three quick questions", and submitting it
  403s because the seed leaves `users.roles` NULL (a JWT carries no roles claim,
  so RBAC reads the user row). Step 5 grants the seeded admin the
  `super_admin` role (leaving `users.type='user'` — `owner` is not a valid
  `UserType` and would 400 the roles endpoint, T-17.8),
  flushes the Redis `user:v1` cache that would otherwise keep
  serving the stale `roles:[]`, and then fires the very call the wizard makes —
  `PUT /v1/tenants/update` with `name` +
  `metadata{onboarding_completed:"true", onboarding_referral_source,
  onboarding_organization_url}`. Defaults are `Fleet Local`,
  `ChatGPT / Perplexity / Gemini`, `http://flexprice.local`; override with
  `TENANT_NAME=… ONBOARDING_REFERRAL=… ONBOARDING_ORG_URL=…` (T-17.8/9/10).
  Already-set rows are skipped, so re-runs are no-ops.
- **http://temporal.flexprice.local** — `temporalio/ui:2.31.2` pointed at
  `flexprice-temporal-frontend.flexprice.svc:7233`, namespace `default`. The
  pod needs `enableServiceLinks: false`: the `temporal-ui` Service otherwise
  injects `TEMPORAL_UI_PORT=tcp://…` which the UI parses as its integer port
  and crashloops (T-17.6).

The fleet SPA at app.fleet.dev remains the operator UI; these two are the
billing-plane consoles.

## Fresh-cluster ordering notes (why the run order ≠ the list order)

- **Langfuse after Substrate AND step 8**: the S3 backend is RustFS inside
  `ate-system` (step 6), but the `langfuse` dbs/bucket are created by 00-prereqs
  (step 8) — so the re-run **5b** rides after step 8, not step 6.
- **Flexprice seed after LiteLLM**: `seed-flexprice.sh` reads the Flexprice key
  from the `litellm-fleet-secrets` Secret (the chart injects env from there;
  Deployment-env literals exist only on the old-cluster shape, kept as fallback).
- **kagent ns before the substrate overlay**: `bootstrapOwners` references the
  kagent-controller service account.
- **Never split** the substrate release into podcert/atelet sub-releases; patch
  only with `--reuse-values` (the installer's own comment explains why).

## Capacity guardrails (from T-12 — still true)

One tenant ≈ 1 CPU / 1 Gi on the single node. Keep dormant pools at 0. Do not
run golden/snapshot builds while `kubectl top nodes` load > ~6 or while
`ate-idp-server` restarted in the last 5 min — the starvation failure
(`no children to pick from`) is an artifact, not a substrate bug. Docker
Desktop memory is the first knob if OOM recurs.

## Teardown / reset

```bash
kind delete cluster --name flexprice-local     # everything is cluster-local except deploy/flexprice/.env
# per-step re-runs are safe: every script is idempotent (helm upgrade --install + create|apply)
```

Known generated-file tension: harness snapshots run as `gs://ate-snapshots/...`
even on RustFS (chart default `s3://` vs hand-patch) — reconcile in values
before a helm re-render, see NEXT-ACTIONS housekeeping.
