# Substrate status — what landed, what is still open

A working snapshot of the fix that started as "make the Postgres disk 50 GB so the
service can start". Taken on 2026-11-10 against
`adlc-9e72f / substrate-multitenant / asia-south1-a`, substrate `v1.0.0`.

For the design and the operator-facing tables see
[`SUBSTRATE_INTEGRATION.md`](./SUBSTRATE_INTEGRATION.md); this file is only the
progress ledger and the by-hand path.

> **Superseded 2026-11 (harness migration completed).** The custom Cloud Run
> harness is retired: Agent Substrate is now the only execution pattern, and the
> planner/coder/tester Cloud Run services no longer exist. Where this ledger says
> "the planner deployment", read **the orchestrator** — the agent surface and the
> substrate control env moved there. Cause 5's plumbing half is now closed (the
> deploy workflow passes every `substrate_*` variable and refuses the harness
> cutover while `SUBSTRATE_URL` is unset); what remains open is cause 9 — the
> orchestrator has a switch but no control plane it is allowed to dial. The
> "silently keeps using the Cloud Run pattern" symptom in cause 5 no longer
> applies — with the fallback gone, a missing `SUBSTRATE_*` env fails loudly
> instead.

## Bottom line

**Sandbox capacity is live.** A `WorkerPool` exists, its 2 workers are Ready and
registered, `atelet` runs on the worker node, and the bundled Postgres claim is 50Gi.
The original ask — "fix everything until we see a sandbox getting created" — is met at
the infrastructure layer. It has been torn down and brought back since: as of
2026-11-10 `substrate-check.sh` reports **14 passed, 1 failed**, and the one failure is
cause 9 below, which does not affect sandbox capacity.

**Not yet proven:** an actor created by *this app* reaching `ACTIVE`. The planner
deployment still has no `SUBSTRATE_*` environment (see cause 5 below), so the
application-side path is dark even though the substrate is able to serve one. Neither
is the credential that path would send: the rotating bearer exists in code on this
branch and nothing has applied it — no secret, no grants, no mint permission on the
cluster.

Run `deploy/gcp/substrate-check.sh` to reproduce every claim in this file.

## Completed

| What | Where it lives | Evidence |
|---|---|---|
| Postgres claim 500Gi → 50Gi | PR #267 (`Set the bundled Postgres volume size` step) + install run [42675810014](https://github.com/niravshah2705/symphony/actions/runs/42675810014) | `data-postgres-0  50Gi  Bound  dynamic-rwo`; `SSD_TOTAL_GB` freed for worker disks |
| `terraform fmt` drift that had gated every substrate apply | PR #268 | apply runs plan again |
| `WorkerPool` created by the install workflow | PR #269, step `Create the WorkerPool` | `planner-pool  2  2  2  gvisor-default  True` in `substrate-workers` |
| Worker node pool taint `substrate.ate.dev/workers=true` → `ate.dev/sandboxClass=gvisor` | PR #269 + GKE apply run [42674849918](https://github.com/niravshah2705/symphony/actions/runs/42674849918) (plan was `0 to add, 1 to change, 0 to destroy`) | `gcloud container node-pools describe … --format="value(config.taints)"` shows the sandboxClass key; an `atelet` pod is on the worker node |
| Preflight rows that see all four capacity causes | PR #269 (`WorkerPool created`, `worker node pool placement`, `disk quota headroom`) | preflight run [42672938739](https://github.com/niravshah2705/symphony/actions/runs/42672938739) reported the two FAILs before they were fixed and reports them green now |
| Worker pool onto N4 / COS / its own boot disk | PR #270 (merged) + the by-hand `gcloud` fix below | machine type + image type + `boot_disk` in `terraform-substrate-gke/substrate.tf`; `substrate_env.test.js` pins the vars and the quota arithmetic |
| Migrate the recreated database (restart `ate-api-server`) | PR #271, step `Re-migrate the recreated database` | found the hard way: workers were `Running` but `0/1 Ready` with `relation "workers" does not exist` |
| Read-only verification as plain shell | PR #271, `deploy/gcp/substrate-check.sh` | every infrastructure check passes on the live cluster; the one FAIL it reports is cause 9 below, which the script did not look at until #272 |
| Worker pool actually re-provisioned (cause 8's fix) | by hand: `gcloud container node-pools update` × 2 | machine type `n4-standard-4`, 100 GB `hyperdisk-balanced` (3000 IOPS / 140 MiB/s), min 1 / max 4; the E2 node is deleted and `planner-pool` stayed `2/2` throughout |
| Worker nodes onto `COS_CONTAINERD` | by hand: `gcloud container clusters upgrade … --image-type=COS_CONTAINERD --quiet` | `node-pools describe … --format="value(config.imageType)"` → `COS_CONTAINERD`; the surge node `gke-…-substrate-worker-1b371960-tpxz` is Ready on `Container-Optimized OS from Google` and the Ubuntu node it replaced is gone |
| The by-hand cluster state and the Terraform module agree | PR #271, verified by the merge-triggered apply | run [42684395694](https://github.com/niravshah2705/symphony/actions/runs/42684395694) job `reconcile substrate gke`: **"No changes. Your infrastructure matches the configuration"**, `Plan: 0 create, 0 update, 0 delete` — so the node GKE is running is the node the module describes, not just the node someone typed into `gcloud` |
| Backup, force-teardown and restore as two scripts | `deploy/gcp/substrate-cleanup.sh`, `deploy/gcp/substrate-recreate.sh` | the restore ran end-to-end on 2026-11-10: 6 Ready nodes, `postgres-0 2/2`, `planner-pool` `2/2 Ready`, `atelet` on every worker node; the backup ran into `gs://adlc-9e72f-substrate-backup/` with 7/7 objects verified |
| Both scripts as manual CI, with the permissions they need reported from the live policy | `.github/workflows/substrate-nodepools.yml`, pinned by `substrate-workflow-config.test.js` | `workflow_dispatch` only; `dry_run` default true plus a typed `confirm`; the authorization step fails a `--with-disk-snapshot` run because `compute.snapshots.create` is granted to the deployer SA nowhere in this project |
| The agentic telemetry plane on GKE | `deploy/gcp/terraform-observability` + the `observability_reconcile` job, pinned by `deploy/gcp/observability-infra.test.js` | OTLP listener, Tempo, Loki, kube-prometheus-stack (Grafana as code + a dark Alertmanager) and an optional agentevals judge, on a dedicated tainted pool. **Enabled here 2026-12-08 by the repository variable `OBSERVABILITY_STACK_ENABLED=true`** — the module default stays `false`, so the enable lives in the variables table, not in a commit (`APPLY.md` §10). Still unset: the ILB front, the Direct VPC egress pair, the agentevals judge. The producers' `OTEL_EXPORTER_OTLP_ENDPOINT` is still installer-owned, and the first run after the gate opens fails at the Secret mirror until §2's seeding has been done once (seeded 2026-12-08). The next blocker was the machine, not the config: the pool came up `RUNNING` with **zero nodes**, because this cluster runs with the autoscaler off and an `autoscaling` block there reserves nothing — PR #470 sizes the pool with `node_count` and makes the job wait for a Ready node (that wait read the name from `terraform output`, which a targeted apply leaves empty — #472 takes it from the state). The pool then held a node and the operator install itself failed on a value, not a machine: `spec.retentionSize: "80%"` is refused by the Prometheus CRD pattern, and `atomic = true` uninstalled `fleet-kps` before any pod existed; the root now passes `40GiB` and refuses a non-quantity at plan (#475). `fleet-kps` then installed — Grafana, the operator, kube-state-metrics and Prometheus all Running — and the job died one line later on its own typo: the CRD wait asked for `…monitoring.coreos.org`, a group that does not exist, so a healthy release read as a missing plane (#476). The next bug was in the release rather than the pipeline: the chart's default route silences Watchdog into a receiver named `null`, and this root's `receivers` list replaces the chart's, so Alertmanager refused to load its config (`undefined receiver "null" used in route`), the Alertmanager CR stayed `RECONCILED=False` with no StatefulSet, and Helm still reported success — the dark shape now declares its own child route onto `blackhole`. Tempo then deployed, and Loki held the release at `pending-install` while its pod crash-looped: `values/loki/base.yaml` set `limits_config.max_look_back_period`, a field Loki 3.x removed, so the binary failed at parse (`field max_look_back_period not found in type validation.plain`) and helm's wait had nothing to become ready — the key is `limits_config.retention_period`, which `compactor.retention_enabled` applies (the cluster was never at fault: the PVC was Bound and tempo-0 ran on the same node). Loki then deployed, and the collector failed to start at all on a registry error that was not about the registry: its `repository` already named the chart, and because the helm provider composes an OCI reference as `${repository}/${chart}`, GHCR was asked for `…/opentelemetry-helm-charts/opentelemetry-collector/opentelemetry-collector` — a path that does not exist, refused with `403 Forbidden` at the anonymous-token endpoint rather than 404 at the manifest, so a doubled URL read as missing credentials (the same latent doubling in `agentevals.tf` is corrected with it; that release is off by default and had never been pulled). The collector then started but did not survive its own config: `values/otel-collector/cloud-trace.yaml` set `retry_on_failure` on the `googlecloud` exporter, a key the pinned binary no longer declares, so the pod crash-looped on `'googlecloudexporter.Config' has invalid keys: retry_on_failure`. The overlay now carries only `sending_queue`, and the whole merged config was validated with `otelcol-contrib validate` against the exact image digest the release pins — the first time this root checked the collector's config against the binary rather than against the blog. All four releases then reported `deployed` with every pod Running, and the job still went red on its own last line: `Verify the plane answers` asserted `statefulset/fleet-kps-prometheus`, which is the Prometheus CR and its Service, not the operator's StatefulSet — that object is `prometheus-<cr-name>`. A green plane produced `Error from server (NotFound)` and a failed job — that is the worst kind of red: it points at the install rather than at itself (#484 pins the object names in the verify step). Running the verify step by hand against the live plane then found what the step exists to find: the Prometheus CR reads back `serviceMonitorSelector: {}`. The values passed the label map straight into a `metav1.LabelSelector` field, the chart emitted it verbatim, and the structural CRD pruned the unknown key — an empty selector, which matches everything. So the plane had been scraping and evaluating every monitor and rule in the namespace while every apply said success, and the two subchart monitors (grafana, kube-state-metrics) carried no `fleet.dev/telemetry` at all because `commonLabels` does not cross into a subchart. #485 wraps the three selectors in `matchLabels`, labels both subchart monitors (and node-exporter's, though this release does not create it), and pins the shape in the drift test. Parity map and open gaps: [`OBSERVABILITY_LOCAL_TO_GKE.md`](./OBSERVABILITY_LOCAL_TO_GKE.md) |
| Gateway Direct VPC egress plumbing (dark) | PR #280 (**open**), `deploy/gcp/terraform/cloud_run.tf` + `gateway-vpc-egress.test.js` | `gateway_vpc_egress_enabled` defaults false and renders `vpc_access { network_interfaces {…} }` with `PRIVATE_RANGES_ONLY`; no traffic changes until the variable and a `vpc_network`/`vpc_subnet` pair are set. **Does not yet reach ateapi** — see pending 2, "private" |
| The rotating control-plane bearer and everything it needs to be minted, stored and read (this branch, unmerged) | `substrate-token-rotate.yml`, `terraform/substrate_token.tf`, `substrate_ate_client_token_role`, `services/settings/app/core/secret_manager.py`, §5.4 of the integration doc | Recovered from the branch that never merged, and pinned by `substrate-workflow-config.test.js`: the rotator drives the same cluster/zone variables as the power workflow, mints one verb on one service account, publishes with `--data-file` and never echoes the token, and the client fails closed with a hint instead of dialling anonymously. **Not applied yet** — the secret, the grants and the Role all need a run |

## Teardown and restore

The cluster has now been emptied and rebuilt twice by hand, so the pair of scripts
exists to make that a documented operation instead of a sequence of `gcloud` calls
remembered under pressure.

```bash
# 1. Back everything up, then delete the pools (add --dry-run to rehearse,
#    --keep-pools to park at 0 nodes instead of deleting, --backup-only to skip the teardown)
deploy/gcp/substrate-cleanup.sh
# 2. Rebuild from exactly that configuration, then prove a worker pod comes up
deploy/gcp/substrate-recreate.sh --snapshot=latest   # or gs://<bucket>/<cluster>/<stamp>
deploy/gcp/substrate-check.sh
```

Both are also **manual** GitHub Actions —
`.github/workflows/substrate-nodepools.yml`, `workflow_dispatch` only, no push and
no schedule — so the runbook works from the Actions tab while CI is the only machine
in reach. `dry_run` defaults to **true**, and a live run additionally requires the
`confirm` input typed to the strongest applicable word: `restore` (recreate, because
it buys machines), `teardown`, `release-ip` or `destroy-pvc` (cleanup, whichever of
those the checkboxes imply). Nothing on the workflow is destructive until someone
types.

The authorization it needs, read from the live policy rather than assumed:

| Needed for | Role | `gh-deployer@<project>` |
|---|---|---|
| pool list/create/update/delete, and every `kubectl` verb | `roles/container.admin` | yes |
| the `pg_dump` + `pools.json` write, and `--snapshot=latest` reads | `roles/storage.admin` | yes |
| disk / instance / address lookups in the teardown report | `roles/compute.viewer` | yes |
| `--release-ip` | `projects/<p>/roles/substrateStaticIpAdmin` | yes |
| `--with-disk-snapshot` | `roles/compute.storageAdmin` | **no** |

`compute.snapshots.create` is granted to this service account nowhere in the project,
so a cleanup with `--with-disk-snapshot` fails that step. The `pg_dump` is the real
backup either way. The workflow's first step re-checks all five at run time and stops
before the backup with the exact `add-iam-policy-binding` command — granting is not
automated, because an IAM write is a wider blast radius than a node-pool delete and
the runner checks out whatever branch is dispatched.

What the cleanup guarantees, because each of these was a bug found while writing it:

- **No teardown without a proven backup.** The dump is gzip-tested, size-checked and
  required to contain `CREATE ROLE` before any `gcloud` delete runs, and the upload is
  verified object-by-object; a failed or short backup aborts the script.
- **The dump is real.** The first run produced 18 `CREATE TABLE` and 22 `COPY` blocks
  from `atepg`, and **0 role password hashes** — those roles authenticate by workload
  certificate — so the bucket holds a restore path without holding a credential.
- **Secret values never leave the cluster.** The namespace export omits `secret` from
  its resource list, `secrets.json` records names and data *keys* only, and a mask pass
  reduces any credential-shaped inline env value to a placeholder and prints how many
  it hit (0 today) so an empty result is visible rather than merely plausible.
- **The PD is the one thing it will not delete.** `data-postgres-0`'s 50 GiB
  `pd-balanced` disk holds every atespace, actor and session key, survives the
  teardown, and is removed only by `--destroy-pvc --yes`.
- **The load balancer is cleaned by its owner, not by the pools.** Deleting every node
  leaves the forwarding rule, target pool and health check provisioned and billing, so
  the script deletes the `LoadBalancer` Service in `envoy-gateway-system` and lets the
  in-cluster service controller release the Compute objects.

The recreate side reads `pools.json` from the snapshot (`latest`, `gs://` or local) so
a restore reproduces what was running rather than what the script last guessed:
machine type, boot disk type/size/IOPS/throughput, image type, autoscaling bounds,
taint and label. `latest` resolves the newest `<cluster>/<stamp>/pools.json` in the
backup bucket — the stamps are fixed-width UTC, so the lexical maximum is the
chronological one — which is what makes a restore after an *unplanned* teardown a
single command instead of a URI hunt. A snapshot prefix it cannot read is a loud
warning, not a silent fallback — the hyperdisk values took three attempts to get right
and the defaults are the only other place they are written down.

Neither script covers a disk that GKE deletes underneath it. `pv-inventory.json` is
metadata, the `pg_dump` is one database's logical copy, and `dynamic-rwo` — the
StorageClass the bundled Postgres claim is bound to — is `reclaimPolicy: Delete`, as the
[`SUBSTRATE_INTEGRATION.md`](./SUBSTRATE_INTEGRATION.md) storage-size row records — so a PVC
removed by hand, or a telemetry store that has no dump format at all, has no restore path
in the pair above.
[`deploy/gcp/terraform-velero`](../deploy/gcp/terraform-velero/README.md) adds the
missing mechanism: Velero with a weekly in-cluster `Schedule`
(`velero-weekly-full`, Fri 10:00 UTC) taking **native Compute PD snapshots** plus
cluster-scoped manifests into its own bucket. It is **installed and proven on the plane**:
`VELERO_ENABLED=true` is set as a repository variable, the release is deployed, both the
`BackupStorageLocation` and the `VolumeSnapshotLocation` read `Available`, and a hand-run proof
backup (APPLY.md §5) came back `Completed` with `volumeSnapshotsAttempted: 10` /
`volumeSnapshotsCompleted: 10` / `failed: 0` — covering `ate-system/data-postgres-0`, the four
FlexPrice stores, `shared-stores/fleet-postgres` and the telemetry DBs — after which deleting the
backup reclaimed all 10 snapshots and emptied the bucket. The weekly copy has not yet fired on its own.
**§6's restore drill has now run, and the data came back**: the snapshot of
`ate-system/data-postgres-0` was cloned into a new Compute disk, mounted through a static PV, and
PostgreSQL 18 replayed WAL to `ready to accept connections` with all 23 `substrate` tables present —
so this is a restorable fleet, not merely a backed-up one. Two costs came out of that drill and both
are in the runbook now: the snapshot-to-disk step needs regional disk quota that `asia-south1` no
longer has for `pd-balanced` (the drill disk was created as `pd-standard`), and **`velero restore` is
a fresh-cluster operation while `features: ""`** — a namespace-mapped restore of a claim reports
`Completed` and yields a `Pending` PVC bound by name to the live disk, because native Compute snapshots
create no `VolumeSnapshot` CR for the CSI driver to clone from. The root's own `velero_enabled` still
defaults false, so a plan from any deployment that has not read the variable would take the plane
down.
**APPLY.md §2's credential reconciliation (2026-12-09) found the exclusion harmless and a bigger hole
beside it.** `substrate-credentials` holds no Secrets between dispatches, and the three it ever
gets are written from the settings service by `syncSubstrateSecrets`, so excluding them costs nothing
— but their source is a **Firestore** document (`organizations/{org_id}/secrets/vault`), which is not
a Kubernetes object and so is outside every Velero setting: the `(default)` database reports
`POINT_IN_TIME_RECOVERY_DISABLED`, `DELETE_PROTECTION_DISABLED` and 0 backups. Its envelope seal is
also nominal here — `gcloud kms keyrings list` is empty in every location, `KMS_KEY_NAME` is unset on
the settings revision, and `get_kms()` therefore falls back to `InMemoryKms`, which is base64 with a
marker prefix rather than encryption. Neither is a Velero defect; both mean the backup covers the
substrate's *disks* while the credential store underneath it remains the unrecovered part of this
fleet.

The same reconciliation found the other reason that namespace is empty: the sync that fills it
reported success while writing nothing. `PUT /api/agent/substrate/secrets/sync` answered
`200 { ok: true, sync: { pending: true } }` to the throw that means *"this workload has no k8s
client"*, and `syncSubstrateSecrets` handed its applier a fabricated
`CredentialProviderReadGrant` object that no cluster can apply — so the credential-provider's own
gate (`k8s-credential-provider-namespace-policy`, live as `policies: []` because the upstream
installer owns it and a re-install resets it) was reported as granted while naming no atespace. The
route now answers `503 credential_sync_incomplete` and the module reports the entry instead of
applying a fiction. What still has to land out of band: the policy entry, the credential Secrets,
and a per-tenant namespace, because the three Secret names are the gateway's and cannot carry an org
token. Shape and reasoning in [`SUBSTRATE_INTEGRATION.md`](./SUBSTRATE_INTEGRATION.md) §11.
Two things the table row above does not change.
`roles/compute.storageAdmin` in `iam.tf` binds to **`substrate-velero-sa`**, a separate
identity, not to `gh-deployer` — so a cleanup run with `--with-disk-snapshot` still fails
exactly as the table says, and the snapshot grants live with the component that needs them
rather than with the runner. The node-agent DaemonSet is refused outright in that
root: it would be drained by the nightly parking every day and stream a copy interrupted
mid-upload, where a control-plane snapshot survives the outage.

One timing lesson is encoded in the verify step: worker pods are **Ready minutes after
they are Running**, because ateworker first waits for atelet to create
`/var/lib/ate/worker-support.sock` and then for an epoch from ateapi. Checking once
right after creation reports a false failure — which is exactly what the first restore
run did, against a pool that was healthy ten seconds later.

## Root causes, all nine

Causes 1-8 each had to be fixed; any subset of them still yields zero sandboxes.
Cause 9 does not stop the substrate from running sandboxes — it stops *this app*
from asking it to, which is why it is the one still open.

| # | Cause | How it hid | Status |
|---|---|---|---|
| 1 | No `WorkerPool` CR existed. `ate-setup` installs the CRD and stops there; upstream creates a pool only with `--demo`. | install reported success; runs never left the queue | fixed by #269 |
| 2 | The worker pool was tainted `substrate.ate.dev/workers=true:NoSchedule`, which nothing tolerates — not `atelet`, not worker pods. | nodes existed but stayed empty; the only clue is a Pending pod's `had taint(s) that did not match the tolerations` | fixed by #269 (taint) + the apply |
| 3 | `substrate-worker-pool` had 0 nodes despite `minNodeCount=1` — nothing demanded capacity. | the autoscaler logs `No scaling options were found … Skip simulation` | fixed: pending worker pods pulled the first node up |
| 4 | `SSD_TOTAL_GB` 500/500 exhausted by the 500Gi claim, so no new disk could provision. Also why the historic `rollout status statefulset/postgres` timed out. | quota exhaustion does not fail fast; the node simply never appears | fixed by the 50Gi rewrite |
| 5 | The deployed planner has **no `SUBSTRATE_*` env**: `substrate_url` defaults to `""`, so `substrate_control_env = {}` in the platform root — and no CI path could set it, because the deploy workflow passed none of the `substrate_*` variables. | the app silently kept using the Cloud Run pattern; now that the fallback is retired the run is refused instead, and the deploy itself stayed green | **plumbing fixed** (the apply step threads every `substrate_*` variable and stops a plan that destroys the last harness with `SUBSTRATE_URL` unset); the address itself is cause 9 |
| 6 | `ate-api-server` applies Postgres migrations only at startup, so recreating the claim left a healthy-looking control plane on an empty schema. | every pod `Running`; every RPC erroring `relation "workers" does not exist`; workers stuck `Running` but not Ready | fixed by #271 |
| 7 | The substrate GKE apply was gated behind a `terraform fmt` drift. | plan never ran, so no error surfaced | fixed by #268 |
| 8 | #270 gave the worker pool a `pd-balanced` boot disk, and **N4 supports no Persistent Disk type at all** — the pool could not provision a node. | `terraform apply` planned clean, GKE accepted the pool config, and only the MIG's instance creation failed: `[UNSUPPORTED_OPERATION] pd-balanced disk type cannot be used by n4-standard-4 machine type`. The pool stayed on its old template, so capacity kept working and nothing looked broken | fixed: `boot_disk { disk_type = "hyperdisk-balanced" }` |
| 9 | The public ateapi route sends to `Service ate-system/ateapi:8443`, but `ate-setup` v1.0.0 creates that Service as **`api` on port 443 (`grpc`)** — the backend the control-plane front routes to has never existed, so `substrateUrl` cannot be that host. | Every signal the old check read is green: Gateway `Programmed=True`, Route `Accepted=True`, DNS resolves, certificate issued. Only `ResolvedRefs=False / BackendNotFound` says otherwise, and nothing looked at that condition until #272 | **defaults corrected** — `substrate_ingress_gateway` also terminates TLS on 443 (`tls.mode: Terminate`, cert `substrate-server-external-tls`), so the hostname is a real HTTPS front once cause 10 is applied. Routing is fixed; reachability is not: `api` serves TLS from `/run/servicedns.podcert.ate.dev/credential-bundle.pem` and no `BackendTLSPolicy` exists in this repo, so the corrected route resolves and then fails the cleartext dial. See pending 2 for what still has to land before the front is usable *and* authenticated. |
| 10 | The Envoy `Service` annotation `networking.gke.io/load-balancer-ip-addresses` was fed the static address's **value**. GKE forwards that string into the forwarding rule's `address` field, which validates against an address-*name* regex, so the rule create 400s and no front ever gets its IP. | `Service envoy-ate-system-substrate-ingress-…` in `envoy-gateway-system` at `EXTERNAL-IP <pending>` since the day it was created; Gateway `Programmed=False / AddressNotAssigned` with `status.addresses` empty; and every *other* signal read healthy — DNS pointed at `34.14.188.214`, the certificate was Ready, both Envoy pods were up — which is why the earlier diagnosis was "no free regional IP". The address is EXTERNAL and `status=RESERVED` in `asia-south1` (unbound, because nothing could bind it; capacity was never the problem), and the A record already points at it, so the fix needs no DNS step. `gcloud compute addresses describe substrate-ip --region=asia-south1` answers it in one call. **Update from the internal-front cutover:** the same name/value rule now binds `substrate-ip-internal`, and there the DNS step exists — a one-label private shadow zone instead of the public A record. | fixed: the annotation takes `google_compute_address.*.name`, `loadBalancerIP` keeps `.address` (the two fields want different forms), and `agentgateway.tf` — same latent bug, still dark — with it. Pinned by `deploy/gcp/substrate-ingress-config.test.js`. **Second update:** rendering *both* is now the mistake, not the fix — GKE logs `MixedStaticIP` on a Service that carries the address twice and the internal cutover then churned at `AddressNotAssigned` for ~9 minutes. The internal front (the default) pins by annotation only; `loadBalancerIP` survives on the public rollback branch. |

## Still pending

1. **Cause 5 — turn the app-side path on.** The plumbing half is done: the deploy
   workflow passes `substrate_url` (and the other thirteen `substrate_*` names) from
   repo variables, so `gh variable set SUBSTRATE_URL --body "<address>"` now reaches
   the orchestrator's env, and a plan that removes the last Cloud Run harness with the
   variable unset fails instead of shipping. The per-tenant alternative — `substrateUrl`
   (plus `substrateIngressUrl`, `substrateAtespace`, `substrateWorkerPool`, a
   digest-pinned `substratePlannerImage`) in the organization's settings — is unchanged
   and still wins for one org. What is left is picking an address that works, which is
   cause 9, then triggering a planner run with `agentPattern=substrate` and watching the
   actor reach `ACTIVE`.
2. **Cause 9 — give the planner a control plane it is allowed to dial.** Setting
   `substrate_url` is only half of it; the address has to actually reach ateapi, and
   the two ways to do that differ in what they expose:
   - **Private**: Cloud Run Direct VPC egress (or a Serverless VPC Connector) to the
     `api` Service, and `substrate_control_plane_public = false`. Nothing new is
     reachable from the internet, at the cost of a connector on every stack that runs
     agents, and a cluster whose internal LB the connector can actually see. The
     egress half is now mergeable (PR #280, dark); the reach half is not — `api` is
     headless (`ClusterIP: None`), so there is no address for VPC egress to dial until
     an internal L4 Service for it exists. None does in this repo.
   - **Public**: keep the existing route, fix its backend to `api:443`, and put an
     authN policy in front of it — an Envoy `SecurityPolicy`/JWT check, or the
     `SUBSTRATE_TOKEN` bearer the client already supports, enforced server-side. This
     is the branch `substrate_control_plane_public`'s own description asks for ("leave
     false until the planner reaches ateapi over VPC egress or an authN policy is
     attached to that route"). The **bearer** half of this option is what the current
     branch recovers (§5.4 of the integration doc): a 12 h credential minted by CI,
     stored in Secret Manager, read per request by the settings service, refused
     client-side when absent. Three things still stand between it and a usable route:
     the backend name/port (corrected), a TLS hop for the backend (no
     `BackendTLSPolicy` exists anywhere in this repo, and the `api` backend serves
     TLS from `/run/servicedns.podcert.ate.dev/credential-bundle.pem`, so a
     cleartext dial to `api:443` resolves and then fails at the transport), and the
     anonymous `grpc-status` probe that must answer 16 and never 0 before the front
     is treated as authenticated.
   Today the flag is on. It used to be dead in two independent ways — the front
   never got a forwarding rule (cause 10) and the backend named a Service that does
   not exist (cause 9) — so it failed closed by accident: the hostname was published
   and nothing behind it could answer. Both halves are now corrected, and the order
   this note used to prescribe ("CA + `BackendTLSPolicy` + corrected backend, then
   the anonymous probe from outside, then the two variables") is deliberately **not**
   followed. The variables go first because the failure mode they close is the
   quieter one: with the front reaching `Programmed=True` after cause 10, a
   `BackendNotFound` route is the only thing standing between a published hostname
   and an API that creates actors, deletes them and mints actor JWTs. A route that
   resolves to a TLS-only backend is the safe place to leave it in the meantime —
   the dial fails before any credential is examined, and the cluster still demands
   its one jwtProvider (`ate-api-authentication`), though that has only been observed
   on the cluster network and never through the Gateway. What is left is the CA +
   `BackendTLSPolicy`, then the anonymous probe from outside.
   `substrate_control_plane_public`'s own description still asks for false until that
   is settled, and the CI repo variable — currently true — is what decides it, not
   this module's default.

   > **Half of the private branch now exists, dark.** The gateway service carries an
   > optional `vpc_access` block (`gateway_vpc_egress_enabled` + `vpc_network` +
   > `vpc_subnet` + `vpc_egress_mode`, all off/inert by default — see
   > `deploy/gcp/gateway-vpc-egress.test.js`). It is deliberately only the egress
   > half: switching it on gives the gateway a *route onto* the VPC and changes its
   > source IPs to the subnetwork's primary range. It does **not** create anything to
   > dial, because `Service api` in `ate-system` is **headless** (`ClusterIP: None`),
   > so its 443 is per-pod and not answerable from outside the cluster. The remaining
   > work, in order: an internal L4 front for `api:443`; a firewall/NetworkPolicy rule
   > that admits the subnet's primary range; and the client's `ca` + TLS server-name,
   > since the listener serves a cluster-issued certificate rather than the public
   > hostname. Do not enable the switch expecting a working control plane before those
   > three.
   >
   > The claim that follows — that nothing in this repo provisions an internal LB — is
   > stale: `terraform-observability/front.tf` provisions one (the OTLP push front,
   > internal L4 on the same subnet). The two `internal_fronts.tf` files this section
   > used to point at — `terraform-substrate-gke/internal_fronts.tf` and
   > `terraform-flexprice/internal_fronts.tf`, with the `fleet.internal.` private zone
   > they wrote into — were deleted with the hosted fleet edge they existed for, so what
   > is true now is that no front for `api:443` exists and the substrate control plane
   > has no VPC-reachable endpoint. Wording mattered here: "the capability does not
   > exist" is how a dark module stays dark.
   >
   > Separate from the above, and **implemented (awaiting apply)**: the public Substrate
   > ingress front is now a fixed internal VIP. Nothing outside the VPC dials it
   > (the actor data plane has exactly one call site, from the orchestrator).
   > `substrate_front_internal` (default **true**) selects `substrate-ip-internal` +
   > the `Internal`/`Regional` annotations and retires the front's `Certificate`;
   > `substrate_vpc_egress_enabled` in the app root puts the three
   > `SUBSTRATE_URL` callers (orchestrator, provisioner, admin) on that VPC. It ships as
   > **one** cutover apply rather than the doc's two, guarded by the
   > `substrate_front_dns_tls_ready` precondition, because the name resolution, the TLS
   > Secret, and the DVE probe are the prerequisites no plan can satisfy — this root
   > manages no Cloud DNS for the front, so DNS and the certificate are operator-owned.
   > `SUBSTRATE_CONTROL_PLANE_PUBLIC` **stays true** — flipping it removes the only
   > working path, since `Service api` is headless and Cloud Run cannot dial a ClusterIP
   > (the three items above) — but the coupling this note suspected underneath it was
   > real and is fixed independently: the token-minting Role/RoleBinding no longer follow
   > that flag. Design, prerequisites, rollback:
   > [`SUBSTRATE_INTERNAL_FRONT.md`](./SUBSTRATE_INTERNAL_FRONT.md).
3. **Phase 3b**: move the system and substrate node pools off E2 too. That tears down
   `ate-system`, so it needs `gke_allow_destroy=true` and a re-run of the install
   afterwards. Separate PR, deliberate.
4. **`kubectl ate` for actor-level verification** — needs Go, which is not installed
   here (see the by-hand section). Actors are not CRDs — they live in the control-plane
   Postgres and are reached over the ateapi gRPC Control API, so this is the only
   read path that does not go through the app.
5. Noted, deliberately not implemented: the `gc_thresh*` / inotify node sysctls, the
   STS quota, ComputeClasses and capacity buffers, hyperdisk provisioned IOPS. All of
   these only matter past roughly 800 concurrent sandboxes per node.

## By hand, on the live cluster

The four things this fix had to change are all plain `gcloud` / `kubectl` — no
installer, no Go, no Terraform run. What each command is the by-hand form of:

```bash
PROJECT=adlc-9e72f CLUSTER=substrate-multitenant ZONE=asia-south1-a
POOL=substrate-multitenant WORKER_NODE_POOL=substrate-worker-pool

# 1. The worker nodes: N4 + Hyperdisk Balanced + 100 GB, and the autoscaling bounds.
#    gcloud accepts exactly ONE flag group per `node-pools update` call, so the
#    machine/disk group and the autoscaling group are two operations.
gcloud container node-pools update "$WORKER_NODE_POOL" --cluster "$CLUSTER" \
  --zone "$ZONE" --project "$PROJECT" \
  --machine-type=n4-standard-4 --disk-type=hyperdisk-balanced --disk-size=100GB \
  --boot-disk-provisioned-iops=3000 --boot-disk-provisioned-throughput=140
gcloud container node-pools update "$WORKER_NODE_POOL" --cluster "$CLUSTER" \
  --zone "$ZONE" --project "$PROJECT" \
  --enable-autoscaling --min-nodes=1 --max-nodes=4

# 2. The node image. `node-pools update` has no --image-type (not in GA, beta or
#    alpha), and the container v1 discovery document has no nodePools.patch method at
#    all — a PATCH or POST :patch there returns an HTML 404, not a JSON error. The
#    image lives on the *upgrade* command:
gcloud container clusters upgrade "$CLUSTER" --zone "$ZONE" --project "$PROJECT" \
  --node-pool "$WORKER_NODE_POOL" --image-type=COS_CONTAINERD --quiet
#    (--quiet is not optional in a script: the command prompts Y/n and exits 1 with
#     "This prompt could not be answered because you are not in an interactive session")

# 3. The bundled Postgres claim size (the original ask) — this one is NOT a gcloud
#    command: upstream's postgres.yaml hardcodes 500Gi and `ate-setup` has no flag,
#    so the install workflow rewrites the manifest before applying it. By hand it is
#    delete statefulset/postgres + pvc data-postgres-0, re-apply at 50Gi, then restart
#    deploy/ate-api-server so it re-runs migrations against the new database.
kubectl -n ate-system get pvc data-postgres-0 -o jsonpath='{.spec.resources.requests.storage}'

# 4. The WorkerPool (upstream only creates one with --demo): kubectl apply -f -, the
#    manifest in SUBSTRATE_INTEGRATION.md §5.3. Idempotent, so CI and a hand-run
#    apply converge.

# Then verify — read-only, PASS/FAIL per check:
deploy/gcp/substrate-check.sh
```

Three behaviours of this path worth knowing before trusting it:

* **A bad (machine type, disk type) pair is not rejected where it is set.** The
  `node-pools update` call and `terraform apply` both succeed; GKE only asks Compute
  when the MIG creates the instance, so the error surfaces as
  `Instance '…' creation failed: … disk type cannot be used by … machine type`
  minutes later, and the pool silently keeps its old template. The live symptom is a
  worker pool that reports `config.machineType` unchanged, not a failed operation.
* **`gcloud … describe --format="value(config.diskType)"` still works** after the move
  to `boot_disk`: the API mirrors the values into both `config.diskType` /
  `config.diskSizeGb` and `config.bootDisk.diskType` / `.sizeGb`. Read either, not a
  third name.
* **Terraform and this path do not fight.** The provider refreshes node-pool state from
  the API before planning, so a hand-applied change shows as no diff once the module
  defaults match it — which is the whole reason the corrected disk type landed in
  `variables.tf` in the same commit as this list.

## Following the official guide by hand

The guide is
[install-overview-substrate](https://docs.cloud.google.com/kubernetes-engine/ai-ml/install-overview-substrate).
It is written for a human at a terminal, and we do not follow it verbatim. Here is
exactly which parts we can run as shell and which we cannot.

**Cannot run here: the installer itself.** The guide's one command is

```bash
curl -sSL https://raw.githubusercontent.com/ai-on-gke/substrate-gke/main/install.sh | bash
```

and it needs Git, **Go**, `make`, Docker + buildx, `jq`, ADC
(`gcloud auth application-default login`) and `gcloud auth configure-docker
REGION-docker.pkg.dev` — and it explicitly refuses Cloud Shell because 5 GB of
persistent disk is not enough. This machine has Docker, jq and gcloud but **no Go**,
so `ate-setup` cannot be built locally. CI is therefore the installer's host:
`substrate-control-plane.yml` does the same thing with `actions/setup-go@v7` and
Workload Identity Federation instead of ADC. Two consequences worth knowing:

* The guide's `install.sh` is interactive (images, project, cluster, bucket, SPIFFE
  IDs). Our workflow passes those as the `SUBSTRATE_*` repo variables instead, so a
  re-run is non-interactive and diffable.
* The guide builds images from source into an `ate-images` Artifact Registry repo;
  we pull the release images from `ghcr.io/agent-substrate/substrate` at a pinned
  tag. The `release images present` preflight row is what substitutes for the build.

**Can run here, and does: everything after the install.** These are the guide's own
verification commands plus the checks for the things the guide does not cover:

```bash
kubectl get pods -n ate-system
kubectl get pods -n podcertificate-controller-system
kubectl get workerpools.ate.dev -A
kubectl -n substrate-workers get pods -l ate.dev/worker-pool=planner-pool -o wide
kubectl -n ate-system get pods -l app=atelet -o wide
kubectl -n ate-system get pvc data-postgres-0
gcloud container node-pools describe substrate-worker-pool \
  --cluster=substrate-multitenant --zone=asia-south1-a --format="value(config.taints)"
gcloud compute regions describe asia-south1 --format="value(quotas)" | jq '.quotas[] | select(.metric=="SSD_TOTAL_GB")'
deploy/gcp/substrate-check.sh          # all of the above, PASS/FAIL, read-only
```

`substrate-check.sh` is read-only: it never creates, applies, deletes or restarts
anything, so it is safe to run against a production cluster and safe to wire into an
alert. It takes `PROJECT` / `CLUSTER` / `ZONE` / `POOL` / `WORKER_NODE_POOL` /
`POSTGRES_CLAIM_GB` overrides and exits non-zero on a FAIL.

**The WorkerPool, which the guide says nothing about for non-demo installs.** The
manifest the install applies is `docs/SUBSTRATE_INTEGRATION.md` §5.3; the same object
can be created by hand with `kubectl apply -f -` and is idempotent, so
`mode=install` and a hand-run apply converge to the same state.

**`kubectl ate`** — the plugin that reads actors and workers straight from `ateapi`,
and the only comfortable way to confirm an actor reached `ACTIVE` from a terminal:

```bash
brew install go
git clone --depth 1 --branch v1.0.0 https://github.com/agent-substrate/substrate.git /tmp/substrate
(cd /tmp/substrate && go install ./cmd/kubectl-ate)
export PATH="$PATH:$(go env GOPATH)/bin"
kubectl ate get actors          # over gRPC to ateapi, needs the Control-plane route
```

Note the guide's own caveat: requests sent from a laptop are refused by the ingress
router, which admits only clients with a Pod certificate whose SPIFFE ID is on its
allowlist. `kubectl ate get actors` talks to the control plane, not the data plane, so
it works; sending traffic *to* an actor does not, unless it comes from an allowlisted
workload. The `substrate.archagentix.com` front no longer qualifies from a laptop either: it
is an internal VIP since [`SUBSTRATE_INTERNAL_FRONT.md`](./SUBSTRATE_INTERNAL_FRONT.md), so
reaching it needs a path onto the VPC (or a tunnel) in front of the auth it does carry.

## Deviations from the guide, and why

| Guide | Here | Why |
|---|---|---|
| `install.sh` on a local machine | `substrate-control-plane.yml` `mode=install` | no Go locally; CI has the toolchain and keyless auth, and the run is auditable |
| Build images from source into `ate-images` | release images from ghcr, tag pinned by `SUBSTRATE_VERSION` | no local Docker build in CI for this; the `release images present` row checks every image the install needs |
| Installer creates the cluster and its node pools | Terraform creates them (`terraform-substrate-gke`) | the pools need labels, taints and an actor-egress IAM binding the installer does not model |
| Cluster machine types `c3-standard-4` or larger | `n4-standard-4`, and therefore `hyperdisk-balanced` boot disks | `c3-standard-4` does not exist in `asia-south1-a` (only `-lssd` variants), and N4 has no Persistent Disk option to fall back on |
| Postgres on a 500 GiB PD | 50 GiB via a manifest rewrite | upstream hardcodes 500Gi and `ate-setup` has no flag for it; 500Gi consumed the whole regional SSD quota |
| `WorkerPool` only for `--demo` | created by the install workflow, one shared `planner-pool` | the app selects `ate.dev/worker-pool=planner-pool`, so the CR must exist without the demo |
| `cleanup-gcp` deletes everything | it does **not** delete the Postgres PD | its own note: find it with `gcloud compute disks list --filter="description~data-postgres-0"` |

## Corrections worth recording

* **Hyperdisk capacity is not the regional SSD quota — a comment said it was, before
  measuring.** The `substrate_max_nodes = 4` bound and the preflight's
  `disk quota headroom` row were both written assuming `hyperdisk-balanced` bills
  against `SSD_TOTAL_GB` the way `pd-balanced` does. It does not: with the N4 worker
  node live on a 100 GB hyperdisk-balanced boot disk, `SSD_TOTAL_GB` reads 50/500
  (that 50 is the Postgres volume, which `dynamic-rwo` provisions as `pd-balanced`),
  and `gcloud compute regions describe asia-south1` lists no Hyperdisk capacity metric
  at all. So the SSD arithmetic still guards a PD disk type, and for Hyperdisk the
  node count is a cost and `CPUS` decision. Both check implementations now say so
  instead of reporting headroom against a quota the disk never spends.
* **"The database holds nothing of value" was wrong when it was said.** The pre-install
  check ran `psql -c '\dt'`, which lists only the session `search_path` — and the
  control plane's tables live in the `substrate` **schema**, not `public`. The old
  database was migrated and populated; the 50Gi rewrite did delete real atespace and
  actor metadata. Snapshots in GCS survived and the app re-provisions its atespace, so
  no user work was lost, but the reading it was justified with was not sound. Use
  `select schemaname, count(*) from pg_tables group by 1` for this check, which is what
  `substrate-check.sh` relies on for the schema row.
* **Some Actions runs fail with no jobs at all.** On 2026-11-09, two runs triggered by
  the #269 merge ended `failure` with zero jobs, and two dispatched runs of the same
  workflow minutes apart got the full job set. `gh` prints "This run likely failed
  because of a workflow file issue" whenever a run fails without jobs, which is a
  guess, not a diagnosis — every workflow file in the repo parses clean
  (`npx js-yaml .github/workflows/*.yml`), all jobs that ran succeeded, and job-minutes
  for the month were nowhere near the plan limit. Treat a zero-job failure as transient
  and re-dispatch; investigate as a workflow bug only if the same trigger fails twice
  in a row with the file unchanged.
