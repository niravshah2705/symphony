# Moving the fleet's Persistent Disks from `pd-ssd` to `pd-balanced`

Both retained StorageClasses now ask for **`pd-balanced`** instead of `pd-ssd`:

| Class | Declared in | Bound by |
|---|---|---|
| `fleet-retained` | `deploy/gcp/terraform-litellm/stores.tf` (`kubernetes_storage_class_v1.fleet_retained`) | shared `fleet-postgres` (20Gi), and — through `terraform-observability`'s `var.storage_class` default — Prometheus 50Gi, Tempo 30Gi, Loki 30Gi, Alertmanager 2Gi |
| `flexprice-retained` | rendered by the FlexPrice chart, values in `deploy/gcp/terraform-flexprice/helm_infra.tf` (`dataProtection.storageClass.parameters.type`) | FlexPrice ClickHouse 5Gi, Kafka 5Gi, Redis 1Gi |

This document is the operator runbook for the code change. It covers **why**, what
the code change itself does (and what it does not), and how to move the volumes
that already exist.

## Why

* **Price.** `pd-balanced` is roughly 40% cheaper per GiB-month than `pd-ssd`
  (list price: ~$0.10 vs ~$0.17/GiB-month in `us-central1`; `asia-south1` is
  proportionally higher in both). At the default sizes — 112 GiB of telemetry
  stores + 20 GiB Postgres + 11 GiB FlexPrice = 143 GiB — that is roughly
  $24 → $14/month.
* **Latency is not needed as much as it was.** The databases are metadata-scale
  (FlexPrice metadata, Temporal schemas, LiteLLM spend rows), and the telemetry
  stores are retention-bounded writes (Prometheus 15d, Loki 15d, Tempo 72h). The
  chart probes that used to assume SSD are already widened, and the deviation is
  recorded in `docs/FLEXPRICE_LOCAL_TO_GKE.md` and `docs/LITELLM_LOCAL_TO_GKE.md`.
* **The quota does not move.** `pd-balanced` bills against the same regional
  `SSD_TOTAL_GB` quota bucket as `pd-ssd` (`deploy/gcp/substrate-check.sh` treats
  `pd-ssd|pd-balanced` the same). This is a price change only — nothing about
  quota headroom changes.

Out of scope, deliberately:

* **GKE node boot disks** are already `pd-balanced` (`node_pool.tf` declares no
  `disk_type`; GKE picks balanced for `e2-*`). Nothing to do.
* **Substrate worker boot disks** are `hyperdisk-balanced` because N4 refuses
  Persistent Disk types at all (`terraform-substrate-gke/variables.tf`).
* **The Cloud SQL `/memory` instance** is `PD_SSD`, 10 GB, opt-in
  (`memory_enabled = false`), and terraform's `disk_type` is ForceNew — editing
  it would replace the instance. Leave it alone.

## What the code change does (and does not)

Kubernetes forbids updating a StorageClass's `parameters` after creation
(`updates to parameters are forbidden`).

* **Terraform (`fleet-retained`).** Changing `parameters.type` makes
  `terraform apply` plan a **replace** (`-/+`) of
  `kubernetes_storage_class_v1.fleet_retained`: the class object is deleted and
  recreated with the same name. Bound PVCs and PVs are unaffected — they
  reference the class by name and hold their own disk. Only claims provisioned
  **after** the recreate get a `pd-balanced` disk.
* **Helm (`flexprice-retained`).** The class is rendered by the chart, so a plain
  `helm upgrade` tries to patch the immutable `parameters` field and the API
  rejects it. Delete the object first and let the normal reconcile recreate it:
  ```bash
  kubectl get storageclass flexprice-retained -o yaml > /tmp/flexprice-retained.bak.yaml
  kubectl delete storageclass flexprice-retained
  # then run the normal reconcile (deploy/gcp CI job or terraform apply in ../terraform-flexprice)
  ```
  Do not create new claims in the gap (they would sit Pending until the class is
  back). Bound volumes keep serving throughout.
* **Existing PVs keep their `pd-ssd` disk.** A Persistent Disk's type cannot be
  changed in place — Compute Engine requires snapshot-and-recreate (see
  [Modify Persistent Disks](https://cloud.google.com/compute/docs/disks/modify-persistent-disk)).
  Migrate them with the procedures below.

## Migrating the existing volumes

Find what currently exists and what type it is:

```bash
kubectl get pvc -A -o custom-columns='NS:.metadata.namespace,CLAIM:.metadata.name,SC:.spec.storageClassName,PHASE:.status.phase'
gcloud compute disks list --zone asia-south1-a \
  --format='table(name,sizeGb,type.basename(),users.basename())' \
  --filter='name~^pvc-'
```

### A. Telemetry stores (largest saving, bounded history loss)

The four claims are (names pinned by `observability-infra.test.js` /
`observability-cleanup.sh`):

* `prometheus-<kps>-prometheus-db-prometheus-<kps>-prometheus-0` (50Gi)
* `alertmanager-<kps>-alertmanager-db-alertmanager-<kps>-alertmanager-0` (2Gi)
* `storage-loki-0` (30Gi)
* `storage-tempo-0` (30Gi)

These hold retention-bounded data (Prometheus/Loki 15d, Tempo 72h) and are not a
system of record. Per claim:

```bash
NS=telemetry
CLAIM=<claim from the list above>

# 1. optional but cheap: snapshot the PD before deleting it
PV=$(kubectl -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.volumeName}')
DISK=$(kubectl get pv "$PV" -o jsonpath='{.spec.csi.volumeHandle}')
gcloud compute disks snapshot "$DISK" --zone asia-south1-a --snapshot-names="${DISK}-pre-balanced"

# 2. stop the writer (scale the owning StatefulSet/CR to 0; do it via the CR/values
#    for the Prometheus and Alertmanager objects, which the operator reconciles)

# 3. drop the claim and the PV record — the Retain policy leaves the PD behind
kubectl -n "$NS" delete pvc "$CLAIM"
kubectl delete pv "$PV"
gcloud compute disks delete "$DISK" --zone asia-south1-a   # stops the SSD charge; snapshot stays

# 4. scale back to 1: the controller recreates the claim, now on the fleet-retained
#    class, which is pd-balanced after the terraform apply
```

The alternative, when the whole plane's recent history is expendable, is the
existing CI primitive: `observability-nodepools.yml` cleanup with
`destroy_pvc = true` (typed `destroy-stores`) then action `recreate`.

### B. Databases — snapshot swap, no data loss

Same recipe for `shared-stores/data-fleet-postgres-0` (20Gi) and the three
FlexPrice claims (`kubectl -n flexprice get pvc`; ClickHouse/Kafka 5Gi, Redis
1Gi). This one restores the snapshot into a `pd-balanced` disk and binds it via a
static PV under the **same claim name**.

```bash
NS=shared-stores
CLAIM=data-fleet-postgres-0
ZONE=asia-south1-a

PV=$(kubectl -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.volumeName}')
DISK=$(kubectl get pv "$PV" -o jsonpath='{.spec.csi.volumeHandle}')
SIZE=$(kubectl -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.resources.requests.storage}')

# 1. stop the writer
kubectl -n "$NS" scale statefulset/fleet-postgres --replicas=0

# 2. snapshot, then create the replacement disk of the new type from it
gcloud compute disks snapshot "$DISK" --zone "$ZONE" --snapshot-names="${DISK}-ssd-to-balanced"
gcloud compute disks create "${DISK}-balanced" --zone "$ZONE" \
  --source-snapshot="${DISK}-ssd-to-balanced" --type=pd-balanced --size="$SIZE"

# 3. drop the claim and the PV object (the old Retain PD survives — do not delete it yet)
kubectl -n "$NS" delete pvc "$CLAIM"
kubectl delete pv "$PV"

# 4. bind the new disk with a static PV under the SAME claim name the StatefulSet creates
kubectl apply -f - <<YAML
apiVersion: v1
kind: PersistentVolume
metadata:
  name: ${CLAIM}-balanced
spec:
  storageClassName: fleet-retained
  capacity:
    storage: ${SIZE}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  claimRef:
    namespace: ${NS}
    name: ${CLAIM}
  csi:
    driver: pd.csi.storage.gke.io
    volumeHandle: ${DISK}-balanced
    fsType: ext4
YAML

# 5. bring the writer back; the claim binds to the static PV (name is unchanged)
kubectl -n "$NS" scale statefulset/fleet-postgres --replicas=1
kubectl -n "$NS" rollout status statefulset/fleet-postgres
kubectl -n "$NS" get pvc "$CLAIM"          # Bound, same name

# 6. verify the data through the app, then retire the old SSD disk and the snapshot
gcloud compute disks delete "$DISK" --zone "$ZONE"
gcloud compute snapshots delete "${DISK}-ssd-to-balanced"
```

Notes:

* `storageClassName` in the static PV must be the claim's class name
  (`fleet-retained` for Postgres, `flexprice-retained` for the chart claims) or
  the claim will not bind.
* If a logical dump is acceptable instead, the repo's existing backup/restore
  flows work: `litellm-nodepools.yml` `backup` then `cleanup` with
  `destroy_pvc = true` (typed `destroy-shared-db`) and `recreate`; FlexPrice has
  the same pair in `flexprice-nodepools.yml` (typed `destroy-pvc`).
* Do the class recreation (code change applied) **before** step 4 so the new
  claim/static PV lands on a `pd-balanced` class definition.

## Verify

```bash
# every pvc-* disk should read pd-balanced; the SSD filter should return nothing
gcloud compute disks list --zone asia-south1-a \
  --format='table(name,sizeGb,type.basename(),users.basename())' --filter='name~^pvc-'
gcloud compute disks list --zone asia-south1-a --filter='type~pd-ssd'
```

The next day's bill moves the capacity from the SSD SKU to the Balanced SKU.
Remember to delete snapshots taken for the migration — they bill separately.

## Rollback

There is no in-place reverse either: the same snapshot-swap with
`--type=pd-ssd`. Keep the migration snapshots until the new volumes have served
through a write cycle (a day or two of retention).
