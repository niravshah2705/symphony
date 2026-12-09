# `terraform-velero` — weekly GKE backups with native PD snapshots

This root installs [Velero](https://github.com/velero-io/velero) on the substrate
cluster and gives it one job: a **weekly whole-cluster backup** whose volume data is
copied by the GCP control plane, into a bucket this root owns, under an identity that
holds nothing else.

It exists because the repo had **no backup** — only preservation. The four
`deploy/gcp/*-cleanup.sh` runbooks write a `pg_dump`, `pools.json`, `pvc.yaml` and a
`pv-inventory.json`, then depend on the Persistent Disk surviving the node-pool
teardown because its PV says `reclaimPolicy: Retain`. The bytes never go anywhere. Two
holes that design cannot cover:

1. `docs/SUBSTRATE_INTEGRATION.md:354` — `ate-system/data-postgres-0` is on
   `dynamic-rwo`, which is `reclaimPolicy: **Delete**`. Deleting that PVC destroys the
   substrate control-plane database, and `substrate-cleanup.sh:5-7` names it as "the one
   object that cannot be rebuilt".
2. `.github/workflows/observability-nodepools.yml:241` — "the one backup this plane
   cannot take today" is a crash-consistent PD snapshot of the telemetry stores, because
   `roles/compute.storageAdmin` was never granted and "there is no dump format for any of
   them" (`:103`).

A compute snapshot is independent of the PV lifecycle, so both close here. The cleanup
scripts stay exactly as they are: they own the logical dump and the node-pool config, and
a crash-consistent disk copy is not a replacement for either.

## What is installed

| Object | Name (from `main.tf`'s locals) | Role |
|---|---|---|
| Helm release | `velero` | chart `12.2.5` from `oci://ghcr.io/vmware-tanzu/charts`, appVersion/image tag `1.18.2` |
| initContainer | `velero-plugin-for-gcp:v1.14.5` | the plugin — chart 12.x has no `configuration.plugins` key, an initContainer copying to `/target` is the whole mechanism |
| Namespace | `velero` | owned here (`create_namespace = false` on the release) — and excluded from the backup by `local.excluded_namespaces`, which is the only thing that can make that true |
| GSA / KSA | `substrate-velero-sa` / `substrate-velero` | Workload Identity pair, never a key file (`credentials.useSecret: false`) |
| Bucket | `${project_id}-substrate-velero` | a NEW bucket, `force_destroy = false`, one lifecycle rule as a runaway guard |
| BSL / VSL | `gcp-default` / `gcp-default` | rendered inside the release, so a malformed one is a Helm failure and `atomic` rolls back |
| Schedule | **`velero-weekly-full`** | the chart prefixes the release name — every runbook command uses the composed name |
| ClusterRole(+Binding) | `substrate-velero-backup` | the replacement for the chart's default `cluster-admin` binding |

## Why a `Schedule` CRD and not a GitHub Actions cron

The user asked for the backup on a GitHub Actions schedule and then chose the cluster
Schedule as the trigger, which is the right call for this cluster specifically:
`.github/workflows/substrate-cluster-power.yml` parks **every** pool at zero nodes from
18:30 UTC nightly and all weekend. A workflow-triggered backup would have to wake the
cluster, authenticate, and drive a controller — while the in-cluster cron only has to fire
in the window where a node already exists. Velero does **not** backfill a missed window,
which is why `backup_cron` is constrained to a weekday hour in 4–16 UTC by a precondition
in `velero.tf` rather than left to an operator's judgement.

The `velero_reconcile` job in `.github/workflows/deploy.yml` is how this Terraform gets
*applied* — path-filtered on `deploy/gcp/terraform-velero/**`, like every other root. It
triggers no backups and adds no `schedule:` to `.github/`.

## The mechanism, and the three knobs that decide what this even is

`snapshotsEnabled: true` + `deployNodeAgent: false` + `features: ""`.

Native PD snapshots go through the Compute API, so **no pod is involved in taking one** —
that is what makes them survive the nightly drain. The node-agent DaemonSet would be
evicted daily and would stream a filesystem copy that gets interrupted mid-upload;
`main.tf` refuses `deploy_node_agent = true`. `features: ""` means the disks stay in the
Compute API rather than moving to in-cluster `VolumeSnapshot` CRDs, which is what the
`ttl` → `DeleteBackupRequest` → `DeleteSnapshot` reclaim chain depends on; the GCP plugin
has handled `pd.csi.storage.gke.io` volumes natively since v1.4.0.

Retention has **one** knob: `ttl`. Velero has no count-based retention, so
`backup_retention_days` (60) is the whole policy — roughly eight weekly copies — and the
bucket's `backup_object_expiry_days` (75) is a runaway guard that must stay strictly
greater. `bucket.tf` and `deploy/gcp/velero-infra.test.js` both assert the inequality,
because a bucket rule that fires first deletes backups whose `Backup` object still reads
`Completed` and whose restore dies partway on missing blobs.

## Deliberate absences

* **No `google_service_account_key`,** anywhere in this root. `credentials.useSecret` is
  `false` and `iam.tf`'s `workloadIdentityUser` binding is its pair; the test asserts both
  halves. A JSON key in Kubernetes state is the repo's standing refusal, not this root's
  shortcut.
* **No retention policy / bucket lock.** Velero rewrites object metadata as a Backup moves
  `New → InProgress → Completed`, and GCS only offers bucket-level uniform locking, so
  immutability there means a permanently stuck Backup. An operator asking for
  ransomware-proof backups gets this paragraph, not a half-working lock.
* **No versioning.** Old generations would accumulate outside both the `ttl` and the
  lifecycle rule's age calculation.
* **No node pool.** Velero pins to the untainted `substrate-system-node-pool` with
  `nodeSelector` and **zero tolerations**; `base.yaml` explains why a `fleet.dev/dedicated`
  toleration would be wrong rather than merely unnecessary.
* **No `cluster-admin`.** See `rbac.tf` for what the narrower grant does and — stated
  plainly — does *not* buy: the pod can still read every Secret, because that is the scope
  an operator asked for.
* **No grant to the GitHub deployer SA.** `compute.storageAdmin` lands on the Velero GSA
  only, so the four existing `*-nodepools.yml` headers that say "needs `roles/compute.storageAdmin`,
  not granted" remain **true for the runner**. Their `--with-disk-snapshot` flag stays off.

## Known gaps

* **Nothing alerts on a missed week outside the telemetry plane**, and the telemetry pool
  is itself a backup *subject* that is parked nightly. `base.yaml`'s `VeleroNoNewBackup`
  fires after 8 days, which is the only machine-readable evidence a backup ever ran — treat
  it as partial.
* **The live `Schedule` still carries the pre-§2 exclusion list.** `main.tf` now puts
  `var.namespace` in `local.excluded_namespaces`, but the deployed object was written before
  that: until the next `velero_reconcile` apply it is `[kube-node-lease,
  substrate-snapshots, substrate-credentials]`, and any backup taken in between holds the
  plane's own BSL/VSL/Schedule and this release's Helm Secret. Verify with
  `kubectl -n velero get schedule velero-weekly-full -o jsonpath='{.spec.template.excludedNamespaces}'`.
* **Snapshots are crash-consistent, not application-consistent** — the same caveat
  `litellm-cleanup.sh:201` records. PostgreSQL replays WAL and recovers cleanly; the
  `pg_dump` remains the logically-consistent artifact.
* **Snapshot CMEK is unreachable from Velero.** The plugin's VSL config accepts exactly
  `snapshotLocation`, `snapshotType`, `project`, `credentialsFile`, `volumeProject`
  (`volume_snapshotter.go:71-79`) — no encryption key. `backup_cmek_enabled` therefore
  encrypts the **bucket** only, and ships `false` until `APPLY.md` §0's prerequisite is met.
* **Restore is cross-zone-capable but not cross-region**: GCP PD snapshots are regional.
* **`velero restore` is a whole-cluster / fresh-cluster operation here, never an in-place one.** The
  same `features: ""` that makes the `ttl → DeleteSnapshot` chain work is what leaves no
  `VolumeSnapshot` CR behind, so a namespace-mapped restore of one claim produces a `Pending` PVC
  bound by name to the live disk (§6, observed). A single-database recovery therefore runs through
  `gcloud compute disks create --source-snapshot` plus a static PV, not through the Velero CLI.
  Enabling the CSI/Data-Mover features would change this, and would also change the reclaim chain the
  retention policy depends on — it is not a free flag.

## What has and has not been checked

`terraform init/validate/fmt` pass. The values are render-checked against the pinned chart
rather than against its README: `helm template velero /path/to/chart/velero --version 12.2.5`
with `values/velero/base.yaml` plus a file mirroring `velero.tf`'s `yamlencode` block renders the
exact objects the release will apply. That is the only check that can see a **misspelled values
key**, because Helm accepts unknown keys in a map with `additionalProperties` unset: the flag
simply stops appearing in the rendered args while the release stays deployed and every Backup
still reads `Completed`. Three examples it rules out here — `metrics.port` does not exist (8085 is
hardcoded as the `containerPort`, inside the same `metrics.enabled` guard as the probes, which is
why disabling metrics is not free); `metrics.prometheusRule.spec` must be a **flat rule array**,
since `templates/prometheusrule.yaml` supplies the `groups: [{name: …, rules: …}]` wrapper itself
and the CR shape fails its schema with `got object, want array`; and the sync/timeout flags are
`configuration.backupSyncPeriod` / `configuration.defaultItemOperationTimeout`, not a
`configuration.controller` sub-map (that one IS schema-gated: `additionalProperties: false`, so it
errors at install instead of failing quietly). The rendered Deployment, `Schedule`, BSL/VSL,
ServiceAccount annotation, `nodeSelector` on both the Deployment and the upgrade-CRDs Job, and the
absence of any `/credentials` mount are what `deploy/gcp/velero-infra.test.js` pins by name.

**What the first live plan caught:** `terraform validate` is type-checking, not precondition
evaluation, and the cron-window precondition aborted the plan rather than refusing it — it read
`split(" ", var.backup_cron)[2]` as the hour, but field 3 of a 5-field cron is the day-of-month
`*`, and `tonumber("*")` is an undiagnosed abort, not a false condition. The fix (`velero.tf:240-245`)
indexes field 1 inside `try(…, -1)` so the comparison is total against any input; the suite pins
the index, and the corrected condition was verified against seven cron shapes in a scratch root.
The lesson generalises: a precondition whose expression can error defeats its own error message.

**What the first live apply caught, that no offline check could:** three things, all now pinned.

1. **`Available` is not instant.** The apply that creates the `workloadIdentityUser` binding also
   starts the pod that consumes it, and GCP's IAM takes minutes to agree. The BSL reported
   `Unavailable` with `iam.serviceAccounts.getAccessToken` denied for ~9 minutes, then went
   `Available` untouched. The preflight read the phase once and called it a broken identity pair.
   It polls for 10 minutes now.
2. **The CLI is not on `PATH`.** The server image is distroless and keeps the binary at `/velero`, so
   `kubectl exec deploy/velero -- velero backup create …` fails with "executable file not found in
   `$PATH"` — the proof step would never have taken a backup at all, in CI or from the runbook.
3. **A `name~<backup>` snapshot filter is vacuous.** The GCP plugin names a snapshot after the
   *disk* (`pvc-<pv-uid>-<snapshot-uuid>`); the backup name only appears inside the snapshot's
   description JSON. So `gcloud compute snapshots list --filter="name~'ci-preflight-…'"` matches
   nothing forever, and the "snapshots were reclaimed" assertion passed while being blind. The
   reclaim check now reads the Backup's own `status.volumeSnapshots` IDs before deleting.

A fourth was caught outside this root's boundary but belongs to it: `if: inputs.X_plan_only !=
'true'` never stops anything, because GitHub coerces a boolean input and a quoted string to numbers
and `Number('true')` is NaN. The run dispatched with `velero_plan_only=true` applied 11 resources.
Four roots carried that gate (`flexprice`, `litellm`, `observability`, `velero`); all four now read
a step output — the shape the substrate `gke` job already used.

**What has been proven, on the live plane (2026-12-09):** `phase=Completed` with
`volumeSnapshotsAttempted: 10`, `volumeSnapshotsCompleted: 10`, `failed: 0`, no validation errors,
no warnings — covering `ate-system/data-postgres-0` (the `dynamic-rwo` PVC whose PV is
`reclaimPolicy: Delete`, the reason this root exists), the four FlexPrice stores,
`shared-stores/fleet-postgres`, and the telemetry DBs. Deleting the backup through the CLI then
removed all 10 compute snapshots and emptied the bucket, so
`ttl → DeleteBackupRequest → DeleteSnapshot` works end to end and the 60-day window is real.

**§6's restore drill has been run too (2026-12-09), and it changed what this root is.** A
`pd-balanced` snapshot of `ate-system/data-postgres-0` was cloned into a new Compute disk, mounted
through a `Retain` static PV, and started: PostgreSQL 18 found `Database cluster state: in
production`, logged `database system was not properly shut down; automatic recovery in progress`,
replayed `0/54AD9E0 → 0/54DB540`, reached `ready to accept connections`, and returned `atepg` with
all 23 `substrate` tables and rows wherever the live database had them. So the bytes are
restorable, and the live plane was never touched.

The drill also disproved the procedure it was written with, twice over. **A namespace-mapped
`velero restore` restores no data while `features: ""`**: with native Compute snapshots there is no
`VolumeSnapshot` CR for the CSI driver to clone from, the PV item in the tarball still names the
*live* disk, and the restored claim comes back `Pending` — bound by name to a volume that is attached
somewhere else — while the `Restore` reports `Phase: Completed` and no error. `velero restore` is
therefore a **fresh-cluster** operation for this root, not an in-place one, and the data drill has to
go through `gcloud compute disks create --source-snapshot`. Three further traps are in
[`APPLY.md`](./APPLY.md) §6 because each one reads as a broken backup and is not: the
`data-source-type` StorageClass parameter is rejected outright by `pd.csi.storage.gke.io`, the
regional `SSD-TOTAL-GB` quota is already exhausted so a drill disk must be `pd-standard`, and a
crash-consistent snapshot of a containerised PostgreSQL carries a `postmaster.pid` naming PID 1 —
which exists in every new container, so the restore claims another server is running until the stale
file is deleted.

**§2's credential reconciliation ran on 2026-12-09 and it produced one defect and one correction to
the reasoning.** The exclusion list on the live `Schedule` was
`[kube-node-lease, substrate-snapshots, substrate-credentials]` — **the release's own namespace was
missing**, so the weekly tarball was taking `velero` with it: the live BSL/VSL/Schedule objects, the
Helm release Secret (which holds the rendered values), and `velero-repo-credentials`. Nothing about a
Velero install keeps the controller out of its own scope; `local.excluded_namespaces` now names
`var.namespace`, and `namespaces.tf` says that the guarantee is a rule rather than a construction.
The other half of §2 came out clean, though not for the reason the section assumed: no Terraform root
in `deploy/gcp/` declares a single `kubernetes_secret`, and the three names that ever appear in
`substrate-credentials` (`ghcr-pull-and-clone`, `openrouter-api-key`, `image-registry-creds`) are
written at dispatch time by `syncSubstrateSecrets` out of the settings service's org vault — so
excluding the namespace destroys nothing that a later dispatch cannot rebuild, and the namespace is
in fact empty right now (`substrate-cleanup.sh`'s own header reports 0 `kind: Secret` objects in its
export for the same reason). The correction matters for what an operator should actually protect:
that upstream counterpart is **not** Secret Manager as §2 used to say — it is a Firestore document
(`organizations/{org_id}/secrets/vault`), which lives outside Velero's reach by definition, and on
this plane it is sealed by `InMemoryKms` because no Cloud KMS keyring exists in the project
(`secret_vault_kms_enabled` is off, so the settings revision carries no `KMS_KEY_NAME`) and that fake
is base64 with a prefix rather than encryption. Backing up the cluster does not touch either half of
that. See APPLY.md §2.

**What the second live run caught was the check, not the plane.** The preflight failed on
`volumesnapshotlocation never reached Available`, and the VSL had **no `.status` at all**: velero
1.18.2 starts 17 controllers and not one reconciles a `VolumeSnapshotLocation`, so the CRD's lone
`status.phase` field is never written and `<none>` is the correct terminal state. The step's own
`// "Pending"` fallback turned that silence into a fake phase, and its error text pointed at a
Workload Identity pair belonging to a plane that had just snapshotted 10 disks through that exact VSL.
The gate now polls the BSL alone (that half *is* a real async validation, and the 9-minute propagation
window above is why) and checks the VSL for the three things that are observable: that it exists, that
a VolumeSnapshotter is registered under the provider it names, and that every config key sits inside the
plugin's allowlist — an unknown key is rejected at backup time and appears nowhere else. Fixing that
exposed a second trap in the same line: under `set -o pipefail`, `kubectl logs | grep -q` exits **141**
even when the line matches, because `grep -q` stops at the match and `kubectl` dies on the SIGPIPE. That
one is documented in APPLY.md §4 and still bites anything that reads a log stream.

**…and a third, three seconds later.** Once that gate passed, the next command failed the run:
`/velero backup create … --label "fleet.dev/backup=preflight"`. velero has no `--label` flag — only
`--labels mapStringString` — so it printed `An error occurred: unknown flag: --label` and `set -e`
aborted the step, which is why that run left **no Backup and no snapshot behind** (verified: `kubectl
-n velero get backup` empty, `gcloud compute snapshots list` 0 items). The create line had never
executed in CI: every earlier run died at the BSL single-read and then at the VSL phase, so a wrong
flag sat downstream of a gate that could not pass. That is the general shape of this root's bug list —
an unreachable check hides everything after it, and only running the step finds it.

**The fourth was in the step *after* the proof.** With `--labels` fixed, the preflight completed —
`preflight backup completed with 10/10 snapshots and all 10 were reclaimed`, the first time that claim
ran from CI — and then the job went red anyway, because the operator-summary step read the exclusion
list with `terraform output -raw`, and `-raw` rejects a tuple. Read the outcome, not the colour: this
is a run where the plane passed and the reporting failed. That output is now read via `-json`, and the
`-raw` lines each got the newline they were missing (without it, five `sed`s concatenated the summary
into one row, which is how the same log also proved the point).

**The fifth was a check that expired.** The replacement registration probe grepped
`kind=VolumeSnapshotter` out of `kubectl logs deploy/velero`, and it passed three runs in a row — for the
first few hours. velero prints its plugin registrations *once*, at process start; kubelet rotates the
container log, `kubectl logs` returns only the newest file, and velero's per-item backup chatter fills
that file. Five hours after install the oldest surviving line came from a 12:58 proof backup and
`grep -c 'registering plugin'` was **0**, so the gate fired on a healthy plane — and did the same thing
the VSL phase had done: aborted **before** taking the proof backup it exists to take. At that same moment
`/velero plugin get` answered `velero.io/gcp  VolumeSnapshotter`, from the running server's registry,
where nothing rotates and no `exec` truncation applies. The step reads the registry now. The rule for
any future gate in this job: **a controller-written `.status`, or an RPC to the server, is a gate; a log
tail is a timer.**

## Turning it on

[`APPLY.md`](./APPLY.md) is the runbook: §0 the CMEK/`cloudkms.admin` prerequisite, §1 the
first apply, §2 the `substrate-credentials` reconciliation you must complete before you
trust the exclusions, §5 the first backup, §6 the restore drill — run, and its outcome,
§7 the RBAC fallback decision.
[`terraform.tfvars.example`](./terraform.tfvars.example) is the input set.
