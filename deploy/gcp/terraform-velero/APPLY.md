# APPLY — `terraform-velero`

The order, the one-time prerequisites, and what "the backup plane actually works" looks
like. Every command runs from this directory unless it says otherwise, with
`PROJECT=<project_id>`, `CLUSTER=substrate-multitenant`, `NAMESPACE=velero`.

**Read §2 before you trust an exclusion, and §6 before you call this live.** A green
`helm_release` is not evidence that a backup can be taken, and a `Completed` backup is not
evidence that it contains anything restorable. Those two gaps are the entire failure shape
of this root.

## 0. Prerequisites, in the order they can actually be satisfied

1. **The cluster exists and `kubectl` points at it.** `var.cluster_name` is read through a
   data source, never created:
   `gcloud container clusters get-credentials "$CLUSTER" --region <region> --project "$PROJECT"`.
   `var.zone` must equal the cluster's real location — the snapshots this root takes are
   zonal-relevant and `var.region` must contain that zone or a restore cannot attach the disk.
2. **The pool exists and is schedulable.** `var.node_pool_name` defaults to
   `substrate-system-node-pool`, created by `../terraform-substrate-gke/gke.tf:178-238`. This
   root creates no pool. If the pool is parked (it is, 18:30–03:00 UTC nightly and all
   weekend, per `.github/workflows/substrate-cluster-power.yml`), the release sits Pending and
   `atomic` rolls it back at 900s without saying why. `velero_reconcile` waits for a Ready node
   first — do not apply by hand outside the 03:00–18:30 UTC window.
3. **Your identity can do the work.** `roles/container.admin` for the release,
   `roles/storage.admin` for the bucket, and — because `iam.tf` *writes* IAM —
   `roles/resourcemanager.projectIamAdmin` plus `iam.serviceAccountAdmin` on the project.
   The CI deployer SA holds the first two; the IAM half is why §1 says an apply of this root is
   a wider blast radius than a node-pool edit, and why `iam.tf`'s grants are reviewed by a
   human rather than dispatched blind.
4. **A state bucket.** Never local state: `-backend-config="prefix=substrate/velero"`.
5. **Only for CMEK (`backup_cmek_enabled = true`): `roles/cloudkms.admin`.**
   `../terraform/kms.tf:15-20` already records the reason this ships dark — creating or reading
   a keyring needs `cloudkms.keyRings.get`, which the CD service account does not have out of
   the box. The one-time fix, in order:
   ```bash
   # (a) confirm the keyring exists — it is gated on ../terraform's secret_vault_kms_enabled
   gcloud kms keyrings describe "$VAR_KMS_KEYRING" --project "$PROJECT" --location "$REGION"
   #   if that 404s, ../terraform has never been applied with secret_vault_kms_enabled = true;
   #   do that first, or point var.kms_keyring at a keyring that does exist.
   # (b) grant the deployer read on it
   gcloud kms keyrings add-iam-policy-binding "$VAR_KMS_KEYRING" \
     --project "$PROJECT" --location "$REGION" \
     --member "serviceAccount:$DEPLOYER_SA" --role roles/cloudkms.viewer
   ```
   Without (a), the plan fails with `KeyRing not found` — the loud direction, which is why the
   default keyring name is `../terraform`'s rather than a keyring invented here. With CMEK off,
   the bucket is Google-managed-encrypted and the Secret objects inside it are protected by
   project IAM only. `outputs.tf`'s `cmek_enabled` prints which state you are in.

## 1. Ordering

```
../terraform-substrate-gke  ──►  THIS ROOT            ──►  nothing downstream
   (cluster, pools, the         (bucket + GSA + WI +       the restore is a runbook,
    enabled compute/container    RBAC + release +          not a Terraform dependency
    APIs, network.tf:9-14)       Schedule)
```

| Direction | What moves | Where it is read |
|---|---|---|
| substrate-gke → here | the cluster (data source), `substrate-system-node-pool`, the enabled `compute`/`container`/`iamcredentials` APIs, and the spellings of `substrate-credentials` / `substrate-snapshots` | `main.tf`, `variables.tf`, `apis.tf` |
| `../terraform` → here | the `aifleet-secrets` KMS keyring, read-only | `kms.tf`, §0.5 |
| here → telemetry plane | the `ServiceMonitor` + `PrometheusRule` labelled `fleet.dev/telemetry: enabled`, which `terraform-observability/kps.tf:144-146` selects | `values/velero/base.yaml` |

Nothing here writes an object another root owns. It creates no namespace outside its own, no
pool, and no grant to the GitHub deployer SA.

**API enabling is an absence on purpose** — `apis.tf` adds only `storage.googleapis.com` and
(when CMEK is on) `cloudkms.googleapis.com`. The other three this root needs are already enabled
by `../terraform-substrate-gke/network.tf:10`, `:9` and `:14`.

## 2. The `substrate-credentials` reconciliation — run 2026-12-09, results below

`exclude_credentials_namespace` is `true` because AGENTS.md forbids *"a fifth place for a key"* and
`substrate-cleanup.sh:16-19` refuses in writing to copy these values into a bucket. The residual risk
is the mirror image: **if any Secret in that namespace has no counterpart elsewhere, excluding it
makes it unrecoverable.** So the diff gets run once, honestly.

```bash
# NAMES, TYPES and KEY-NAMES only. Never `.data` — that is the base64 of every value,
# and a file holding it is a copy of every org credential. (The version of this command
# that used to be here read KEYS:.data into /tmp/live.txt, i.e. it wrote the secrets out
# while claiming to list their keys. `litellm-cleanup.sh`'s secretsPolicy is the rule:
# names and keys only; values never copied.)
kubectl get secrets -n substrate-credentials \
  -o custom-columns=NAME:.metadata.name,TYPE:.type | tee /tmp/substrate-creds.txt
# what the backup actually excludes, as the cluster sees it:
kubectl -n velero get schedule velero-weekly-full -o jsonpath='{.spec.template.excludedNamespaces}{"\n"}'
```

**What came back (this plane, 2026-12-09).** The namespace is **empty**: no Secret object at all,
only the `default` ServiceAccount and the CA ConfigMap. That is not luck, it is the design —

* **No Terraform root in `deploy/gcp/` declares a `kubernetes_secret`.** `grep -rn 'resource
  "kubernetes_secret'` across every root returns exactly one hit, and it is an assertion in
  `agentgateway-config.test.js:211` that no Secret is written from there. So *nothing* in the
  excluded namespace is category (i): a `terraform apply` recreates no Secret, because none was ever
  declared. `terraform-substrate-gke/namespaces.tf:69-79` creates the **namespace** and its label, and
  `substrate.tf:241` grants one Role to read it.
* **The Secrets arrive at dispatch time.** `syncSubstrateSecrets`
  (`packages/shared-core/src/agent/substrate-runner.js:55-151`) writes at most three names —
  `ghcr-pull-and-clone`, `openrouter-api-key`, `image-registry-creds` — from `secrets.githubToken` /
  `openrouterApiKey` / `imageRegistryPassword`, which the orchestrator resolves from the settings
  service. Each is a **derived copy** whose source is the org vault, re-written on the next dispatch.
  Category (iii): throwaway.
* `substrate-cleanup.sh:23-28` independently reports its namespace export contains 0
  `kind: Secret` objects — the same emptiness, observed from the other direction.

**The correction, and it is the part that matters for what you protect.** §2 used to say every live
Secret must be accounted for as *"mirrored in Secret Manager"*. That is the wrong map of this fleet.
`gcloud secrets list` on the plane returns 33 secrets (`github-token`, `anthropic-api-key`,
`substrate-ateapi-token`, `org-s2s-signing-key`, the FlexPrice/LiteLLM/Grafana ones, and two
per-org-ish `archagentix--common--*`), and **there is no vault document in Secret Manager**: the
encrypted per-org vault is a **Firestore** document — `services/settings/app/core/firestore.py`,
paths like `organizations/{org_id}/secrets/vault`, which is what AGENTS.md's "vault doc" names.
Firestore is not a Kubernetes object, so no Velero configuration — including flipping
`exclude_credentials_namespace` to `false` — copies it. Two consequences, both outside this root:

1. Excluding `substrate-credentials` costs nothing, because the copy it excludes is rebuildable from
   a store the backup does not cover. The store, not the namespace, is the thing with no backup
   here: on the `(default)` database in `asia-south1`, `gcloud firestore databases describe` reports
   `pointInTimeRecoveryEnablement: POINT_IN_TIME_RECOVERY_DISABLED` and
   `deleteProtectionState: DELETE_PROTECTION_DISABLED`, and `gcloud firestore backups list` returns
   0 items. No runbook in `deploy/gcp/` mentions Firestore backup, because until this diff nothing in
   the repo had a reason to look at it.
2. The vault's encryption is nominal on this plane. `kms.tf` creates the keyring only under
   `secret_vault_kms_enabled`, `settings_service.tf:275-277` emits `KMS_KEY_NAME` only
   `for_each` over keys that exist, and `gcloud kms keyrings list` returns **0 items in every
   location** — so `kms_key_name` is empty and `get_kms()` falls back to `InMemoryKms`, whose
   `encrypt()` is `base64(_INMEM_PREFIX + plaintext)` (`crypto/kms.py:38-49`). Nothing about the
   CMEK discussion in §0 or the exclusion in this section changes that, and a restore cannot fix it:
   the KMS key, unlike the disks, has no backup anywhere.

So the accounting §2 asks for now resolves as: **every object in the excluded namespace is category
(iii), and the residual risk has moved to the source store.** No need to flip
`exclude_credentials_namespace` for durability reasons; if it is ever flipped for convenience reasons,
§0.5 stops being optional exactly as before, because then the CMEK bucket holds a second copy of
every org credential with its own rotation path.

**And one defect the diff caught, which is the reason to run it.** The `excludedNamespaces` the live
`Schedule` reported were `[kube-node-lease, substrate-snapshots, substrate-credentials]` — the
release's **own** namespace was not among them, even though `namespaces.tf` argued it was outside the
scope "by construction". There is no such construction: a Backup with no `includedNamespaces` takes
every namespace except the ones listed here, so the weekly tarball was collecting the live BSL/VSL/
Schedule objects, the Helm release Secret (which holds the rendered values of this very root), and
`velero-repo-credentials` — the double-GC failure the same comment describes as unacceptable.
`local.excluded_namespaces` now includes `var.namespace`; applying it rewrites the Schedule.

Do **not** exclude `cert-manager`'s Certificate Secrets: they live in the app namespaces, and a
restore without them re-issues against Let's Encrypt's production rate limit.

## 3. Plan

```bash
terraform init -backend-config="bucket=$STATE_BUCKET" -backend-config="prefix=substrate/velero"
terraform plan -var="project_id=$PROJECT" | tee /tmp/velero-plan.txt
```

With `velero_enabled = false` — the default — the plan must be **empty**. That is the contract
with every deployment that has never heard of this root, and `deploy.yml`'s `changes` job keeps it
true by dispatching the reconcile only on a path change.

## 4. Apply

```bash
terraform apply -var="project_id=$PROJECT"
```

Then, in this order, because `wait = true` only proves the pod answers on `/metrics`:

```bash
kubectl -n "$NAMESPACE" get pods -l app.kubernetes.io/name=velero -o wide   # Ready, on the pinned pool?
kubectl -n "$NAMESPACE" get backupstoragelocation                           # must read Available
kubectl -n "$NAMESPACE" get schedule velero-weekly-full -o yaml | yq .spec   # paused/schedule/template
```

A BSL that reads `InvalidConfiguration` means a config key outside the GCP plugin's allowlist —
check for a `region` key, which the chart README's generic example shows and the plugin rejects.
`Available` on the BSL is the pass condition; a pod that is Ready with a BSL that is not is the green
release with a dead plane.

**A VSL never reads `Available`, and that is not a fault.** velero 1.18.2 starts 17 controllers and
none of them reconciles a `VolumeSnapshotLocation`; the CRD's `status` is a single `phase` field that
nothing writes, so `kubectl get vsl` shows `<none>` for the object's whole life. This section used to
say *both must read Available*, and the CI preflight implemented that sentence — so the gate could
never pass, and its error text blamed the Workload Identity pair of a plane that had just taken 10
compute snapshots through that same VSL. What a VSL can be checked for is three things, none of them a
phase:

```bash
# 1. the object exists and names the provider this root installs a plugin for
kubectl -n "$NAMESPACE" get volumesnapshotlocation -o jsonpath='{.items[*].spec.provider}{"\n"}'   # velero.io/gcp

# 2. the server REGISTERED a VolumeSnapshotter under that name. Ask the running server, not its
#    stdout: the initContainer that copies the binary into /plugins is the whole mechanism, and a
#    pod that never got it is still Ready.
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero plugin get | awk '$2 == "VolumeSnapshotter"'

# 3. every config key is inside the plugin's allowlist: snapshotLocation, snapshotType, project,
#    credentialsFile, volumeProject (velero-plugin-for-gcp volume_snapshotter.go)
kubectl -n "$NAMESPACE" get volumesnapshotlocation -o jsonpath='{.items[*].spec.config}{"\n"}'
```

The third is the one worth scripting: an out-of-allowlist key is rejected when a backup asks the
plugin for a snapshot, so it surfaces in no release status, no event, and no object — only in a failed
weekly window. The definitive proof a VSL works is a `Backup` with `volumeSnapshotsAttempted >= 1`,
which is §5, not §4.

**Check 2 was a `kubectl logs | grep 'kind=VolumeSnapshotter'` until it proved itself a timer.** The
line it searched for is real — velero prints `msg="registering plugin" command=/plugins/velero-plugin-for-gcp
kind=VolumeSnapshotter … name=velero.io/gcp` at startup — but it is printed *once*, at process start, and
kubelet rotates the container log while `kubectl logs` returns only the newest file. velero's per-item
backup chatter fills that file in hours. Measured on the live pod five hours after install: the oldest
surviving line was from a 12:58 proof backup, `grep -c 'registering plugin'` was **0**, and the gate that
grepped for it failed the run — while `/velero plugin get` still answered `velero.io/gcp VolumeSnapshotter`
and the plane had ten snapshots to its name. A log-tail check on this Deployment is only valid for the
first few hours of a pod's life, so the CI preflight now reads the server's plugin registry instead.

> Two traps on any `kubectl logs` read from a `set -o pipefail` shell. **One:** `kubectl logs | grep -q`
> exits **141** even when the line matches, because `grep -q` stops at the first match and `kubectl` dies
> on the resulting SIGPIPE — capture the stream into a variable and grep a here-string, or use `grep -c`.
> **Two:** the absence of a line means nothing, because the buffer only holds the recent tail (above).

**Give `Unavailable` ten minutes before believing it.** The binding that lets the pod mint a token
is created by the same apply that starts the pod, and GCP's IAM needs minutes to agree — the first
live apply reported

```
cannot fetch token: compute: Received 403 `Unable to generate access token; IAM returned 403
Forbidden: Permission 'iam.serviceAccounts.getAccessToken' denied on resource`
```

for nine minutes and then went `Available` with nothing changed. Poll rather than conclude:

```bash
kubectl -n "$NAMESPACE" get bsl -w        # or: for i in $(seq 1 40); do ...; sleep 15; done
```

If it is still `Unavailable` after that, the pair really is half-applied: `gcloud iam
service-accounts get-iam-policy substrate-velero-sa@$PROJECT.iam.gserviceaccount.com` must name
`serviceAccount:$PROJECT.svc.id.goog[velero/substrate-velero]`, and `kubectl -n "$NAMESPACE" get pod
-o jsonpath='{.items[*].spec.serviceAccountName}'` must return the annotated KSA, not `default`.

## 5. The first backup — deliberately, not as a side effect

`backup_skip_immediately` defaults to **`true`**, so applying this root does **not** snapshot every
in-scope PD in the cluster. That is a deviation from the original plan, chosen because the first run
is spend and a load event an operator should schedule rather than inherit from a late-night merge.

```bash
# proof run (this is what velero_reconcile's preflight step does, and why)
# `/velero`, not `velero`: the server image is distroless and keeps the binary at the filesystem
# root, off PATH — `exec deploy/velero -- velero ...` answers "executable file not found in $PATH".
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero backup create preflight \
  --storage-location gcp-default --snapshot-volumes --include-cluster-resources --ttl 1h
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero backup describe preflight | grep -Ei 'phase|snapshots|validation'
```

**`volumeSnapshotsAttempted: 0` is a failure, not a clean run** — that is the
silently-backing-up-nothing state this root exists to escape: the tarball contains every manifest
and no data, which is the most convincing-looking empty backup there is. `errors: 0` on the same
line is the other half (`PartiallyFailed` reads `Completed` for its objects while zero volumes
were snapshotted).

List the snapshots the backup produced BEFORE deleting anything. The join is the snapshot's
**description**, because it is the only place the backup name appears:

```bash
SNAPS="$(gcloud compute snapshots list --project "$PROJECT" \
  --filter="description~'preflight'" --format='value(name)')"
echo "$SNAPS" | sed 's/^/  /'
```

**Do not read them off the `Backup`.** With `snapshotsEnabled: true` and `features: ""` the Backup
records only the *counts* — `volumeSnapshotsAttempted` / `volumeSnapshotsCompleted` — and no ID map,
so `jq` finds nothing on a backup that snapshotted ten volumes.
The tarball's PV item is the same story from the other side: it names the **live** disk in
`spec.csi.volumeHandle` and carries no snapshot reference. That is not a gap in the evidence, it is
the reason §6 restores through the Compute API rather than through `velero restore`.

Then delete it, because the delete is the test:
```bash
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero backup delete preflight --confirm
# every name from the list above must now be gone:
gcloud compute snapshots describe <name> --project "$PROJECT"
```

**Not `--filter="name~velero-preflight"`.** The GCP plugin names a snapshot after the *disk* it
copied — `pvc-<pv-uid>-<snapshot-uuid>` — and puts the backup name only in the snapshot's
description JSON, so a name filter matches nothing and the check passes while being blind. The
first proof run produced 10 snapshots (`ate-system/data-postgres-0`, the four FlexPrice stores,
`shared-stores/fleet-postgres`, the telemetry DBs) and `name~'preflight'` listed zero of them.

**Not `kubectl delete backup` either.** That removes the CR and leaves the snapshots and the
tarball in the bucket; only the CLI creates the `DeleteBackupRequest` the GC chain needs.

That is the `ttl` → `DeleteBackupRequest` → `DeleteSnapshot` chain (`gc_controller.go` →
`backup_deletion_controller.go:314-337`) proven end to end. If snapshots linger, retention is
fiction and the 60-day window is a billing argument in waiting.

To let the real schedule fire on its own, wait for Friday 10:00 UTC. To make it fire now,
`/velero backup create --from-schedule velero-weekly-full` (inside the pod, as above).

## 6. The restore drill — run 2026-12-09, and what it changed about this section

A backup nobody has restored is a hypothesis. `data-postgres-0` is the object that matters, because
it is the one the current runbooks cannot rebuild. The drill has now been run on the live plane and
it **passed** — the substrate control-plane database came back off a native PD snapshot, through WAL
crash recovery, and answered queries. Two findings came out of it and they lead, because both
contradict the procedure this section used to carry.

**Finding 1 — `velero restore` cannot bring volume data back *in place* in this configuration.** The
shape this section used to document,

```bash
/velero restore create drill --from-backup <b> \
  --namespace-mappings ate-system:restore-drill --include-resources persistentvolumeclaims
```

reports `Phase: Completed, Items restored: 1` and produces

```
NAME              STATUS    VOLUME                                       STORAGECLASS
data-postgres-0   Pending   pvc-bae63b97-8553-4b69-bc25-bd699204414e     dynamic-rwo
```

— a claim bound by name to the PV that is still attached to the live pod, which therefore never
schedules, and a Restore object that reports no error because it did restore the one item it was
asked to. This is the direct consequence of `features: ""`: a native backup creates no
`VolumeSnapshot`/`VolumeSnapshotContent` CRs for the CSI driver to clone from, and the PV item in the
tarball still names the live disk in `spec.csi.volumeHandle`. **So `velero restore` is a
*fresh-cluster* operation for this root** — an empty cluster, or an emptied `ate-system` after the
original is gone, where the PVCs can bind their own disks. For a same-cluster data check, use the
Compute path below.

**Finding 2 — the drill that works is a disk cloned from the snapshot, and that is the path worth
practising**, because it is also the recovery path when no cluster survives. Find the snapshot by
description (§5), clone it, mount it statically:

```bash
NS=restore-drill
SNAP=$(gcloud compute snapshots list --project "$PROJECT" \
         --filter="description~'<backup-name>'" --format='value(name)')
gcloud compute disks create drill-restored --project "$PROJECT" --zone asia-south1-a \
  --source-snapshot="$SNAP" --type=pd-standard --size=50GB     # read the quota note before --type
kubectl apply -f - <<EOF
apiVersion: v1
kind: PersistentVolume
metadata: {name: drill-restored-pv}
spec:
  capacity: {storage: 50Gi}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  csi:
    driver: pd.csi.storage.gke.io
    fsType: ext4
    volumeHandle: projects/$PROJECT/zones/asia-south1-a/disks/drill-restored
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: drill-restored, namespace: $NS}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: ""
  volumeName: drill-restored-pv
  resources: {requests: {storage: 50Gi}}
EOF
```

Then run the image the workload uses (`postgres:18-alpine`, `runAsUser: 70`) against the mount with a
`nodeSelector` for the untainted `substrate-system-node-pool`, and read `pg_controldata`. Four things
fail before it works; each is a property of the *drill*, not of the backup.

* **The StorageClass-parameter route does not exist on this driver.** `parameters:
  {data-source-type: snapshots|snapshot, data-source-uri: …}` on `pd.csi.storage.gke.io` is rejected
  outright — `failed to extract parameters: parameters contains invalid option "data-source-type"` —
  and the claim sits `Pending` on `ExternalProvisioning` retries forever. Do not spend the drill
  window re-spelling the key: this driver takes a snapshot source through a `VolumeSnapshot` CR or a
  PVC `dataSource`, never through StorageClass parameters.
* **`SSD-TOTAL-GB-per-project-region` is already exhausted** in `asia-south1` (default 500 GB, and
  the fleet's own `pd-ssd`/`pd-balanced` disks are past it), so a `--type=pd-balanced` restore disk
  dies at create on a *quota* error, not a permissions one. Snapshots are disk-type agnostic, so
  create the drill disk as **`pd-standard`**, which has headroom in its own regional bucket — and
  record that a real restore of the same volume needs a quota raise or a freed disk. This is the most
  likely way a future drill "fails" and it has nothing to do with Velero.
* **PGDATA is nested one level down, and its mode arrives wrong.** The claim mounts at
  `/var/lib/postgresql/data` while the StatefulSet's `PGDATA` is `<mount>/pgdata`, so
  `pg_controldata <mount>` says "not a database cluster directory" on a perfectly good restore.
  Kubelet's `fsGroup` recursion then leaves that directory `2770`, which PostgreSQL 18 refuses with
  `FATAL: data directory … has invalid permissions`; `chmod 750` is enough.
* **Delete `<PGDATA>/postmaster.pid`.** A crash-consistent snapshot of a containerised PostgreSQL
  carries a lock file naming **PID 1**, and PID 1 exists in every new container, so the restored
  server insists another postmaster is already running
  (`lock file "postmaster.pid" already exists`). This is the crash-consistency caveat in
  `README.md` arriving in a specific and confusing form — the file is stale, not the cluster.

With those four handled, the server's own log is the evidence this section exists to produce:

```
LOG:  database system was interrupted; last known up at 2026-12-09 09:33:54 UTC
LOG:  database system was not properly shut down; automatic recovery in progress
LOG:  redo starts at 0/54AD9E0
LOG:  redo done at 0/54DB540
LOG:  database system is ready to accept connections
```

`atepg` returned with all 23 `substrate` tables and rows wherever the live database had rows
(`workers` 2, `store` 1, `authorization_model` 1, `schema_migrations` 2; the actor tables were empty
because the plane was drained at snapshot time, which is the state the live database is in too).
Nothing in `ate-system` was disturbed: `data-postgres-0` stayed `Bound` and `postgres-0` stayed
`Ready` throughout.

Teardown is the last half of the drill, because it is the same GC chain §5 tests: delete the pod, the
claim, and the PV (**`Retain`**, so the disk is removed deliberately with
`gcloud compute disks delete drill-restored`), then `/velero backup delete <backup> --confirm` and
re-run the description filter — it must come back **empty**. On the live run the snapshot was
reclaimed within ~10 s of the delete request and the project's entire snapshot list went empty with
it.

Record any drill in `CHANGELOG.md` as this one was: `base.yaml`'s pod-securityContext hardening is
deferred to the commit that also holds an observed `Completed` backup and a finished drill, precisely
so a "green pod, dead plane" cannot be mistaken for done.

## 7. Decisions an operator has to own

* **RBAC fallback.** If a restore fails on a forbidden verb, the tempting one-line fix is
  `restrictive_rbac = false` (chart binds `cluster-admin`). Don't reach for it before checking
  whether the missing verb is one `rbac.tf` narrowed on purpose — `rbac.tf`'s header records what
  the downgrade buys and what it does not. Flipping it means the velero pod, which is
  Workload-Identity-mapped to project-wide `compute.storageAdmin`, is also cluster root.
* **`debug_access_group`.** Empty by default: no human read grant on the bucket at all, and an
  operator reads backup state through `kubectl -n velero get backups`. Setting it grants
  `roles/storage.legacyBucketReader` to a group, so set it only for a group already permitted to
  see cluster Secrets — that is what these objects contain. It is not a substitute for widening the
  *writer's* roles, which is the escalation this root's layout refuses.
* **`backup_retention_days` vs `backup_object_expiry_days`.** 60 and 75. Changing the first without
  the second fails at plan (`bucket.tf`'s precondition). Raising retention past ~90 days is a spend
  decision: every copy is a full set of regional PD snapshots of the whole cluster, weekly.
* **`TTL` is the only retention knob.** There is no `numberOfBackups`. A longer cadence changes the
  copy count at fixed days; `backup_retention_days` alone decides how much disk the last copy of a
  deleted volume survives for.

## 8. Teardown

`terraform destroy` on this root removes the controller, the Schedule, the IAM grants and the
ClusterRole. It **cannot** empty the bucket: `force_destroy = false` means the destroy fails while
objects exist, so the backup set outlives the tool by design — which is the behaviour you want from
a disaster-recovery component. `cleanUpCRDs: false` keeps the CRD instances through an uninstall for
the same reason, so a restore onto a fresh cluster still works after this root is gone. Deleting the
bucket is a separate, human decision:

```bash
gcloud storage rm -r "$(terraform output -raw backup_bucket)"   # only after the drill in §6 is obsolete
```
