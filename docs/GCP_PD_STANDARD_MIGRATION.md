# Moving the fleet's Persistent Disks from `pd-ssd` to `pd-standard`

Both retained StorageClasses now ask for **`pd-standard`** instead of `pd-ssd`
(an interim choice — see "Why" for the trade-off and the upgrade path):

| Class | Declared in | Bound by |
|---|---|---|
| `fleet-retained` | `deploy/gcp/terraform-litellm/stores.tf` (`kubernetes_storage_class_v1.fleet_retained`) | shared `fleet-postgres` (20Gi), and — through `terraform-observability`'s `var.storage_class` default — Prometheus 50Gi, Tempo 30Gi, Loki 30Gi, Alertmanager 2Gi |
| `flexprice-retained` | rendered by the FlexPrice chart, values in `deploy/gcp/terraform-flexprice/helm_infra.tf` (`dataProtection.storageClass.parameters.type`) | FlexPrice ClickHouse 5Gi, Kafka 5Gi, Redis 1Gi |

This document is the operator runbook for the code change. It covers **why**, what
the code change itself does (and what it does not), and how to move the volumes
that already exist **without losing any data**.

## Why

* **Price.** `pd-standard` is roughly 4x cheaper per GiB-month than `pd-ssd`
  (list price: ~$0.04 vs ~$0.17/GiB-month in `us-central1`; `asia-south1` is
  proportionally higher in both). At the default sizes — 112 GiB of telemetry
  stores + 20 GiB Postgres + 11 GiB FlexPrice = 143 GiB — that is roughly
  $24 → ~$6/month.
* **Interim trade-off: `pd-standard` is HDD-backed.** Its IOPS and throughput
  scale with volume size, so the small claims (1Gi Redis, 5Gi ClickHouse/Kafka)
  get very little I/O headroom. The databases are metadata-scale (FlexPrice
  metadata, Temporal schemas, LiteLLM spend rows) and the telemetry stores are
  retention-bounded writes (Prometheus 15d, Loki 15d, Tempo 72h), so trading
  latency for price is acceptable **for now**; the chart probes that used to
  assume SSD are already widened (recorded in `docs/FLEXPRICE_LOCAL_TO_GKE.md`
  and `docs/LITELLM_LOCAL_TO_GKE.md`). If a probe or query starts failing, the
  next step is `pd-balanced` — the **same** snapshot swap below, with the class
  `type` set to `pd-balanced` (use a `-balanced` suffix to keep the two
  migrations distinguishable).
* **The quota bucket changes — in our favour.** Unlike `pd-ssd` and
  `pd-balanced`, which both bill against regional `SSD_TOTAL_GB`,
  `pd-standard` bills against `DISKS_TOTAL_GB` and does **not** consume
  `SSD_TOTAL_GB`. Moving the retained volumes therefore also frees regional SSD
  quota headroom (`deploy/gcp/substrate-check.sh` treats `pd-ssd|pd-balanced`
  as that bucket).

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
  **after** the recreate get a `pd-standard` disk.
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
  Migrate them with the procedure below.

## The no-data-loss rule

Every existing volume moves by **snapshot → new `pd-standard` disk → static PV
rebind under the same claim name**. Nothing is dropped, nothing is re-provisioned
blank:

* the writer is stopped **before** the snapshot, so the snapshot is the last
  written state and no write is lost between snapshot and cutover;
* the replacement disk is created **from** that snapshot, so every byte is
  preserved (telemetry history included — do **not** "just delete the claim and
  let it recreate": with `Retain` that orphans the old PD, bills forever, and the
  new claim comes up empty);
* the **old disk is kept until the new volume is verified**, and is the instant
  rollback (`cause`: point the static PV back at it);
* a logical backup is taken first where a tool exists (Postgres: `pg_dumpall`).

### Prerequisites (once, before any volume)

1. Apply the code change so the class definitions are `pd-standard` **first** —
   new claims and the static PVs below reference `fleet-retained` /
   `flexprice-retained` by name.
2. `kubectl` pointed at `asia-south1-a`, and `gcloud` authenticated on the
   project (`adlc-9e72f`, cluster `substrate-multitenant`).
3. Inventory:
   ```bash
   kubectl get pvc -A -o custom-columns='NS:.metadata.namespace,CLAIM:.metadata.name,SC:.spec.storageClassName,PHASE:.status.phase'
   gcloud compute disks list --zone asia-south1-a \
     --format='table(name,sizeGb,type.basename(),users.basename())' --filter='name~^pvc-'
   ```

### The swap, per volume

Work one claim at a time. The commands below are the template; substitute the
`NS` / `CLAIM` / `OWNER` from the table.

```bash
NS=<namespace>
CLAIM=<claim>
ZONE=asia-south1-a

PV=$(kubectl -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.volumeName}')
HANDLE=$(kubectl get pv "$PV" -o jsonpath='{.spec.csi.volumeHandle}')
DISK="${HANDLE##*/}"   # the volumeHandle is projects/<p>/zones/<z>/disks/<name>
SIZE=$(kubectl -n "$NS" get pvc "$CLAIM" -o jsonpath='{.spec.resources.requests.storage}')
kubectl get pv "$PV" -o yaml > "/tmp/${PV}.yaml"     # copy spec.csi from here in step 5
```

**1. Quiesce the writer** so the disk is consistent and no write is lost. Find
the owner with `kubectl -n "$NS" get sts` (or the CR for the operator-managed
stores) and scale it to 0; wait until the pod is gone:

```bash
kubectl -n "$NS" scale statefulset/<OWNER> --replicas=0
kubectl -n "$NS" wait --for=delete pod/<OWNER>-0 --timeout=180s
# Prometheus / Alertmanager are owned by the prometheus-operator:
#   kubectl -n telemetry patch prometheus/<CR>  --type=merge -p '{"spec":{"replicas":0}}'
#   kubectl -n telemetry patch alertmanager/<CR> --type=merge -p '{"spec":{"replicas":0}}'
```

**2. Snapshot the old disk.**

```bash
gcloud compute disks snapshot "$DISK" --zone "$ZONE" --snapshot-names="${DISK}-pre-standard"
```

**3. Create the replacement disk from the snapshot, of the new type.** Same
size, same zone. Omit `--size` — restore inherits the snapshot's size, while
`gcloud` rejects `--size` values under 10 GB and `$SIZE` carries a `Gi` suffix.

```bash
gcloud compute disks create "${DISK}-standard" --zone "$ZONE" \
  --source-snapshot="${DISK}-pre-standard" --type=pd-standard
```

**4. Drop the claim and the old PV object.** The `Retain` policy leaves the old
disk behind — do not delete it (rollback depends on it).

```bash
kubectl -n "$NS" delete pvc "$CLAIM" --wait=true
kubectl delete pv "$PV"
```

**5. Bind the restored disk under the SAME claim name via a static PV.** Copy
the old PV's `spec.csi` block from `/tmp/${PV}.yaml` and replace only
`volumeHandle`; set `claimRef` so the StatefulSet's recreated claim binds to it
(Kubernetes pre-binding).

```bash
kubectl apply -f - <<YAML
apiVersion: v1
kind: PersistentVolume
metadata:
  name: ${CLAIM}-standard
spec:
  storageClassName: fleet-retained        # flexprice-retained for the flexprice claims
  capacity:
    storage: ${SIZE}
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  claimRef:
    namespace: ${NS}
    name: ${CLAIM}
  csi:
    driver: pd.csi.storage.gke.io
    volumeHandle: ${HANDLE}-standard      # the only field changed from the old PV
    fsType: ext4
YAML
```

**6. Bring the writer back** and wait for readiness. The controller creates the
claim with the original name, which binds to the static PV (the restored disk).

```bash
kubectl -n "$NS" scale statefulset/<OWNER> --replicas=1
kubectl -n "$NS" rollout status statefulset/<OWNER>
kubectl -n "$NS" get pvc "$CLAIM"          # Bound, same name
```

**7. Verify the data before retiring anything** — see "Verify" below. Only then:

```bash
gcloud compute disks delete "$DISK" --zone "$ZONE"
gcloud compute snapshots delete "${DISK}-pre-standard"
```

`storageClassName` must match the claim's class (`fleet-retained` for Postgres
and the telemetry stores; `flexprice-retained` for the FlexPrice chart claims) or
the claim will not bind.

### Volume list

| Namespace | Claim | Owner to scale | Size | Extra before the swap |
|---|---|---|---|---|
| `shared-stores` | `data-fleet-postgres-0` | `statefulset/fleet-postgres` | 20Gi | `deploy/gcp/litellm-cleanup.sh --backup-only` (pg_dumpall of billing + temporal + litellm) and stop the writers (litellm proxy, flexprice, temporal) |
| `flexprice` | ClickHouse claim (`kubectl -n flexprice get pvc`) | the chart StatefulSet | 5Gi | stop the FlexPrice API/worker so nothing writes mid-swap |
| `flexprice` | Kafka claim | the chart StatefulSet | 5Gi | as above |
| `flexprice` | Redis claim | the chart StatefulSet | 1Gi | as above |
| `flexprice` | `data-flexprice-postgres-0` (orphan claim, no owner) | — (no consuming pod) | 5Gi | swap the PV/disk, then recreate the claim bound to the static PV (`spec.volumeName`) |
| `telemetry` | `prometheus-fleet-kps-prometheus-db-prometheus-fleet-kps-prometheus-0` | `prometheus/fleet-kps-prometheus` (operator CR) | 50Gi | — |
| `telemetry` | `alertmanager-fleet-kps-alertmanager-db-alertmanager-fleet-kps-alertmanager-0` | `alertmanager/fleet-kps-alertmanager` (operator CR) | 2Gi | — |
| `telemetry` | `storage-loki-0` | `statefulset/loki` | 30Gi | — |
| `telemetry` | `storage-tempo-0` | `statefulset/tempo` | 30Gi | — |

The claim names are the ones `observability-cleanup.sh` and the tests pin — read
them back with `kubectl -n telemetry get pvc` rather than typing from memory.

The shared Postgres backs FlexPrice's metadata, Temporal's schemas and LiteLLM's
spend rows: stopping it is a short cutover for all three. Do it inside a quiet
window, with the `pg_dumpall` from `--backup-only` already in the bucket, and
bring the writers back only after the row checks pass.

### Verify before deleting the old disk

* **Prometheus:** forward its port and query the API:
  ```bash
  kubectl -n telemetry port-forward svc/fleet-kps-prometheus 9090:9090 &
  curl -s 'http://127.0.0.1:9090/api/v1/query?query=up' | jq '.data.result | length'
  ```
  series present, and the TSDB on the new disk contains the blocks/WAL written
  before the snapshot.
* **Loki / Tempo:** `GET /ready` on `:3100` / `:3200`, then one query in Grafana
  against a range inside the retention window.
* **Alertmanager:** `GET /api/v2/status` — silences and the notification log
  survived.
* **Postgres:**
  ```bash
  kubectl -n shared-stores exec statefulset/fleet-postgres -- \
    psql -U flexprice -d flexprice -Atc "select count(*) from information_schema.tables where table_schema='public'"
  kubectl -n shared-stores exec statefulset/fleet-postgres -- \
    psql -U flexprice -d litellm -Atc "select count(*) from \"LiteLLM_SpendLogs\""
  ```
  and compare the row counts with the pre-swap numbers (take them before step 4).
* **FlexPrice stores:** the service health endpoint and one recent billing row /
  produced+consumed Kafka offset via the chart's tools.
* Then confirm the new disk type and that the old type still exists for rollback:
  ```bash
  gcloud compute disks describe "${DISK}-standard" --zone asia-south1-a --format='value(type)'
  ```

### Rollback (immediate, while the old disk still exists)

If a verification check fails, put the old disk back the same way — nothing has
been deleted:

```bash
kubectl -n "$NS" scale statefulset/<OWNER> --replicas=0   # (or the CR replicas to 0)
kubectl -n "$NS" delete pvc "$CLAIM" --wait=true
kubectl delete pv "${CLAIM}-standard"
# create a static PV named ${CLAIM}-orig with claimRef=the same claim and
# csi.volumeHandle=$DISK (the old SSD disk, untouched) — same YAML as step 5
kubectl -n "$NS" scale statefulset/<OWNER> --replicas=1
```

Only writes accepted between step 6 and the rollback point are lost; the old
disk's contents are exactly what the snapshot was taken from.

## Verify the fleet

```bash
# every pvc-* disk should read pd-standard; the SSD filter should return nothing
gcloud compute disks list --zone asia-south1-a \
  --format='table(name,sizeGb,type.basename(),users.basename())' --filter='name~^pvc-'
gcloud compute disks list --zone asia-south1-a --filter='type~pd-ssd'
```

The next day's bill moves the capacity from the SSD SKU to the Standard SKU and
frees the regional `SSD_TOTAL_GB` quota those volumes held. Remember to delete
migration snapshots once the new volumes have been through a write cycle — they
bill separately.

## Moving up to `pd-balanced` later

Identical procedure: change `parameters.type` to `pd-balanced` in
`deploy/gcp/terraform-litellm/stores.tf` and
`deploy/gcp/terraform-flexprice/helm_infra.tf`, replace the two StorageClass
objects (Terraform replace for `fleet-retained`, delete-then-reconcile for
`flexprice-retained`), then swap each existing `pd-*` volume with the snapshot
procedure above using `-pre-balanced` / `-balanced` suffixes. Note that
`pd-balanced` bills against `SSD_TOTAL_GB` again, so check that quota before
moving.
