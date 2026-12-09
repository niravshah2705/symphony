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

## 2. The `substrate-credentials` reconciliation — do this before trusting the scope

`exclude_credentials_namespace` is `true` because AGENTS.md forbids *"a fifth place for a key"*
and `substrate-cleanup.sh:16-19` refuses in writing to copy these values into a bucket. The
residual risk is the mirror image: **if any Secret in that namespace has no Secret Manager
counterpart, excluding it makes it unrecoverable.** So run the diff once:

```bash
kubectl get secrets -n substrate-credentials -o custom-columns=NAME:.metadata.name,TYPE:.type,KEYS:.data | tee /tmp/live.txt
# list what ../terraform's secrets.tf actually seeds into that namespace
grep -n 'substrate_credentials_namespace\|managedSecretNames' ../terraform-substrate-gke/*.tf ../terraform/secrets.tf
```

Every live Secret must be accounted for as either (i) Terraform-managed and therefore
re-creatable by `terraform apply`, (ii) mirrored in Secret Manager, or (iii) throwaway. Anything
in none of those three is a real gap: fix it by adding a managed counterpart, or accept the
trade and flip `exclude_credentials_namespace = false` — at which point the CMEK bucket holds a
second copy of every org credential **with its own rotation path**, and §0.5 stops being optional.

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
kubectl -n "$NAMESPACE" get backupstoragelocation volumesnapshotlocation    # BOTH must read Available
kubectl -n "$NAMESPACE" get schedule velero-weekly-full -o yaml | yq .spec   # paused/schedule/template
```

A BSL that reads `InvalidConfiguration` means a config key outside the GCP plugin's allowlist —
check for a `region` key, which the chart README's generic example shows and the plugin rejects.
`Available` on both is the pass condition; a pod that is Ready with a BSL that is not is the green
release with a dead plane.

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

Read the snapshot IDs off the Backup BEFORE deleting anything, because that list is the only
handle on them:

```bash
kubectl -n "$NAMESPACE" get backup preflight -o json \
  | jq -r '.status.volumeSnapshots | to_entries[] | .value | split("/")[-1]'
```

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

## 6. The restore drill — before declaring this live

A backup nobody has restored is a hypothesis. `data-postgres-0` is the object that matters,
because it is the one the current runbooks cannot rebuild:

```bash
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero restore create "drill-$(date +%s)" \
  --from-backup <a-completed-backup> \
  --namespace-mappings ate-system:restore-drill \
  --exclude-resources persistentvolumes   # into a scratch ns without stealing the live RWO disk
kubectl -n "$NAMESPACE" exec deploy/velero -- /velero restore describe <name> | grep -E 'Phase|Errors|Warnings'
```

Confirm the disk comes back from the snapshot and Postgres answers a query after WAL replay.
Then remove the drill namespace and the Restore object. Record the outcome in `CHANGELOG.md` —
`base.yaml`'s pod-securityContext hardening is deferred to the commit that also holds an observed
`Completed` backup and a finished drill, precisely so a "green pod, dead plane" cannot be mistaken
for done.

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
