# kagent 1.0.0 → 1.1.0 — the in-place upgrade, gated and reversible

The reason for the bump is one field: **`SandboxTemplate.spec.workspace.repositories`**, which
upstream added in kagent **v1.1.0** (released 2026-12-18, PR #3345, *feat: add Git workspace sources
for agents and sandboxes*). On `kagent-crds` 1.0.1 the field does not exist and, because the CRD is a
structural schema with no `x-kubernetes-preserve-unknown-fields`, an applied `spec.workspace` is
**pruned silently** rather than rejected — which is why [`KAGENT_SANDBOX_LOCAL.md`](./KAGENT_SANDBOX_LOCAL.md)
§3 used to make the sandbox clone at runtime.

Everything below is the **live** half. The file half (pins, template, script, docs, tests) is already
in the working tree — **uncommitted** — and was validated offline against the real `kagent-crds` 1.1.0
schemas without touching a cluster:

| Already verified offline | How |
|---|---|
| The 1.1.0 CRD accepts the rendered `SandboxTemplate` incl. `workspace.repositories[].credentialRef` | ajv against `api.kagent.dev_sandboxtemplates.yaml` from `helm pull` of `kagent-crds:1.1.0` |
| `WORKSPACE=auto/1/0` all behave (bake, fail-closed, clone) | rendered with a stub `kubectl` against both a with-`workspace` and a without-`workspace` CRD |
| The chart diff is inert for this install: same 28 resources, only labels/subchart versions/harness digests/two unused config keys move | `helm template` of `kagent` 1.0.0 vs 1.1.0 with `deploy/kagent/values-base.yaml` |
| Every 1.1.0 image exists and is pullable | GHCR registry API (`controller:1.1.0`, `ui:1.1.0`, `tools:0.3.2`, `sandbox-guest@sha256:fd736fb7…`) |
| `kagent-crds` 1.0.1 → 1.1.0 is **additive except one removal** | full property-path diff of all eight CRDs; the removal is `ModelConfig.spec.azureOpenAI.azureAdToken` |
| Nothing in this repo renders `azureAdToken` | repo-wide grep (a stored ModelConfig carrying it would be rejected on its next write) |
| Both charts still **vendor** `kagent-tools` + `oauth2-proxy` (`Chart.lock`: 0.3.2 / 10.7.4), so `dependency_update = false` stays honest | `helm pull` of both app charts |
| `expected_claude_version` is **unchanged** at 2.1.285 in kagent 1.0.0 *and* 1.1.0 | upstream `PinnedClaudeVersion` read at both tags — so the `CUSTOM_CLAUDE_IMAGE` coupling in `fleet-local/apps/control-plane/src/config.ts:95` needs no action, and our published 2.1.334 runtime still will not boot against the release harness |
| `deploy/gcp/kagent-infra.test.js` cross-pins hold (31/31), `npm --prefix fleet-local test` green (573 + 59 + 48, 0 fail), `test_litellm_values.py` green (39) | local runs |

**The live run happened on 2026-12-24 on `kind-flexprice-local`, and it worked.** `kagent-crds`
1.0.1 → **1.1.0** (helm revision 5) and `kagent` 1.0.0 → **1.1.0** (helm revision 10), both
`deployed`, controller `1.1.0` / ui `1.1.0` / tools `0.3.2` rolled out, and the thing this bump exists
for is proven on a live object rather than in an ajv fixture:

```
$ kubectl -n tenant-common get sandboxtemplate repo-qoder-1e4d68f4 -o jsonpath='{.spec.workspace}'
{"repositories":[{"ref":"HEAD","url":"https://github.com/octocat/Hello-World.git"}]}
$ kubectl -n tenant-common get sandboxtemplate repo-qoder-1e4d68f4 -o jsonpath='{.status.conditions[?(@.type=="Ready")].reason}'
Prepared
```

and the sandbox worker's preparation process really received it — `--workspace-source={"url":
"https://github.com/octocat/Hello-World.git"}`, `--workspace=/data/workspace` — so a sandbox created
*after* the upgrade resumes from a snapshot that already contains the checkout (§3 has the command
that reads it back). Three things below the line did **not** survive contact with a real cluster, and
each is now written where you hit it: the `docker` name filter (§1), a server-side-apply field
ownership conflict that **fails the chart upgrade outright** (§2), and the preparation duration after
a cold boot (§3). §5 records the questions this file used to leave open.

## 0. Pre-flight — snapshot first, then check three things

The kagent controller runs **its own database migrations** against the `kagent` schema in
`ate-system/postgres` on boot. A 1.1.0 controller migrates that schema forward, and **rolling the
Helm release back does not roll the schema back**. So take the dump before the upgrade, not after the
first error.

```bash
CTX=kind-flexprice-local
STAMP=$(date +%Y%m%d-%H%M%S)
# Outside the repo on purpose: this is a Postgres dump of a schema that stores provider keys, the tree
# has no ignore rule for *.dump, and `git clean -fdx` must not be able to take the rollback path with it.
SNAP=$HOME/kagent-snapshots; mkdir -p "$SNAP"

# 1. the only object this upgrade can corrupt — dump the kagent schema out of the pod, then off it
kubectl --context $CTX -n ate-system exec -c postgres postgres-0 -- \
  pg_dump -U postgres -d atepg -n kagent --format=custom --file=/tmp/kagent-$STAMP.dump
kubectl --context $CTX -n ate-system cp -c postgres postgres-0:/tmp/kagent-$STAMP.dump "$SNAP/kagent-$STAMP.dump"
ls -l "$SNAP/kagent-$STAMP.dump"      # non-zero size, or stop here

# 2. rollback coordinates: revisions, and the values the release actually carries
helm --kube-context $CTX -n kagent list
helm --kube-context $CTX -n kagent history kagent      | tail -3
helm --kube-context $CTX -n kagent history kagent-crds | tail -3
# §2 upgrades with `-f values-base.yaml` and NO `--reuse-values`, i.e. it converges the release to
# the repo's file and DISCARDS hand-set drift. Anything in this output worth keeping has to go into
# values-base.yaml first — otherwise this is the moment to switch to `--reuse-values` instead.
helm --kube-context $CTX -n kagent get values kagent | tee "$SNAP/kagent-values-pre-$STAMP.txt"

# 3. the two live-state checks the offline pass cannot do
kubectl --context $CTX get modelconfigs.api.kagent.dev -A -o json \
  | grep -c azureAdToken                              # MUST be 0 — a stored one is rejected on next write
kubectl --context $CTX get sandboxtemplates.api.kagent.dev -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name}{"\n"}{end}'
```

If the last command lists a `repo-qoder-*` from the 2026-12-15 demo run: it carries **no** workspace
(it was written against 1.0.1), and upgrading does not add one. Re-run the script in §3 to get the
baked checkout; nothing about the old object breaks.

What the 2026-12-24 run captured, so a future reader knows the gate is real and short:
`~/kagent-snapshots/kagent-20261224-163457.dump` = 6.9 MB of the `kagent` schema out of
`ate-system/postgres-0`, `kagent-values-pre-20261224-163457.txt` = the 38 lines of live values,
`azureAdToken` count **0**
across every stored ModelConfig, `tenant-common/repo-qoder-1e4d68f4` as the only SandboxTemplate, and
starting revisions **kagent=8 / kagent-crds=4**.

One difference the live values showed that the file does not: the running ConfigMap carried
`guestImage: ghcr.io/kagent-dev/kagent/sandbox-guest@sha256:35482570…` — an old `kubectl patch` from
the pre-values-file era, not a chart default and not the 1.1.0 digest. That is exactly the drift
§2's `-f values-base.yaml` converges away, and it is *why* the upgrade hits the SSA conflict below:
`kubectl-patch` still owns the field.

## 1. Upgrade the CRDs first, and prove the field landed

```bash
CTX=kind-flexprice-local
# NOT --filter name=kind-flexprice-local: the kind cluster is named flexprice-local, so the node is
# flexprice-local-control-plane and that filter matches nothing (harmless only because Docker Desktop
# restarts kind's containers itself, which is what actually brought this cluster back).
docker ps -a --filter name=flexprice-local --format '{{.Names}}' | xargs -r docker start
until kubectl --context $CTX get nodes >/dev/null 2>&1; do sleep 2; done
kubectl --context $CTX wait --for=condition=Ready node --all --timeout=180s

helm --kube-context $CTX upgrade kagent-crds \
  oci://ghcr.io/kagent-dev/kagent/helm/kagent-crds --version 1.1.0 \
  -n kagent --wait --timeout 10m

kubectl --context $CTX get crd sandboxtemplates.api.kagent.dev -o yaml \
  | grep -Eq '^[[:space:]]*workspace:' && echo "workspace: present" || echo "workspace: ABSENT — the CRD upgrade did not land"
```

This is the order the repo already encodes: `fleet-local/scripts/setup/s07-kagent.sh` installs
`kagent-crds` before `kagent` and now asserts `spec.workspace` at the end, because an app chart on a
stale CRD is the silent-prune case all over again.

## 2. Upgrade the controller/UI, then re-assert the two things the chart does not own

```bash
CTX=kind-flexprice-local
# --force-conflicts is REQUIRED here, not an optimization (measured 2026-12-24 on helm v4.3.0, which
# applies with server-side apply). A previous `kubectl patch cm kagent-controller` left the field
# `.data.controller.yaml` owned by manager `kubectl-patch`, so a plain upgrade aborts before anything
# else runs:
#   Error: UPGRADE FAILED: conflict occurred while applying object kagent/kagent-controller /v1,
#   Kind=ConfigMap: Apply failed with 1 conflict: conflict with "kubectl-patch" using v1:
#   .data.controller.yaml
# and it leaves the release in STATUS=failed on a new revision (9 in that run) while kagent-crds is
# already 1.1.0 — an intermediate CRD-1.1.0/controller-1.0.0 state that is safe (the 1.1.0 schema is
# additive) but must not be left as the resting place. Re-running with --force-conflicts transfers
# ownership to helm, which is what values-base.yaml being the source of guestImage requires; the
# alternative (deleting the kubectl-patch managedFields entry by hand) reaches the same place with
# more steps. Check ownership first if unsure:
#   kubectl -n kagent get cm kagent-controller -o jsonpath='{range .metadata.managedFields[*]}{.manager} {.operation}{"\n"}{end}'
helm --kube-context $CTX upgrade kagent \
  oci://ghcr.io/kagent-dev/kagent/helm/kagent --version 1.1.0 \
  -n kagent -f fleet-local/deploy/kagent/values-base.yaml --force-conflicts --wait --timeout 15m

kubectl --context $CTX -n kagent rollout status deploy/kagent-controller --timeout=300s
# quote the argument: zsh globs the [*] and the command dies with "no matches found" before kubectl
# ever runs.
kubectl --context $CTX -n kagent get deploy \
  -o 'custom-columns=NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image'
#      expect controller:1.1.0 / ui:1.1.0 / tools:0.3.2   (measured: exactly that, from 1.0.0/1.0.0/0.3.0)

# The migration race the values-base startupProbe exists for: if the controller CrashLoops with
# "run database migrations: core migrations: context canceled", it is the probe, not the DB — the
# pinned startup budget (15s x 40) is what absorbs it. Watch, do not delete the pod.
kubectl --context $CTX -n kagent logs deploy/kagent-controller --tail=40
```

Measured on this run: the 1.1.0 controller reached `1/1 Running` inside the `--wait` window, the pod
took **one** restart, and grepping the log for `migrat|error|fatal|panic|context canceled` returned
nothing — so the migration against a schema last written by 1.0.0 did run into the startup budget
without the failure mode the probe was added for. That is the answer to what was §5.1, and it does
not mean the budget can shrink: this cluster's schema had only ever been migrated by 1.0.0.

The post-upgrade state checks all came back clean, which is the cheap way to prove the CRD swap broke
nothing that stores data:

```bash
kubectl --context $CTX -n kagent get remotemcpserver \
  -o 'custom-columns=NAME:.metadata.name,ACCEPTED:.status.conditions[?(@.type=="Accepted")].status'
#   a2ui-tools / kagent-api / kagent-tool-server: all Accepted=True — no DiscoveryFailed
kubectl --context $CTX get modelconfigs.api.kagent.dev -A --no-headers | wc -l   # 12 stored, all
#   Accepted=True ResolvedRefs=True — the removed azureAdToken field was genuinely unused
```

Two objects a fresh `helm upgrade` is expected to need re-asserting; on this run one did and one did
not, so keep both commands and read the output rather than assuming:

```bash
# a. the discovery label. The chart's own `RemoteMCPServer kagent-api` renders without
#    kagent.dev/discovery (unchanged in 1.1.0), and trusted-proxy gives the controller no caller
#    token for its own discovery call — without the label every agent shows DiscoveryFailed.
#    Measured 2026-12-24: the label SURVIVED the upgrade (helm does not prune a field it never
#    owned), so this printed "not labeled" rather than "labeled". Run it anyway — it is the fix for
#    the clusters where the chart does own the object, and it costs one call.
kubectl --context $CTX -n kagent label remotemcpserver kagent-api \
  kagent.dev/discovery=disabled --overwrite

# b. the :8083 NetworkPolicy. The controller reads the JWT `email` claim WITHOUT verifying the
#    signature; this policy is the only thing that makes trusted-proxy safe.
kubectl --context $CTX apply -f fleet-local/deploy/networkpolicy/kagent-controller.yaml

# Auth mode + guest digest, both declarative now. `config.sandboxes.guestImage` ships EMPTY in the
# chart (1.0.0 and 1.1.0 alike) and a SandboxTemplate compile rejects an empty or tag-pinned guest,
# so pinning it in values-base.yaml means the upgrade itself lands it — no ConfigMap patch round.
kubectl --context $CTX -n kagent get cm kagent-controller -o yaml \
  | grep -E 'mode:|userIdClaim:|guestImage:'
```

If `guestImage` prints nothing or `""`, do not patch the ConfigMap: re-run the `helm upgrade` with
`-f fleet-local/deploy/kagent/values-base.yaml` (a hand-patched ConfigMap is reverted by the next
upgrade, which is the reason the digest moved into the values file).

Measured: this printed `mode: trusted-proxy`, `userIdClaim: email` and
`guestImage: ghcr.io/kagent-dev/kagent/sandbox-guest@sha256:fd736fb7…` straight from the upgrade, with
the old `sha256:35482570…` hand-patch gone and no ConfigMap patch round — which is the design claim
being true on a live release, and the reason `kagent-sandbox-local.sh` reported "controller guestImage
already pinned" instead of rewriting it.

## 3. Prove the thing you upgraded for

```bash
CTX=kind-flexprice-local
bash fleet-local/scripts/kagent-sandbox-local.sh          # WORKSPACE=auto is the default
```

Expected, in order:

```
==> workspace: baked into the SandboxTemplate (spec.workspace.repositories)
…
==> SandboxTemplate Ready
```

**Do not read the script's own timeout as a failure.** On a cluster that has just cold-started — every
ActorTemplate must re-prepare its golden snapshot, not just the sandbox's — the apply succeeded and the
template was genuinely `Ready=False (Preparing)` for **~10 minutes**, after which it became
`Ready=True (Prepared) Sandbox runtime is prepared`. The script waited 180s, gave up, and printed its
"common causes" block; on 2026-12-24 none of those causes applied (worker image had git, pool RESOLVED,
snapshot root reachable), so its default is now `READY_TIMEOUT=600` and the tail warning says "still
Preparing = queued, not failed". If it still times out, re-read the conditions rather than re-applying:

```bash
kubectl --context $CTX -n tenant-common get sandboxtemplate repo-qoder-1e4d68f4 \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason} {.message}{"\n"}{end}'
```

and the applied object must carry the block (this is the whole point — a pruned field would look
identical in `kubectl get` output but be absent from the object):

```bash
kubectl --context $CTX -n tenant-common get sandboxtemplate repo-qoder-1e4d68f4 \
  -o jsonpath='{.spec.workspace}{"\n"}'
# {"repositories":[{"ref":"HEAD","url":"https://github.com/octocat/Hello-World.git"}]}
```

The worker log is the third level of proof — it shows the controller actually *consumed* the field
rather than merely storing it (`grep -a workspace` in the sandbox pool's worker pod):

```
"--workspace-source={\"url\":\"https://github.com/octocat/Hello-World.git\"…
"--workspace=/data/workspace"
```

### 3b. Read the checkout back from a live sandbox

`spec.workspace` being honoured means a sandbox created *from the snapshot* has the files without
cloning, and the controller's own MCP surface proves that directly — no model, no harness, no agent
turn. This is the path that works locally even while §5's harness gap stands, so it is worth knowing
in its own right:

```bash
kubectl --context $CTX -n kagent port-forward svc/kagent-controller 8083:8083 &
JWT=$(python3 -c 'import base64,json,time;b=lambda o:base64.urlsafe_b64encode(json.dumps(o,separators=(",",":")).encode()).rstrip(b"=").decode();print(b({"alg":"none","typ":"JWT"})+"."+b({"email":"admin@example.com","exp":int(time.time())+3600})+".")')
mcp(){ curl -s -m 60 -X POST http://localhost:8083/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H "authorization: Bearer $JWT" -d "$1"; }

mcp '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_sandbox","arguments":{
  "namespace":"tenant-common","template":"repo-qoder-1e4d68f4","request_id":"ws-proof-1","ttl_seconds":600}}}'
#   -> {"id":"<sandbox_id>", … "state":"RUNTIME_STATE_READY"}   resumes from the golden snapshot

mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"start_sandbox_process","arguments":{
  "sandbox_id":"<sandbox_id>","command":["sh","-c","ls /data/workspace; git -C /data/workspace rev-parse HEAD"]}}}'
mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_sandbox_outputs","arguments":{
  "sandbox_id":"<sandbox_id>","process_id":"<proc_id>"}}}'      # stdout_base64 -> base64 -d
mcp '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"delete_sandbox","arguments":{
  "sandbox_id":"<sandbox_id>"}}}'
```

What 2026-12-24 returned, decoded: `README` + `.git` in `/data/workspace`, `rev-parse HEAD` =
`7fd1a60b01f91b314f59955a4e4d4e80d8edf11d`, `remote -v` = the template URL, and mtimes equal to the
**preparation** minute (11:18) rather than the query minute. A runtime clone would have been impossible
anyway — the sandbox resumed `RUNTIME_STATE_READY` from a suspended snapshot — so this is the baked
path, end to end.

Private repo: the same command must show a `credentialRef` **inside** the repository item, not beside
`repositories` — and then the `EgressPolicy` grant is still required for later `git fetch`/`push`
([`KAGENT_SANDBOX_LOCAL.md`](./KAGENT_SANDBOX_LOCAL.md) §4 explains the two paths). The private case is
still only verified offline (ajv + a stub render); the live proof above used the public repository.

## 4. Rollback

Decide from the symptom. A **chart** failure (pod won't come up, resource missing) is a Helm rollback.
A **schema/migration** side effect is not: the controller's 1.1.0 migrations have already run against
`atepg/kagent`, so restore the dump rather than downgrading the release onto a migrated schema.

```bash
CTX=kind-flexprice-local

# Chart-only rollback (nothing migrated yet, or you accept the schema staying forward)
helm --kube-context $CTX -n kagent rollback kagent --wait
helm --kube-context $CTX -n kagent rollback kagent-crds --wait
# Re-assert §2a/§2b after either rollback; the CRD rollback does NOT remove the new fields from
# objects already written, it only reverts the schema — a stored spec.workspace is then pruned on
# that object's next write.

# Full state rollback. Restore from INSIDE the pod: the kagent logins are podcert-only
# (sslmode=verify-full against /run/postgres.podcert.ate.dev), so there is no client-side password
# to connect with — the superuser socket path is the one that works.
kubectl --context $CTX -n ate-system cp -c postgres "$SNAP/kagent-$STAMP.dump" postgres-0:/tmp/kagent-$STAMP.dump
kubectl --context $CTX -n ate-system exec -c postgres postgres-0 -- \
  pg_restore -U postgres -d atepg --schema=kagent --clean --if-exists --no-owner /tmp/kagent-$STAMP.dump
kubectl --context $CTX -n kagent rollout restart deploy/kagent-controller
# `--clean` drops and recreates the schema, so anything granted OUTSIDE it survives but schema-level
# grants may not: if the controller then fails auth, re-run the kagent block of substrate's
# pkg/postgressetup/setup.sql (the same path fleet-local/scripts/setup/s07-kagent.sh:30 uses).
```

Then verify, never assume: `helm list` shows 1.0.0/1.0.1, the controller image tag is back, every
`Agent` in `org-*`/`tenant-*` is `Ready=True`, and `spec.workspace` is gone from the CRD again. Caveat
on the third check: if the cluster was cold-booted, a large `ActorTemplatePending` population is the
boot, not the rollback — on 2026-12-24, 17 of 32 agents sat at `Ready=False (ActorTemplatePending)`
with `no worker has room for the actor` **on 1.1.0 before any rollback**, and the same agents were
`Ready=True` once their pools had room. Compare counts against a pre-upgrade reading, not against zero.

## 5. What the live run settled

1. **The migration window — settled.** The 1.1.0 controller came up inside `--wait` with one restart
   and no `migrat|error|panic|context canceled` line in its log. Keep the startup budget as it is; this
   says the race did not fire, not that it cannot.
2. **The SSA conflict — new, and it is the step that actually fails.** Not predicted by any offline
   pass: `helm upgrade` of the app chart aborted on `kubectl-patch`'s ownership of
   `cm/kagent-controller .data.controller.yaml` and left revision 9 `failed`. See §2. The general
   lesson is worth keeping: a release that has ever been patched with `kubectl patch` cannot be
   upgraded by a server-side-apply Helm without `--force-conflicts`, and no `helm template` diff
   reveals it.
3. **§7 of the sandbox doc — re-measured, and the answer is "still broken, for a different reason than
   §7 says".** On controller **1.1.0**, `invoke_agent` for `code-runner-qoder-1e4d68f4` returned
   `TASK_STATE_FAILED` / *Harness runtime execution failed* **twice**, deterministically, with the
   sandbox itself fully prepared. The agent-side `ActorTemplate` for the BYO qoder runtime is the thing
   that never finishes (requeued every 20s; the sibling `agent-qoder-worker-*` crashed on
   `wakeup probe for "kagent" never returned 200 within 30s`). So: the model-driven demo is still not
   usable, but the failure is the **harness actor**, not trusted-proxy discovery — which is why §3b's
   API-driven proof works. The `mcp-claude-mem-*` RemoteMCPServers do still fail discovery every 35s
   (`Failed to connect to MCP server`), unchanged by this bump and unlabelled
   `kagent.dev/discovery=disabled`, so that noise is expected in the controller log.
4. **The kagent CLI is still a separate install.** `/usr/local/bin/kagent` was not touched by any of
   this; it reported `{"kagent_version":"1.0.0"}` before the run and the cluster upgrade does not move
   a host binary.
5. **GKE has the pin but not the capability — still open.** `deploy/gcp/terraform-kagent` now defaults
   `chart_version`/`crds_chart_version` to **1.1.0** (nothing moved: no plan or apply was run, this
   session touched only `kind-flexprice-local`), but `values/kagent/base.yaml` still leaves
   `guestImage: ""`, so **no SandboxTemplate can prepare on GKE**. Recorded as ❌ in
   [`KAGENT_LOCAL_TO_GKE.md`](./KAGENT_LOCAL_TO_GKE.md) §1 rather than fixed here: this bump's scope was
   the pins, not enabling sandboxes in the cloud. Note the ordering trap if you do enable it — a GKE
   install whose ConfigMap has ever been hand-patched needs the same `--force-conflicts` (§2), and
   Terraform's helm release does not expose that flag under the same name.

   **Later the same day (2026-12-24): the values half of that gap is closed.** `values/kagent/base.yaml`
   now pins `config.sandboxes.guestImage` to the same `sandbox-guest@sha256:fd736fb7…` digest kind runs,
   `kagent-tenant/Chart.yaml` says `appVersion: "1.1.0"`, and `kagent-infra.test.js` cross-pins both
   against the local files so the next bump cannot land on one plane only. What remains is the apply:
   until `kagent_reconcile` (or the manual sequence in §4) re-renders `cm/kagent-controller`, the live
   release still prints `guestImage: ""` and the §1 row stays "apply pending". Prove it from the
   ConfigMap, not from pod status:

   ```bash
   kubectl --context gke_adlc-9e72f_asia-south1-a_substrate-multitenant -n kagent \
     get cm kagent-controller -o jsonpath='{.data.controller\.yaml}' | grep guestImage
   ```

```bash
# The GKE half, when you choose to run it — plan first, and expect exactly two version moves
cd deploy/gcp/terraform-kagent
terraform plan … | grep -E 'chart_version|kagent 1\.1\.0'   # the same two-phase APPLY.md §4 sequence
```

## 6. Files this upgrade changed

Uncommitted in the working tree as of the 2026-12-24 run — the run exercised them, it did not merge
them:

`fleet-local/scripts/setup/s07-kagent.sh` (pins + the `spec.workspace` assertion),
`fleet-local/deploy/kagent/values-base.yaml` (pins `config.sandboxes.guestImage` at install time),
`fleet-local/deploy/kagent/values-patch.yaml` (records why the digest is *not* duplicated there),
`fleet-local/scripts/kagent-sandbox-local.sh` + `fleet-local/deploy/kagent-sandbox/sandbox-git.yaml`
(workspace block, capability detection, two-key git Secret, mode-aware prompt),
`fleet-local/scripts/40-kagent-fix.sh` and `fleet-local/scripts/tenant-onboarding.py` (pins),
`deploy/gcp/terraform-kagent/{variables.tf,terraform.tfvars.example,helm.tf,versions.tf,APPLY.md,README.md,values/kagent/base.yaml}`
(pins + the provenance comments they invalidate),
`deploy/gcp/kagent-infra.test.js` (the parity assertions, plus a negative lookahead that stops the
now-equal pins from asserting the same string twice),
`fleet-local/deploy/charts/kagent-tenant/templates/{_helpers.tpl,agenttemplate.yaml}`,
`fleet-local/apps/control-plane/src/{config.ts,onboarding/tenant-values.ts,db/schema.sql}`,
`fleet-local/deploy/decision-mcp/server.py`, `fleet-local/deploy/litellm/test_litellm_values.py`,
`fleet-local/docs/{SETUP-ENVIRONMENT,TROUBLESHOOTING}.md`,
`docs/{KAGENT_LOCAL_TO_GKE,GCP_DEPLOY,KAGENT_SANDBOX_LOCAL}.md`, and this file.
