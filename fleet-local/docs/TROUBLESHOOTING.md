# fleet-local troubleshooting guide

Chronological record of every issue hit while standing up and live-testing the
fleet-local edge + onboarding stack on kind cluster `flexprice-local`, with the
exact fix and the reusable script for each. Scripts live in `scripts/fixes/`.

Conventions used below:
- Cluster context: `kind-flexprice-local`; hosts file maps `app.fleet.dev` /
  `kagent.fleet.dev` → `127.0.0.1` (mkcert TLS).
- Secrets are never printed; commands fetch them inline from k8s Secrets.

---

## T-01 Google rejects `.local` origins ("Must end with a public top-level domain")

**Symptom:** Google OAuth consent screen errors on `https://app.local/oauth2/callback`.
**Cause:** Google only accepts redirect URIs / JS origins on public TLDs.
**Fix:** Renamed everything to `app.fleet.dev` / `kagent.fleet.dev` (config.ts,
both oauth2-proxy manifests, both Ingresses, 00-prereqs mkcert SANs + /etc/hosts,
verify-e2e.sh). Rebuilt BFF image.
**Script:** applied via `scripts/10-ingress-oauth.sh` (idempotent re-apply).

## T-02 oauth2-proxy CrashLoopBackOff — "cookie_secret must be 16, 24, or 32 bytes… but is 44"

**Symptom:** Both proxy deployments crashloop after first apply.
**Cause:** Secret generated with `openssl rand -base64 32` → 44-char string stored
literally as the secret value (oauth2-proxy reads the raw bytes, not decoded).
**Fix:** Generate with `openssl rand 32 | base64` (raw 32 bytes, base64-wrapped).
Patching an existing secret's `.data` requires re-encoding: `printf '%s' "$V" | base64`.
**Script:** `scripts/00-prereqs.sh` (fixed) · one-off patch: `scripts/fixes/t02-cookie-secret.sh`

## T-03 `/api/me` returns 401 although Google login succeeds

**Symptom:** BFF logs show no `Authorization` header reaching it; oauth2-proxy log
shows AuthSuccess.
**Cause:** `--set-authorization-header=true` only exposes/mints the ID-token cookie
for the browser; it does NOT forward the header upstream.
**Fix:** Added `--pass-authorization-header=true` to both proxies (kept
`--set-authorization-header=true`). Applied via `scripts/10-ingress-oauth.sh`.
**Verify:** `curl -s -o /dev/null -w '%{http_code}' https://app.fleet.dev/api/me`
after login → 200.

## T-04 Onboarding step "LiteLLM virtual key" fails — 403 "only available for LiteLLM Enterprise users: tags"

**Symptom:** `POST /key/generate` rejected with enterprise feature error naming `tags`.
**Cause:** `tags` is Enterprise-only in LiteLLM OSS. Virtual keys themselves,
`metadata`, `max_budget`, `budget_duration`, `team_id` ARE free (verified empirically).
**Fix:** Removed `tags` from `onboarding/steps/key.ts`. Budget attribution uses
`metadata.{fleet_org,fleet_project}` instead.
**Rebuild cycle:** `docker build -f deploy/bff/Dockerfile -t fleet-bff:local . && kind load docker-image fleet-bff:local --name flexprice-local && kubectl -n fleet-system rollout restart deploy/fleet-bff`

## T-05 Flexprice wallet topup 404 — `POST /v1/wallets/{id}/topup`

**Symptom:** `404 page not found` from flexprice-api.
**Cause:** Route is hyphenated: `/v1/wallets/{id}/top-up`, and body REQUIRES
`transaction_reason` (allowed: FREE_CREDIT_GRANT, PURCHASED_CREDIT_INVOICED,
PURCHASED_CREDIT_DIRECT, SUBSCRIPTION_CREDIT_GRANT, CREDIT_NOTE, INVOICE_VOID_REFUND).
**Discovery method:** mine the embedded swagger from the binary:
`kubectl -n flexprice exec deploy/flexprice-api -- strings /app/server | grep -oE '/v1/wallets[a-zA-Z0-9/:_.{}-]*' | sort -u`
**Fix:** `clients/flexprice.ts` → `top-up` + `transaction_reason: 'PURCHASED_CREDIT_DIRECT'`.

## T-06 Flexprice subscription 400 — BillingPeriod/Currency required, then "Invalid billing period: RECURRING"

**Symptom:** `validation_error` on `POST /v1/subscriptions`.
**Cause:** `billing_period` enum is BILLING_PERIOD_{ANNUAL,DAILY,HALF_YEAR,MONTHLY,
ONETIME,QUARTER,WEEKLY} — bare `"MONTHLY"` accepted; `RECURRING` belongs to
`billing_cadence`, not `billing_period`. Currency must match the plan's prices.
**Fix:** `{currency: 'INR', billing_period: 'MONTHLY'}` per user decision (prepaid
wallet in INR). The plan also needs INR prices, so the seed carries them: originally
₹83 ≈ USD×1.10 at ~₹83/$ as a FLAT_FEE on the passthrough meter, now the three
INR/MONTHLY rows of the `Software Factory Usage - Payg` plan in
`deploy/flexprice/prices-plan.json` (see T-24 — the line items must all exist BEFORE the
subscription, and a rupee-per-*USD* rate applied to a credit row charges 8,300× what the
tokens cost). Backdated start_date.
**Script:** `scripts/fixes/t06-flexprice-inr.sh` (repairs a cluster seeded before
that row existed; it writes the INR line onto `ai-llm-token-credits`).

**Variant (2026-12-03): `404 {"message":"Plan with ID plan_01M7T6… was not found"}`** on
`POST /v1/subscriptions`, surfacing in the wizard as `Create Agent … Failed attempt 3` on the
`flexprice` step. `deploy/bff/configmap.yaml` carries a **placeholder** plan id — every fresh
Flexprice database mints a new one — so after a re-seed the ConfigMap names a plan that no
longer exists while `/v1/plans` lists different ids entirely. The BFF reads
`FLEXPRICE_PLAN_ID` only at boot.
**Fixed at the root (2026-12-06):** onboarding no longer reads a boot-config plan id. The new
`plan` wizard step ("Flexprice plan (global)", `onboarding/steps/plan.ts`) resolves the plan by
name (`FLEXPRICE_PLAN_NAME`, default = the seed's `Software Factory Usage - Payg`), ensures the
two plan meters + the three price rows and creates the plan when missing, and the `flexprice`
step subscribes on that id — so a fresh or re-seeded database self-heals and every environment
sharing one Flexprice converges on the same plan. `FLEXPRICE_PLAN_ID` in the ConfigMap now only
serves `scripts/fixes/*`. Recovery without a BFF redeploy is unchanged:
**Fix:** `bash scripts/seed-flexprice.sh` — idempotent, resolves the plan by name from
`deploy/flexprice/prices-plan.json`, patches `cm/fleet-bff-config`, and restarts the BFF. Then
re-run onboarding (`POST /api/orgs/:id/onboard` re-selects only the steps that are not `done`;
`machine.ts:69-77` gives a failed step a fresh attempt budget). Diagnose without the BFF:
`GET /v1/plans?limit=200` and compare against `kubectl -n fleet-system get cm fleet-bff-config
-o jsonpath='{.data.FLEXPRICE_PLAN_ID}'`. `scripts/fixes/t06,t07` no longer hardcode a plan id
— both call `resolve_flexprice` in `scripts/fixes/_flexprice.sh`, which reads the live
ConfigMap and takes credentials from `Secret/litellm-fleet-secrets` first (the litellm
Deployment env is empty on a chart-installed litellm, so an empty `x-api-key` answered 401 as
HTML and jq reported "Invalid numeric literal" instead of an auth failure).

## T-07 Flexprice: one active wallet per currency+type (409 already_exists)

**Symptom:** `createWallet` 409 when a stale USD wallet exists.
**Fix:** Step now lists wallets and picks the INR one, else creates
(`onboarding/steps/flexprice.ts` + `flexprice.listWallets`). Stray zero-balance
wallet closed via `POST /v1/wallets/{id}/terminate` (route discovered via T-05 method).

**Regression found 2026-12-03: that list is not scoped, so the step funds another tenant.**
Flexprice accepts `customer_id` on `GET /v1/wallets` and **ignores** it — the response is
every wallet in the environment. Verified against the live API: with `customer_id` set to a
customer that has no wallet, all 3 existing wallets came back, none of them its own. So
`wallets.find(currency==='inr')` returned the wallet of whichever org was onboarded first,
`createWallet` never ran, and `topupWallet` credited ₹50 of the new org's opening budget into
**that org's balance**. Same query in `scripts/fixes/t07-flexprice-org.sh`.

Blast radius on this cluster before the fix: all 7 completed orgs persisted the identical
`wallet_01M7Z95QA8H23R5KF63KR6ZDG5` (check below), so 6 orgs have no wallet at all and every
org's **Costs** page renders the first org's balance — `routes/orgs.ts:190` reads the persisted
`walletId` and `costs/reconcile.ts:32` fetches its balance. Usage still billed correctly,
because metering is keyed on the *customer*, not the wallet.

**Fix:** `flexprice.listWallets` filters the response by `customer_id` client-side
(`clients/flexprice.ts:66-79`); the wallet is then created per customer and topped up in place.
`test/flexprice-wallet.test.ts` pins both layers — a foreign-only list must yield a POST
`/v1/wallets` and a top-up addressed to the newly created wallet, never to the listed one.
Do not infer that other list endpoints filter: `?customer_id=` on `/v1/subscriptions` and
`/v1/invoices`, and `?external_id=` on `/v1/customers`, **do** honour the filter.

```bash
# Which orgs share a wallet (expect one distinct walletId per org):
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$(kubectl -n flexprice \
  get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)" \
  psql -U flexprice -d fleet_control -c \
  "select o.name, result_json->>'customerId' as cust, result_json->>'walletId' as wallet
     from orgs o join onboarding_runs r on r.org_id=o.id and r.step='flexprice'
     order by o.created_at"
```

Repairing an org that already has a wallet of its own is a re-run of the step; **returning a
top-up that landed on a sibling org's balance is a manual adjustment** (`POST
/v1/wallets/{id}/top-up` with `transaction_reason: CREDIT_NOTE`, or terminate and recreate) and
is deliberately not automated here — it moves another tenant's money.

## T-08 Create Agent stuck NotReady — "golden build failed (GoldenActorCrashed)", wakeup probe :8081 refused

**Symptom chain (each layer verified live):**
1. Agent CR `Ready=False golden build failed (GoldenActorCrashed), retry N`.
2. kagent controller: `resume failed: atelet Run: while waiting for container
   wakeup probe: wakeup probe for "kagent" never returned 200 within 30s
   (~7,400–16,300 attempts, last error: Get "http://169.254.17.2:8081/readyz":
   connection refused)`.
3. Worker pod (gVisor console): `materialize agent config in /config: bootstrap
   initialization deadline: context deadline exceeded` — the agent process dies
   during its FIRST action (fetching bootstrap config from
   `kagent-controller.kagent.svc.cluster.local:8083` with a substrate-minted
   actor JWT, audience `kagent-bootstrap`) before it ever binds :8081.
4. atenet-egress access logs: the `GetBootstrapConfig` call takes **~3,000 ms per
   attempt** (a hard 3s connect deadline inside agentgateway), so 5 retries × 3s
   blow past the runtime's bootstrap deadline → crash → probe never answers.

**Attempts made (in order):**
| # | Hypothesis | Action | Result |
|---|---|---|---|
| 1 | Snapshot scheme (`s3://` vs `gs://`) broke resume | Patched demo Harness to `gs://ate-snapshots/` (like org-nirav) | No change — still GoldenActorCrashed. Scheme exonerated. |
| 2 | ModelConfig / stream flag broke boot | Patched `demo-model-mock` `stream:false`; recreated Agent | No change. |
| 3 | LiteLLM virtual key invalid for tenant | Inline `/key/info` + `/v1/chat/completions` check via python | Key works for chat — not the cause. |
| 4 | Bundle env/mounts differ from working tenant | Exported actor_templates protobuf from postgres `atepg`, string-diffed org-nirav vs demo/prod | Byte-comparable; no missing mount/env. |
| 5 | gVisor runtime assets corrupted | Compared runsc sha across actors (`f702ae92…`) | Identical — not it. |
| 6 | Node resource pressure (load 15.4, swap in use, dmesg OOM kills of Kafka/temporal) | Scaled org-prod deploy + org-nirav/org-prod workerpools to 0; dropped page cache | ~3 GiB freed, load fell to 5–8 — build still failed identically. Secondary factor only. |
| 7 | Poll storm starving CPU | Measured kagent-controller polling `GetActorTemplate` ~80×/sec for failed builds | Real waste; stopped by pausing pools. Did not fix T-08. |
| 8 | trusted-proxy auth rejects actor bootstrap JWT | Flipped cm `kagent-controller` `server.auth.mode`: `trusted-proxy` → `disabled` (controller CrashLoopBackOff: valid modes are `[insecure, trusted-proxy]`) → `insecure`; restarted controller; deleted+recreated demo & prod Agents | Still fails. Auth mode NOT the root cause. (Timeline correlation was coincidental.) |
| 9 | NetworkPolicy blocks egress→controller:8083 | Inspected `kagent-controller-ingress` (allows kagent+fleet-system ns on 8083); curl from normal pod to ClusterIP = 0 ms | Path open; plain HTTP reachability fine. |
| 10 | `substrateEgress` policy RPC (atenet-egress → ate-api-server `GetActorEgressPolicy`) adds ~3s/call | Removed the policy from the HTTP route in cm `atenet-egress-agentgateway-config` + rollout | First attempt corrupted the YAML (stripped nested keys → gateway rejected config, zero requests logged). Restored from `atenet-egress-agentgateway-substrate-config` backup, re-applied clean bypass, restarted. |
| 11 | Stale worker pods hold old egress registration after gateway restarts | Attempted delete of org-demo/org-prod worker pods | **Blocked by approval hook** — not yet executed. This is the immediate next step. |
| 12 | Clean `substrateEgress` bypass on HTTP route isolates the policy RPC | Re-patched cm with only the policy removed (anchor/alias intact), restarted egress | After the restart the gateway logged **zero** bootstrap requests — workers stop tunneling to a new egress pod until they restart. |
| 13 | Policy-bypass + fresh worker tunnel isolates the stall | Bypassed `substrateEgress` on the HTTP route, rolled org-demo pool to a fresh worker | Gateway itself rejected every call in **1–7 ms** with `error="missing substrate egress request policy" reason=Authorization` — so the ~3 s was inside the *policy processing*, and the bypass is not a viable end state (the policy injects the bootstrap `Authorization` header). Policy restored verbatim from backup cm. |
| 14 | Stale tunnels after egress restarts cause the stall | Restored policy + rolled org-demo pool (new pod `wvh9w`) + fresh build | Stall **reproduced** (2617–3164 ms/call) ⇒ stale tunnels exonerated. But api-server logs showed the policy RPCs are fast: `GetActorEgressPolicy` 25–39 ms, `GetActor` 30 ms, `MintActorJwt` 14 ms. Gateway errors were `upstream call failed: Connect: deadline has elapsed` / `upstream call timeout` ⇒ the stall was opening the **upstream TCP connection to kagent-controller:8083** from the gateway pod. |
| 15 | **ROOT CAUSE:** NetworkPolicy `kagent-controller-ingress` (ns kagent) allows :8083 only from `kagent` + `fleet-system` namespaces — but actor bootstrap traffic egresses from the **atenet-egress gateway pods in ns `ate-system`** | Patched the NP to also admit `namespaceSelector: ate-system + podSelector: app=atenet-egress`; rebuilt agents | Bootstrap calls dropped to **74–815 ms**; `demo-agent-worker` and `prod-agent-worker` both reached **Ready=True** (golden snapshot taken). Repeated confirmation under both `insecure` and `trusted-proxy` auth: `grpc.status=0`. The earlier "curl to ClusterIP = 0 ms" test was flawed — it ran from an allowed namespace. |

**Diagnosis trail (kept for posterity):** attempts 1–12 correctly localised the
stall to the gateway's request pipeline but mis-attributed it to the policy RPC.
Attempt 14's api-server `elapsed-time` fields disproved that (all RPCs <40 ms)
and attempt 15 found the real cause: the gateway's *upstream connect* to
`kagent-controller:8083` was being packet-dropped by the `kagent-controller-ingress`
NetworkPolicy, which predated the egress-tunnel data path and never listed the
`ate-system/atenet-egress` pods. The `substrateEgress` policy is load-bearing
(the bootstrap `Authorization` header is injected by it) so removing it is not
a fix — only widening the NP is.

**Reproduction / observation commands:**
```bash
# the 3s signature, live:
kubectl -n ate-system logs deploy/atenet-egress --since=5m \
  | grep GetBootstrapConfig \
  | sed -E 's/.*T([0-9:]+).*(duration=[0-9]+ms).*/\1 \2/'
# api-server RPC mix (watch GetActorEgressPolicy count vs churn):
kubectl -n ate-system logs deploy/ate-api-server --since=15m \
  | grep -oE '"method":"[^"]+"' | sort | uniq -c | sort -rn
# node pressure:
docker exec flexprice-local-control-plane sh -c 'free -m | sed -n 2p; uptime'
```

**STATUS: RESOLVED (2026-11-21).** Root cause = NetworkPolicy gap (attempt 15):
`kagent -n kagent get networkpolicy kagent-controller-ingress` must include
`from: namespaceSelector ate-system + podSelector app=atenet-egress` on :8083,
otherwise every actor→controller bootstrap upstream connect from the egress
gateway is packet-dropped and burns the ~3 s gateway connect deadline.
After the patch: bootstrap 74–815 ms, `org-demo/demo-agent-worker` and
`org-prod/prod-agent-worker` reached Ready=True (golden snapshot), confirmed
under both `insecure` and `trusted-proxy` controller auth (`grpc.status=0`).
NOTE: one `trusted-proxy` attempt failed with `mint actor certificate: no
children to pick from` — that was the T-12 starvation burst (ate-idp-server
restart-loop), not a regression of the T-08 fix; the retry minutes later
reached Ready=True under trusted-proxy. See T-12 Recurrence 2.
**Fix script:** `scripts/fixes/t08-egress-np-fix.sh` (idempotent) +
`scripts/fixes/t08-agent-diagnose.sh` (diagnosis). The temporary test mutations
(substrateEgress bypass in the egress cm, `insecure` auth mode) were reverted:
cm `atenet-egress-agentgateway-config` restored verbatim from
`atenet-egress-agentgateway-substrate-config`, controller `server.auth.mode`
back to `trusted-proxy` (`userIdClaim: email`).

## T-12 Node memory/CPU pressure on kind VM (secondary finding, 2026-11-21)

**Recurrence 2 (15:26 local / 09:56 UTC, during the T-08 close-out):** load
average hit **93.8** inside the kind VM (8 vCPU), swap 449 MiB in use, free mem
122 MiB, **154 zombie tasks**, top consumers clickhouse (93% CPU), beyla
(42.9% / 637 MB RSS), temporal, kubelet, node_exporter-style node procs.
Consequence observed: **ate-idp-server exit-0 "Completed" restarts every ~50 s
under probe pressure**, and a golden-build attempt landing in that window
failed with `mint actor certificate: no children to pick from` (idp child CA
not registered yet after restart) — a *starvation artifact, not a substrate
bug*. This produced the only post-fix build failure (retry 2 pending).
Removal of Beyla is now on the table (it adds uprobe churn to every container
start/stop — exactly what build retries generate). Rule stands: no timing
builds while load > 6 or idp has restarted in the last 5 min.

**Symptom:** load avg up to 15.4 on 8 vCPU, swap in use, dmesg memory-cgroup OOM
kills (flexprice Kafka java, temporal-server); liveness-probe restart storms
across ate-idp/litellm/postgres/langfuse whenever golden builds retry.
**Measurements:** pod working set ≈ 9.5 GiB of 11.9 GiB; Committed_AS 26 GB
(overcommit, harmless until touched); Docker reports no hard mem/cpu limit on the
kind container (can grow into host's 16 GB); buff/cache reclaimable.
**Actions taken:** dropped page cache (`echo 3 > /proc/sys/vm/drop_caches`,
available 2.7→3.4 GiB); deleted stuck one-shot job pod `rustfs-langfuse-bucket`
(bucket existed; loop never exited); scaled idle tenant workerpools to 0;
identified the controller's ~80/sec `GetActorTemplate` poll storm as the main CPU
waste during failing retries.
**Durable fixes to consider:** raise Docker Desktop memory allocation; give
workerpools explicit `spec.template.resources`; stop failed-build retries by
fixing T-08; add resource requests to langfuse/flexprice frontend (736 MB RSS for
a static frontend is heavy).

**Recurrence 3 (2026-12-02, 11 GiB VM):** load 187 inside the node and a
`global_oom` that drained `kubelet-kubepods-besteffort.slice` with
`memory.oom.group` set — one BestEffort container dragged its whole pod group
down with it (victim: `ateworker-gviso`). Raising the node was **not** available:
the kind node container is already unbounded (`NanoCpus: 0`, `Memory: 0`), so the
ceiling is the 12 GiB Docker Desktop VM on a 16 GiB host that is itself in deep
swap. `kubectl describe node`: allocatable **12,233,044 KiB / 8 CPU / 110 pods**,
memory **requests ~7.1 GiB but limits ~18.8 GiB** — the kernel enforces the
limits, so the node is oversubscribed on the number that matters. Node RSS was
only ~3.5 GiB against ~10.5 GiB used: the pressure is page cache and kernel from
several databases cold-starting in the same second, not resident application
memory. **So the lever is per-workload memory sizing and eviction ranking, not CPU
and not node size.**

Measured `memory.peak` from each pod's cgroup
(`/sys/fs/cgroup/memory.sl.../<pod-uid>/memory.peak`, read via
`docker exec flexprice-local-control-plane`) is authoritative where `kubectl top`
is only an instant — and **peaks are floors on faulted memory, not ceilings on
configured memory**: Postgres `mmap`s `shared_buffers` (128 MiB on both servers)
and only touched pages are charged, so a 98 MiB peak sits *under* a 128 MiB
buffer pool. Sizing from peaks alone would under-size a warm database:

| Workload | request | limit | peak | Outcome |
|---|---|---|---|---|
| `flexprice/flexprice-postgres` | 256Mi | 1Gi | 267Mi, then **329Mi** once warm | **request was below its own peak** → raised to 384Mi, and the *limit* then cut 1Gi → **768Mi**. A DB whose request is under its working set is the kubelet's first eviction candidate, and evicting the billing DB is what cascades into app CrashLoops. The limit has an honest ceiling: 42 backends (31 of them Temporal, 2 LiteLLM) against `shared_buffers` 128MiB + `work_mem` 4MiB + `maintenance_work_mem` 64MiB ≈ 530MiB worst case, and only 71MiB of the 329MiB peak is anon — 45% margin over the worst case, so 768Mi returns 256MiB without sizing on the page cache. |
| `flexprice/flexprice-kafka` | 768Mi | 1536Mi | 652Mi, then **866Mi** (763Mi current) | `confluentinc/cp-kafka:7.7.1` runs `-Xmx1G -Xms1G` from the image default — the chart renders no `KAFKA_HEAP_OPTS` at all, so the committed heap exceeded the memory *request*. Now `-Xmx512m -Xms512m`, limit 1Gi. Kafka's throughput lives in the page cache, not the heap. **The limit is not coming down further**: 680MiB of that 866MiB is *anon* — the part the kernel cannot reclaim when a container hits its limit — against a 512MiB committed heap whose live set reaches 324MiB in the GC log. A 768MiB limit here is not headroom management, it is an OOMKill of the metering bus. 1Gi is 344MiB above the current anon: the smallest honest number. |
| `flexprice/flexprice-clickhouse` | 1Gi | 2Gi | ~286Mi | request was ~4x the steady footprint → 512Mi / 1536Mi. `maxMemoryUsageGB: 1` stays: a per-query bound above the container limit would be meaningless. |
| `flexprice/{api,consumer,worker}` | 512/384/256Mi | 1Gi/768/512Mi | **34 / 46 / 37Mi** (23/43/29Mi anon) | The real relief was never in the databases: three Node services were reserving 1.1Gi of request and 2.25Gi of limit for 117MiB of combined peak. Now 256/128/128Mi requests and 512/256/256Mi limits — each new limit is still ~10x its observed peak. **Raise a number here only from a peak, never to silence a warning.** |
| `ate-system/postgres` | **1Gi** (1056Mi pod, incl. sidecar) | 2Gi | **98Mi** | **largest single reservation on the node for a database peaking at 98 MiB.** Deliberately *not* patched: no manifest in this repo — `ate-setup` creates it (it is also the `ate-setup/Apply` entry in `managedFields`), so any `kubectl patch` is reverted on that tool's next run, exactly like the otel scale-down below. Change it upstream in the substrate bootstrap or not at all. |
| `flexprice/flexprice-postgresql` | 16Mi | 64Mi | 4.9Mi | **Not a second database, and not stray**: `fleet.local/role: psql-alias`, container `psql` running `sleep infinity`, `PGHOST` pointed at the real service. It exists so `kubectl exec -it flexprice-postgresql-0 -n flexprice -- psql -U flexprice -d flexprice` works (see `flexprice/infrastructure/helm/docs/local-setup-troubleshooting.md:522`), and the DNS name it aliases is what `Service/flexprice-postgresql` (ExternalName → `flexprice-postgres`) resolves for `litellm-local.yaml:10` and the chart's default Temporal `host`. Deleting the pod saves 16Mi and breaks a documented command; **keep it, don't confuse it with `flexprice-postgres`.** |

**BestEffort eviction ranking, measured (2026-12-02).** Twelve containers declared no
requests and no limits, so they were QoS BestEffort — the class the `global_oom` above
drained, with `memory.oom.group` set so one of them sank its whole pod group. The plan was
"a minimal 32-64Mi request each". Measured, that number was right for most of them and
**dangerously wrong for two**:

| Workload | current | cgroup peak | Action |
|---|---|---|---|
| `flexprice/flexprice-ui` | 7Mi | 17Mi | **done** — `requests.memory: 64Mi` in `deploy/uis/uis.yaml` |
| `flexprice/temporal-ui` | 36Mi | 44Mi | **done** — 128Mi, same file |
| `litellm/llm-mock` | 35Mi | 40Mi | **done** — 128Mi in `deploy/litellm/llm-mock.yaml` |
| `litellm/litellm` | **967Mi** | **1.27Gi** | **not 64Mi.** Every model call in the fleet routes through it, and it had *no* reservation at all — the most load-bearing pod on the node was the kernel's first choice. `resources.requests.memory: 1Gi` in `deploy/litellm/values-base.yaml`, **applied**: `bash fleet-local/scripts/setup/s03-litellm.sh` (release rev 14) rolled the proxy to `Burstable`, and the script re-applies `values-patch.yaml` afterwards, so the Langfuse half of the callback chain survived the full-values upgrade. Do not hand-run `helm upgrade -f values-base.yaml` to get the request: that file is the whole fresh-install set, and without the patch re-run the LiteLLM UI quietly reports "Hosted Langfuse tracing is disabled" while Flexprice billing keeps working. |
| `org-*/worker` | 32-147Mi | **964Mi** (`org-test`) | WorkerPool CRs with no `spec.template.resources`. **Not repo-owned**: the app only *names* pools (`packages/shared-core/src/agent/registry/agent-crset.js` `workerPoolRef`); `kagent-default` is helm-owned and the `org-*` pools come from the substrate install. The 964MiB was `org-test`, which is **gone** — offboarded through `POST /api/orgs/<id>/offboard`, not deleted by hand, so the release, the LiteLLM virtual key, the WorkerPool, the substrate namespace policy, the Flexprice subscription and the membership rows all went with it (`org-apple`/`org-final` untouched, still `active`). Remaining pools inherit whatever `deploy/gcp/substrate-recreate.sh:304-310` asks for on GKE (500m/1Gi); on kind they are still unshaped, and `kubectl -n <ns> patch workerpool <name> --type=merge -p '{"spec":{"template":{"resources":{"requests":{"memory":"256Mi"}}}}}'` is the per-pool fix — deliberately left alone here. |
| `ate-system/ate-idp-server` (x2) | 14-24Mi | 30Mi | substrate bootstrap creates it (like `ate-system/postgres` above): a patch is reverted on that tool's next run. 30Mi peak, so 128Mi is the number to ask upstream for. |
| `local-path-storage/local-path-provisioner` | 60Mi | 62Mi | installed by `kind` itself, not by this repo. |
| `kube-system/kube-proxy` | — | — | left alone deliberately: a kind/kubeadm DaemonSet, and patching it is a way to break the node's own networking for no eviction benefit. |
| `ate-system/rustfs-langfuse-bucket` | — | — | not in the set any more: a **completed** Job (`Succeeded`), so it holds no memory to be evicted for. It was on the earlier list because that list came from a name search, not from a QoS query. |

Two rules came out of this. **Requests only, no limits** — a limit turns pressure into an
OOMKill of a specific pod, while eviction ranking already follows usage minus request, and the
failure mode being fixed here is being *chosen first*, not being uncapped. And **a request below
a container's own usage is worse than none**: it is precisely the inversion that made the billing
database evictable above, so every number here is >= 2x the measured peak except LiteLLM, where
the honest choice was the resident set (967Mi) rather than reserving 1.5GiB for a spike.

That last rule found two more inversions after the databases were done, because re-measuring is
not the same as trusting the first pass:

| Workload | request | limit | peak | Outcome |
|---|---|---|---|---|
| `flexprice/flexprice-temporal` | 256Mi | 512Mi | **309Mi** | **request below its own peak** → 384Mi in `deploy/flexprice/helm/extras/02-temporal.yaml`, applied with `kubectl apply -f` + `rollout status` (one Deployment — the same discipline as the four StatefulSets). Steady use is ~120-180Mi, so the limit stays 512Mi. |
| `ate-system/rustfs` | 256Mi | 1Gi | **711Mi** | Also inverted (400Mi resident), and **left alone for the same reason as `ate-system/postgres`**: `managedFields` shows `ate-setup/Apply` plus `helm/Apply`, so it is the substrate bootstrap's object and a patch is reverted on its next run. Ask upstream for 1Gi/1536Mi. |

`ate-system/rustfs` is the object store behind Langfuse blobs, so it is worth a measurement before
either number moves: 711Mi peak against a 1Gi limit is inside its limit, and the fix is the
*request*, not the cap.

After the three applied rows: node memory requests 7268Mi -> 7588Mi (63% of allocatable), all
three pods `Burstable` and `ready=true`, and the remaining BestEffort set is exactly the
workloads this repo does not own. Final totals, with the database and application cuts above,
LiteLLM and `flexprice-temporal` reserved, and `org-test` offboarded: **requests 8100Mi (67%),
limits 17684Mi (148%)** — against 7588Mi (63%) / 19220Mi (160%) before. Requests went *up* by
design: the earlier reservation was the fiction, since it excluded the two pods using the most
memory. Load average 1.0 with 5.9GiB `MemAvailable`. The limits figure is still over 100% because
this node has always been overcommitted; what changed is that the oversubscription is now measured
against peaks instead of guesses.

**Cause of the simultaneous cold start** (fixed in the chart, see
`deploy/flexprice/helm/values-kind.yaml:174-182`): the infra probes were
hardcoded literals in the chart while `scripts/flexprice-helm.js`
(`relaxInfraProbes()`) widened them on the *live* objects out-of-band. Every
`helm upgrade --force-conflicts` therefore rewrote four StatefulSet pod templates
in the same second and restarted postgres, kafka, clickhouse and redis together.
Probe windows are now values keys, so an upgrade renders what is already deployed.

**Keeping the trio off is a flag now, not a `kubectl scale`.** `OTEL_REPLICAS=0
bash fleet-local/scripts/setup-env.sh --from 5` (or the same on
`scripts/setup/s05-observability.sh`) installs the three Deployments at zero
replicas instead of removing them. The flag exists because the stack was turned
off by hand twice and came back on by itself: `deploy/observability/otel-system.json`
is the only source of those three objects and step 5 re-applies it on every run, so an
imperative scale is undone by design. Verified by server-side dry run against the live
cluster — plain apply of the file returns `jaeger=1 opentelemetry-collector=1
prometheus=1`, the override returns `0 0 0`, and the override refuses to apply unless it
finds exactly three Deployments (a renamed or relocated workload must fail loudly rather
than apply a document that leaves the stack up). **Consequence while off:**
`docs/SUBSTRATE_METRICS.md` has actor-session billing reading this Prometheus, so local
cost graphs and the reconciliation oracle have no source. `scripts/kind-metrics-install.sh`
now says so as a `note` instead of `FAIL`-ing the two contracts, which are read from the
ConfigMaps and stay verifiable at zero replicas.

Two real findings came out of that guard run:

- **Its default context was wrong for this cluster.** It defaulted to `kind-kind`
  (the name the `deploy/kagent` scripts use) while fleet-local builds
  `flexprice-local` (`scripts/setup/_common.sh:8` → `kind-flexprice-local`), so the
  guard reported `namespace otel-system not reachable` — a context mismatch dressed up as
  a broken telemetry contract, on the very path step 5 uses to check it. It now honours
  `KUBE_CONTEXT`, then whichever of the two names exists here, and prints the chosen
  context in its header either way.
- **The live `otel-system/opentelemetry-collector-config` was *ahead* of the repo**, and the
  drift `FAIL` was correct: three objects carried a Langfuse OTLP trace exporter that no
  manifest in this repo created — the `otlphttp/langfuse` exporter plus its entry in
  `service.pipelines.traces.exporters` in the ConfigMap, `envFrom: secretRef
  langfuse-otlp-keys (optional: true)` on the collector Deployment, and the Secret itself
  (`LANGFUSE_OTLP_BASIC`, double-base64: a Langfuse key pair — **never commit it, never
  print it**). Same class of defect as T-20: a hand-patch that the next scripted apply
  silently removes. So `--apply`, and a plain step-5 re-run, would delete the exporter and
  tracing to Langfuse would stop with no error anywhere. **All three are now repo-backed**:
  `--snapshot` brought `deploy/flexprice/kind/otel-collector-configmap.yaml` to the live
  config, the `envFrom` is in `fleet-local/deploy/observability/otel-system.json`, and
  `fleet-local/scripts/setup/s05-observability.sh` mints the Secret from
  `langfuse/langfuse-stores` (the way `scripts/30-litellm.sh` does) and rolls the collector
  when it changes. Snapshotting the ConfigMap alone would have persisted a config referencing
  an env var nothing supplies, which is why `scripts/kind-metrics-install.sh` now refuses
  exactly that: it resolves every `${env:NAME}` in the captured config against the live
  Deployment's `env`/`envFrom` and requires the repo's Deployment JSON to carry the same
  wiring, and its drift message names the *direction* — `--snapshot` when the cluster is
  ahead, `--apply` when the file is, and "read the delta and merge by hand" when both moved.
  Contract 3 of `deploy/flexprice/kind/README.md` documents the trio.

## T-09 (rejected approach) Google GCS as the snapshot store

User asked about "google gsc for storage" → clarified **no AWS/GCP account exists**.
GCS would require workload identity federation wired into Substrate's snapshot
plugin — out of scope for a fully local prototype. RustFS (S3-compatible, in-cluster)
stays the object store. No cloud credentials are needed anywhere in this stack.

## T-10 Shell SigV4 against RustFS fails with SignatureDoesNotMatch

**Symptom:** openssl-based HMAC SigV4 PUT/GET to RustFS → 403 SignatureDoesNotMatch,
while aws-cli with the same creds works.
**Cause:** busybox `printf` does not interpret `\n` inside variables; canonical
request strings silently contained literal backslash-n.
**Lesson:** do signing in Python (stdlib hmac/hashlib), not shell.
**Also:** rustfs/rustfs:1.0.3 image has no sh-visible tooling for this (musl, no
openssl CLI); sidecar pattern = alpine + `apk add python3` mounted next to rustfs.
Note the pod IP changes on every rollout — use `127.0.0.1:9000` from a co-located
sidecar.

## T-11 kubectl cp / exec stdin hangs on this cluster

`kubectl cp` to the alpine sidecar timed out twice; `exec ... < file` wrote 0 bytes.
**Workaround that works:** base64 the file into the command string
(`echo <b64> | base64 -d > /tmp/x`), or patch it into a Deployment arg via python.

---

## T-13 kubectl exec fails on distroless images (ateapi / atelet / credential-provider / agentgateway)

**Symptom:** `exec: "sh"/"ls": executable file not found` — the substrate control
plane and agentgateway ship distroless, so no shell exists for debugging.
**Workarounds that work:** read state via `kubectl logs`; query postgres `atepg`
(schema `substrate`, entities are protobuf `proto bytea` — export with
`encode(proto,'base64')` + Python string extraction); inspect node-level state via
`docker exec flexprice-local-control-plane` under `/var/lib/ate/{actors,workers,snapshots}`;
mount an alpine sidecar (runAsUser:0 + apk) when in-pod tooling is unavoidable.

## T-14 Grafana Beyla install via helm (eBPF tracing, for the T-08 3s-stall question)

**Goal:** instrument actor→controller / egress RPC latency with eBPF to prove
where the ~3 s bootstrap stall sits (user-requested install).
**Install:** `helm repo add grafana https://grafana.github.io/helm-charts`;
`helm install beyla grafana/beyla --version 1.16.19 -n monitoring --create-namespace -f /tmp/beyla-values.yaml`
(app v3.42.0). Pod runs privileged DaemonSet on the kind node; image pull ~28 s.

**Issues hit during install (all in order):**
1. **Wrong values key:** chart renders its ConfigMap from `config.data`, NOT
   `config`; setting `config.otel_traces_export` produced a default config with
   no OTLP exports, and `--reuse-values` then froze the wrong render. Fix:
   values file under `config.data:` (discovery, attributes, otel_traces_export
   → collector :4317, otel_metrics_export → collector :4318) and upgrade without
   `--reuse-values`.
2. **No cluster name:** `can't fetch Kubernetes Cluster Name` warning → set env
   `OTEL_EBPF_KUBE_CLUSTER_NAME=flexprice-local` (also
   `attributes.kubernetes.cluster_name` in config).
3. **Distroless:** like the substrate images, beyla has no shell — verify via
   logs and HTTP scrape from a probe pod, not `kubectl exec`.
4. **Procfs:** host processes need `/proc` visible; chart default doesn't mount
   it. Patched DaemonSet: hostPath `/proc` → `/host/proc` +
   `BEYLA_PROCFS_MOUNT_PATH=/host/proc`, plus `/sys/kernel/debug` mount. Debug
   logs then showed the full pipeline working: 450+ processes watched, k8s pod
   enrichment, Go binaries detected (`detected type … type=go`, moduledata found,
   instrumentation points resolved, uprobes attached as uprobe_multi links).
5. **RESOLVED: /metrics was empty because Beyla was OOM-killed.** dmesg shows
   `Memory cgroup out of memory: Killed process (beyla)` — the 512Mi limit was
   too small while watching 450+ processes (uprobe attach churn), which also
   explains the repeated `beyla-xxxxx` pod replacements in `kubectl events`.
   Fix: limits 1Gi / requests 512Mi. Re-verify /metrics under traffic.

### Event-log findings (2026-11-21 09:35 UTC review)

- A **cluster-wide starvation burst ~09:15** hit every readiness/liveness probe
  simultaneously (clickhouse `/ping` timeout, `pg_isready` timeout, even
  `ls /` timed out after 1s, fleet-bff/oauth2-proxy/litellm/atelet all failing
  probes at once). Uniform `context deadline exceeded` across unrelated static
  services = node CPU/IO saturation window, not per-service bugs — coincided
  with the repeated atenet-egress/ate-api-server restarts + scrape pods +
  beyla eBPF attach. Golden-build attempts landing inside such a window will
  fail the 3 s bootstrap deadline for that reason alone.
- **ate-idp-server** has flapped readiness/liveness repeatedly (6 restarts,
  worst during that window). It mints actor identity JWTs — keep it warm before
  judging build results.
- Worker-pod events show the expected cold-start pattern: `:8080/readyz`
  refused → 503 → Ready within ~30–60 s of pod creation. Not a fault.
- Current dormant state to correct before the next test: org-demo pool = 0
  (its agent cannot even attempt a build), org-prod pool = 1 with worker up.

**Useful commands:**
```bash
helm -n monitoring get values beyla
kubectl -n monitoring get cm beyla -o jsonpath='{.data.beyla-config\.yml}'
kubectl -n monitoring logs ds/beyla --since=2m | grep -iE 'attach|detected type|Configuring exporter'
# scrape (beyla pod IP on kind docker net; from in-cluster probe pod):
kubectl run beyla-scrape --rm -i --restart=Never --image=alpine:3.20 --command -- \
  sh -c 'apk add --no-cache curl >/dev/null 2>&1; curl -s http://<podIP>:9090/metrics | head'
```

## T-15 Fresh rebuild via `scripts/setup-env.sh` — defects found & baked into the step scripts (2026-11-21)

Run of the new setup suite on a destroyed-and-recreated cluster. Each defect's
fix is IN the step script (no manual remedy needed going forward); this is the
trail of why each line exists.

1. **s06 substrate: image pull 404 `podcertcontroller:1.0.1`.** The installer
   (`flexprice/docs/install-substrate-local.sh`) interpolates git refs as
   `v$VERSION` (so callers must pass the BARE `VERSION=1.0.1`) but passed that
   same bare value to `--image-tag`, while ghcr tags carry the `v`. Fixed the
   installer: `--image-tag "${IMAGE_TAG:-v${VERSION#v}}"` — one VERSION spelling,
   overridable. Also pre-installs `substrate-crds --version 1.0.1` in s06
   because the installer's chart refs are unpinned (latest-skew risk).
2. **s03 litellm: prisma `P1003 Database 'litellm' does not exist` CrashLoop.**
   On the original cluster the `litellm` database had been created ad-hoc; the
   fresh flexprice chart does not create it. s03 now `CREATE DATABASE litellm`
   on `sts/flexprice-postgres` (idempotent check via `pg_database`) and deletes
   the stale `litellm-migrations` job when it creates the DB.
3. **llm-mock stuck `ContainerCreating` — `FailedMount … configmap
   "llm-mock-srv" not found`.** `deploy/litellm/llm-mock.yaml` mounts the mock
   server code from a ConfigMap that was likewise created ad-hoc originally.
   s03 now builds `llm-mock-srv` from `deploy/litellm/llm-mock-server.py`
   (`--dry-run=client -o yaml | apply`).
4. **`helm upgrade --wait` keeps failing `Progress deadline exceeded` after the
   root cause is fixed.** The Deployment's `Progressing=False` condition sticks
   from the crash-loop generation; re-running the upgrade with an unchanged
   template never resets the clock. Remedy: `kubectl -n litellm delete deploy
   litellm` (helm owns it, re-run recreates) then re-run the step.
5. **s03 silently lost `OPENROUTER_API_KEY`.** The step reads it from the env
   but nobody exported it; s03 now sources `fleet-local/.env` (gitignored) when
   present, matching where prereqs recovery stashed the key.
6. **Cold-pull timeouts:** first-time big images (prometheus/otel/jaeger, and
   every substrate image incl. the 400 MB agentgateway) blow past the fixed
   60 s ready-wait inside `ate-setup deploy` and the 180 s script waits.
   Symptom: identical `Error: waiting for deployment/ate-api-server … 0/2
   replicas available (took 60.001s)` on each rerun while pods are actually
   still `Pulling`. Remedy: let the pulls finish once (pods converge on their
   own), then rerun — the step scripts are idempotent. Rollout waits in s05
   raised to 600 s / helm `--timeout 10–15m`. s06 automates that remedy in both trees:
   the installer runs through an `install_substrate` function, and a failed attempt
   trims `sts/postgres` (see item 33), waits up to 10 m for `deploy/ate-api-server`,
   then retries once — so the step no longer aborts before the substrate chart install.
7. **substrate parent chart install refused (import collisions):** `unable to
   continue with install: NetworkPolicy "default-deny-ingress" … exists and
   cannot be imported into the current release` — the ate-setup bootstrap
   kubectl-applies most chart objects WITHOUT Helm ownership metadata
   (NetworkPolicies, ResourceQuota, Roles/RoleBindings, Services, … — 25+
   objects, so per-kind fixes are whack-a-mole and an adopt-and-retry loop
   just crawls). Final fix in `flexprice/docs/install-substrate-local.sh`
   step 5: `helm upgrade --install … --take-ownership` (helm >= 3.17/4.x —
   this repo has v4.3.0). That surfaced the next collision: the completed
   bootstrap Job `rustfs-bucket-init` — `Job.spec.template is immutable`,
   adoption can't fix Jobs, so step 5 now deletes completed Jobs in
   ate-system first (the chart recreates them; bucket-init is idempotent).
   Placement matters: the failing helm is the INSTALLER's own step-5 install
   — an adoption loop placed in s06 (first attempt) never executes because
   `set -e` aborts inside the installer. s06's overlay upgrade carries
   `--take-ownership` too for the same reason on odd re-runs.
   Both `helm upgrade --install` of the **parent** chart need `--version "$VERSION"`
   as well: an unpinned OCI ref resolves the newest chart (substrate:1.1.0 landed on a
   cluster whose CRDs and images are 1.0.1), and 1.0.1 is also what
   `deploy/substrate/values-kind.yaml` is written against. Same rule already noted for
   `substrate-crds`. Tag conventions differ per artifact and are not interchangeable:
   images are `v1.0.1` (`:1.0.1` is a 404), charts are `1.0.1` (`appVersion: v1.0.1`),
   git tags are `refs/tags/v1.0.1` — so the installer takes the BARE number and adds the
   prefix only where a consumer needs it.

8. **kagent controller stuck `ContainerCreating` — FailedMount `secret
   "kagent-postgres-readwrite" not found` (+ `-owner`):** the kagent chart
   mounts two DSN Secrets by name but ships no bootstrap for them, and the
   bundled substrate postgres accepts **podcert client certificates only**
   (setup.sql creates the `*_user` logins password-less). On the original
   cluster these were created ad-hoc. s07 now does it the documented way
   (docs/SUBSTRATE_KAGENT_LOCAL.md §1b): run substrate's **parameterized**
   `pkg/postgressetup/setup.sql` a second time against `atepg` with
   `kagent_schema=kagent / kagent_owner / kagent_owner_user / kagent_readwrite
   / kagent_readwrite_user` (the ALTER DEFAULT PRIVILEGES half is what stops
   the 42501-on-own-tables failure), then create
   `kagent-postgres-{readwrite,owner}` with the same podcert DSN shape the
   substrate installer uses. Requires `database.postgres.clientCertificate:
   true` in values-base (flipped — projects
   `/run/postgres.podcert.ate.dev/kagent_*.pem` into the controller, which the
   DSNs reference).
   **Meta-defect found later:** the first version of that block ran
   `kubectl exec` without `-i`, so the `< setup.sql` stdin never reached psql —
   psql hit instant EOF and exited 0, and the step "succeeded" without
   creating anything. The failure only surfaced two layers down (item 12's
   hba fix finally let the FATAL be about the missing role). s07 now uses
   `exec -i` and guards on `pg_roles` instead of the secrets, so an empty
   bootstrap can never pass the check again.

9. **kagent controller `database.readWrite: parse database connection source:
   invalid PostgreSQL connection string`.** pgx (v5) opens `sslrootcert`,
   `sslcert` and `sslkey` **at parse time**, so a wrong file path surfaces as a
   *parse* error, never a connection error. The first s07 DSN copied the
   substrate installer's shape verbatim (`sslrootcert=/run/servicedns.podcert.
   ate.dev/trust-bundle.pem`) — that mount exists on the GKE layout (see
   `~/git/local-symphony/modules/kagent-platform/locals.tf:63-66`), but the
   kagent chart projects exactly ONE volume (`kagent_*.pem` +
   `trust-bundle.pem`) at `/run/postgres.podcert.ate.dev`. s07's DSN now uses
   that path. Verified with a throwaway `pgxpool.ParseConfig` binary before
   applying.

10. **Signer denial is permanent per request:** after patching the
    `--postgres-client` allowlist (s07), already-created
    PodCertificateRequests stay `Denied` and the deployment keeps its
    `ProgressDeadlineExceeded` condition — pods must be restarted to re-issue.
    s07 does both re-asserts (allowlist + rollout restart) on every run
    because step 6's `ate-setup` bootstrap re-applies the signer deployment
    outside Helm.

11. **`dial error: timeout: context deadline exceeded` to
    `postgres.ate-system.svc:5432` (NOT a slow migration):** ate-system is
    default-deny and the substrate-owned NetworkPolicy `postgres` admits
    :5432 only from `app=ate-api-server`. Fixed with a SEPARATE additive
    policy `deploy/networkpolicy/postgres-kagent.yaml` (NetworkPolicies union;
    patching the chart's policy would be silently reverted by a substrate
    rerun). s07 applies it before the helm install.

12. **`FATAL: no pg_hba.conf entry for host …, user "kagent_owner_user"
    (SQLSTATE 28000)`** — TLS completed, auth was refused: `ate-setup` bakes
    pg_hba from a static manifest listing only `substrate_*_user`. s07 appends
    `hostssl atepg kagent_owner_user,kagent_readwrite_user all cert` to the
    `postgres-config` ConfigMap and re-asserts it every run (same revert-on-
    step-6 class as item 10). No postgres restart needed — the pod's
    tls-reloader sidecar hashes `pg_hba.conf` every 60 s and SIGHUPs on
    change, so s07 sleeps 75 s after patching.

13. **`run database migrations: core migrations: context canceled` on first
    start.** The chart's default startup probe gives the controller ~60 s
    (15 s delay + 3×15 s); the initial migration against an empty schema
    exceeds it and kubelet SIGTERMs mid-flight — which also masked items 11-12
    (each kill restarted the dial from scratch). `values-base.yaml` now sets
    `controller.startupProbe` with `failureThreshold: 40` (≈10 min). A healthy
    boot still becomes Ready in the first probes.

14. **`substrate: dial ate-api "dns:///api.ate-system.svc:443": context
    deadline exceeded` after migrations succeeded:** the `ate-api-server`
    NetworkPolicy admits :443 only from namespaces labeled
    `ate.dev/api-access: "true"` (gate §1a — applied to org namespaces by the
    BFF; the `kagent` namespace itself needs it too, for the controller's
    substrate client). s07 now `kubectl label ns kagent ate.dev/api-access=true
    --overwrite` before the helm install.

15. **`RemoteMCPServer kagent-api` endless `Unauthorized` reconciler errors,
    `Accepted=False` forever:** the chart registers the controller's OWN
    `/mcp` endpoint for tool discovery, but under `trusted-proxy` auth the
    controller has no caller token to present to itself. Upstream's intended
    opt-out (`go/core/pkg/consts/labels.go`) is the label
    `kagent.dev/discovery=disabled` — the server goes `Accepted=True
    (DiscoveryDisabled)` and agents resolve its tools at runtime with their
    own credentials. s07 applies the label after every helm run (the chart
    re-renders the CR without it).

16. **ClickHouse Code 516 `AUTHENTICATION_FAILED` from 00-prereqs/20-langfuse
    (`--user default`):** the flexprice CH config only accepts the IMPLICIT
    default user over localhost (no `--user` flag — it has access_management);
    an explicit `--user default` consults users.d where a password IS set, and
    `flexprice-secrets/clickhouse-password` belongs to the `flexprice` user,
    not `default`. Both scripts now call bare `clickhouse-client`. The four
    admin calls in 20-langfuse also lost their `|| true` — they were what let
    this fail silently on every run until Langfuse itself complained.
17. **`rustfs-langfuse-bucket` Job hangs with zero logs:** the substrate-
    owned `rustfs` NetworkPolicy admits job pods only by
    `job-name=rustfs-bucket-init`, so 00-prereqs' own bucket Job was
    packet-dropped inside its silent aws-cli retry loop. 00-prereqs now labels
    the pod template `fleet.local/rustfs-bucket-init=true` and applies the
    additive `rustfs-langfuse.yaml` policy (extended with that label rule)
    BEFORE creating the Job. Same script also derives
    `ate-system/kagent-rustfs-credentials` if absent — on a fresh cluster s05
    runs before step 6 created rustfs, so the s05 derivation alone left step
    8's Job without the Secret (ordering cycle; fail-fast message added).
18. **LiteLLM proxy crash-looped after the langfuse patch: `FLEXPRICE_API_URL
    and FLEXPRICE_API_KEY are required`:** helm merges maps but REPLACES
    lists — `values-patch.yaml` set `environmentSecrets:
    [litellm-langfuse-keys]`, wiping values-base's `[litellm-fleet-secrets]`.
    The patch now repeats BOTH secrets; keep it in sync with values-base when
    adding env sources.
19. **`helm status | head -N` aborts scripts with rc=141 (SIGPIPE):** helm's
    NOTES block is bigger than head's window, head exits, helm dies on EPIPE,
    `set -o pipefail` propagates 141 and the caller (s05b) never reaches the
    next script. Fixed in 20-langfuse/30-litellm/40-kagent-fix by switching to
    `sed -n '1,Np'` (reads the stream to EOF). Symptom is deceptively
    "everything printed looks fine, step failed".

20. **Both oauth2-proxy deployments crash-looped: `cookie_secret must be 16,
    24, or 32 bytes … but is 44`:** 00-prereqs stored
    `openssl rand 32 | base64` — oauth2-proxy uses the value VERBATIM (44
    chars), it does not base64-decode env/flag secrets. Generation switched to
    `openssl rand -hex 16` (32 chars) and the exists-branch now measures the
    stored length and re-keys anything that is not 16/24/32 (self-heal on
    rerun; costs one logout).
21. **fleet-bff crash-looped `missing required env FLEXPRICE_API_KEY` and
    seed-flexprice died on `jq: Invalid numeric literal` (nginx 404 HTML):**
    two fresh-vs-old cluster shape mismatches — (a) the litellm chart carries
    FLEXPRICE_* via `environmentSecrets` (secret `litellm-fleet-secrets`), NOT
    as Deployment env literals, so 50-bff-spa and seed-flexprice fetched empty
    strings from `deploy … .env[?]` — both now read the Secret first with the
    env-literal path as fallback, plus fail-fast and a self-heal patch for an
    already-empty fleet-bff-env; (b) `api.flexprice.local` had NO Ingress at
    all (old cluster ad-hoc, never scripted): new
    `deploy/ingress/flexprice-api.yaml`, applied by s02. The flexprice.local
    UI host is deliberately NOT recreated — the pinned chart ships no
    frontend (only temporal-frontend refs); the fleet SPA is the UI.
22. **verify-e2e false FAIL `app ingress missing sanitize snippet`:** the
    check greps lowercase `x-auth-request-email` but app.yaml writes
    `X-Auth-Request-Email` — grep -qi fixed it (the strip was always live).
23. **Wizard step 2c 404 `Plan with ID plan_01M7T6... was not found`:**
    `deploy/bff/configmap.yaml` carried the OLD cluster's Flexprice plan ID as
    a literal — every fresh Flexprice database mints a new one, and the BFF
    reads `FLEXPRICE_PLAN_ID` only at boot. Now `seed-flexprice.sh` publishes
    the seeded plan ID into `fleet-bff-config` and restarts fleet-bff when it
    differs (configmap literal marked PLACEHOLDER). Recovery on an existing
    env: `bash scripts/seed-flexprice.sh` — it prints the republish line.
24. **Wizard step 2c 400 `No prices match the subscription criteria`:** the
    BFF creates wallet/top-up/subscription in **INR** (`flexprice.ts`), but a
    fresh seed only attaches USD prices to the plan — Flexprice matches
    subscription currency+billing_period against published plan prices. The old
    cluster had a manual `scripts/fixes/t06-flexprice-inr.sh` patch that added an
    INR line on the `LLM Passthrough Cost (untagged)` meter; that meter and price are
    retired (credits are the ledger unit, so ₹83 per USD re-derived ₹83 per *credit*).
    The INR/MONTHLY rows the subscription needs are now all three rows of
    `Software Factory Usage - Payg` in `deploy/flexprice/prices-plan.json`, each routing to
    its meter by the row's own `meter_name` field — the index lockstep with meters.json is
    gone — and `t06` only exists to repair a cluster that predates it. The 404 sibling of
    this failure at BILL time is T-24. Recovery:
    re-run `scripts/seed-flexprice.sh`.
25. **Chat fails; LiteLLM 500 `OpenAIException - Connection error` /
    `socket.gaierror` for model `mock-gpt`:** `deploy/litellm/llm-mock.yaml`
    shipped only the Deployment — the old cluster's bare pod had a Service
    created ad hoc, so `api_base http://llm-mock:8000/v1` did not resolve on
    a fresh build. The manifest now includes the `llm-mock` Service (s03
    applies the whole file). Recovery: `kubectl -n litellm apply -f
    deploy/litellm/llm-mock.yaml`. Note the actor itself was healthy — the
    run checkpointed normally; the error surfaced as empty/failed chat output.
26. **LiteLLM → OpenRouter 500 `Forbidden control character detected in
    headers. Potential header injection attack`:** the Secret's
    `OPENROUTER_API_KEY` had been patched in via an `echo` pipe, so the stored
    value ended with `\n\n`. LiteLLM builds `Authorization: Bearer <key>\n`
    and aiohttp (the openrouter transport) rejects any header control
    character — the key itself was valid (direct curl worked). `s03-litellm.sh`
    now sanitizes `OPENROUTER_API_KEY` after loading `.env` (`tr -d ' \t\r\n'`)
    and its exists-branch re-keys a stored value containing whitespace/control
    chars + restarts litellm. Recovery: `bash scripts/setup/s03-litellm.sh`.
    When piping keys into `base64`/`--from-literal`, always `printf %s`.

27. **P6 live-tenant upgrade (`scripts/fixes/t26-tenant-model-catalog.sh`) — three API/shell traps.**
    (a) LiteLLM 1.109.1 `GET /key/list` returns **hashed-token strings**, not key objects, even with
    `?info=true`; `GET /key/info` (no id) errors. There is no alias→key_id enumeration path on this
    build. Fix: address the tenant key by its **plaintext value** (read inline from the org Secret
    field `key`, piped via stdin — the Secret's *name* is mode-dependent, so take it from
    `scripts/fixes/_naming.sh`: `litellm-<slug>-<projSlug>` / `secrets-litellm-<uuid8>` /
    `secrets-litellm`) and `POST /key/update {key:<token>}`.
    (b) `kubectl --context X -n ns deploy/foo exec …` → "flags cannot be placed before plugin name".
    `exec` must come **before** the target: `kubectl -n ns exec deploy/foo -- cmd`.
    (c) A `kubectl exec -i` **without an stdin redirect inside a `while read` loop swallows the loop's
    remaining lines** (only the first org was processed, exit 0, no error). Any interactive/exec call in
    a read-loop needs `</dev/null` unless its stdin is deliberate. Recovery: re-run the script (idempotent).

28. **P7 claude harness — three kagent contract rules that look like they'd help but bite.**
    (a) The `claude` harness **reserves every `ANTHROPIC_*` env var** (base URL, token, model, and the
    Claude-Code-owned telemetry/credential vars): putting `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY`/
    `ANTHROPIC_MODEL` in `Harness.spec.env` marks EVERY Agent on that Harness `Compatible=False`
    ("conflicts with Claude-owned runtime configuration"). The adapter writes those vars itself — the
    model/base URL come from an **Anthropic-provider ModelConfig** (`anthropic.baseUrl`, no `/v1`
    suffix — the SDK appends `/v1/messages`), and the key NEVER touches the CR: the egress gateway
    binds `ModelConfig.apiKeySecret` to the destination hostname and injects `x-api-key` per request
    (rotation = update the Secret). (b) `workload.image` **rejects tags** — pin the manifest-list
    digest (`docker buildx imagetools inspect <image>:<tag>` first line; CRD pattern
    `^[^@]+@sha256:[a-f0-9]{64}$`). (c) claude/codex harnesses **reject a ModelConfig that sets
    `defaultHeaders`/`tls`/`tokenPassthrough`** — the static `x-fleet-*` attribution headers cannot
    ride on claude turns; cost rows attribute via the tenant key (org/team) + traceparent, and the
    kagent leg forwards no fleet baggage (it stamps only its own `x-session-id`), so a claude-turn
    event carries no `user_id`. That is not silent any more: the callback lists what it could not
    resolve in the event's `missing_fields`, and `scripts/verify-e2e.sh` fails the run when an
    `ai.usage` event is missing the identity set (see item 31(b)). Chart guards
    (a)+(b) in `_helpers.tpl`; `modelconfig.yaml` renders the `anthropic:` block and drops
    `defaultHeaders` for Anthropic providers; `buildTenantValues()` is runtime-aware and
    `t26-tenant-model-catalog.sh` renders through it in the BFF pod
    (`ORG_FILTER=<slug-or-uuid>` to do one tenant first; `t32` requires it — see T-21).

29. **P7 headless verification (`scripts/fixes/t28-claude-harness-probe.sh`) — the A2A wire shape.**
    A first probe written from intuition used `/a2a/{ns}/{name}` + `method:"message/stream"` +
    `role:"role_user"` — all wrong, and the failure was a silent non-SSE 404. The real contract
    (canonical in `apps/control-plane/src/kagent/a2a.ts`): `POST {controller}/agents/{ns}/{name}`
    with the **PascalCase** JSON-RPC methods (`SendStreamingMessage`), the mandatory
    `A2A-Version: 1.0` header, `Accept: text/event-stream`, and message
    `{messageId, role:"ROLE_USER", parts:[{text}]}`. Streaming events carry the payload under
    `result.task` / `result.statusUpdate` / `result.artifactUpdate` (artifact text appears both on
    the incremental `artifactUpdate` and the final task — hence a duplicated reply is normal).
    Auth: port-forward svc/kagent-controller 18083:8083 and send a **self-signed** JWT
    (`iss=https://accounts.google.com`, `email=<user>`) — trusted-proxy mode skips signature
    verification by design; the :8083 NetworkPolicy is the control. Evidence the whole chain ran:
    reply text `P7-CLAUDE-HARNESS-OK`, terminal `TASK_STATE_COMPLETED`, and a
    `POST /v1/messages … 200` line in the proxy pod's logs (`litellm_proxy_pod kubectl litellm`,
    not `deploy/litellm` — see T-26).

30. **P8 codex harness — same pattern, different contract.**
    The `codex` harness block is empty and its ModelConfig stays on the **OpenAI** provider but MUST
    set `openAI.apiFormat: responses` (LiteLLM serves `/v1/responses` and bridges to OpenRouter) —
    no other `openAI` key beyond `baseUrl`. Like claude it **rejects `defaultHeaders`/`tls`/
    `tokenPassthrough`**, so attribution rides on the tenant key. Reserved env (sets → every Agent
    `Compatible=False`, "conflicts with Codex's compiled configuration"): `CODEX_HOME`,
    `OPENAI_API_KEY`, `AWS_*` — the adapter compiles them from the ModelConfig + egress injection.
    `workload.image` may be **omitted**: kagent 1.1.0 ships a digest-pinned codex-harness default
    (`kubectl -n kagent get cm kagent-controller -o yaml | grep codex` to read it; the Agent echoes
    the resolved image on `status.workloadImage`). Because both harness types share the OTEL trio and
    the wire evidence differs, the t28 probe now takes `EXPECT=<token> WIRE=<messages|responses>`:
    `EXPECT=P8-CODEX-HARNESS-OK WIRE=responses scripts/fixes/t28-claude-harness-probe.sh
    test-agent-nemotron-codex-worker`.

31. **`ai.usage` events were landing but the cost page showed nothing (2026-12-04).**
    Ingestion was healthy — events are 1:1 with LiteLLM calls — and the money was dead for
    four independent reasons, all now fixed in `deploy/litellm/`:
    (a) **Attribution.** `external_customer_id` came from `user_api_key_team_id`, which is a
    fleet **project**, so 87% of events billed to a uuid no wallet is keyed by. The key
    metadata is the authority: read `metadata.user_api_key_auth_metadata.fleet_org` FIRST
    (team id is the project fallback, never the customer). Note `user_api_key_metadata` is
    NOT a standard-logging-payload field at all — LiteLLM copies only
    `_STANDARD_LOGGING_METADATA_KEYS` into `slp["metadata"]`, so an invented key reads back
    empty and looks like a data problem. A key that carries no org stays `unknown` and logs
    `flexprice_unattributed` with the team id and key alias.
    (a.1) **Harness attribution (2026-12-06).** `harness` was in every `missing_fields`
    because `fleet_identity.py` reads `metadata.fleet_harness` and nothing ever wrote it.
    The fix is one LiteLLM virtual key per (project, runtime) — `key-<runtime>` in the
    tenant Secret, minted with `metadata: {fleet_org, fleet_project, fleet_harness}` by
    `onboarding/steps/key.ts` (`ensureHarnessKeys`). Key metadata outranks headers, so this
    works on every leg including the unpatchable upstream claude/codex release images. The
    same commit moves each BYO runtime's EgressPolicy to its own `litellm-<runtime>` policy
    substituting exactly `key-<runtime>`, and each ModelConfig row to `apiKeySecretKey:
    key-<runtime>`. `user_id` remains in `missing_fields` until user population lands —
    that gap is known and tracked separately; `scripts/verify-e2e.sh` gate 6 ignores it.
    (b) **No credit measure.** The callback now prices every call from the gateway's own
    marked-up spend when it has one (`litellm_settings.cost_margin_config` in
    `deploy/litellm/config.yaml` + `fleet-local/deploy/litellm/values-base.yaml` turns the USD
    cost map into credits: global/anthropic/openai/azure/ollama/huggingface `99.0` = ×100,
    openrouter `104.5`; a provider key REPLACES `global`, it does not compose with it) and from
    the ONE rate card (`deploy/billing/credit-rates.yaml`, mounted into the pod as
    `/callbacks/credit-rates.yaml` beside `credit_rates.py`;
    `deploy/billing/credit-rates-parity.test.js` pins the Python and JS readers together)
    otherwise. It emits `token_credits` + `rate_match`
    (`Gateway|Card|Provider|Default|ZeroSpend|NotBilled|Missing`) + `gateway_spend_credits` +
    `missing_fields`. `ZeroSpend` is the disagreement case — the cost map answered 0 for a model
    the card prices — and it bills the card figure and warns rather than billing a free run.
    `seed-flexprice.sh` adds the plan's two meters — `ai-llm-token-credits` (SUM of
    `token_credits` on `ai.usage` — the name is load-bearing: `services/billing/src/flexprice-reads.js`
    resolves the credit meter by name, and `scripts/flexprice-provision.js` publishes the same name on the
    platform stack) and `actor-compute-credits` (SUM of `compute_credits` = stream-seconds/100 on
    `fleet.actor_compute`, posted by the sweeper) — and the
    three-row `Software Factory Usage - Payg` plan (T-24). The old `LLM Token Credits (INR)` price at
    **amount 0** and the ₹83-per-USD `LLM Passthrough Cost` row are retired with the
    "LiteLLM AI Usage — Payg" plan, because under credits that row charges ₹83 per *credit*. A cluster
    that still has it published must retire it in the same release that sets `USAGE_DEBIT_ENABLED`, or
    the tokens are billed twice. The fleet-local cutover landed as `AI Usage (Credits)` at **amount 1**
    with the callback at `FLEXPRICE_CREDIT_SCALE=1`: 1 token credit = 1 credit = ₹1 (the managed stack
    keeps the 100-scale wire).
    (c) **Failures billed as usage.** `slp["status"]` is now carried as `status` with
    `error_type` from `error_information.error_class`; a failed call emits
    `token_credits=0`, `rate_match=NotBilled`, `ai_call_count=1`. `error_message` is
    deliberately never sent — it can contain prompt text.
    (d) **Tail loss.** A sub-threshold batch used to wait for the NEXT request, so a quiet org
    never sent what it had. There is now a flush ticker, an `atexit` flush, and a bounded
    re-queue on a failed post (`FLEXPRICE_MAX_BUFFER`, default 5000, drop-oldest + log).
    Two things this does NOT fix: `Skill Tokens`/`MCP Tokens` stay at zero until something
    tags traffic — key-level `tags` are Enterprise-only (T-04) and the claude/codex harnesses
    reserve their env and reject ModelConfig `defaultHeaders` (T-28), so the supported
    transports are the request body's `metadata.tags` and the `x-fleet-tags` header (comma
    list, e.g. `planning`); the callback reads all of them into `tag_*` + `tagged`
    properties, so no re-seed is needed once traffic carries a tag. And the read side
    still resolves the old empty `llm-token-credits` meter until it repoints to
    `ai.usage`/`token_credits`.

32. **`missing_fields` still says `harness` (or `session_id` on BYO legs) after the
    per-harness-key change (2026-12-06).** `harness` on a NEW org means onboarding minted
    the family; on an OLD tenant the Secret has only the bare `key`, so every leg bills
    without the tag. Remedy: rebuild the BFF (`scripts/fixes/rebuild-bff.sh`) so the pod
    carries `dist/onboarding/steps/key.js`, then run `scripts/fixes/t36-harness-keys.sh`
    (idempotent; `ORG_FILTER=<uuid>` for one tenant). It mints the missing keys, asserts
    them, and re-renders the `litellm-<runtime>` egress set per release. `session_id` on a
    BYO leg is the adapter gap: codex and opencode stamp `x-fleet-session-id` per turn from
    the fleet-published `codex-runtime`/`opencode-runtime` images (go/harness +
    `docs/RUNTIME_IMAGES.md` release loop — the stamp only lands after the images are
    rebuilt and re-pinned); the upstream claude harness image cannot stamp, and its session
    arrives via kagent's own `x-fleet-session-id` on ModelConfig-translated legs. Known
    unproven gaps: deepagent, deepseek, gemini and qoder drivers stamp
    `FLEET_SESSION_ID`/`FLEET_HARNESS_ID` into the CLI environment, but no header-forwarding
    mechanism has been proven for those CLIs, so their BYO legs may keep reporting
    `session_id` missing until one exists (qoder additionally dials its vendor endpoint, so
    its attribution rides the job token, not the LiteLLM key).

33. **Step 6 on a rerun left `postgres-0` Pending (`Insufficient memory`) and
    `ate-api-server` at 1/2 (2026-12-23, Windows kind node).** Two facts collide: WSL2
    gives Docker Desktop half the host RAM (16 GB host → a ~7.4 GiB node), and the whole
    stack's memory REQUESTS land at ~7.4 Gi while `kubectl top node` reads ~69% actual.
    So scheduling is blocked by reservations, not usage — which is also why step 7's
    kagent pods first failed the same way. `ate-setup` is the aggravating factor: its
    `setup_bundled_postgres` deletes and recreates `sts/postgres` (1Gi request, ~80Mi
    idle) on every bootstrap, and the substrate chart renders no StatefulSet, so no
    values key can hold the change. s06 (both trees) now owns it through
    `trim_postgres_request`, called both after a failed attempt (before waiting for the
    workloads — the un-trimmed 1Gi is what keeps postgres Pending and therefore keeps
    `ate-api-server` from ever rolling out) and again on the success path, since every
    bootstrap resets it. Only the request moves; the 2Gi limit still bounds the node.

    Two refinements came out of running it a third time:
    * **Patching the template does not reschedule the pod that is already stuck.** A
      StatefulSet rolls the next pod only after the current one is Running *and* Ready, so
      a `postgres-0` Pending under the old 1Gi request blocks its own replacement and
      `rollout status` fails no matter how long it waits — the trim looked applied (the STS
      read 256Mi) while the pod still carried 1Gi. `trim_postgres_request` now deletes a
      Pending `postgres-0` after patching, and the recreated pod is Ready in ~20 s.
    * **The 60 s waits are configurable, so cold pulls need no retry.** Every ate-setup
      workload wait comes from `config.DefaultRolloutTimeout = 60s`, exposed as
      `--rollout-timeout` (env `ATE_INSTALL_ROLLOUT_TIMEOUT`) on `deploy ate-system`; both
      installers now pass `5m`. That covers the legitimate T-15.6 case — every substrate
      image landing at once, including the ~400 MB agentgateway — which is a *time* problem,
      not a capacity one.

    Capacity is still not a time problem, so be honest about what a rerun costs: with
    postgres trimmed, this node sat at 7060Mi of 7624Mi (93%, 564Mi free), while Langfuse
    alone wants 768Mi x 2 — so step 5b failed with both pods stuck Pending. Fixed at the
    source: `%USERPROFILE%\.wslconfig` `[wsl2] memory=12GB` (no such file existed before;
    WSL2 defaults to half the 15.37GB host) plus a Docker Desktop restart took the node to
    **11968Mi allocatable** with every volume and the kind config intact. Verify with
    `docker info --format '{{.MemTotal}}'` and `kubectl describe node | grep memory`.
    Expect a short burst of stale pod phases right after the restart — `Unknown` in
    `ate-system`, `Error` on `kube-controller-manager`/`kube-scheduler` — that self-heals
    within ~2 minutes as the kubelet re-reports. Do not chase it with deletes.

    One hazard is worth repeating loudly: **a step-6 rerun silently reverts two step-7
    hand patches**, because `ate-setup` re-applies both objects from its own static
    manifests. `postgres-config`'s `pg_hba.conf` goes back to admitting only
    `substrate_*_user`, so the kagent controller starts failing with
    `FATAL: no pg_hba.conf entry for host "...", user "kagent_owner_user", database
    "atepg" (SQLSTATE 28000)` — 192 CrashLoopBackOff restarts before anyone looked at the
    ConfigMap timestamp — and `podcertificate-controller` loses the `--postgres-client`
    minting allowlist. `s07-kagent.sh` re-asserts both on every run *by design*, so the
    remedy after any `--from 6` is simply to re-run step 7; the roles themselves live in the
    database and survive.

## T-16 P9 agent internet access — webfetch MCP (no built-in web tool in kagent 1.1)

The chat run `https://www.archagentix.com/ summarise what's it says` failed on the
openai/kagent agent: there is **no web tool at all** in the fleet — the kagent 1.1
chart ships no websearch component and the kagent-tools MCP only has k8s/cluster
tools. Fix = one shared fetch MCP the agents call as a tool. `scripts/fixes/t29-agent-web-access.sh`
builds/deploys/binds/probes the whole chain; the notes below are why each piece is shaped like it is.

1. **Transport: streamable-HTTP, not SSE — served by the tool itself.** The
   binding must work on ALL THREE harnesses. kagent speaks both; the claude and
   codex adapters only mount MCP servers over **streamable-HTTP** (SSE is
   rejected). Until 2026-12 that meant `mcp-server-fetch` (stdio) fronted by
   **supergateway** — which leaked a zombie child pair (`/bin/sh` + the server
   it execs) per stateless streamableHttp POST: `transport.onclose` never fires
   on that path (upstream issue #108; fix PRs #111/#124 closed unmerged; still
   leaking in 4.4.0, measured). One shared pod reached 9,640 zombies in 15 days,
   pinned the kind VM (load 110+), starved the BFF's `/healthz`, and produced
   the stack-wide 502. The fix REMOVED the shim: `mcp-server-fetch` >= the
   pinned tag serves `--transport streamable-http` itself (python MCP SDK 2.x,
   HOST/PORT env, path `/mcp`), as a single in-process server with no children
   to leak — 60 POSTs and 100 full session cycles later: 0 zombies, flat RSS.
   `claude-mem`'s recall server got the same treatment (native
   `CLAUDE_MEM_MCP_HTTP=1` on :3123 instead of supergateway; note that server
   binds 127.0.0.1 by design, so its probes MUST be exec-loopback, not
   `tcpSocket` — a pod-IP TCP probe can never connect and crash-loops the
   container every liveness period).
2. **One shared Deployment, one CR per tenant.** `deploy/webfetch/webfetch.yaml`
   runs `webfetch` in ns `kagent` (the fetch tool is stateless; per-org
   deployments would buy nothing). The tenant chart renders a
   `RemoteMCPServer` CR `mcp-webfetch` in the TENANT namespace (decorated by the org's
   naming mode: `<slug>-mcp-webfetch`, `mcp-webfetch-<uuid8>`, or bare) pointing at
   `http://webfetch.kagent.svc.cluster.local:8087/mcp` — `allowedNamespaces`
   defaults to Same, so a same-namespace server is what the AgentTemplate can
   actually reference. Chart sugar: `values.mcp[]` (servers) +
   `templates[].mcp[]` (names to bind); `_helpers.tpl` fails the render on an
   unknown name or a missing url. The CRD's required list is
   `[description, url]` — a first cut that only set `url` made the whole helm
   upgrade fail server-side-apply (`spec.description: Required value`), so the
   chart always emits a description (value or `"<name> MCP server"` default).
3. **SSRF is the whole security story.** `fetch_url` is model-driven — the LLM
   picks the URL — so the webfetch pod carries a NetworkPolicy that allows egress
   ONLY to the public internet (TCP 80/443 `0.0.0.0/0` **except**
   10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16) plus DNS 53.
   Without the policy, a prompt-injected agent could exfil via
   `fetch_url http://litellm…/key/info` or the k8s API. t29 step 3 proves the
   posture at the socket layer (internal svc + metadata IP must be unreachable,
   public 443 must be reachable) before anything touches the agents.
4. **Actor → MCP reachability.** The actor talks to the in-cluster Service IP,
   which is inside the substrate egress path. This works as-is on the local
   atenet setup because egress permits pod-network destinations; if a future
   stack drops it, the symptom is the tool call hanging and the remedy is an
   explicit `EgressPolicy` allowing `webfetch.kagent.svc` (kagent compiles
   `EgressPoliciesApplied` on the Agent — check that condition first).
5. **Probe = fetch + token, per harness.** t28 gained `PROMPT=<text>` so the
   same headless A2A wake proves tool execution, not just the ModelConfig path:
   `PROMPT="Use your web fetch tool to open https://www.archagentix.com/ … reply
   with exactly: P9-WEBFETCH-OK" EXPECT=P9-WEBFETCH-OK
   scripts/fixes/t28-claude-harness-probe.sh <agent>` for
   `test-agent-nemotron-worker` (kagent), `-claude-worker`, and
   `WIRE=responses … -codex-worker`. If the reply lacks the token, check
   `kubectl -n kagent logs deploy/webfetch` — a fetch reached the server but the
   model ignored the tool means prompt/harness binding; no log line means the
   CR binding or egress (items 2/4). Two handshake details the direct probe must
   tolerate: the fetch server's streamableHttp is **sessioned** (a bare
   `tools/list` POST with no prior `initialize` answers 400 — run the full
   handshake and pass `mcp-session-id`), and the fetch tool's `tools/list` name
   is version-dependent (`fetch` vs `fetch_url`) — match it by regex.
6. **Dockerfile base: plain `python:3.12-bookworm`, no Node.** Earlier the
   image also carried NodeSource node + npm supergateway (and the slim base was
   ruled out because trixie's apt `nodejs`/`npm` pull ~300 debs and npm rejects
   the jest-debundundle shim); with supergateway gone there is no npm layer at
   all, and Node stays OUT deliberately: with no node on PATH mcp-server-fetch
   uses its pure-python extractor, so not even Readability runs a child process.
   Also note `imagePullPolicy: Never` + a mutable local tag
   means `kubectl apply` alone will NOT pick up a rebuilt image — t29 does a
   `rollout restart` after apply. The same trap bit `50-bff-spa.sh`: an unchanged
   `deployment.yaml` means `apply` rolls nothing, so a rebuilt `fleet-bff:local`
   (with new chart templates under `deploy/charts`) kept serving from the OLD
   pod — helm upgrades run IN that pod and silently used the pre-P9 chart, so no
   RemoteMCPServer rendered. The script now does `rollout restart` + wait.
7. **`kubectl exec` + heredoc needs `-i`, and `node -e` args start at
   `argv[1]`.** The SSRF socket probe (`python3 - <<'PY'`) silently ran on empty
   stdin without `-i` (exit 0, no output — looked like a pass), and with
   `node -e` there is no script path in argv, so `slice(2)` shifted the MCP URL
   into the wrong variable and the probe POSTed `initialize` to the public site.
   Both fixed in t29; the symptom of the second is `no mcp-session-id 404`
   followed by the target site's HTML. Same family: a **single quote inside the
   single-quoted `node -e '...'`** closes the shell string mid-script (surfaces
   as a JS `ReferenceError` over bash word salad) — use double quotes or a
   regex literal in inline scripts.

## T-17 Self-hosted Flexprice dashboard UI + Temporal UI (flexprice.local)

`scripts/fixes/t30-selfhost-uis.sh` + `deploy/uis/uis.yaml`. What bit us, in order:

1. **The backend chart ships no frontend.** `flexprice-pinned-*` (v2.1.48) has no
   UI directory — the dashboard is the separate repo `flexprice/flexprice-front`
   (we pin tag `v2.0.22`, released after the backend commit). Clone is done by
   t30 into `/Users/niravshah/git/flexprice-front-pinned-<tag>`.
2. **`VITE_API_URL` is a BUILD arg, not a container env.** Vite inlines
   `import.meta.env.*` at compile time (`src/config/config.ts:312`), so the image
   must be built with `--build-arg VITE_API_URL=http://api.flexprice.local/v1`
   (note the `/v1` suffix — the default includes it; the api ingress serves the
   raw backend). Changing the URL later means rebuilding the image.
3. **Upstream's own Dockerfile ends with `npm run start`** — that is the vite DEV
   server, not the built app. Our `deploy/uis/flexprice-ui/Dockerfile` builds
   `dist/` and serves it with plain nginx (SPA `try_files ... /index.html`
   fallback, port 80).
4. **Dashboard login cannot work against the seeded DB as-is.** The migration
   job seeds `auths.token = 'sk_local_flexprice_test_key'` (plaintext), but
   `flexpriceAuth.Login` does `bcrypt.CompareHashAndPassword` — 403
   "Invalid email or password" forever, and `/v1/auth/signup` refuses because
   the user row exists. Fix (t30 step 4): overwrite the hash with pgcrypto —
   `UPDATE auths SET token = crypt(:'PW', gen_salt('bf',8)) WHERE
   provider='flexprice' AND user_id='0000…0000'` — password generated once into
   gitignored `fleet-local/.env` as `FLEXPRICE_UI_PASSWORD` and reused on
   re-runs. Email is `admin@flexprice.dev`. Again: `kubectl exec` + heredoc
   needs `-i` or psql sees empty stdin and exits 0 (silent no-op, T-16.7).
5. **CORS is not an obstacle**: `internal/rest/middleware/cors.go` sets
   `Access-Control-Allow-Origin: *` (upstream TODO), so
   `flexprice.local → api.flexprice.local` works with no backend config. The UI
   picks the environment per request via `X-Environment-ID` (Sandbox/Production
   seeded by s02) — no extra setup.
6. **Temporal UI**: no web component ships with `temporalio/auto-setup:1.26.2`;
   we run standalone `temporalio/ui:2.31.2` (era-matched tag, arm64 exists —
   verify with `docker manifest inspect` before pinning on this arm host) with
   `TEMPORAL_ADDRESS=flexprice-temporal-frontend.flexprice.svc.cluster.local:7233`.
   The UI proxies gRPC server-side, so only port 8080 (HTTP) needs ingress.
   Namespace `default` is the one s02 registers. **`enableServiceLinks: false`
   is mandatory on the pod**: a Service named `temporal-ui` makes kubelet inject
   `TEMPORAL_UI_PORT=tcp://<clusterip>:8080` into every pod in the namespace,
   and the UI reads `TEMPORAL_UI_PORT` as its own int port — crashloop with
   `config file corrupted: cannot unmarshal !!str 'tcp://1…' into int` (the
   "config file" framing is a red herring; it is env contamination).
7. **Host wiring**: kind maps host `:80/:443` to ingress-nginx, and
   `00-prereqs.sh` now appends
   `127.0.0.1 flexprice.local api.flexprice.local temporal.flexprice.local` to
   `/etc/hosts`, so no `kubectl port-forward` is needed for either UI.
   Rebuild trap as always: mutable `fleet-flexprice-ui:local` tag +
   `imagePullPolicy: Never` → `kind load` then `rollout restart` (t30 does both).
8. **The seeded admin has no roles, so the dashboard 403s on every write.**
   First login lands on the "Welcome to Flexprice — Just three quick questions"
   onboarding wizard, and submitting it fails with
   `{"message":"insufficient permissions"}` (403). Cause: the s02 migration seed
   inserts `users.roles = NULL`, and a dashboard JWT carries **no roles claim** —
   `internal/rest/middleware/auth.go` re-reads the user row on every request and
   passes `user.Roles` into the context, so the RBAC middleware denies with
   `access denied: caller has no roles assigned` / `"roles":[]` in the api log.
   Fix (t30 step 5): `UPDATE users SET roles='["super_admin"]'::jsonb WHERE
   id='0000…0000'` (`super_admin` is `internal/types/rbac.go:14`).
   **Do not also set `type='owner'`** — that was my first attempt and it trades
   a 403 for a 400: `users.type` is a `UserType` enum of `user` /
   `service_account` only (`internal/types/user.go:9-16`), and the dashboard
   passes `user.type` into `GET /v1/rbac/roles?user_type=...`, which answers
   `validation_error: User type must be 'user' or 'service_account'`. Owner-ship
   in a self-hosted tenant is expressed by the role, not the type.
9. **…and the roles UPDATE appears to do nothing until you flush Redis.**
   The user repository caches `GetByID` under `flexprice:local:<tenant>:<env>:
   user:v1:<user_id>` (`internal/cache` `PrefixUser`, TTL
   `ExpiryDefaultRedis`), and a raw `UPDATE` bypasses the repository's
   invalidation — so the API keeps serving the cached `roles:[]` and the PUT
   still 403s even though `psql` returns the new row. Deleting the keys fixes it
   without a restart: `kubectl -n flexprice exec flexprice-redis-0 -- sh -c
   'for k in $(redis-cli --scan --pattern "*user:v1*"); do redis-cli del "$k";
   done'` (t30 step 5 does this; `rollout restart deploy/flexprice-api` is the
   hammer). Tenant reads are cached the same way, but those go through
   `Tenant.Update`, which invalidates — only out-of-band SQL writes need this.
10. **Setting the wizard's answers from the CLI.** The three questions are one
    call: `PUT /v1/tenants/update` with
    `{"name":..., "metadata":{"onboarding_completed":"true",
    "onboarding_referral_source":..., "onboarding_organization_url":...}}`
    (`src/pages/onboarding/useOnboardingTenant.ts` → `TenantApi.updateTenant`;
    the metadata key constant is `TenantMetadataKey.ONBOARDING_COMPLETED` in
    `src/models/Tenant.ts:27`, and `onboarding.tsx`'s `referralSourceOptions`
    are free-form strings stored verbatim — use one of the seven exact option
    values, e.g. `ChatGPT / Perplexity / Gemini`, so the UI echoes it back
    sanely). Send it with the **dashboard JWT plus `X-Environment-ID`** — that is
    the pair the wizard itself uses. An `x-api-key` also passes RBAC (config
    operator keys are granted `super_admin` explicitly; vault keys carry
    `secrets.roles`), but then the actor recorded on the change is the key, not
    the admin user. t30 step 5 seeds `Fleet Local` /
    `http://flexprice.local`, which is why a fresh login skips the wizard. The
    router also honours a localStorage shortcut
    (`flexprice_onboarding_completed_v1`): if the wizard still shows after
    seeding, that stale key is the reason, not the server.

11. **"Authentication is not configured for this deployment." on the login form
    — while `curl /v1/auth/login` returns a token.** The build arg
    `VITE_APP_ENV` was missing, so it defaulted to `APP_ENV.Local`
    (`src/config/config.ts:296`), and `LoginForm.handleLogin` branches on
    `config.app.env !== APP_ENV.SelfHosted`: it then calls
    `supabase.auth.signInWithPassword`, which in a self-hosted deploy is the
    **mock client** in `src/core/services/supbase/config.ts` returning exactly
    that message. The SPA never issues the HTTP call, so the backend log stays
    empty and curl-based checks pass — the failure is invisible outside a
    browser. Fix: build with `--build-arg VITE_APP_ENV=self-hosted` (t30 does
    this; the same flag is what makes `AuthService` read the JWT out of
    `localStorage.token` instead of a Supabase session). Guard against the
    silent version of this trap: the image now ships
    `/usr/share/nginx/html/build-info.json` (`{"apiUrl","appEnv"}`), which t30
    step 2 compares against the intended build args and rebuilds on mismatch —
    because Vite inlines env at BUILD time, a present-but-stale image otherwise
    keeps serving the old choice.
12. **Verifying a login the way a user does.**
    `node scripts/fixes/t30-ui-login-check.mjs admin@flexprice.dev "$(grep
    ^FLEXPRICE_UI_PASSWORD= .env | cut -d= -f2-)"` drives the real form in
    Chromium, asserts the bundle stamp, that `/v1/auth/login` was actually
    called and returned 200, that no toast error is showing, that the URL left
    `/login`, and that `localStorage.token` holds the session. Requires
    `npx playwright install chromium` once. It also sweeps every `/v1` response
    for 4xx/5xx after landing, which is how the `user_type=owner` mistake in
    item 8 was found — a login can pass while the dashboard sits on a broken
    query. This is the check that would have caught items 4 and 11; curl alone
    proves only the backend half.

## T-18 Chat returns an OAuth2-Proxy 502 page exactly 30s after send

**Symptom:** the browser shows the stock `502 Bad Gateway / Secured with
OAuth2 Proxy version v7.14.0` HTML (with a `Request ID`) instead of the chat
stream. Everything else on `app.fleet.dev` — `/api/me`, `/sessions`, `/models`,
the SPA assets — is fine, and the session list refreshes normally seconds later.
**First place to look:** the proxy's OWN access log — the Request ID printed on
that page is the log key, so the failing hop is identified without guessing:
```bash
kubectl -n fleet-system logs deploy/fleet-oauth2-proxy | grep <request-id>
# 172.20.0.1 - 237cf33d… - niravshah2705@gmail.com [15:15:37] app.fleet.dev POST /
#   "/api/orgs/…/projects/…/chat" … 502 2236 30.006
# [error_page.go:91] Error proxying to upstream server: net/http: timeout awaiting response headers
```
**Cause:** oauth2-proxy's `--upstream-timeout` defaults to **30s**, and nothing in
this stack set it. `30.006` latency + "timeout awaiting response headers" is that
timer firing, not the BFF failing. The edge looks tuned — `deploy/ingress/app.yaml`
raises nginx to `proxy-read-timeout: 1800` — but nginx is not the hop that died:
**each proxy on the path enforces its own deadline, and the shortest one wins.**
Chain: browser → ingress-nginx (1800s) → oauth2-proxy (**30s**) → fleet-bff.

**Why only the chat stream breaks:** the browser leg is AG-UI
(`POST /api/agui/orgs/…/projects/…/agent`) and before PR 3 it was the bespoke
`POST /api/orgs/…/projects/…/chat`. Either way the hop that died was the same: the
BFF awaited `streamMessage(...)` BEFORE `reply.hijack()` + `writeHead(200)`, and
`fetch` resolves on upstream RESPONSE HEADERS, so the BFF emits zero bytes until
kagent starts streaming — and a cold actor wake is 30–60s (T-15). The wake
overruns the 30s budget by seconds, so the run usually SUCCEEDS behind a dead
front: the actor finishes waking into a connection nobody is reading.
**Fix:** `--upstream-timeout=1800s` on both proxies
(`deploy/oauth2-proxy/fleet.yaml` + `kagent.yaml`), re-applied by
`scripts/10-ingress-oauth.sh` (the manifests are the only source; `s09` delegates
to that script). The value must stay >= the Ingress `proxy-read-timeout`, or the
next-shortest hop simply becomes the failing one. Rollout does NOT log anyone
out: the session lives in the cookie and `google-oauth/cookie-secret` is unchanged.
**Guard:** `scripts/verify-e2e.sh` §10 now asserts both proxies report
`upstream-timeout >= 1800`, so a fresh cluster that lost the flag fails loudly
instead of showing a 502 only when someone happens to chat with a cold agent.
**STATUS: RESOLVED (2026-11-22).**

> Deeper fix, not taken: flush the SSE head at t=0, before the
> `await streamMessage(...)`, so no intermediate timeout can ever matter. Cost is
> error semantics — a failed kagent dial would arrive as a stream event instead of
> an HTTP status the caller branches on. PR 3 split that cost rather than paying it
> whole: the AG-UI leg DOES report a refused dial as `RUN_ERROR` (the reason has to
> reach the transcript, `agui/server.ts:56-68`), but it still writes its
> `text/event-stream` head only after `streamMessage` resolves, so a cold wake
> stays byte-silent and the flag above remains the guard. Revisit if a
> 502/timeout class returns on another long route.

---

## T-19 Chat answers `(no output)` after the 502 class is gone

**Symptom:** a turn ends with no text at all and the SPA renders the literal
`(no output)`. Nothing else looks wrong: the request completed, no proxy error
page, the session closes. The kagent controller log DID name the reason, e.g.
`Error 401: user_message: Invalid API key #1005` (an expired OpenRouter key
behind LiteLLM — see the rotation note below), and the user never sees it.

**Where the reason went — three separate losses, all in the BFF:**
1. `kagent/proxy.ts` (the bespoke relay, deleted by PR 3 — the pump now lives in
   `src/a2a/facade.ts`) typed the frame's `status` as `{ state?: string }` and read
   only the state, so `status.message` — the agent's own explanation, which IS
   on the wire — was parsed away before it ever reached the browser.
2. `parseEvent` had no notion of a non-terminal-but-not-running state, so
   `TASK_STATE_INPUT_REQUIRED` was treated as terminal. Approval and `ask_user`
   were structurally impossible: the row closed, the meter stopped, and the
   resume the client wanted to send had nothing to re-arm.
3. The BFF answered failures with `{ "error": "<string>" }`. assistant-ui's A2A
   client builds an `A2AError` from `{error:{code,status,message,details}}` and
   nothing else, so any string body arrives as `A2A request failed: 409` — the
   status code survives, the reason does not.

**The same blind spot was billing, not just UX.** `markTerminal` fired for ANY
terminal state and for stream errors, and the sweeper meters
`WHERE status='closed'`, so a run that produced zero tokens behind a dead
provider key was invoiced as full wall-clock `fleet.actor_compute`. Worse, the
relay's terminal set spelled cancel `TASK_STATE_CANCELLED` while the proto name
is `TASK_STATE_CANCELED` (one L) — a cancelled task matched nothing, so it was
never closed and never metered at all. And because a conversation is ONE
`sessions` row, only turn 1 could ever be billed: `metered_at` was stamped once
and never cleared.

**Fix: the BFF speaks A2A.** `src/a2a/` + `routes/a2a.ts` mount a per-project
A2A server (`/api/a2a/orgs/{orgId}/projects/{projectId}/…`) that the browser
drives with the standard client, so there is no private `event: session` frame
and no bespoke reader to lose a field in:
`agent-card.json` (URLs rewritten to the facade; the controller guards the card
with the same auth as the RPC endpoint, so that GET needs the identity headers
too — a bare one answers 401), `message:stream`,
`message:send`, `tasks/{id}`, `tasks/{id}:cancel`, `tasks/{id}:subscribe`.
Controller frames are relayed **verbatim** — the client normalises
`TASK_STATE_*`/`ROLE_*` itself, so re-shaping only adds ways to be wrong — and
read *tolerantly* for bookkeeping (`a2a/translate.ts inspectFrame`). All
classification lives in `a2a/contract.ts`: `outcome` + `close_reason` are now
columns on the session row, `input-required`/`auth-required` are **paused, not
terminal**, and every error leaves this process in the `{error:{…}}` shape.
Metering is per turn: `meter_seconds` accumulates the time a stream was
actually open (never the human's think-time on a paused task), `billed_seconds`
is what has been invoiced, and the sweeper bills the delta under an event id
keyed on `session:turn`. `settlementPolicy` encodes "depends on the failure
type": a turn the PLATFORM broke (`upstream_error`, `no_events`) is written off
with 0 seconds and never re-swept; a turn the agent answered wrongly, the user
cancelled, or the browser abandoned does bill, because that compute happened.

**A turn whose reader died is reaped, not left open.** `turn_started_at` is when the
CURRENT turn began — `started_at` is the conversation's, so a row that has been open
for days with a turn that started ten seconds ago is indistinguishable from a leak.
The sweeper closes a turn still `running` past `TURN_CEILING_SECONDS` (the transport's
own `upstream-timeout=1800s` plus a 900s settle margin) as `upstream_error` with the
reason "the turn outlived the stream reading it". Without it a row orphaned by a
rollout, an eviction, or an OOM is never metered — the sweeper only reads settled rows —
and it holds that org's offboarding gate open forever, because `waitForIdleSessions`
waits for zero `running` sessions. The reap writes no measurement: the elapsed window is
time the platform lost, not compute an agent ran. The symptom to recognise is
`select id, started_at, turn_started_at from sessions where status = 'running'`
returning a row older than 45 minutes. Two shapes produce that row, and only one of
them is the reaper's: a browser that disconnects **during agent silence** (a thinking
agent sends no frames for a minute at a time) must be caught by `watch.signal`, which
aborts the upstream read and settles `client_abort` — polling `request.raw.aborted`
between frames misses it entirely; a turn whose reader died with the process is what
the reaper exists for.

**Task ids are not tenant-scoped upstream**, so `tasks/*` never trusts the
client's project id: the facade resolves the id through its own `sessions` row
(`findSessionByTask`) and confirms the task's `contextId` against
`listContextIds(org, project)`. A context or task this facade never minted is a
404, not a new conversation — org-level agents are shared across projects, so
accepting an unknown `contextId` would let one project append to another's.

**A platform fault is NOT an agent failure — and there are three kinds.** On the
wire kagent reports it as an ordinary `TASK_STATE_FAILED` whose `status.message`
is the provider's own text
(`llm error response (code STREAM_ERROR): "OpenAI API error: 401 Unauthorized"`).
`isPlatformFault` recognises that class in three shapes:
`PLATFORM_FAULT` (auth / quota / rate-limit / no-upstream), `MODEL_UNAVAILABLE`
(a **retired model id** — `anthropic/claude-sonnet-4 is no longer available on
OpenRouter: no provider serves this model anymore`, surfaced as a 404), and
`RUN_NOT_STARTED` (the controller refused to begin
— `input was not accepted; retry after the session becomes available`). All three
re-label the turn `upstream_error`, so the policy writes it off at 0 seconds; an
unrecognised failure stays `failed` and **is** billed, because the agent really
did run. The list is deliberately conservative — a failure we cannot name is
charged, never silently written off — and deliberately narrow on `404`: an agent
that fetches a dead URL hit a real model with real compute, so only a 404 that
comes out of the LLM error envelope counts as the platform's. The two extra
classes were found by rotating the key: the retired slug had been billing 49-82
seconds of harness retry per attempt for a turn that could never reach a model.

**A completion can also be legitimately empty.** A task can settle with no
artifact / message / status part at all, which is the second way to get an empty
bubble. `inspectFrame` therefore tracks whether any artifact / message / status
part arrived, and a silent completion records
`the agent completed the turn without producing any output` in `close_reason` —
still outcome `completed`, still billable compute, but explainable to the user.
The offline `mock` stub used to be the standing example of this: it answered a
`stream: true` request with a single JSON body, so the harness read one empty
delta and completed the turn with nothing. It now emits real SSE deltas
(`deploy/litellm/llm-mock-server.py`: `mock ` + `reply`, split across two chunks
on purpose so a client that reads only the first one fails loudly), and the
silent-completion path is left to a model that genuinely produces no parts —
which unit tests cover, because a healthy catalog entry is the case that must
NOT hit it.

**Guard:** `scripts/fixes/t31-a2a-facade-check.sh` proves the card rewrite, the
401-is-JSON routing, a relayed `message:stream` turn, the ownership refusals, and
the `outcome`/`meter_seconds` read-back against the live cluster. Gate 8 is the
one that cannot be done with curl: it runs a real A2A client
(`scripts/fixes/FleetA2AClient.ts`, i.e. `@assistant-ui/react-a2a`'s
`A2AClient`) against the port-forwarded facade and asserts the strict card parser
accepts the rewrite, every frame arrives as a *typed* A2A event, the turn settles,
and `message.metadata['fleet.dev/model']` lands on the session row.
**STATUS: IMPLEMENTED + unit-tested + verified in-cluster (2026-11-23).**
`t31-a2a-facade-check.sh` passes every gate against `kind-flexprice-local` (the
gate count grows with each PR — run it with `REBUILD=1` so the image under test is
the tree under test).
PR 2 has landed: the chat tab talks to this facade, so `(no output)` is gone —
the bubble shows the `close_reason` recorded here, with Retry. PR 3 re-spoke the
browser leg as AG-UI (`/api/agui/orgs/{orgId}/projects/{projectId}/agent`,
`apps/spa/src/agui` + `apps/control-plane/src/agui/`) and deleted the legacy
`/chat` relay with `Chat.tsx`/`api.chat`/`kagent/proxy.ts` — gate 6 asserts the
route is a 404 now, gate 9 drives the AG-UI run. The A2A turn, the task model and
this metering window are unchanged, because both legs resolve and settle a turn
through the same `openTurn`/`pumpTurn`: only the protocol the browser speaks
changed, so the two paths cannot disagree about a turn.
**Gates 6 and 9 verified live (2026-11-24)**, with the BFF rebuilt from this tree:
`POST /chat` answers 404, a run with no `threadId` answers
`400 missing_thread_id`, and a `mock` run on the AG-UI wire streams
`RUN_STARTED → TEXT_MESSAGE_START → 4×TEXT_MESSAGE_CONTENT → TEXT_MESSAGE_END →
RUN_FINISHED` — the answer arrives as ordinary message text, which is why the
artifact bridge PR 2 needed is gone — and the row lands
`model=mock outcome=completed` keyed on the client's `thread_id`.
Observed live: a `message:stream` turn relays 4 controller frames verbatim and
binds `contextId`; a streaming `mock` turn now delivers `mock reply` as an
`artifactUpdate` frame and settles `completed` with no `close_reason`, while a
turn that produces no parts at all records
`the agent completed the turn without producing any output`; a nemotron turn
behind the dead OpenRouter key lands as
`upstream_error | "…OpenAI API error: 401 Unauthorized" | meter_seconds=3.069 |
metered_seconds=0` — the reason the user never saw, and 0 seconds billed.
Two things gate 8 found that curl could not: the client's role spelling is
lowercase `user` (`toWireMessage` maps anything else to `ROLE_UNSPECIFIED`, which
this facade refuses with `400 INVALID_ARGUMENT` rather than starting a bad turn),
and because the library calls `streamMessage(message, configuration, void 0,
signal)`, per-message metadata is the only channel model choice can ride — which
is why the `x-fleet-model` header fallback is deleted rather than kept as a
second path for the same decision.

**If a gate reports `000` on every call** it is not the protocol: with
`replicas=1` and a 25%/25% rolling update the Deployment can run with zero ready
endpoints for minutes while an in-flight SSE holds the old pod terminating. The
script now waits for `/healthz` (bounded by `READY_WAIT`) instead of a fixed
`sleep 2`, and fails with the `kubectl -n fleet-system get pods` hint.

> Operator actions, unrelated to this code. The OpenRouter key behind LiteLLM
> **was rotated on 2026-11-23** (`kubectl -n litellm patch secret
> litellm-fleet-secrets` `OPENROUTER_API_KEY`, then `rollout restart
> deploy/litellm` — the `openrouter/*` wildcard group reads
> `os.environ/OPENROUTER_API_KEY`, so one rotation covers every model).
> `/api/v1/models` answers 200 with a dead key, so only a generation call proves
> it. What that rotation exposed was a **retired model id**: `claude-sonnet-4`
> pointed at `openrouter/anthropic/claude-sonnet-4`, which OpenRouter no longer
> serves. **Fixed** in `deploy/litellm/values-base.yaml` — the upstream `model:`
> is now `openrouter/anthropic/claude-sonnet-4.6` and `model_name` deliberately
> stays `claude-sonnet-4`, because LiteLLM matches `model_name` verbatim and every
> provisioned tenant's ModelConfig already carries that name. Renaming it instead
> would have meant moving `FLEET_MODELS` and every stored ModelConfig together.
> A `helm upgrade` of the gateway is what applies it (a BFF roll does not touch
> the proxy config). Until that upgrade lands the `claude` option still shows its
> 404 inline and bills nothing, which is the correct behaviour, not a fix.
>
> **Rotated again on 2026-12-04, because of a quota rather than a dead key.** The
> symptom was a turn that hung ~2 minutes and then said only `Harness runtime
> execution failed`. Nothing in the actor's logs named a cause — the only line was
> `context deadline exceeded` — but LiteLLM's log had the whole answer: `429
> Rate limit exceeded: free-models-per-day` from OpenRouter,
> `X-RateLimit-Limit: 50`. That cap is **account-wide and covers every `:free`
> model**, so one spent account makes every Nemotron row fail in every tenant at
> once, and the CLI retries the 429 with backoff until the invocation deadline
> kills the task. Three things to take from it: (1) a BYO runtime that boots,
> dials the tenant LiteLLM with the right model group and still fails is a
> *credential/quota* problem, not a harness problem — read `kubectl -n litellm
> logs deploy/litellm` before touching the image; (2) the generic message is a
> real gap: an upstream 4xx reaches the chat as `Harness runtime execution
> failed` with no provider reason, which is why the quota read is the fastest
> diagnosis; (3) the rotation is the same two commands as above, and the proof it
> worked is a generation call (`/api/v1/models` and `/api/v1/auth/key` both answer
> 200 for a key with no free-tier requests left), followed by one settled turn.

---

## T-20 LiteLLM says "Hosted Langfuse tracing is disabled" and no trace lands

**Symptom.** The LiteLLM admin UI reports Langfuse tracing disabled, the Langfuse
traces list is empty (or frozen at some old date), and the app's Costs → Traces
panel shows nothing. Nothing else complains: chat answers, Flexprice still bills,
LiteLLM still meters. So the failure is invisible everywhere except the trace
store.

**Read it back in this order** (all three are independent, and the drift breaks
only the last two):

```bash
kubectl -n litellm get deploy litellm \
  -o jsonpath='{.spec.template.spec.containers[0].envFrom[*].secretRef.name}'; echo
kubectl -n litellm get cm litellm-config -o jsonpath='{.data.config\.yaml}' | sed -n '/callbacks:/,$p'
source deploy/litellm/helm-guard.sh
POD=$(litellm_proxy_pod kubectl litellm)   # deploy/litellm selector can land on the migrations pod — T-26
kubectl -n litellm exec "$POD" -c litellm -- sh -c 'env | grep -c "^LANGFUSE_"'   # 3, never print the values
```

**Mechanism — one helm list merge, not a credential problem.** The Langfuse
callback is configured in exactly two places: `deploy/litellm/values-base.yaml`
(fresh install, applied by `scripts/setup/s03-litellm.sh`) deliberately carries
only the Flexprice half — `- flexprice_callback.flexprice_logger` +
`- fleet_metadata.fleet_hook` and `environmentSecrets: [litellm-fleet-secrets]` —
because Langfuse itself needs the RustFS bucket that arrives with substrate.
`scripts/30-litellm.sh` then adds the third callback and
`litellm-langfuse-keys` with `helm upgrade --reuse-values -f
deploy/litellm/values-patch.yaml`. `values-base.yaml` is a **full** values set, so
any step-3 re-run replaces the release's user values with it and the langfuse half
falls off with it: `envFrom` loses the secret that supplies `LANGFUSE_PUBLIC_KEY`,
`LANGFUSE_SECRET_KEY`, `LANGFUSE_HOST`, and the rendered `config.yaml` loses
`- langfuse`. The two halves are the same list-merge, so an operator who restores
only the env (a `kubectl patch` of the deployment, or a `--reuse-values` that omits
`litellm-fleet-secrets`) gets a crashloop ("FLEXPRICE_API_URL and
FLEXPRICE_API_KEY are required", T-15.18) or env vars with no callback wired to
read them — either way tracing stays off.

The guard that was supposed to catch this read `helm get values` **after** the
upgrade, i.e. the values it had just replaced, so it never fired — and it only
warned. That is the actual defect: a silent, self-reinstalling off-switch.

**Fix (live, one command, no secret handling).** `bash scripts/30-litellm.sh` — it
mints `litellm-langfuse-keys` from `langfuse-stores` inline and re-applies
`values-patch.yaml`. Observed on 2026-11-24: helm revision 10, `envFrom` back to
`[litellm-fleet-secrets litellm-langfuse-keys]`, `config.yaml` callbacks
`flexprice_callback.flexprice_logger, fleet_metadata.fleet_hook, langfuse`, pod env
3/3 `LANGFUSE_*`; a facade run then produced four traces (`03:00:56Z–03:01:35Z`,
after the newest one had been sitting at 2026-11-21) and the proxy logged
`langfuse.py:530 - Langfuse Layer Logging - logging success` for each.

**Baked into the scripts.** `scripts/setup/s03-litellm.sh` now re-applies
`values-patch.yaml` itself whenever `litellm-langfuse-keys` exists in the cluster
(that existence is the signal that Langfuse was wired once; on a genuinely fresh
cluster the secret does not exist yet and step 5/5b does the full wiring), and
`scripts/verify-e2e.sh` §14 fails loudly on the two read-backs above — the same
reason §10 asserts `--upstream-timeout`: a class of failure whose only symptom is
an empty panel must not depend on someone opening the panel.

**Still open, and NOT this bug: traces carry no `userId`.** Every trace — including
the pre-drift ones — has `userId: null` while `sessionId`, `fleet_org_id` and
`fleet_project_id` arrive. Look at one trace's `requester_metadata.headers` and the
shape of the problem is visible: the actor's call reaches LiteLLM with baggage
`gen_ai.agent.name,gen_ai.conversation.id,a2a.task.id` and the headers
`x-fleet-org-id`, `x-fleet-project-id`. Those two headers are not propagated — they
are **literal per-tenant values** in the ModelConfig `defaultHeaders`
(`deploy/charts/kagent-tenant/templates/modelconfig.yaml`, fed by
`ci/values-fleet.yaml`), so no caller identity can ever ride that path. The channel
that could is the W3C baggage the Harness turns on with `OTEL_PROPAGATORS=
tracecontext,baggage` (`kagent-tenant/values.yaml` `harness.env`, the
`fleet_user_id` key defined in `packages/shared`), but the observed baggage out of
the actor contains only kagent's own `gen_ai.*`/`a2a.task.id` keys — the
`fleet_user_id` the BFF stamps on the controller request (`src/kagent/a2a.ts`
`a2aHeaders`) is not carried through to the LLM call, and
`deploy/litellm/fleet_identity.py` then has nothing to lift. Consequence: the app's
Costs → Traces panel, which queries `GET /api/public/traces?userId=<email>`
(`src/routes/orgs.ts`), returns empty even with tracing on; the Langfuse UI
(port-forward `svc/langfuse-web 3000`) shows the traces. Closing it is a propagation
change on the actor→proxy hop, not an environment variable, and §7's read-back now
reports the missing userId as an unmet item rather than letting an empty panel pass
as "no traces yet".

## T-21 Tenant naming: uuid slugs, three modes, and a shared namespace that must already exist

An org's cluster names used to be derived from the slug typed in the UI, and each org owned
a namespace plus a mostly-idle WorkerPool. Now `orgs.slug = orgs.id` (a server-minted uuid,
never asked for in the UI), and the mode is **detected** by `modeFor()` in
`apps/control-plane/src/onboarding/names.ts`: legacy (`slug !== id`, or a project whose
`agent_namespace` starts `org-`), shared (default), dedicated (`orgs.dedicated_pool`). The
name table is in [`SETUP-ENVIRONMENT.md`](./SETUP-ENVIRONMENT.md#tenant-naming-three-modes).
Nothing was backfilled: the three pre-uuid orgs keep their `org-<slug>` / `<slug>-agent-…`
names byte-for-byte.

**Symptoms that mean the mode is being mis-detected** — a chat turn 404s against the
controller, or onboarding reports a namespace that is not the one `helm -A ls` shows:

```bash
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$(kubectl -n flexprice \
  get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)" \
  psql -U flexprice -d fleet_control -tAc \
  "select o.slug, o.id, (o.slug = o.id::text) as uuid_slug, o.dedicated_pool, \
   coalesce(p.agent_namespace,'-') from orgs o left join projects p on p.org_id=o.id;"
```

(`slug` is text and `id` is uuid, so the comparison needs `::text`; `dedicated_pool` exists
only after the first boot of a BFF built from this tree — `src/db/client.ts` applies
`schema.sql` on startup, so an old pod reports the column as missing.)

`slug = id` and `agent_namespace = tenant-common` is a shared org: its agent is
`agent-<id>-worker-<uuid8>` **in `tenant-common`**, not `org-<slug>`. `scripts/fixes/_naming.sh`
prints the whole set; `test/naming-scripts.test.ts` fails if it ever disagrees with
`names.ts`, so re-run that test after touching either.

**"the shared tenant namespace is not provisioned — missing: …"** at org creation, or the
onboarding `namespace` step reporting `failed` with the same sentence, is not a bug:
`tenant-common`/`pool-common`/`sa-common` and their substrate credential gate are cluster
infrastructure from `scripts/setup/s07b-shared-tenant.sh`, and shared-mode onboarding
deliberately provisions nothing. Run that step. The create dialog stopped asking which pool a tenant
runs on, so in the one-harness form a 409 with this sentence means the caller **asked** to be shared
(`{"dedicatedPool": false}` — a script that wants the shared pool and must hear when it is absent);
an unasked create falls back to a dedicated pool on its own and says so in `setupNotes`. The step
**refuses to repair** a namespace that exists but lost its
`ate.dev/api-access` label — creating the missing piece would make a tenant the owner of
something its neighbours are running on.

Two defects found while writing the tests for this, both of the silent kind:

1. The shared-mode gate read `namespace.labels` instead of `namespace.metadata.labels`.
   `kubectl get -o json` puts labels under `metadata`, so the value was always `undefined`
   and **every** shared-mode org would have reported its own namespace as ungated and
   refused to onboard. `test/namespace-step.test.ts` drives the real step against fake
   `kubectl`/`helm` binaries precisely because that class of mistake is invisible in a type
   check: the interface simply had the wrong shape, and TypeScript was happy.
2. `scripts/fixes/t32-qoder-harness.sh` read the tenant Secret with `2>/dev/null`. A wrong
   Secret name — which is what a hand-derived name becomes after a naming change — produced
   an empty value, a skipped mint, a release applied without a live credential, and a
   **green** run. The agent then failed on its first turn, far from the cause. The scripts
   now source `_naming.sh`, `t32` requires `ORG_FILTER` (one operator PAT must not be seeded
   into every tenant's Secret, and in shared mode those Secrets sit side by side), and a
   missing Secret is an error.
3. **"+ New org" answers `{"error":"inconsistent types deduced for parameter $1"}`** — in
   both modes, so it is not the shared namespace. `orgs.id` is `uuid` and `orgs.slug` is
   `text`, and slug is now the id, so the insert binds one parameter to two columns:
   `VALUES ($1, $1, …)`. Postgres deduces a single type per numbered parameter and rejects
   it at parse time, before anything is written. Fix: `VALUES ($1::uuid, $1::text, …)` in
   `createOrg` and `ensureOrgById` (`src/db/orgs.ts`) — the same statement shape the upsert
   uses, so a resumed onboarding run hits it too. Reproduce/verify without a row:
   `PREPARE` the statement and `ROLLBACK` (see the block below).

```bash
# Both org-insert statements, type-checked by Postgres, writing nothing:
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$(kubectl -n flexprice \
  get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)" \
  psql -U flexprice -d fleet_control -v ON_ERROR_STOP=1 -tAc "
begin;
prepare o1 as INSERT INTO orgs (id, slug, name, dedicated_pool)
  VALUES (\$1::uuid, \$1::text, \$2, \$3) RETURNING id, slug;
execute o1('11111111-2222-3333-4444-555555555555', 'probe', false);
prepare o2 as INSERT INTO orgs (id, slug, name) VALUES (\$1::uuid, \$1::text, \$2)
  ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id, slug;
execute o2('11111111-2222-3333-4444-555555555555', 'probe');
rollback;"
```

The failure mode to keep in mind for shared mode is adoption, not collision: kagent resolves
`workerPoolRef`/`harnessRef` by name inside the namespace, and `helm upgrade --install`
matches a release by name — so two orgs whose names are not unique per org do not fail, the
second silently takes over the first's agents and Secret. That is what the `-<uuid8>` suffix
buys, and why offboarding a shared-mode org deletes by `fleet.local/org-id` with
`deleteAll` over every CR kind the chart renders (`test/offboarding.test.ts` pins that the
kind list still matches the chart, because a new kind with no entry there is a permanent
leak in a namespace that is never deleted).

## T-22 The wizard's step shows "running" forever and Retry changes nothing

**Symptom:** an onboarding step — usually **Create Agent**, because it is the longest one —
sits on *running* with `attempt 1` while the agents already exist in the namespace and are
`Ready`. Pressing Retry finishes the other steps and leaves that one spinning.

**Cause:** `runnableSteps` (`packages/shared/src/index.ts:236`) skips a step whose row says
`running`, because that row is a claim: *"an executor is writing this right now."* The claim
lives in a row, not in the process, so it outlives the process. The BFF is a single replica and
`scripts/fixes/rebuild-bff.sh` restarts it mid-step, so every redeploy during a long step
orphans that step permanently — and the same hazard applies to teardown, where the outcome is
infrastructure and spend left behind with no way to resume.

**Fix:** `runOrgOnboarding` now claims the org in-process (`activeOnboards`) and calls
`resetStaleOnboardStates` before running, which flips leftover `running` rows to `pending` so
the selector picks them up again. `runOrgOffboarding` had exactly this pair already
(`offboarding/run.ts:10-14,22-29`); this is the same mechanism, with the SQL shared through
`resetStaleStates(orgId, table)` in `db/onboarding.ts`. `POST /api/orgs/:id/onboard` answers
409 while a run is live in this process, so a double-click cannot drive two machines at once.
`test/onboarding.test.ts` pins both halves: a `running` row is not resumable, a `pending` one
is — that asymmetry is the whole reason the reset exists.

**Confirming it from the row:** the age of `updated_at` tells an orphan from a live step
without touching anything. A live step is being written; an orphan's timestamp predates the
current pod.

```bash
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$(kubectl -n flexprice \
  get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)" \
  psql -U flexprice -d fleet_control -c \
  "select step, status, attempt, updated_at, now()-updated_at as age, left(error,50) as err
     from onboarding_runs where org_id='<org-uuid>' order by updated_at"
kubectl -n fleet-system get pod -l app.kubernetes.io/name=fleet-bff \
  -o jsonpath='{.items[*].status.startTime}{"\n"}'
```

If the age is larger than the step could honestly take and the row is older than the pod, it is
an orphan: retry with a BFF that carries this fix, or unblock the single row directly —

```sql
UPDATE onboarding_runs SET status = 'pending', updated_at = now()
 WHERE org_id = '<org-uuid>' AND step = 'agent' AND status = 'running';
```

Every step is idempotent (fixed `idempotency_key`, apply/`kubectl wait`, find-or-create), which
is what makes re-entering a step safe; the reset is deliberately narrow — only rows in `running`,
never `failed`, so a real failure still reads as a failure.

---

## T-23 The wizard's Agent step says "skipped" for models I expected

**Symptom:** an org finishes onboarding with two agents in its namespace instead of six, the chat
dropdown offers only those two, and the **Create Agent** step reports them under *skipped*. Nothing
failed — there is no error row.

**Cause:** the org's agent restriction. `orgs.agent_ids` is a **restriction** on
`FLEET_MODELS`, and everything downstream reads the org through
`selectCatalog(config.modelCatalog, org.agent_ids)`: the workflow step renders a row's ModelConfig,
AgentTemplate, Agent, BYO Harness **and** its EgressPolicy only when that row is in the org's
catalog; the agent step waits only on those; `GET /models` and the A2A facade resolve only those, so
a turn asked for a declined model is refused with `400 unknown_model` rather than 404ing against a
name the namespace never had. An experimental row also lands in *skipped* (rendered, not waited on),
which is the other half of the same column — check which one applies before assuming a defect.

**Fix / read it back:** the selection is **create-time only** (operator decision), so there is no UI
to change it; a live org is changed by `scripts/fixes/t26-tenant-model-catalog.sh` for the
non-BYO rows and `t32-qoder-harness.sh` for qoder:

```bash
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$(kubectl -n flexprice \
  get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)" \
  psql -U flexprice -d fleet_control -c \
  "select name, agent_ids, array_length(agent_ids,1) as n from orgs order by created_at"
```

`{}` (zero rows) is **not** "nothing selected" — it is the whole catalog, which is what a create that
sends no `setup` stores — that is the API/script path (`scripts/tenant-onboarding.py`, an operator's
curl), not the dialog — and what every org predating the feature already holds. That is why
"everything" is the safe default for those orgs: a model added to `FLEET_MODELS` afterwards still
reaches them. The New-organisation dialog no longer offers a row list at all — one harness × model
plus the plugin ticks derive exactly **one** row (`{agentIds: [<derived>]`), which is why a fresh org
now shows `n = 1` here and *skipped* for the rest of the catalog. An explicitly empty selection is still
unsubmittable, because an empty list means unrestricted server-side — the opposite of the intent.

**Why the LiteLLM allow-list still looks too wide:** `key.ts` and `project.ts` mint the team and key
against the **full** catalog by design. A declined model is unreachable because no Agent exists for
it, and granting one back later then costs no LiteLLM round-trip.

**Two drift guards, both loud:** a create that names an id the cluster does not have is a `400`
listing both the unknown ids and the valid ones (the dialog cannot produce that mistake any more:
`GET /api/onboard/create-options` hands it `selectCatalog()`'s live rows, so a stale fixed list is no
longer a thing to track — the 400 is for `scripts/tenant-onboarding.py` and an operator's curl).
And `apps/control-plane/test/catalog-scripts.test.ts`
asserts `scripts/fixes/_catalog.sh` — the bash mirror of the same rules — produces the values
document `tenant-values.ts` renders, because a sync script that read `FLEET_MODELS` alone would
re-provision exactly the agents this selection removed.

## T-24 Flexprice 404 — "No subscription line items found for matched prices" (wallet never drops)

**Symptom:** every usage-invoice call for an org — `POST /v1/invoices/preview` with the
subscription id, the offboarding cancel with `cancel_immediately_invoice_policy=generate_invoice`,
and the period-end finalize — answers
`404 {"code":"not_found","message":"No subscription line items found for matched prices"}` once
`fleet.actor_compute` events exist. The events themselves ingest with 202, yet the wallet balance
never moves. Offboarding's `isAlreadyGone` swallows any 404 (`offboarding/steps.ts`), so teardown
looks clean while the final invoice was never produced.

**Cause (verified live):** a subscription's line items are **snapshotted from the plan's prices at
create time**, never resolved at usage time. Orgs sat on "LiteLLM AI Usage — Payg", whose only
INR/MONTHLY rows were the retired ₹83 `LLM Passthrough Cost (INR)` and the amount-0
`LLM Token Credits (INR)`; the only `actor-compute` USAGE price on the database belonged to a stray
"test" plan. So `fleet.actor_compute` usage matched a meter with a price but no subscription line
item → 404. The T-06 400 "No prices match the subscription criteria" is the same mechanism at
subscribe time; this 404 is its sibling at bill time.

**Fix (new orgs only, operator decision):** the onboarding `plan` step now ensures
**`Software Factory Usage - Payg`** with all three components — `Platform Fee (Credits)` FIXED 0
(launch month), `AI Usage (Credits)` USAGE 1 on `ai-llm-token-credits`, `Fleet Compute (Credits)`
USAGE 1 on `actor-compute-credits` — **FLAT_FEE**, so the sweeper's fractional
`compute_credits` = stream-seconds/100 bills to the paisa (a 23 s turn = 0.23 credits = ₹0.23;
₹1/credit is the same ₹0.01/second and the UI reads "₹1 / 1 units" exactly like AI Usage) —
all INR/MONTHLY, prices backdated to `PRICE_START`. A new org's
subscription snapshots **3** line items, so cancel-with-invoice produces the usage invoice and the
wallet debit lands at finalization. Existing orgs keep their old line items **by design**: Flexprice
offers no subscription price-update path, and the retired rows bill nothing (the ₹83 sums a field
that no longer carries data; the amount-0 row bills 0). Exception made 2026-12-06: the one live
demo org still 404ing was re-subscribed by hand (`POST /v1/subscriptions/:id/cancel` with
`cancellation_type: "immediate"` + invoice policy `skip`, then POST a new sub on
`Software Factory Usage - Payg` — `billing_period` and `currency` are required on create), and the
chain verified end to end — 3 snapshotted line items, a bulk-posted 120 s + 53-credit pair rolled
up, and `/v1/invoices/preview` answering `total 54.2 = 53 × 1 + 120 × 0.01`. Re-done the same
evening after the FLAT_FEE reprice: a 23 s event previewed `Fleet Compute quantity 0.23 →
amount 0.23`.

**Invariant on this plan:** 1 token credit = 1 credit = ₹1. The AI Usage row prices the metered sum
1:1, and the fleet-local callback posts `token_credits` at that scale (`FLEXPRICE_CREDIT_SCALE=1` in
`deploy/litellm/values-base.yaml`). The shared callback file still **defaults to the 100 scale** the
managed readers (`services/billing/src/usage-debit-job.js`, `flexprice-reads.js`) divide by, so the
symphony stack is behavior-identical. Mixing the scales is the failure mode to watch: 100-scale
events at amount 1 bill 100x the intent; a scale-1 event stream on the managed debit job under-bills
100x. Fleet Compute sums `compute_credits` (= stream-seconds/100, carried as a FRACTION — a 23 s
turn posts 0.23 and pays ₹0.23) at ₹1 per credit; the price row is therefore **FLAT_FEE**, not
PACKAGE: PACKAGE bills whole packs and ceilings any partial credit (measured live: quantity 2.5
charged as ₹3), which would silently floor-bill every short turn to a ₹1 minimum. FLAT_FEE charges
amount × quantity with per-line rounding at INR currency precision (paise). Same
₹0.01/second = 36 credits per actor-hour, expressed in credit units. The credits meter is a
distinct name (`actor-compute-credits`, not a re-created `actor-compute`) because
`PUT /v1/meters/:id` only edits filters — an aggregation field can never be changed in place, and
a same-name reuse pointing at `duration_seconds` would bill ₹1/second, 100x the intent. The sweeper
keeps emitting `duration_seconds` for the costs breakdown and the legacy seconds-summing rows.

**Wallet recharge = invoiced top-up:** onboarding recharges with
`PURCHASED_CREDIT_INVOICED` (clients/flexprice.ts) so every credit purchase carries an invoice, and
`scripts/seed-flexprice.sh` upserts `invoice_config.auto_complete_purchased_credit_transaction=true`
to FINALIZE+pay it in one shot — fleet-local runs no gateway, and an invoiced top-up without that
flag is exactly how a `Payment status PENDING` one-off ("Purchase N Credits") gets left in the
invoicing list. `PUT /v1/invoices/:id/payment {"payment_status":"SUCCEEDED"}` settles such an
invoice by hand. The seed also fills `wallet_topup_config.min_topup_amount_per_currency.INR` (a
fresh environment ships USD only). Wallets themselves are already `PRE_PAID` at create
(`createWallet` body); the UI "Wallet configuration" page reads the two settings above.

**Separate gotcha — invoices and usage read ZERO even after events landed:** the rollup consumer for
the BULK path never ran. Measured on the live cluster: the `flexprice` namespace has **no app
ConfigMap** — the containers read the image's baked `/app/config/config.yaml` with `FLEXPRICE_`-prefixed
env overrides — and the baked config ships `meter_usage_tracking.enabled: true` (topic `events`) but
`bulk_meter_usage_tracking.enabled: false`. Every fleet event arrives via `/v1/events/bulk` onto
`events_bulk`, so nothing subscribed: `/v1/events/usage` (which computes live from the events store)
showed 15.187 s while `meter_usage` in ClickHouse stayed empty and invoice lines read zero. Repair
(applied 2026-12-06; durable in `deploy/flexprice/helm/values-kind.yaml` + `compose.yaml` as
`FLEXPRICE_BULK_METER_USAGE_TRACKING_ENABLED` — the chart has NO `bulkMeterUsageTracking` value, so
the env override is the only lever):

```bash
kubectl -n flexprice set env deploy/flexprice-consumer FLEXPRICE_BULK_METER_USAGE_TRACKING_ENABLED=true
kubectl -n flexprice rollout status deploy/flexprice-consumer
```

Two more measured rules of the same gap: the `v1_bulk_meter_usage_tracking` group starts at the
LATEST offset, so events ingested before the consumer ran never re-enter the rollup — post fresh
usage (dedup is at the `event_id`, so re-posting an already-ingested id is dropped, not double-billed);
and `meter_usage` rows are keyed by the event's **`external_customer_id` string**, so the event must
carry the customer's `external_id` (the org id onboarding sets) or the invoice matches nothing even
after a successful rollup. Cancel policies are spelled `generate_invoice` | `skip` — `no_invoice` is
a 400.

---

## T-24 "I used BYOK — why isn't it using my key?"

**Symptom:** a tenant pastes its own OpenRouter key into the **Credentials** tab, the tab
confirms it saved, and the next chat turn still fails with a platform-credential error
(`OpenAIAuthenticationError`, or OpenRouter's free-models-per-day cap) — the org's own key is
never presented to the vendor.

**Cause:** storing a credential and routing on it are two different things, and for the whole
life of the feature only the first existed. `POST /api/orgs/:orgId/secure-credential` wrote one
byte into the tenant's Secret (`OPENROUTER_API_KEY`) and nothing anywhere *read* it back. Every
`openrouter/*` catalog row is a LiteLLM **alias**, so the run dialed the tenant's LiteLLM with
the inert placeholder and LiteLLM dialed OpenRouter with the platform key in
`secret/litellm-fleet-secrets`. A BYOK tenant kept paying on — and failing on — a credential it
never supplied. `source: 'tenant'` was answering "is a byte written", which is why the UI could
honestly say *saved* about a write-only key.

**The reader is the proxy, not the sandbox.** An Actor container env may never hold a vendor key
(model-generated code reads `process.env`), and a harness that dials openrouter.ai directly loses
the `flexprice_callback`: no `ai.usage` meter row, no credit-rate entry, no Langfuse trace. That
direct-dial `EgressPolicy` design was built, reviewed, and is now the rejected approach. What
replaced it resolves the key **inside LiteLLM**:

```
byok-<orgToken>                                ← one credential row in the proxy's encrypted store
<orgToken>/openrouter/<author>/<model>         ← one deployment row per catalog alias (orgToken =
<orgToken>/openrouter/<author>/<other>            8 hex of the ORG UUID), every one naming it
```

The tenant's `ModelConfig` asks for that prefixed name. `PatternMatchRouter.route()` matches with
`re.match` — anchored — so the platform's `openrouter/*` can never see a prefixed request and no
other org's row can answer one; the row's `litellm_params.model` is the bare alias, so the vendor
sees `openrouter/<author>/<model>` and never the token. No `team_id`, no `access_groups`:
team scoping was the planned mechanism and **LiteLLM 1.108.14 refuses it on the OSS build**
("You must be a LiteLLM Enterprise user"), and the shared-alias + access-group fallback let one
org's literal row answer for them all. Every one of those falsifications is reproduced by
`deploy/litellm/scripts/byok-probe.py`, which is also the pre-flight for this feature.

Not one wildcard deployment per org, despite how it reads: a `*` in `model_name` is **expanded** by
`/model/new` into one row per catalogued upstream model with the provider segment dropped, so the
prefixed name the agent dials never comes into existence (this is what the first live wiring caught
— `wired: false`, `failed`, "no deployment under … resolves to it"). A `*` is only legal in a key's
**grant** list. Two more live facts on 1.108.14: `/model/delete` takes `{"id": …}` and nothing else
(`{"model_name": …}` is a 422), and one delete under a prefix has been seen to clear its siblings
while the later calls answer 400 — so `unwireOpenRouter` decides from a re-list, not from a status
code, and each call rides a router reload that takes tens of seconds.

**Four things must ALL hold.** `GET /api/orgs/:orgId/secure-credential` reports each one
separately, and the tab only says "in use" for the last:

| Field | Means | If it is wrong |
|---|---|---|
| `mode` | `pasted` / `workspace` / `none` — whose key the org's rows resolve to, read from the proxy's `credential_info` | `none` = nothing is wired, whatever the Secret says |
| `wired` | at least one deployment row under `<orgToken>/openrouter/`, **all** of them naming `byok-<orgToken>`, **and** that credential exists | a row naming a deleted credential is a route that cannot authenticate — never claim `wired` on one half |
| `mintable` | `secret/litellm-fleet-admin` in ns `litellm` holds an ORGANIZATION-scoped `OPENROUTER_MANAGEMENT_KEY` | `false` ⇒ the "mint a workspace key" button is not offered, because it would fail on the click. An *inference*-scoped key is refused by the workspace API |
| `source` | `'tenant'` / `'platform'` / `'none'` — where the bytes came from | kept for qoder, whose path is still an `EgressPolicy` substitution |

**Fix / read it back:** the Credentials POST calls the same `wireOpenRouter()` that
`scripts/fixes/t36-openrouter-byok.sh` drives, so a mid-life paste wires live tenants without a
full catalog sync. It stores the credential, creates the rows, grants each project key the
org's pattern, then upgrades each release with **only the model names moved** — `helm get values`
read back and `mergeByokModels` selecting the `model` field out of it, so a canary Harness image,
a hand-added egress destination, or a model row the tenant never provisioned survive a credential
paste (t26's lesson, recorded in that script's header):

```bash
# What the cluster thinks, per org, writing nothing:
bash scripts/fixes/t36-openrouter-byok.sh --status
#   {"status":"workspace","wired":true,"mintable":true,"legacy_secret_key":true,
#    "legacy_key_family":"sk-or-…","release":"tenant-common/kagent-60c90971","rows_asking_prefix":"3"}
# `legacy_secret_key: true` is the old paste still sitting in the tenant Secret, and the family names
# what it actually is: a live run on 2026-12-07 reported `pt-…` — a LiteLLM token in the vendor field,
# which wire mode then refuses rather than storing. `rows_asking_prefix` being 0 while `wired` is true
# is the exact bug this page is about — a key that exists and is never used.

# One tenant, or every tenant. Idempotent; it prunes the legacy Secret key only after the proxy
# confirms the wiring, and MINT=1 asks the platform to create the org's workspace and key.
ORG_FILTER=<org-slug> MINT=1 bash scripts/fixes/t36-openrouter-byok.sh

# The proxy's own answer (values are masked by the endpoint; never paste the response into a log):
# note the explicit pod + container: `exec deploy/litellm` without -c can land on the
# migrations pod, whose /python has no litellm callbacks loaded (T-26).
source deploy/litellm/helm-guard.sh
POD=$(litellm_proxy_pod kubectl litellm)
kubectl -n litellm exec "$POD" -c litellm -- python -c "…GET /credentials/by_name/byok-<orgToken>…"
kubectl -n litellm port-forward svc/litellm 14000:4000 &
curl -s -H "Authorization: Bearer $MK" "localhost:14000/model/info?page_size=500" \
  | jq -r '.data[].model_info.id, .data[].model' | grep -c "^<orgToken>/openrouter"
```

Outcomes: `wired` (routed), `skipped` (no catalog row this org dials by a prefixed name — only an
`openrouter/…` alias on a BYO-capable runtime is, so a catalog of qoder or bare-vendor models has
nothing to wire; or the pasted value
is not an OpenRouter key at all; or nobody
pasted a key and `MINT=1` was not set / no management key exists), `unowned` (the proxy state is
right but no Helm release matches what this org's rows derive — it refuses rather than writing one
org's objects under another's decorations), `failed` (which half did not happen: stored-but-
ungranted and accepted-but-unrouted need different fixes).

**Two adjacent traps:**
- *A pasted trailing newline reads as a bad key.* The stored value becomes
  `Authorization: Bearer <key>` on the upstream call, and a newline inside a header makes aiohttp
  refuse the request ("Forbidden control character detected in headers") — an error that names
  nothing about the paste. The route trims before storing; if you patch a Secret by hand, use
  `printf '%s' "$KEY" | base64`, **never** `echo` (T-02 documents the same class).
- *Which key was refused.* A 401 on a wired BYOK turn is the org's own key — check it at
  openrouter.ai/settings/keys. A 401 on a `source: platform` turn is `secret/litellm-fleet-secrets`
  `OPENROUTER_API_KEY` (rotate it and restart the proxy); that read exactly this way when the
  platform key expired cluster-wide on 2026-12-06. `providerCredentialAdvice()` in
  `src/a2a/contract.ts` says which of the two to fix, and only for a credential-shaped reason
  (401/402/`insufficient quota`/…), never for an unrelated crash.

**Whose key was dialed is a queryable fact, not an inference.** The proxy writes the credential it
used into the spend row, so the answer survives the call and does not depend on the vendor:

```bash
PGPW=$(kubectl -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d litellm -tAc \
  "select status||' | '||model_group||' | '||model||' | '||left(request_tags::text,120)
     from \"LiteLLM_SpendLogs\" order by \"startTime\" desc limit 3;"
```

`request_tags` carrying `Credential: byok-<orgToken>` is the org's key; the absence of that tag with
`model_group` still prefixed means the row exists but resolved to no credential. `model_group` is the
*requested* (prefixed) name and `model` the bare upstream alias — seeing the pair is the cheapest
confirmation that the org token never reached openrouter.ai. A 200 on a prefixed call is also proof
when the platform key is dead: it can only have come from the tenant's own credential.

**The billing consequence is the opposite of the rejected design:** a BYO turn still transits the
proxy, so the Flexprice callback fires, the team budget accrues, and `fleet.actor_compute` is
metered as before. One thing did break on the way and is fixed in `flexprice_callback.py`: the
callback keys the rate card on `model_group` — the *requested* name — so a prefixed name misses the
card and a `:free` route prices at the provider default while the meter row reads `ZeroSpend`.
`catalog_model()` strips the `^[0-9a-f]{8}/` token before pricing, and
`deploy/litellm/test_flexprice_callback.py` pins it. Rollback of a wired org is
`helm rollback <release> -n <namespace>` (one revision per org the script touches); the credential
row itself is retired by offboarding (`unwireOpenRouter`: deployment → OpenRouter key → workspace →
credential) or replaced by re-running with a new key.

**Script:** `deploy/litellm/values-base.yaml` (`store_model_in_db`) ·
`scripts/setup/s03-litellm.sh` (`LITELLM_SALT_KEY`, empty `secret/litellm-fleet-admin`) ·
`scripts/fixes/t36-openrouter-byok.sh` (`--status`, `ORG_FILTER=<slug>`, `MINT=1`) ·
`deploy/litellm/scripts/byok-probe.py` (the pre-flight that falsified team scoping) ·
tests: `apps/control-plane/test/openrouter-byok.test.ts`, `test/render-tenant-values.test.ts`,
`deploy/litellm/test_flexprice_callback.py`, chart guards in
`deploy/charts/kagent-tenant/ci/values-invalid.yaml`.

## T-25 `scripts/30-litellm.sh` ends in `UPGRADE FAILED: Pending termination: 1`, and the new pod never goes Ready

**Symptom:** step 3 prints `configmap/litellm-callback configured`, the helm chart pulls fine,
then exits `level=WARN msg="upgrade failed" ... resource Deployment/litellm/litellm not ready.
status: InProgress, message: Pending termination: 1`. `helm -n litellm list` shows the release as
`failed` on a new revision. `kubectl -n litellm get pods` shows the OLD pod still `1/1 Running`
(chat keeps working) and the new pod `0/1 Running` with `RESTARTS` climbing. `kubectl logs` on the
new pod returns **nothing at all**, which reads like a crash and is not one.

**Cause: the boot legitimately takes longer than the chart's startup probe allows.** The
litellm-helm pod template ships `startupProbe: failureThreshold 30 × periodSeconds 10` = **300 s**,
and two things on this kind node eat that:

- the `litellm-migrations` Job runs concurrently and holds the schema path. Until it logs
  `LiteLLM: Setup complete.` the proxy waits, and that Job alone measured ~12 min here (220 Prisma
  migrations to reconcile, `--reuse-values` re-triggers it). Check `kubectl -n litellm get jobs`
  before blaming the Deployment;
- a cold `import litellm` in that image measured **52.7 s** wall against 16 s user time — i.e. most
  of it is I/O wait for the image/page cache, and the same node was returning
  `ServiceUnavailable` from `metrics.k8s.io` at the time. Boot is slow when the node is busy, not
  when the config is wrong.

So kubelet kills a container that was minutes from serving, and `kubectl logs` is empty because
LiteLLM prints only once uvicorn binds. `Pending termination: 1` is the old pod still draining.

**Rule out your own change before retrying anything.** Two cheap probes settle it. Name the proxy
pod rather than `deploy/litellm`: the chart labels the migrations pod identically, so the bare
selector resolves to it about half the time and answers `container litellm is not valid for pod
litellm-migrations-…` (or, without `-c`, silently inspects the wrong `/callbacks`):

```bash
source deploy/litellm/helm-guard.sh && POD=$(litellm_proxy_pod kubectl litellm)
# 1. does the callback code work in the RUNNING interpreter? (imports, policy parse, a verdict)
kubectl -n litellm exec "$POD" -c litellm -- sh -c \
  'PYTHONPATH=/callbacks /app/.venv/bin/python3 -c "
import topic_guardrail as tg
p=tg.parse_policy(open(\"/callbacks/topic-policy.json\").read(),\"x\")
print(tg.__name__, \"ok\", len(p.allow), len(p.block), p.verdict(\"fix the login form on the page\"))"'
# 2. is the file set mounted at all? (a missing module WOULD be a real crash)
kubectl -n litellm exec "$POD" -c litellm -- sh -c 'ls /callbacks'
```

If (1) prints, the code is fine and the failure is timing. Also confirm Postgres is not the
bottleneck — `max_connections` 100 / 40 used / 0 ungranted locks means it is not:

```bash
kubectl -n flexprice exec -c psql flexprice-postgresql-0 -- env PGPASSWORD=flexprice123 \
  psql -U flexprice -h flexprice-postgresql.flexprice.svc.cluster.local -d litellm -Atc \
  "select current_setting('max_connections')||'/'||(select count(*) from pg_stat_activity)||' used, '||(select count(*) from pg_locks where not granted)||' waiting'"
```

**Fix:** wait for the migrations Job to complete, then let one attempt run past the probe budget by
raising only the budget (this changes nothing about the proxy's behaviour):

```bash
helm -n litellm upgrade litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 \
  --reuse-values --set startupProbe.failureThreshold=90   # 15 min
kubectl -n litellm rollout status deploy/litellm --timeout=15m
```

A `failed` revision is not sticky: the Deployment manifest was already applied before the wait
timed out, so the next `helm upgrade` supersedes it — no `helm rollback` needed, and rollback would
throw away the values you were trying to land.

**Do not** scale the old pod down to "make room": it is the only thing serving chat, and on this
node a second cold LiteLLM import is the expensive part either way. The pod is `requests.memory:
1Gi` with no limit (see values-base.yaml) precisely so the kernel can evict it last rather than OOM
it; there is no capacity problem to solve here.

## T-26 A `TOPIC_GUARDRAIL_*` (or any `envVars`) change fails with `Job.batch "litellm-migrations" is invalid: spec.template: … field is immutable`

**Symptom:** `helm -n litellm upgrade … --reuse-values -f deploy/litellm/values-patch.yaml`
exits `UPGRADE FAILED: server-side apply failed for object litellm/litellm-migrations batch/v1,
Kind=Job: Job.batch "litellm-migrations" is invalid: spec.template: {…}: field is immutable`. The
error dumps the whole pod spec, including your env. `helm -n litellm history` marks the revision
`failed` — **and yet `kubectl -n litellm exec <new pod> -- env | grep TOPIC_` shows the new
values.** The rollout half-succeeded, which is what makes this so confusing: the release says the
change did not apply, the pods say it did.

**Cause: litellm-helm renders the `envVars` map into TWO kinds.** The proxy Deployment, and the
`litellm-migrations` Job (`prisma_migration.py`), whose pod template carries the same env — visible
in the rejected spec above as `FLEXPRICE_CREDIT_SCALE`, `PYTHONPATH` and every `TOPIC_GUARDRAIL_*`.
Kubernetes forbids changing `Job.spec.template` on an existing Job (the field is immutable by
design), the apply is rejected, and Helm had already sent the Deployment. So the flag change lands
and the release is marked failed by the *other* workload.

**Fix — delete the finished one-shot before upgrading.** `scripts/30-litellm.sh` and
`scripts/setup/s03-litellm.sh` now source `deploy/litellm/helm-guard.sh` and call
`clear_stale_migration_job kubectl litellm` ahead of `helm upgrade`; the chart recreates the Job as
part of the same upgrade:

```bash
source deploy/litellm/helm-guard.sh && clear_stale_migration_job kubectl litellm
```

The guard only deletes a job whose `.status.succeeded` is `1`. A failed or still-running migration
is left alone on purpose: cancelling a real schema failure to make a deploy script green trades a
visible problem for a silent one.

**Note the difference from T-25.** T-25 is a `--wait` *timeout* (the Deployment never became Ready
in budget) and its fix is `startupProbe.failureThreshold`. This one is an *apply* rejection
(immediate, mentions `batch/v1`), and its fix is deleting a Job. Both leave the release
`failed`, so read which object the error names before choosing.

**Sibling trap in the same file:** `litellm_proxy_pod` (also in `deploy/litellm/helm-guard.sh`).
Because the chart labels the migrations pod `app.kubernetes.io/name=litellm` as well,
`kubectl -n litellm logs|exec deploy/litellm` resolves to the wrong pod about half the time — with
`-c litellm` it errors (`container litellm is not valid for pod litellm-migrations-…`), and without
`-c` it silently runs against the migrations container, which mounts `/callbacks` too. Both readings
are wrong answers, not crashes: the "my callback is missing / never logged" investigation starts
here. `scripts/30-litellm.sh --callbacks-only` uses the helper; so does the log grep in
SETUP-ENVIRONMENT.md.

`test_litellm_values.py::TestUpgradeGuard` pins that both upgrade callers clear the job **before**
their `helm upgrade` line and that neither waits only 180 s on a boot that measures longer.

## T-27 An org's Flexprice wallet is at zero and LiteLLM still accepts every key

**Symptom:** `real_time_credit_balance` is `0` (or negative) and the org has kept spending, yet
`curl` against the proxy with a key from that org still returns a completion, and
`GET /team/info?team_id=<project>` says `"blocked": false`.

**Cause: nothing in this stack has ever written a block onto LiteLLM.** Flexprice's own
`wallet.alert` path cannot be wired — `webhook.tenants: {}`, the ConfigMap that would render it is
gated on `{{- if not .Values.env }}` while both deployments set `.Values.env`, `GET /v1/webhooks`
404s, and `svixConfig.enabled: false` means there is no signature to verify (T-04 is the same build
splitting free/enterprise oddly: `tags` 403s while `metadata` does not). The enforcement layer that
replaces that path is `services/flexprice-litellm-sync`: a **stateless reconcile** that blocks each
of a broke org's project teams with `POST /team/block` (team_id = project_id, verbatim — the same uuid
`onboarding/steps/project.ts` minted), blocks every active key of that project with `POST /key/block`,
and lifts both on a live positive balance. If the pod is not installed, or `FLSYNC_MODE` is
`shadow`/`off`, then by design nothing is written.

**Read the tick before changing anything.** The service persists nothing, so its stdout is the audit
record — one JSON line per event:

```bash
kubectl -n fleet-system logs deploy/flexprice-litellm-sync --tail=40 | jq -c 'select(.event=="tick")'
kubectl -n fleet-system port-forward svc/flexprice-litellm-sync 4060:4060 &
TOKEN=$(kubectl -n fleet-system get secret flexprice-litellm-sync-env -o jsonpath='{.data.FLSYNC_ADMIN_TOKEN}' | base64 -d)
curl -s localhost:4060/admin/state -H "authorization: Bearer $TOKEN" | jq
curl -sX POST localhost:4060/admin/tick -H "authorization: Bearer $TOKEN" | jq
```

`would_block` with `blocked: 0` means shadow (it is telling you what enforce would do). A
`skipped_unknown` / `flexprice_unreachable` / `litellm_unreachable` reason means the pass wrote
nothing **because it could not read** — that is the intended fail-open, not a bug: a failed read must
never move a block in either direction. `skipped_foreign` means the team was blocked by a human and
this service will not lift it; `key_skipped_foreign` is the same rule one level down, on a key row.
`skipped_inactive` means the org row is not `active`. The team counters and the `keys_*` counters are
separate because they are separate writes: `blocked: 1, keys_blocked: 9` is one team call and nine key
calls, and `key_scan_failed` / `key_scan_truncated` / `key_index_failed` say which half of the sweep
did not run.

**Install it (opt-in, shadow by default, never escalated by the script):**

```bash
bash scripts/60-flexprice-litellm-sync.sh     # builds fleet-flsync:local, assembles the Secret from
                                              # the sources that already own each value, applies
```

**Probe before enforce — `services/flexprice-litellm-sync/probe.js`.** Every claim about this LiteLLM
build (`1.109.1`, image tag `lts`, **no digest pin** — so a re-apply can silently run different bytes
than the ones that were probed) is a hypothesis until that script runs against the deployed proxy, and
the unit tests do not answer it: they pin the code's behaviour against fakes, not the proxy's.

| Gate | Question | What a NO changes | Live status |
|---|---|---|---|
| A | Are `/team/block` + `/team/unblock` callable on this build, or T-04's Enterprise 403? | Per-key `/key/block` is the other level, and the sweep below issues both | ✔ YES 2026-12-09 — both answered 200; `blocked` flipped `f→t→f` on the team row, no 403 |
| **C** | Does `/team/unblock` restore a key that `/team/block` stopped? | **HARD STOP — do not enforce.** Nothing else in fleet-local can lift a block, so a one-way block is an outage this service caused and cannot undo | ✔ YES 2026-12-09 — the same key: 401 `Team=… is blocked` while blocked, 200 completion after the recovery tick lifted it |
| D | Does `/team/info` report `blocked` **and** `metadata`? | No read-back → recovery has no index → block-only, unblock becomes an operator call | ✔ YES 2026-12-10 — both fields readable on a team and on a key (`/key/info` answers the same pair), which is what `writeMarker`/`writeKeyMarker` merge against. **Read the shape though:** this route answers the WRAPPER `{team_id, team_info, keys, team_memberships}`, and `blocked`/`metadata` live on the nested record while `team_id` is ALSO on the wrapper — selecting on `res.team_id` yields an object where `blocked` is `undefined`, so a blocked team reads as live and the marker merge rebuilds metadata out of nothing. `teamInfo` prefers the record that carries state (src/litellm.js, tested against both shapes) |
| **D2** | Does the `fleet_block_reason` marker survive write → read → delete? | **Attribution is lost → ship block-only.** An unattributable auto-lift is the one thing this service must never do | ✔ YES 2026-12-09 — `"org_wallet_zero"` readable while blocked, absent after the unblock. Same on the key level 2026-12-10: `/key/update` → `/key/list?return_full_object=true` round-trips it |
| E | Is a key minted **after** the block also refused? | The team row alone would be the guarantee; the per-key sweep is then belt-and-braces | ✔ YES 2026-12-10 — minting under a blocked team succeeded (200) and the first call with that fresh key was refused `Team=… is blocked`, so the team check is what enforces |
| F | Seconds from block to refusal (does the key cache hold it open)? | That number is the real enforcement lag; raise the cadence, and say so to the customer | ✔ ~0.4 s 2026-12-10 — first call after `/key/block` refused at +355 ms, and after `/team/block` on the next attempt. No key-cache hold worth a cadence change |
| G | Does `/key/block` accept a `/key/list` **hash**? | The sweep would need plaintext keys, which never leave mint time | ✔ YES 2026-12-10 — `/key/block` and `/key/unblock` both answered 200 taking the `token` hash from `/key/list`, and the key row's `blocked` flipped with it |
| H | Does `POST /v1/alerts/search` answer on this Flexprice build? | `FLSYNC_DETECT=scan` (O(orgs) reads per tick, still correct) | ✔ YES 2026-12-09 — `alerts` mode found the pre-existing in-alarm orgs (once the egress rule below was fixed; it timed out before that) |
| I | Does crossing zero actually create an `in_alarm` row? | `FLSYNC_DETECT=scan` — alerts only narrow candidates either way, so this never blocks wrongly | ✔ YES 2026-12-09 — a DEBIT to −25 landed an `alert_logs` row (`wallet/in_alarm`) ~100 s later, with **zero rows in `alert_settings`** and `wallets.alert_state` still `ok` |
| J | Is an alert row resolvable cust → `external_id` → org uuid? | Alerts cannot be attributed, so `DETECT=alerts` silently blocks nobody | ✔ YES 2026-12-09 — the in-alarm wallet resolved to org `6174fbea…` (chal) and its team was the one blocked |

Read-only gates (D, H, I, J) run with no flags; the write gates need `--new-team` (a throwaway team,
deleted at the end) and the enforcement gates need `--chat` plus `PROBE_MODEL`. Exit code is non-zero
on any FAIL, and a run where C reports SKIP prints the hard stop rather than looking like a pass.

**MEASURED — end to end on kind (2026-12-09, `enforce`, live proxy + live Flexprice).** The whole
chain works, and it works *silently* when either half of the install is wrong, so these are the two
lines to read before concluding the service is healthy:

- The pod would not start at all: `runAsNonRoot: true` against an image whose `USER node` is a name
  is unverifiable, so kubelet answers `CreateContainerConfigError` and the entrypoint never runs —
  no log line, only a `rollout status` timeout. Fixed by a numeric `runAsUser: 1000`.
- Every tick timed out with `reason: flexprice_unreachable` / `AbortError` at stage `candidates`,
  while the pod sat Ready and LiteLLM answered fine. The egress policy named `:80`, which is
  `Service/flexprice-api`'s port, but the proxy's container listens on 8080 and kindnet matches the
  post-DNAT destination — a **drop**, so it looks identical to an upstream outage. Fixed by naming
  both ports.
- **The latency budget, measured:** debit → `alert_logs` row ≈ 100 s (the EE wallet worker, with no
  `alert_settings` row configured — so do not watch `wallets.alert_state`, it stayed `ok`), then
  alert row → block ≈ one tick (`FLSYNC_TICK_SECONDS`, 300 s by default, or zero via
  `POST /admin/tick`). Plan on ~7 minutes worst case, and say that number to a customer before
  enforcing.
- The block now has **two levels**: the team row (which is what actually refuses a call — gate E) and
  every project key under it, blocked and marked individually. A tick whose wallet says stop reports
  `blocked` per team plus `keys_blocked` per key, and an operator reading only `blocked` would miss
  that the org's nine key rows are the ones the console shows as down.

**The key-level sweep, and the four API facts it rests on** (all measured on `1.109.1`/`lts`,
2026-12-10, and all four are the kind that fail by reporting success):

- `/key/list` **defaults to `size=10`** and paginates (`total_pages`), so an un-paged read of an
  eleven-key project silently sweeps ten of them. `src/litellm.js` asks for `size=100` and follows
  `page` to a cap of 5; past the cap the sweep records `key_scan_truncated` rather than pretending
  the project was covered.
- `/key/list` answers **bare hash strings** unless `return_full_object=true`. A string row has no
  `blocked` and no `metadata`, which is the difference between "this key is ours to lift" and a
  guess — so the sweep always asks for the object, and a row that still arrives as a string is read
  as *not blocked* (a redundant write at the block step, a skip at the recovery step: neither can
  lift a block nobody authored).
- `/key/block` and `/key/unblock` take the **hash**, and `/key/update` takes the hash as `key` with
  `metadata` that **replaces the stored object wholesale** — hence `writeKeyMarker` reads `/key/info`
  and merges, exactly like the team half. Writing only our own key would erase `fleet_org` /
  `fleet_project`, which `deploy/litellm/usage_guardrail.py:297` resolves the org from.
- `/key/list?status=revoked` is a cross-team read of every **blocked** key, and it is the supplemental
  recovery index (`listMarkedKeys`): a human who lifts the team block — or whose console write replaces
  the team metadata — erases the only trace of the keys this service blocked, and without this index
  they stay down forever with nobody's name on them. `/admin/state` reports that level as
  `blocked_keys`, counted, never listed.

One more shape worth knowing before scripting against it by hand: `/key/delete` on this build takes
`{keys: [<hash>, …]}`, not `{key: …}` — a single-key body answers 422 `At least one of 'keys' or
'key_aliases' must be provided`, which reads like a permissions problem and is not one. Same class of
gotcha on the other upstream: the wallet credit route is `POST /v1/wallets/{id}/top-up` — **hyphenated**,
with `credits_to_add` and `transaction_reason: FREE_CREDIT_GRANT` (`packages/shared-core/src/billing/
flexprice-client.js:94-105`) — and `…/topup`, `…/credit`, `…/adjust`, `/v1/wallets/transactions` all
answer Go's bare `404 page not found`. The debit half IS `POST /v1/wallets/{id}/debit`, and it is the
only route that pushes a balance below zero, which is what makes it the way to drive this gate.

**MEASURED — the sweep round trip (`enforce` on kind, 2026-12-10, live proxy + live Flexprice).**
chal's org `6174fbea…`, one project `fa77b10b…`, eight keys, wallet 48.99 → `verdict: available`:

- `debit 60` → balance −11.01 → `verdict: negative`. ~100 s later the `in_alarm` row appeared
  (gate I's number held), and the tick reported `blocked: 1` **with `keys_seen: 8, keys_blocked: 8`**;
  the log carried eight `key_blocked` lines whose `key` field is an 8-char hash prefix — the redaction
  rule held on the live path, not only in the unit suite.
- A second tick while the wallet was still negative reported `no_change: 1` and `keys_no_change: 8`:
  the team was already blocked and the sweep still ran over it. That is the branch a key minted after
  the block needs, and it is why an already-blocked team does not early-return.
- `top-up 110` → balance 98.99 → the recovery tick reported `unblocked: 1, keys_unblocked: 8`, and the
  rows came back `blocked=false`, marker absent, with `fleet_harness` / `fleet_org` / `fleet_project`
  **still on every key** — the merge in `writeKeyMarker` survived a full write→read→clear cycle.
  `/admin/state` after it: `blocked_teams: [], blocked_keys: 0, foreign_blocked: 0`.
- **What the live run caught that 129 unit tests did not:** two customers whose `external_id` was a bare
  name (leftovers from earlier experiments) made every tick report `failed: 2` with Postgres
  `22P02 invalid input syntax for type uuid`. A uuid column ERRORS on a non-uuid rather than returning
  no rows, so an org spelled the way LiteLLM's own vendor guide spells one (`litellm-org:<uuid>`) would
  have failed the pass forever. `applyOrg` now checks `db.isOrgUuid` before any query and reports
  `skipped_unknown / not_an_org_uuid`; the same tick then reported `failed: 0, skipped_unknown: 3`.
  The route had pinned this shape for a caller-supplied id since #504 — the alert-derived path is the
  one that was unguarded, which is why it only shows up against a real Flexprice with real junk rows.

**The trap that is not in the code:** the attribution marker lives in **LiteLLM's** team row — and now
in its key rows too — so an operator who edits a team or a key in the LiteLLM UI can erase
`metadata.fleet_block_reason`, and the service then treats a block it made as somebody else's and will
never lift it. The recovery is explicit, not silent: re-write the marker (`litellm.writeMarker` for a
team, `litellm.writeKeyMarker` for a key) or unblock by hand, and check `/admin/state`, whose
`foreign_blocked` count is exactly the set this service now refuses to touch. A key whose *team* lost
its marker is the one case `blocked_keys` still finds; a key that lost its **own** marker is
indistinguishable from a fraud block, and that is the intended behavior.

**The same trap, one hop earlier:** both of this service's upstreams are in-cluster names, and a
wrong one fails *invisibly*. A `LITELLM_URL` that does not resolve, or a `FLEXPRICE_API_URL` pointed
at a Service that exists but is not the API, makes every pass report `litellm_unreachable` /
`skipped_unknown` and write nothing — a green Job and an org that keeps spending, because the failure
direction here is deliberately open. So read the boot line and `GET /admin/state` before concluding a
wallet is funded. On fleet-local the two names are `litellm.litellm.svc.cluster.local:4000` and
`flexprice-api.flexprice.svc.cluster.local` (the API Service listens on **80**, not the 8080 a local
`docker compose` Flexprice uses), and on a hosted stack both are internal fronts a Cloud Run task can
only reach through `vpc_access` — which is why `flexprice_sync_service.tf` refuses a plan with empty
`vpc_network` / `vpc_subnet` rather than letting that silence through, and why
`flexprice_sync_litellm_url` has no default.

**Scripts / files:** `services/flexprice-litellm-sync/probe.js` (the pre-flight that decides the
shape) · `scripts/60-flexprice-litellm-sync.sh` ·
`deploy/flexprice-litellm-sync/{deployment,configmap,secret.example}.yaml` ·
`deploy/networkpolicy/flexprice-litellm-sync.yaml` (egress-only: litellm 4000, flexprice 80,
postgres 5432, DNS) · `../deploy/gcp/Dockerfile.flexprice-litellm-sync` ·
tests: `services/flexprice-litellm-sync/src/{reconcile,litellm,flexprice,db,app,log,config,http}.test.js`
(the reconcile matrix is the safety pin: foreign blocks survive, any read failure writes nothing, and
`MODE=off` dials nothing).

---

```bash
# Flexprice admin calls (keys fetched inline, never printed; fresh-cluster
# shape = litellm-fleet-secrets; the deploy-env literal only exists on old clusters)
FP_KEY=$(kubectl -n litellm get secret litellm-fleet-secrets -o jsonpath='{.data.FLEXPRICE_API_KEY}' | base64 -d)
FP_ENV=$(kubectl -n litellm get secret litellm-fleet-secrets -o jsonpath='{.data.FLEXPRICE_ENVIRONMENT_ID}' | base64 -d)
curl -sS --resolve api.flexprice.local:80:127.0.0.1 "http://api.flexprice.local/v1/..." -H "x-api-key: $FP_KEY" -H "X-Environment-ID: $FP_ENV"

# Discover any Flexprice route/enum from the binary
kubectl -n flexprice exec deploy/flexprice-api -- strings /app/server | grep -oE '/v1/<area>[a-zA-Z0-9/:_.{}-]*' | sort -u

# LiteLLM admin API
kubectl -n litellm port-forward svc/litellm 14000:4000 &
MK=$(kubectl -n litellm get secret litellm-masterkey -o jsonpath='{.data.masterkey}' | base64 -d)

# BFF redeploy cycle
docker build -f deploy/bff/Dockerfile -t fleet-bff:local . \
 && kind load docker-image fleet-bff:local --name flexprice-local \
 && kubectl -n fleet-system rollout restart deploy/fleet-bff \
 && kubectl -n fleet-system rollout status deploy/fleet-bff --timeout=180s

# Onboarding state per org
kubectl -n fleet-system exec deploy/fleet-bff -- node -e "..."   # or via /api/orgs/:id/onboarding
```

---

## T-28 SandboxTemplate stuck at `Ready=False (Preparing)` — `AssignWorker: no worker has room`

**Symptom:** a kagent `SandboxTemplate` never reaches `Ready`; `ate-api-server` logs every ~20 s:
```
Failed to reconcile actor template, requeueing … err="while resuming golden actor:
workflow failed at step AssignWorker: no worker has room for the actor"
```
The pool reports `readyReplicas: 2` and its pods are `Running`, so it looks like a capacity problem.

**Cause:** it is a **selector** problem, not capacity. The golden snapshot's `ActorTemplate` picks
its worker by `worker_selector.match_labels = {kagent.dev/worker-pool-name, kagent.dev/worker-pool-
namespace}` — the two metadata labels kagent uses to discover a pool (same pair `pool-common` carries:
`deploy/tenant-common/pool.yaml:26-31`). A `WorkerPool` created WITHOUT them matches zero workers,
and the substrate reports zero-matching as "no room." Scaling `replicas` does nothing because the
selector never points at the pods.

**Fix:** add the discovery labels to the pool, then it flips to `Ready=True (Prepared)` on the next
reconcile (~15 s):
```bash
kubectl --context kind-flexprice-local -n <ns> label workerpool <pool> \
  kagent.dev/worker-pool-name=<pool> kagent.dev/worker-pool-namespace=<ns> --overwrite
```
`scripts/kagent-sandbox-local.sh` and `deploy/kagent-sandbox/sandbox-git.yaml` stamp these now.
Full write-up: [`docs/KAGENT_SANDBOX_LOCAL.md`](../../docs/KAGENT_SANDBOX_LOCAL.md) §5a. (A second,
unrelated gate — the sandbox guest image must be digest-pinned — is §5b of that doc.)
## T-28 A Qoder turn is refused on the first call, but the Agent reports `Ready=True`

**Symptom:** `agent-qoder-worker-<token>` is `Accepted / EgressPoliciesApplied /
ResolvedRefs / Compatible / Ready = True`, the ModelConfig, Harness, AgentTemplate and
EgressPolicy all exist, yet every run dies at the first model call. In the BFF logs, once per
`QODER_TOKEN_INTERVAL_SECONDS` (300):

```
qoder token rotation failed for tenant-common/secrets-litellm-<token>: qoder exchange failed: HTTP 400
```

**Cause: the kagent plane is fine — only the credential is dead.** `QODER_PAT` in the tenant
Secret is a revoked or expired `pt-`, so the exchange never runs, so the derived 24h job token
in `QODER_API_KEY` is never refreshed. The `EgressPolicy` keeps substituting that dead `jt-` into
`Authorization: Bearer …` on `openapi.qoder.sh` / `center.qoder.sh`, and Qoder refuses the turn.
Readiness never notices: the Harness references a Secret *key*, not a *valid value*, so nothing
reconciles on expiry.

Check the expiry annotation against the clock — that is the whole diagnosis:

```bash
kubectl -n <ns> get secret secrets-litellm-<token> -o json \
 | jq -r '(.metadata.annotations["fleet.local/qoder-token-expires-at"]|tonumber) as $e
   | "expired_ago_h=" + (((now - $e)/3600)|floor|tostring)'
```

**This is NOT the padding bug.** #548/#550 (d2d75f81) repaired a PAT with edge whitespace —
also a 400 on exchange, also a 403 "Signature invalid" on use. Rule it out first by looking at
the raw bytes; `qoderTokens.ts:90-95` self-heals a padded value on the next tick, so a padded
PAT cannot keep failing for three days.

```bash
kubectl -n <ns> get secret secrets-litellm-<token> -o jsonpath='{.data.QODER_PAT}' | base64 -d | xxd | head -1
```

**Fix (one tenant).** Seed a valid PAT, blank the derived token so the freshness gate at
`qoderTokens.ts:112` cannot pass, and blank the old refresh token so the loop exchanges the new
PAT instead of spending a tick on the revoked lineage
(`fleet-local/data/qoder-tenant-fix-1e4d68f4-secret-patch.yaml` is a worked example; keep it in
the gitignored `fleet-local/data/`):

```bash
kubectl -n <ns> patch secret secrets-litellm-<token> --type merge --patch-file <patch.yaml>
```

To put that tenant on the platform account instead of seeding one of its own, patch the same
three keys with `"QODER_PAT": ""`: an org PAT outranks the default, so the dead value keeps
being tried while it is present, and removing it lets the mint read
`secret/litellm/fleet-platform-qoder` (`QODER_DEFAULT_PAT_SECRET_NAME`) and record
`fleet.local/qoder-pat-source: platform` on the Secret. List who rides the platform with
`kubectl -n <ns> get secrets -l fleet.local/org-id -o json | jq -r '.items[]
| "\(.metadata.name) \(.metadata.annotations["fleet.local/qoder-pat-source"] // "none")"'`.

Then mint immediately rather than waiting for the tick, and prove the credential on the exact
call a bad `jt-` fails (`/api/v1/userinfo` answers `TOKEN_EXPIRE` — see the note at
`fleet-local/apps/control-plane/src/config.ts:234-242`):

```bash
kubectl -n fleet-system exec -i deploy/fleet-bff -- node --input-type=module <<'EOF'
const m = await import('/app/apps/control-plane/dist/credentials/qoderTokens.js');
console.log((await m.mintQoderToken({ namespace: '<ns>', secretName: 'secrets-litellm-<token>',
  orgId: '<org-uuid>' })).action);   // expect: exchanged
EOF
```

**`kubectl apply` on this Secret deletes the tenant's billing key.** The live object carries a
`kubectl.kubernetes.io/last-applied-configuration` naming only `key`, so a three-way merge
against a manifest holding just the `QODER_*` keys prunes `key`, `key-<runtime>` × 7, and
`MEMORY_GUARD_TOKEN`. Always `patch --type merge` here, never `apply`.

### `t32` silently downgrades the Harness image

`scripts/fixes/t32-qoder-harness.sh` reads `QODER_RUNTIME_IMAGE` from `cm/fleet-bff-config`, and
its own guard at line 105 insists that digest "contains the ADK-boot fix (config.Load)". Tenants
onboarded after a re-publish can therefore be running a *newer* image than the ConfigMap claims,
and a `t32` run walks them back. Compare the build dates before running it — the digest is not
derivable from git, so ask the registry:

```bash
for d in <configmap-digest> <live-harness-digest>; do
  m=$(docker buildx imagetools inspect --raw \
        ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:$d \
      | jq -r '.manifests[]|select(.platform.architecture=="arm64").digest'|cut -d: -f2)
  docker buildx imagetools inspect \
    ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:$m --format '{{json .Image}}' | jq -r .created
done
```

Measured 2026-12-15: the ConfigMap pinned `8dbd5232…` (built **2026-12-03**) while three tenants
were already on `d7741dc6…` (built **2026-12-08**, carrying #442 / #449 / #451 — the attended-turn
and `QODER_ASK_TOOLS` fixes). Both postdate `config.Load` (`2fd1be9f`, #362), so the guard's
concern was satisfied and the correct move was to leave the image alone. Re-pin the ConfigMap
first if you do want `t32` to change it.

Also note `docs/RUNTIME_IMAGES.md:126-131`: a Go adapter change publishes nothing on its own —
you dispatch `rebuild: all` with `runtime=<name>` and re-pin the digest it returns.

### What "fixed" looks like

* `QODER_API_KEY` is a `jt-` and `fleet.local/qoder-token-expires-at` is > now +
  `QODER_TOKEN_SKEW_SECONDS` (21600)
* the next tick logs nothing for that Secret; other unfixed tenants keep their 400s, which is
  correct — `t32` requires `ORG_FILTER` precisely so one operator PAT never becomes every
  tenant's credential
* the PAT itself is rotated away afterwards: it moved through a chat transcript and a local file

## T-29 `403 {"code":"101","message":"Signature invalid"}` on `/algo/...` with a VALID credential

**Do not confuse this with T-28.** Here the credential is fine and the turn still fails, so every
PAT-rotation fix in the world changes nothing.

**Symptom:** from inside an Actor the Qoder legs split by auth scheme:

| Call | Status |
|---|---|
| `/api/v1/userinfo` | 200 |
| `/algo/api/v1/ping` | 200 (sends no credential) |
| `/algo/api/v2/model/list` | **403 `code=101` "Signature invalid"** |
| `/algo/api/v2/agent_chat_generation` | **never dialed** — the turn dies before the model |

Read it with the one-liner from `SETUP-ENVIRONMENT.md`:

```bash
kubectl -n ate-system logs deploy/atenet-egress --tail=20000 \
 | grep "atespace=<ns>" | grep -oE 'http\.host=[^ ]+ http\.path=[^ ]+ http\.version=HTTP/1\.1 http\.status=[0-9]+' \
 | sed -E 's/ http\.version=HTTP\/1\.1//' | sort | uniq -c | sort -rn
```

**How to prove the credential is NOT the cause.** Check a second tenant that never went through the
substitution at all. Observed 2026-12-15: `demo-blue`'s actors hold a real PAT, exchange it
in-actor successfully (HTTP 200 on `/api/v1/jobToken/exchange`), and have **no** Qoder
`EgressPolicy` whatsoever — and they hit the identical 403 on `model/list`. A failure that
reproduces with a directly-held credential and with no substitution policy is not a substitution
failure.

### What `code=101` actually means — probe it by host

Sending a plain `Bearer jt-…` at any `/algo/*` endpoint returns `403 code=101` **by design**;
those routes demand the locally-signed `Bearer COSY.<envelope>`. A 403 there is the *expected*
answer to the wrong scheme and proves nothing about the credential's validity:

| host | `/algo/api/v2/model/list` | `/algo/api/v5/service/region/endpoints` |
|---|---|---|
| `api.qoder.sh` | 404 (path not served) | 404 |
| `api1.qoder.sh` | 403 `code=101` | 404 |
| `api2.qoder.sh` | 403 `code=101` | 404 |
| `center.qoder.sh` | 403 `code=101` | **200** |
| `openapi.qoder.sh` | 403 `code=101` | — |

So `/algo/*` is served by `api1|2|3` (elected) and the election itself lives only on
**`center.qoder.sh`** — which is exactly one of the two substituted origins. `userinfo` on
`openapi.qoder.sh` returns 200 for the same `jt-`, which is what confirms the token is live.

### The real anomaly in the actor trace

Against that table, the actor's job is to dial `center.qoder.sh` for the election, then
`api1|api2|api3` for the `/algo/*` legs. In the 2026-12-15 capture it does **neither**: it dials
`api.qoder.sh` for everything, and `openapi.qoder.sh` / `center.qoder.sh` — the only origins the
policy substitutes — appear **zero times** in the whole egress buffer. The substitution never
fires because the CLI never visits an origin it covers.

**This is not us steering it.** The CLI is handed no URL: the qoder branch of
`tenant-values.ts:401-414` is reached via `byoDialsTenantLitellm(runtime) == false`, so
`byoModelEnv` (`tenant-values.ts:251-254`, the thing that writes `spec.modelBaseUrlEnv`) never
runs for qoder, and `Runtime.ControlPlaneURL` (`go/harness/qoder/config/config.go:146`) has no
producer in the fleet-local renderer at all — grep finds no `controlPlaneUrl` in
`onboarding/*.ts`. The live `harness-qoder-1e4d68f4` env confirms it: only `OTEL_*`,
`QODER_JOB_TOKEN`, `QODER_ASK_TOOLS`, `CLAUDE_MEM_*`. `QODER_MODEL_BASE_URL=https://api.qoder.sh`
only configures kagent's own ModelConfig leg and has been unchanged since `03ec8a42` (2026-11-27),
before the last known-good capture.

**Root cause, settled 2026-12-15: the CLI pin, not the harness code.** The two npm bundles can be
compared directly — no rebuild, no cluster needed. Count the host literals in
`package/bundle/qodercli.js` of each:

```bash
for v in 1.1.92 1.1.97; do
  d=$(curl -s "https://registry.npmjs.org/@qoder-ai%2Fqodercli/$v" | jq -r .dist.tarball)
  rm -rf "/tmp/q-$v" && mkdir -p "/tmp/q-$v" && curl -sL "$d" | tar -xz -C "/tmp/q-$v"
  printf '== %s ==\n' "$v"
  for h in api.qoder.sh openapi.qoder.sh center.qoder.sh api1.qoder.sh api2.qoder.sh api3.qoder.sh service/region/endpoints; do
    printf '  %-26s %s\n' "$h" "$(grep -o "$h" "/tmp/q-$v/package/bundle/qodercli.js" | wc -l | tr -d ' ')"
  done
done
```

| | `api.` | `openapi.` | `center.` | `api1.` | `api2.` | `api3.` | `region/endpoints` |
|---|---|---|---|---|---|---|---|
| 1.1.92 | 11 | 11 | 2 | 1 | 4 | 1 | present |
| 1.1.97 | **19** | 2 | **0** | **0** | **0** | **0** | **0** |

qodercli 1.1.97 **deleted the region election and the per-region hosts** and consolidated onto
`api.qoder.sh`. That is not an inference about behaviour — `center.qoder.sh` and `api1|api2|api3`
are absent from the shipped bundle, so the CLI cannot dial them. It explains the trace exactly: the
actor visits `api.qoder.sh` for everything, and the two substituted origins are *not origins that
version has*, so the `jt-` is never injected anywhere the CLI consults. The credential fix in T-28
was necessary and is correct, but under 1.1.97 it cannot reach the request.

Consequences to keep straight:

* `https://api.qoder.sh` is served a different `/algo/*` surface — `/algo/api/v2/model/list` is 404
  there, 403 `code=101` on the elected hosts — so there is no origin we can add to
  `QODER_BEARER_ORIGINS` that would make 1.1.97 work. Its `/algo/*` Authorization is
  signature-derived, and overwriting it with a `jt-` is what the bearer-vs-grant split exists to
  prevent (`config.ts:245-247`).
* Any upgrade of this pin must re-derive the bearer/grant origin lists from the new bundle with the
  probe above *before* shipping. `PinnedQoderVersion` and `QODER_BEARER_ORIGINS` /
  `QODER_GRANT_ORIGINS` are one contract, and nothing in CI currently checks that.

**The fix is the pin rollback** (`PinnedQoderVersion`, `go/harness/qoder/Dockerfile`,
`go/harness/runtime-images.csv` → `1.1.92`), rebuilt from **current** `main` with
`workflow_dispatch` `rebuild: all`, `runtime=qoder` (`docs/RUNTIME_IMAGES.md:118-131`). Verified
before committing to it that the rollback costs nothing on the attended path: 1.1.92's bundle still
contains both `AskUserQuestion` and `can_use_tool`, so the permission-channel fixtures in
`go/harness/qoder/internal/driver/ask_test.go` — captured from a live 1.1.97 run — remain
representative. #394 / #442 / #449 / #451 are Go-side and survive; only the npm CLI reverts.
Then re-pin `QODER_RUNTIME_IMAGE` in `deploy/bff/configmap.yaml` to the published digest and re-sync
the tenant (`scripts/fixes/t32-qoder-harness.sh`, which reads that key).

**Verify any 1.1.92 digest before pinning it — the version alone is not enough.** An image can be
old on *both* axes at once. Checking `sha256:73265c09…` (a Dec-3 build offered as a candidate) found
`qodercli --version` = 1.1.92 but a Dec-3 `qoder-runtime`, and `grep -ac permission-prompt-tool` on
that binary returned **0** versus **1** on the live Dec-8 build — i.e. it predates #401's attended
turn, so pinning it would have traded `Signature invalid` for a silently dead AskUserQuestion park.
The same two greps on the replacement confirm both halves. (`QODER_ASK_TOOLS` greps 0 in *both*
builds, so it is a grep artifact on this binary, not evidence of absence — use
`permission-prompt-tool` as the marker.)

**`ORG_FILTER` is a silent-no-op trap.** `t32-qoder-harness.sh` compares it against `orgs.slug`, and
a tenant created without a name has its **uuid** as its slug. Passing a readable word matches
nothing, prints `skip org …` for every row, and still exits 0 with `T32 DONE`. Filter on the uuid and
read the skips:

```bash
kubectl -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "select slug,id from orgs;"
```

After the re-pin, `t32` leaves the Agent at `Ready=False ActorTemplatePending` for a few minutes: the
substrate is rebuilding the ActorTemplate snapshot from the new image. Wait for `Ready=True` before
concluding anything about the turn — a refusal during that window is not the bug you are chasing.

**`Ready=True` is NOT proof the turn ran the new image — an existing chat is pinned to its old
snapshot.** Observed directly: after the agent reported `Ready=True` with
`status.workloadImage = b0ee1bc8…` and `desiredRevision == latestSuccessfulRevision`, a turn in a
**pre-existing** conversation still restored the old CLI. The `Restore` request in
`kubectl -n ate-system logs ds/atelet` carries the whole container spec, and it said
`image: …@sha256:d7741dc6…` with `"ate.actor.operation.name":"resume"` — the actor snapshot
(`s3://ate-snapshots/<org-id>/atespaces/<ns>/actors/<uid>/snapshots/<uuid>`, generation N) bakes the
spec at creation, so resuming that session re-runs the old image indefinitely.

So after any Harness image change:

* open a **new** chat — continuing the old thread tests the old CLI, and the egress log will look
  exactly like the unfixed case;
* confirm the new image actually booted before reading any failure as a diagnosis:
  ```bash
  kubectl -n ate-system logs ds/atelet --all-containers --since=5m | grep -c "<new-digest-12>"
  ```
  Zero means no actor has run the new image yet and the turn proves nothing either way;
* the same log is also how you read the pinned spec when the substrate exposes no ActorTemplate CRD
  (there is none — grep `api-resources` for `actor` returns nothing; the record lives in the
  substrate's own store, reached over gRPC).

**Still-unexplained sibling, file it separately if it bites:** those `demo-blue`
`/api/v1/jobToken/exchange` lines violate the invariant at `SETUP-ENVIRONMENT.md:517` ("a `jt-…`
never exchanges, and seeing that line means the actor is holding a PAT again"). `tenant-common`
was clean, so it is a `demo-blue`-side leak, not a universal one.

## T-30 `convert_to_markdown` is missing, wrong, or OOM-killed — markitdown MCP (t38)

The server is one Deployment in ns `kagent` plus one `RemoteMCPServer` per org
(`deploy/markitdown-mcp/`, `SETUP-ENVIRONMENT.md` → "Document conversion — markitdown MCP").
Four failures look alike and are not the same problem.

### "The tool does not exist" — registered is not bound

This is the default state, not a defect. `MARKITDOWN_MCP` clears the `pluginOn()` gate by default so
the CR exists on the tenant, but unlike `webfetch` and `a2ui-tools` it is **absent from
`templates[].mcp`**: a conversion drops a whole public document into context, so binding is
opt-in per workflow. If the CR is missing outright rather than merely unbound, the org's harness
config declined the "Document conversion" plugin — that is the third state, and it is the one the
gate exists for. Tell them apart in one command each:

```bash
kubectl --context kind-flexprice-local -n org-test get remotemcpserver | grep markitdown   # the CR
kubectl --context kind-flexprice-local -n org-test get agenttemplate -o json \
  | grep -c mcp-markitdown-mcp                                                            # bindings: 0 by design
```

No CR at all after `t38` step 7 means the render never reached the cluster: the renderer runs
**inside the BFF pod** (`dist/tools/render-tenant-values.js`), so a `tenant-values.ts` edit with no
`scripts/50-bff-spa.sh` in front of `t26-tenant-model-catalog.sh` is invisible — the trap recorded
at `t37b-qoder-decision.sh:8-10`. Bind one template with the patch snippet in
`SETUP-ENVIRONMENT.md`, then re-run `t26` to hand it back.

Do not conclude anything from `tools/list` on a bundle `mcp.json` either: there is no markitdown
pack, so a runtime that only reads plugin bundles will never see this server. The
`RemoteMCPServer` is the only path in.

### Every call fails with `blocked_host`, including a URL that works in a browser

Read it as the guard working. `server.py` refuses `file:`/`data:` (`unsupported_scheme`), any
`*.svc.cluster.local` / `localhost` / `metadata.google.internal` **by name**, and any host whose DNS
answer is not public — and it revalidates every redirect hop, because upstream's `convert_uri` is
exactly the thing that follows a `302 → http://169.254.169.254/latest/meta-data/` from a public
host. `t38` step 5 asserts that chain over the wire.

Two ways this bites legitimately:

* the document is on an internal host (a wiki, a NAS, `*.svc.cluster.local`) — this pod is
  cluster-isolated by design, so paste the text or publish a link instead;
* the host resolves through a VPN-only or CGNAT address. `100.64.0.0/10` is refused on purpose:
  it is the kind node network. Do not "fix" it by relaxing `ip_is_public`; the NetworkPolicy would
  drop the packet anyway, so the check is the only thing making the failure legible.

`unsupported_port` is the sibling trap: only 80 and 443 are allowed, so `https://host:8443/doc.pdf`
is refused even though the host is public. The egress policy has no other port to use.

### The pod OOMKills, or a large PDF "hangs" then the caller times out

Memory: limits are `1Gi` (`markitdown-mcp.yaml`) because the image carries pandas (via the
`xlsx`/`xls` extras) plus magika's model, and `pdf_limits`/`archive_limits` in `server.py` are
tightened well below upstream's defaults (upstream allows 128 MiB in / 10 M chars out and 10 000 zip
entries, which a 1 Gi pod cannot survive twice at once). If a conversion is killed rather than
refused, the object is genuinely big: `kubectl -n kagent describe pod -l app=markitdown-mcp | grep
Last State -A4` shows `OOMKilled`, and the answer is a smaller document — not a bigger limit, since
`MAX_CONCURRENT=2` assumes the ceiling.

A slow call is not the same failure. `CONVERT_TIMEOUT_S` is 90s in-process, the CR's `timeout` is
**120s** (the chart default of 30s, `remotemcpserver.yaml:15`, is a web-fetch budget and makes a
200-page PDF look broken), and `asyncio.wait_for` cannot kill a worker thread — so a wedged
pdfminer keeps its limiter slot and the *next* caller queues behind it. That costs throughput,
never correctness, and shows up as one slow call after one timeout.

`ImagePullBackOff` / `ErrImagePull` instead of any of the above: the image is
`imagePullPolicy: Never` and only exists because `kind load` put it in the node, so a recreated
cluster needs `t38` step 2 re-run before the Deployment can schedule.

### Suspecting the pod of reaching something it should not

Check the policy before the code — the in-pod DNS check is TOCTOU-vulnerable (a short-TTL record
can answer public on the validation lookup and private on the one httpx makes), which is why
`markitdown-mcp-egress-public-only` is the layer that actually holds. Prove it from the pod:

```bash
kubectl --context kind-flexprice-local -n kagent exec -i deploy/markitdown-mcp -- python3 - <<'PY'
import socket
for host, port in [("litellm.litellm.svc.cluster.local", 4000), ("169.254.169.254", 80),
                   ("kubernetes.default.svc.cluster.local", 443), ("example.com", 443)]:
    try:
        socket.create_connection((host, port), timeout=4).close(); got = "open"
    except OSError as e:
        got = f"blocked({type(e).__name__})"
    print(f"  {host}:{port} -> {got}")
PY
```

`example.com:443` must be open and the three internal ones blocked. If an internal host is open,
CoreDNS answered a public IP for it or the policy was never applied (`t38` step 3 exits non-zero on
exactly this). Note the policy cannot stop the Azure converters — their endpoints are public — so
the reason documents never leave the cluster is the **install list** in `Dockerfile`, which omits
`az-doc-intel`/`az-content-understanding`; a `MissingDependencyException` there maps to
`unsupported_format`, which is the intended answer, not a bug to fix by installing the extra.

**Script:** `bash scripts/fixes/t38-markitdown.sh` (whole chain, `SKIP_TURN=1` to stop before the
tenant round trip). Offline first: `python3 -m unittest discover -s fleet-local/deploy/markitdown-mcp`.

## T-31 `scripts/30-litellm.sh` upgraded the LiteLLM release in the WRONG CLUSTER

**What it looks like afterwards:** a production `helm -n litellm history` entry you did not mean
to make, a `litellm-migrations` Job nobody created on purpose, and — most confusingly — a config
that is **unchanged**. The last part is what makes this easy to write off as harmless, and it is
also the part that hides how close it came.

**Cause: the script had no context of its own.** `30-litellm.sh` resolved nothing: every `kubectl`
went through a plain `kubectl`, and Helm does not read a kubectl `--context` flag because it has no
such thing per-invocation — it uses the ambient `current-context` from `~/.kube/config`. So the
script ran wherever the shell happened to be pointed at the moment it started. A run whose intent
was "apply this to kind" applied fleet-local's `values-base.yaml` + `values-patch.yaml` to
`gke_…_substrate-multitenant` instead.

**Why it did not land, and why that is luck, not design.** `--wait` timed out and Helm rolled the
revision back, because the production proxy pod was already `Pending` (a tainted pool with no
schedulable node — see the parked-cluster caveat: `kubectl exec`/`port-forward` fail there for the
same reason). Had that pod been healthy, the fleet-local values — including a
`strategy.rollingUpdate.maxSurge: 0` tuned to one 12 GiB kind node — would have become the
production rollout policy. **A failure you did not author is not a guard.**

**What survived** (all of it worth checking, none of it visible from the exit code):

```bash
CTX=gke_<project>_<region>_<cluster>
helm --kube-context "$CTX" -n litellm history litellm          # the revision you did not mean
helm --kube-context "$CTX" -n litellm get values litellm -o json \
  | python3 -c 'import json,sys; v=json.load(sys.stdin); print(sorted(v.get("proxy_config",{})))'
kubectl --context "$CTX" -n litellm get cm litellm-config -o yaml | grep -cE 'mcp_servers|cache_control_injection_points'
kubectl --context "$CTX" -n litellm get job -o wide            # a stray litellm-migrations
kubectl --context "$CTX" -n litellm get deploy litellm -o jsonpath='{.spec.template.spec.envFrom}'
```

The `grep -c` reading **0** is the good outcome and the reason this is a T-entry rather than an
incident: a `failed` Helm revision writes no ConfigMap, so the live proxy kept its own config. Check
the two things a rollback does *not* undo — Jobs and Secrets, which are plain creates outside the
release's ownership: an unreferenced `litellm-langfuse-keys` Secret (`envFrom` named only
`litellm-fleet-secrets`, so nothing read it) and a `litellm-migrations` Job with a Pending pod.
Deleting those two is the whole cleanup; `helm rollback` is not needed and would be the wrong tool,
since there is nothing in the release to undo.

**Fix — the script names its target, twice.** `CTX=${KCTX:-${KUBE_CONTEXT:-kind-flexprice-local}}`,
so kind is the default and any other context is opt-in; a non-kind `CTX` refuses to run at all
unless `FLEET_LITELLM_REMOTE_OK=1` says so in the same invocation; `kt()` wraps every `kubectl`;
and **every** `helm` call carries `--kube-context "$CTX"` — including the read-back at the end,
because an upgrade you cannot confirm is the same blind spot in a different place.
`scripts/setup/s03-litellm.sh` had the identical gap on its fresh-install `helm upgrade --install`.

`test_litellm_values.py::TestUpgradeGuard::test_no_cluster_write_inherits_the_ambient_context`
walks every statement in both scripts whose first token is `kubectl` or `helm` — after joining
`\`-continuations, so the flag cannot ride in from the next line — and fails if any lacks a context
flag. It deliberately ignores prose (`echo "=== helm status ==="`) and accepts a pinned `kt`/`kc`
wrapper as the answer for the kubectl half.

**Related:** step 3 previously applied `values-patch.yaml` alone under `--reuse-values`, so a key
added only to `values-base.yaml` could never reach an existing release. That is a second way this
file's config can read green while the running proxy holds something else entirely — see
`test_the_bridge_reapplies_base_before_the_patch` and the corrected comment on
`test_the_list_lives_in_the_base_only`.

## T-32 `scripts/50-bff-spa.sh` repointed the production Deployment at `fleet-bff:local`

**Symptom:** the local rebuild loop ran clean — image built, `kind load`ed, `deployment.apps/fleet-bff
restarted` — then died on `error: timed out waiting for the condition` while `kubectl --context
kind-flexprice-local -n fleet-system get pods` still showed the **14-hour-old** pod. The kind
deployment had not rolled at all.

**Cause (verified live):** the script had no context of its own. Every `kubectl` it runs inherited
`kubectl config current-context`, and that session was on
`gke_adlc-9e72f_asia-south1-a_substrate-multitenant` — the cluster was parked earlier the same day
(`gcloud container node-pools list` → 0 items, `kubectl get nodes` → no resources, every
`kube-system` DaemonSet at DESIRED 0). So it built the local image, loaded it into kind, and then
applied `fleet-local/deploy/bff/{configmap,rbac,deployment}.yaml` **to production**:

| Object | What the apply did |
|---|---|
| `deploy/fleet-bff` | `spec.containers` replaced → `image: fleet-bff:local`, replacing terraform-fleet's `asia-south1-docker.pkg.dev/adlc-9e72f/ai-fleet/fleet-bff@sha256:5dc0c60…`. Un-pullable on GKE; the replacement pods sit Pending on `no nodes available to schedule pods`, which is why nothing looked broken. |
| `cm/fleet-bff-config` | **no value changed** — all 35 keys the file declares already matched production byte-for-byte, and the ten Terraform-overlay keys (`PUBLIC_ORIGIN`, `LITELLM_URL`, `FLEET_ALLOWED_ORIGINS`, …) are absent from the file, so client-side apply preserved them. `configured` was the `last-applied-configuration` annotation being written. |
| `sa`, `clusterrolebinding`, `svc` | same shape as terraform-fleet's; no selector or rule moved. |
| `secret/fleet-bff-env` | `FLEET_USAGE_GATE_TOKEN` **minted** (the key was empty). Inert: on GKE the reader side is `litellm-usage-gate`, which no root creates yet (`deploy/gcp/terraform-litellm/values/litellm/base.yaml` says so and gives the one-line mint), so the gate reads "not configured" either way. |

Nothing served traffic before or after, because the cluster has no nodes — this is a **latent**
breakage that surfaces on the next un-park, not an outage.

**Fix — name the target, then refuse the wrong one.** `CTX=${KCTX:-${KUBE_CONTEXT:-kind-flexprice-local}}`
(the `scripts/30-litellm.sh` idiom from T-31), `KIND_CLUSTER` derived from it so the load node and
the rollout cannot diverge, and every `kubectl` carrying `--context "$CTX"`. The guard is a hard
refusal rather than a warning because the script's assumptions cannot be made hosted-safe at all: it
publishes a mutable local tag, mints a token into `fleet-bff-env`, and writes
`FLEET_DATABASE_URL=…flexprice-postgresql.flexprice.svc.cluster.local`. The hosted path is
`deploy/gcp/terraform-fleet` — CI `deploy.yml` → **reconcile fleet control plane (gke)**.

`apps/control-plane/test/deploy-script-context.test.ts` pins it, and it is deliberately **not** the
T-31 walker: this script hides every call behind `if kubectl …; then`, `PW=$(kubectl … | base64 -d)`
and `… | kubectl apply -f -`, so a first-token rule found 0 of its 15 cluster calls and passed
vacuously. The test cuts each statement at `; | &`, peels `$(…`/assignment/keywords, and asserts both
that it sees ≥14 calls (the canary) and that each carries a context flag. It also asserts the
`kind-*)` refusal precedes `docker build` — a four-minute build that ends in "no" teaches nothing.

**Restore, when this cluster comes back:** either dispatch `fleet_reconcile` (rebuilds, pushes,
re-applies the root — the durable answer), or point the one field back at the last-good digest:

```bash
kubectl --context gke_adlc-9e72f_asia-south1-a_substrate-multitenant -n fleet-system \
  set image deploy/fleet-bff \
  bff=asia-south1-docker.pkg.dev/adlc-9e72f/ai-fleet/fleet-bff@sha256:5dc0c603aef8127676b9565a29085e2f82fb829ce1d451d55f1b4df6f591865f
kubectl --context gke_adlc-9e72f_asia-south1-a_substrate-multitenant -n fleet-system \
  get deploy fleet-bff -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'   # must not be fleet-bff:local
```

**Two general lessons from the shape of it:** (1) `bash scripts/50-bff-spa.sh | tail -35` reports
`tail`'s exit status, so `set -euo pipefail` inside the script protected nothing — a rebuild loop you
check by exit code must not be piped. (2) A cluster with no nodes turns every misdirected apply into
a `Pending` pod instead of an incident, which is why "the script printed no error" is not evidence it
touched the right cluster; `kubectl config current-context` before a write is.

**Related:** T-31 (the same gap in `30-litellm.sh`, and the reason `KCTX` exists), T-15.20 (the empty
`FLEXPRICE_API_KEY` the Secret block self-heals).

## T-33 The Fleet page prints raw JSON: `{"error":"not found"}`

**Symptom:** the fleet app renders a red panel reading `{"error":"not found"}` under a tab strip, with
no mention of a route. Nothing in the cluster is down and `/healthz` is fine.

**Cause:** the page and the API came from different builds. `SPA_ROOT` makes one Deployment serve both,
and `http/spa.ts` answers any unmatched `/api*` with that body — so a bundle newer than the image it was
loaded next to turns every new route into a bare 404. Concretely, the SPA on `platform.archagentix.com`
(Firebase) called `/api/onboard/create-options` while the cluster's `fleet-bff:local` image predated it:
`grep -c create-options apps/control-plane/dist/routes/orgs.js` returned **0**. Because `Harness.tsx`
printed `err.message` verbatim, the panel showed the payload rather than a diagnosis.

**Fix:** the skew now describes itself, in three places, and a rebuild is the actual remedy
(`bash scripts/50-bff-spa.sh`, or `scripts/fixes/rebuild-bff.sh` for code-only):

- `http/spa.ts` keeps the `error: 'not found'` **code** (existing assertions match on it) and adds a
  `message` naming the method, the path, `FLEET_API_VERSION` and the rebuild script.
- `api.ts`'s `friendlyError(status, text, url)` is the one place a response becomes a sentence: it
  prefers `body.message` over `body.error`, maps `401` to "your session expired" and `404` on an api
  path to "older than this page", and caps a non-JSON body at 200 chars so an HTML error page cannot
  fill the panel. Every red panel prints `err.message`, so this covers them all.
- `Shell.tsx` no longer swallows a failed `getCreateOptions()` into a whole-catalog default; it shows
  the reason and disables Create. A missing `plugins` array in the payload is itself treated as skew.

**Verify:** `curl -s …/healthz` → `{"ok":true,"apiVersion":2}`. Compare that integer with the one the 404
body echoed: the plane whose number is lower is the one to rebuild. A route that exists but is gated
answers `401 {"error":"unauthenticated"}` — **401 means registered**, which is how the live check
distinguished a stale image from an outage. `FLEET_API_VERSION` (`packages/shared`) bumps by one whenever
the create-options payload or the `POST /api/orgs` body changes shape.

**Related:** T-32 (how a stale `fleet-bff:local` gets built in the first place — and how it once reached
the wrong cluster), T-23 (the model list the same dialog now derives instead of duplicating).
