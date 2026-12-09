#!/usr/bin/env bash
# litellm-cleanup.sh — back the LiteLLM gateway and the SHARED Postgres up, then take their compute away.
#
# Third twin of the same runbook: substrate-cleanup.sh (control plane), flexprice-cleanup.sh
# (billing stores), and this one for litellm-pool. The order is inherited unchanged — nothing
# is destroyed before the backup is proven — but this pool carries the object the other two
# only read, and that is the one thing an operator must understand before running it.
#
# What makes litellm-pool different from flexprice-pool:
#   * The database is NOT in the gateway's namespace. ../terraform-litellm/stores.tf creates
#     `fleet-postgres` in `shared-stores`, and that ONE instance holds FlexPrice's billing
#     rows, Temporal's schemas, and LiteLLM's spend rows (variables.tf: three clients, one
#     server). So this teardown stops the gateway AND every FlexPrice service that dials it.
#     Step 1 therefore proves Retain on `shared-stores` first, and step 3 records who else
#     is pointed at the host (flexprice-dependency.json) so the blast radius is written down
#     rather than remembered.
#   * There is no static address and no public front to release. This root creates neither
#     (deploy/gcp/litellm-infra.test.js asserts no address, no Ingress, ClusterIP only), so
#     unlike substrate-cleanup.sh there is no --release-ip: nothing here survives the pool as
#     a billable nameplate.
#   * The proxy itself has no state worth backing up: models, keys, teams and spend rows all
#     live in the Postgres (or in Secret Manager, which this script never touches), and the
#     ConfigMap of callbacks is rendered from the repo by CI. pools.json plus a pg_dump is a
#     complete restore.
#
# What lands in the bucket (and what deliberately does not):
#   postgres-<utc>.sql.gz     pg_dumpall of the shared cluster — billing, temporal, litellm
#   pools.json                the live node-pool config — the input to litellm-recreate.sh
#   pv-inventory.json         every PVC in shared-stores + litellm -> PV -> PD + reclaimPolicy
#   pvc.yaml                  the workloads and claims of both namespaces
#   flexprice-dependency.json which FlexPrice objects dial this host, and their pod phase
#   secrets.json              Secret NAMES and data KEYS only, both namespaces. No value.
#   manifest.json             index: what was taken, from where, how to put it back
#
# Usage:
#   deploy/gcp/litellm-cleanup.sh                     # backup, then delete the pool
#   deploy/gcp/litellm-cleanup.sh --dry-run           # show every step, change nothing
#   deploy/gcp/litellm-cleanup.sh --backup-only       # backup, clear nothing
#   deploy/gcp/litellm-cleanup.sh --keep-pool         # park at 0 nodes, keep the pool
#   deploy/gcp/litellm-cleanup.sh --with-disk-snapshot
#   deploy/gcp/litellm-cleanup.sh --skip-backup       # clear without a DB dump (still proves Retain)
#   deploy/gcp/litellm-cleanup.sh --destroy-pvc --yes # irreversible for BOTH stacks: the shared DB
set -uo pipefail

PROJECT="${PROJECT:-adlc-9e72f}"
CLUSTER="${CLUSTER:-substrate-multitenant}"
ZONE="${ZONE:-asia-south1-a}"
REGION="${REGION:-asia-south1}"
LL_NS="${LL_NS:-litellm}"
# The shared store, named by variables.tf defaults (shared_stores_namespace, postgres_name).
# A third spelling of either is how a dump quietly targets nothing while the run still reports
# a backup taken.
PG_NS="${PG_NS:-shared-stores}"
PG_STS="${PG_STS:-fleet-postgres}"
# Read-only: this script never touches the flexprice namespace's objects. It reads it so the
# run says out loud what else went down with the pool.
FP_NS="${FP_NS:-flexprice}"
POOL="${POOL:-litellm-pool}"
BACKUP_BUCKET_URL="${BACKUP_BUCKET_URL:-gs://${PROJECT}-litellm-backup}"
STATE_DIR="${STATE_DIR:-.litellm-state}"

MODE=delete          # delete | park | backup
DRY_RUN=0; CONFIRMED=0; DESTROY_PVC=0; DISK_SNAPSHOT=0; SKIP_BACKUP=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)            DRY_RUN=1 ;;
    --keep-pool)          MODE=park ;;
    --backup-only)        MODE=backup ;;
    --destroy-pvc)        DESTROY_PVC=1 ;;
    --with-disk-snapshot) DISK_SNAPSHOT=1 ;;
    --skip-backup)        SKIP_BACKUP=1 ;;
    --yes)                CONFIRMED=1 ;;
    *) echo "unknown argument: $arg"; exit 2 ;;
  esac
done

for c in gcloud kubectl jq; do command -v "$c" >/dev/null 2>&1 || { echo "$c is required"; exit 2; }; done

say()  { printf '\n\033[1m%s\033[0m\n' "$1"; }
note() { printf '  %s\n' "$1"; }
die()  { printf '\n\033[31mABORT\033[0m %s\n' "$1"; exit 1; }
after() { [ "$DRY_RUN" = 1 ] || note "$1"; }
run()  { local desc="$1"; shift
  if [ "$DRY_RUN" = 1 ]; then printf '  would %s: %s\n' "$desc" "$*" >&2; return 0; fi
  "$@"; }

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
PREFIX="${CLUSTER}/${STAMP}"
WORK="$(mktemp -d)"
trap '[ -n "${WORK:-}" ] && rm -rf "$WORK"' EXIT
FILES=()
publish() { [ -s "$1" ] && FILES+=("$(basename "$1")"); return 0; }

say "Preconditions"
kubectl get ns "$PG_NS" >/dev/null 2>&1 || kubectl get ns "$LL_NS" >/dev/null 2>&1 \
  || gcloud container clusters get-credentials "$CLUSTER" --zone "$ZONE" --project "$PROJECT" >/dev/null 2>&1 \
  || die "cannot reach $CLUSTER in $ZONE"
note "context: $(kubectl config current-context)"
note "mode: $MODE$([ "$DRY_RUN" = 1 ] && echo ' (dry run)') | backup target: ${BACKUP_BUCKET_URL}/${PREFIX}"

POOL_LIVE=$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
             --project "$PROJECT" --format="value(name)" 2>/dev/null || true)
[ -n "$POOL_LIVE" ] && note "pool $POOL found" || note "pool $POOL does not exist (nothing to clear)"

# ---------------------------------------------------------------------------
say "1. Prove the data survives the pool (Retain volumes, both namespaces)"
# Same gate as flexprice-cleanup.sh, with the inventory widened to the namespace that actually
# holds the money: the shared Postgres's claim is in $PG_NS, and it is the only volume whose
# loss is unrecoverable for two stacks at once. $LL_NS is scanned too because the chart may
# render a local store, and a Delete volume anywhere under this pool is the same abort.
PV_SOURCE_NS="$PG_NS $LL_NS"
if [ "$DRY_RUN" = 1 ]; then
  note "would list every PVC in $PG_NS and $LL_NS and assert each bound PV is Retain"
  printf '[]\n' > "$WORK/pv-inventory.json"
else
  printf '[]\n' > "$WORK/pvc.items.json"
  for ns in $PV_SOURCE_NS; do
    kubectl -n "$ns" get pvc -o json > "$WORK/pvc.$ns.json" 2>/dev/null || printf '{"items":[]}\n' > "$WORK/pvc.$ns.json"
    # Tag each claim with its namespace before merging: a restored inventory that cannot say
    # which namespace a claim lived in is not enough to re-bind it by hand. pvc.items.json is
    # the flat ARRAY of claims (the kubectl envelope is per-namespace, so it does not survive
    # the merge), hence `.[0]` and not `.[0].items`.
    jq -s --arg ns "$ns" '(.[0] + [ (.[1].items // [])[] | . + {ns: $ns} ])' \
      "$WORK/pvc.items.json" "$WORK/pvc.$ns.json" > "$WORK/pvc.items.next.json" \
      && mv "$WORK/pvc.items.next.json" "$WORK/pvc.items.json"
  done
  PV_LIST=$(jq -r '[.[] | select(.spec.volumeName) | .spec.volumeName] | .[]' "$WORK/pvc.items.json")
  INVENTORY='[]'
  BAD_RETAIN=""
  for pv in $PV_LIST; do
    meta="$(kubectl get pv "$pv" -o json 2>/dev/null \
            | jq -c '{name: .metadata.name, reclaimPolicy: .spec.persistentVolumeReclaimPolicy,
                      phase: .status.phase, disk: (.spec.csi.volumeHandle // ""),
                      ns: (.spec.claimRef.namespace // ""), claim: (.spec.claimRef.name // ""),
                      sc: .spec.storageClassName}')"
    [ -n "$meta" ] || continue
    INVENTORY=$(printf '%s' "$INVENTORY" | jq -c --argjson m "$meta" '. + [$m]')
    if [ "$(printf '%s' "$meta" | jq -r '.reclaimPolicy')" != "Retain" ]; then
      BAD_RETAIN="$BAD_RETAIN $(printf '%s' "$meta" | jq -r '.name')"
    fi
  done
  printf '%s\n' "$INVENTORY" | jq '.' > "$WORK/pv-inventory.json"
  publish "$WORK/pv-inventory.json"
  N_PV=$(printf '%s' "$INVENTORY" | jq 'length')
  note "$N_PV bound volume(s) inventoried"
  printf '%s\n' "$INVENTORY" | jq -r '.[] | "    \(.name) [\(.reclaimPolicy)] \(.sc) \(.ns)/\(.claim) disk=\(.disk)"' 2>/dev/null
  # The shared claim is singled out: a pool teardown that took fleet-postgres's volume would
  # destroy FlexPrice's billing history as collateral, and no pg_dump of the gateway covers it.
  if ! printf '%s\n' "$INVENTORY" | jq -e --arg s "$PG_STS" 'any(.[]; .claim == "data-\($s)-0")' >/dev/null 2>&1; then
    note "WARNING: no claim named data-${PG_STS}-0 — the shared Postgres is either not installed here or renamed"
  fi
  if [ -n "$BAD_RETAIN" ]; then
    die "these volumes are NOT Retain:$BAD_RETAIN — a pool teardown could destroy them, and the shared database is not rebuildable. Fix the StorageClass/PV policy, or run --backup-only."
  fi
  [ "$N_PV" -ge 1 ] || note "WARNING: no bound PVCs found in $PG_NS or $LL_NS — either the stack is already down or a namespace moved"
fi

# ---------------------------------------------------------------------------
say "2. Backup: the shared database"
# Here the dump matters MORE than it does for flexprice-cleanup.sh, and the reason is the
# namespace split: FlexPrice's own cleanup can only protect what it can name, and fleet-postgres
# is not in its namespace. If this run is the last copy anyone took, --skip-backup is the option
# that turns a cost-cutting teardown into an unplanned migration. It still does not unarm the
# teardown (step 1's Retain proof is the gate), but it is recorded in the manifest.
PG_TARGET=""
if kubectl -n "$PG_NS" get pods --no-headers 2>/dev/null | grep "^${PG_STS}-" | grep -q ' Running'; then
  PG_TARGET="$PG_NS $PG_STS"
fi
DUMP_TAKEN=0
if [ "$SKIP_BACKUP" = 1 ]; then
  note "--skip-backup: no dump will be taken (the Retain PD is the recovery path for BOTH stacks)"
elif [ -n "$PG_TARGET" ]; then
  DUMP="$WORK/postgres-${STAMP}.sql.gz"
  # Read the credential INSIDE the pod, so no password passes through this shell or the log.
  if [ "$DRY_RUN" = 1 ]; then
    note "would run pg_dumpall inside the $PG_STS pod | gzip, verify it, upload it"
  elif kubectl -n "$PG_NS" exec "statefulset/$PG_STS" -- \
         sh -c 'PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dumpall -U "${POSTGRES_USER:-flexprice}" --no-password' 2>/dev/null | gzip > "$DUMP"; then
    gzip -t "$DUMP" || die "the gzip is corrupt — refusing to clear anything"
    BYTES=$(wc -c <"$DUMP" | tr -d ' ')
    [ "${BYTES:-0}" -gt 200 ] || die "the dump is ${BYTES} bytes, which is not a shared billing cluster"
    # Deliberately not -q: grep -q exits on the first match while gunzip is still writing, and the
    # resulting SIGPIPE fails the pipeline under pipefail even when the dump is good.
    gunzip -c "$DUMP" | grep -E 'CREATE ROLE|\\connect' >/dev/null \
      || die "the dump contains no CREATE ROLE or \\connect — it is not a full cluster dump"
    # Name the databases rather than trusting the connection: \connect flexprice plus \connect
    # litellm is the evidence that both consumers' rows are in this one file.
    note "dump verified: ${BYTES} bytes gzipped, databases: $(gunzip -c "$DUMP" | sed -n 's/^\\connect \([^ ]*\).*$/\1/p' | grep -v '^postgres$' | tr '\n' ' ')"
    publish "$DUMP"
    DUMP_TAKEN=1
  else
    die "pg_dumpall failed — nothing will be cleared (or pass --skip-backup to rely on the Retain PD)"
  fi
else
  note "skipped: no Running postgres pod in $PG_NS. The Retain PD from step 1 is the only recovery path."
fi

if [ "$DISK_SNAPSHOT" = 1 ]; then
  while read -r disk; do
    [ -n "$disk" ] || continue
    d="${disk##*/}"   # csi.volumeHandle is projects/<p>/zones/<z>/disks/<name> — take the last field
    run "snapshot ${d}" gcloud compute disks snapshot "$d" --zone "$ZONE" --project "$PROJECT" \
      --snapshot-names="${CLUSTER}-ll-${d}-${STAMP}" --quiet >/dev/null \
      && after "disk snapshot ${CLUSTER}-ll-${d}-${STAMP} taken (crash-consistent unless the DB was quiesced)" \
      || note "WARNING: disk snapshot of $d failed"
  done < <([ "$DRY_RUN" = 1 ] && echo "would-snapshot-each-pd" || printf '%s\n' "$INVENTORY" | jq -r '.[].disk' 2>/dev/null)
fi

# ---------------------------------------------------------------------------
say "3. Backup: the configuration, and who else depends on this host"
if [ "$DRY_RUN" = 1 ]; then
  printf '{}\n' > "$WORK/pool.clean.json"
else
  if gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
       --project "$PROJECT" --format="json(name,config,autoscaling)" >"$WORK/pool.json" 2>/dev/null; then
    jq '{name: .name, machineType: .config.machineType,
         diskType:  (.config.bootDisk.diskType // .config.diskType),
         diskSizeGb: (.config.bootDisk.sizeGb  // .config.diskSizeGb),
         provisionedIops:       .config.bootDisk.provisionedIops,
         provisionedThroughput: .config.bootDisk.provisionedThroughput,
         imageType: .config.imageType,
         minNodes: .autoscaling.minNodeCount, maxNodes: .autoscaling.maxNodeCount,
         taints: [(.config.taints // [])[] | {key, value, effect}],
         labels: (.config.labels // {})}' "$WORK/pool.json" > "$WORK/pool.clean.json"
    note "pool: $(jq -r '"\(.machineType) \(.diskSizeGb)GB \(.diskType) \(.imageType) min\(.minNodes)/max\(.maxNodes)"' "$WORK/pool.clean.json")"
  else
    printf '{}\n' > "$WORK/pool.clean.json"
    note "pool $POOL: absent (nothing to capture)"
  fi
fi
jq -n --slurpfile p "$WORK/pool.clean.json" \
   '{capturedAt: "'"$STAMP"'", cluster: "'"$CLUSTER"'", zone: "'"$ZONE"'", pool: $p[0]}' \
   > "$WORK/pools.json"
publish "$WORK/pools.json"

if [ "$DRY_RUN" = 1 ]; then
  printf '# dry run\n' > "$WORK/pvc.yaml"
else
  kubectl -n "$PG_NS" get statefulset,deployment,job,persistentvolumeclaim -o yaml > "$WORK/pvc.$PG_NS.yaml" 2>/dev/null || true
  kubectl -n "$LL_NS" get statefulset,deployment,job,persistentvolumeclaim,configmap -o yaml > "$WORK/pvc.$LL_NS.yaml" 2>/dev/null || true
  { [ -s "$WORK/pvc.$PG_NS.yaml" ] && cat "$WORK/pvc.$PG_NS.yaml"; \
    [ -s "$WORK/pvc.$LL_NS.yaml" ] && echo '---' && cat "$WORK/pvc.$LL_NS.yaml"; } > "$WORK/pvc.yaml"
  # The count that matters is that a restore has something to read: an empty pvc.yaml is the
  # silent half of a backup, so report the size rather than a line-guess about document names.
  note "pvc.yaml: $(wc -c <"$WORK/pvc.yaml" 2>/dev/null | tr -d ' ') bytes across $PG_NS + $LL_NS"
fi
publish "$WORK/pvc.yaml"

# The coupling, as data. Two roots read this host (flexprice's var.postgres_host default and
# the gateway values' db.endpoint), and a third consumer exists in-cluster: every flexprice
# workload that is Running right now is about to lose its database. Recording the phase of each
# is what turns "we assumed flexprice was already dark" into a checkable line in the bucket.
if [ "$DRY_RUN" = 1 ]; then
  printf '{}\n' > "$WORK/flexprice-dependency.json"
else
  # jq builds the whole document, not a printf of shell-substituted JSON: the pod list is
  # a hand-quoted version of it breaks the file the
  # moment a pod name carries a character the shell already consumed.
  kubectl -n "$FP_NS" get pods -o json 2>/dev/null \
    | jq -c '[.items[] | {name: .metadata.name, phase: .status.phase, node: .spec.nodeName}] | sort_by(.name)' \
    > "$WORK/fp-pods.json" 2>/dev/null || printf '[]\n' > "$WORK/fp-pods.json"
  [ -s "$WORK/fp-pods.json" ] || printf '[]\n' > "$WORK/fp-pods.json"
  jq -n --arg host "$PG_STS.$PG_NS.svc.cluster.local" --arg stamp "$STAMP" --arg fpns "$FP_NS" \
     --argjson pods "$(cat "$WORK/fp-pods.json")" \
     '{postgresHost: $host, capturedAt: $stamp, flexpriceNamespace: $fpns,
       flexpricePods: $pods,
       note: "every one of these pods dials postgresHost, which this pool carries"}' \
     > "$WORK/flexprice-dependency.json"
  if kubectl get ns "$FP_NS" >/dev/null 2>&1 \
     && kubectl -n "$FP_NS" get pods --no-headers 2>/dev/null | grep -q ' Running'; then
    note "WARNING: $FP_NS has Running pods — this pool holds their database. Expect billing reads to fail until litellm-recreate.sh finishes."
  fi
fi
publish "$WORK/flexprice-dependency.json"

# Names and keys only — the inventory a restore needs, with nothing to steal.
run "inventory secrets (names and keys only, both namespaces)" bash -c \
  "for ns in '$PG_NS' '$LL_NS'; do kubectl -n \"\$ns\" get secret -o json | jq -c --arg ns \"\$ns\" \
     '[.items[] | {ns: \$ns, name: .metadata.name, type, keys: ((.data // {}) | keys)}]'; \
   done | jq -s 'add // [] | sort_by(.ns, .name)' > '$WORK/secrets.json'"
[ -s "$WORK/secrets.json" ] && note "$(jq -r 'length' "$WORK/secrets.json") secrets inventoried, no values" || printf '[]\n' > "$WORK/secrets.json"
publish "$WORK/secrets.json"

HOST="${PG_STS}.${PG_NS}.svc.cluster.local"
GATEWAY=$(kubectl -n "$LL_NS" get svc litellm -o jsonpath='{.spec.clusterIP}' 2>/dev/null)
jq -n --arg stamp "$STAMP" --arg project "$PROJECT" --arg cluster "$CLUSTER" --arg zone "$ZONE" \
   --arg region "$REGION" --arg prefix "$PREFIX" --arg bucket "$BACKUP_BUCKET_URL" \
   --arg mode "$MODE" --arg pool "$POOL" --arg ns "$LL_NS" --arg pgns "$PG_NS" \
   --arg host "$HOST" --arg gateway "${GATEWAY:-none}" --argjson dump "$DUMP_TAKEN" \
   --argjson files "$(printf '%s\n' "${FILES[@]:-}" | jq -R . | jq -s 'map(select(. != ""))')" \
   --argjson volumes "$(cat "$WORK/pv-inventory.json" 2>/dev/null || echo '[]')" \
   '{capturedAt: $stamp, project: $project, cluster: $cluster, zone: $zone, region: $region,
     backupUri: ($bucket + "/" + $prefix + "/"), files: $files, mode: $mode,
     pool: $pool, namespace: $ns, sharedStoresNamespace: $pgns,
     sharedPostgresHost: $host, gatewayClusterIP: $gateway, logicalDumpTaken: ($dump == 1),
     volumes: $volumes,
     staticAddress: "none — this root creates no address, no Ingress and no public front (ClusterIP only)",
     secretsPolicy: "names and keys only; litellm-masterkey, litellm-fleet-secrets and shared-postgres-credentials values never copied",
     restore: "litellm-recreate.sh reads pools.json from this prefix; the StatefulSet and the proxy reattach their Retain PVs on their own",
     doNotDelete: "the Retain PD named in volumes[] holds FlexPrice billing rows, Temporal schemas AND LiteLLM spend rows — a pool teardown keeps it, a PVC delete in shared-stores does not"}' \
   > "$WORK/manifest.json"
publish "$WORK/manifest.json"

# ---------------------------------------------------------------------------
say "4. Upload"
if [ "$DRY_RUN" = 1 ]; then
  note "would ensure $BACKUP_BUCKET_URL exists ($REGION, uniform access) and cp ${#FILES[@]} objects to ${BACKUP_BUCKET_URL}/${PREFIX}/"
  note "would mirror pools.json + manifest.json into $STATE_DIR/ for litellm-recreate.sh"
else
  gcloud storage buckets describe "$BACKUP_BUCKET_URL" >/dev/null 2>&1 \
    || run "create $BACKUP_BUCKET_URL" gcloud storage buckets create "$BACKUP_BUCKET_URL" \
         --project "$PROJECT" --location "$REGION" --uniform-bucket-level-access >/dev/null \
    || die "cannot create or access $BACKUP_BUCKET_URL"
  SRC=(); for f in "${FILES[@]:-}"; do [ -n "$f" ] && SRC+=("$WORK/$f"); done
  run "upload ${#SRC[@]} objects" gcloud storage cp "${SRC[@]}" "${BACKUP_BUCKET_URL}/${PREFIX}/" >/dev/null \
    || die "upload failed — refusing to clear anything"
  N=$(gcloud storage ls "${BACKUP_BUCKET_URL}/${PREFIX}/*" 2>/dev/null | wc -l | tr -d ' ')
  [ "${N:-0}" -ge "${#SRC[@]}" ] || die "only $N of ${#SRC[@]} objects are in ${BACKUP_BUCKET_URL}/${PREFIX}/"
  note "verified ${N}/${#SRC[@]} objects under ${BACKUP_BUCKET_URL}/${PREFIX}/"
  mkdir -p "$STATE_DIR"
  cp "$WORK/pools.json" "$WORK/manifest.json" "$STATE_DIR/" 2>/dev/null \
    && note "mirrored pools.json + manifest.json to $STATE_DIR/"
fi

# ---------------------------------------------------------------------------
say "5. Clear"
if [ "$DESTROY_PVC" = 1 ] && [ "$CONFIRMED" != 1 ]; then
  die "--destroy-pvc needs --yes as well: it deletes the SHARED database's claim, and Retain only keeps the orphaned PD, not a working pair of stacks"
fi
# The refusal flexprice-cleanup.sh makes by symmetry ("PG_NS == FP_NS") reads differently here:
# the namespaces are deliberately different, and that separation is what stops a flexprice
# destroy reaching this data. It does NOT stop THIS destroy reaching FlexPrice's rows, so the
# guard has to name the other stack instead of comparing names.
if [ "$DESTROY_PVC" = 1 ] && [ "$DRY_RUN" != 1 ] && [ "$DUMP_TAKEN" != 1 ]; then
  die "--destroy-pvc would delete every claim in $PG_NS with no dump taken in this run. The Retain PD survives orphaned and unreferenced, and it holds FlexPrice's billing rows as well as the gateway's — run the backup first, or restore the PV by hand."
fi
if [ "$MODE" = backup ] && [ "$DESTROY_PVC" = 1 ]; then
  die "--backup-only takes no teardown flag"
fi
if [ "$SKIP_BACKUP" != 1 ] && [ "$DRY_RUN" != 1 ] && [ "${#FILES[@]}" -lt 4 ]; then
  die "the backup produced only ${#FILES[@]} files — not clearing anything"
fi

if [ "$MODE" = backup ]; then
  note "--backup-only: ${#FILES[@]} files under ${BACKUP_BUCKET_URL}/${PREFIX}/ — no pool, node or disk was touched"
else
  if [ -z "$POOL_LIVE" ]; then
    note "pool $POOL is already gone — nothing to park or delete"
  else
    # Park first, then delete: a StatefulSet pod whose only toleration points at this pool
    # blocks its own eviction during a pool drain, and the shared Postgres is exactly such a pod.
    park() { run "park $1" gcloud container node-pools update "$1" --cluster "$CLUSTER" --zone "$ZONE" \
               --project "$PROJECT" --enable-autoscaling --min-nodes=0 --max-nodes=0 --quiet >/dev/null \
             && after "parked $1" || note "could not park $1 (continuing)"; }
    park "$POOL"
    if [ "$MODE" = park ]; then
      note "--keep-pool: the pool is at 0 nodes and reversible with litellm-recreate.sh or a terraform apply"
    else
      run "delete $POOL" gcloud container node-pools delete "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
        --project "$PROJECT" --quiet >/dev/null \
        && after "deleted $POOL" || note "FAILED to delete $POOL"
    fi
  fi
  if [ "$DESTROY_PVC" = 1 ]; then
    run "delete all PVCs in $PG_NS and $LL_NS" bash -c \
      "kubectl -n '$PG_NS' delete pvc --all --wait=false --force >/dev/null; \
       kubectl -n '$LL_NS' delete pvc --all --wait=false --force >/dev/null" \
      && after "claims deleted — the Retain PDs survive as orphaned released PVs until a human deletes them"
  fi
fi

# ---------------------------------------------------------------------------
say "6. What is left (and what still bills)"
if [ "$DRY_RUN" = 1 ]; then
  note "would report the pool, the retained PDs, and the bucket"
  exit 0
fi
printf '  pools:     %s\n' "$(gcloud container node-pools list --cluster "$CLUSTER" --zone "$ZONE" --project "$PROJECT" --format='value(name)' 2>/dev/null | tr '\n' ' ')"
printf '  instances: %s\n' "$(gcloud compute instances list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name)' 2>/dev/null | grep -c gke || true)"
printf '  disks:     %s\n' "$(gcloud compute disks list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name,sizeGb,type)' 2>/dev/null | tr '\n' ' ')"
printf '  backup:    %s/%s/\n' "$BACKUP_BUCKET_URL" "$PREFIX"
if [ "$MODE" != park ]; then
  note "the Retain PD was kept on purpose: it is the shared billing + spend data, and about \$3/month for one 20Gi pd-ssd disk."
  note "Restore capacity with: deploy/gcp/litellm-recreate.sh --snapshot=${BACKUP_BUCKET_URL}/${PREFIX}"
  note "  (or --snapshot=latest once this run's prefix is the newest one in the bucket)"
  note "Or from CI: the 'LiteLLM node pool (cleanup / recreate)' workflow, action=recreate."
  note "Then check the neighbours: kubectl -n $FP_NS rollout status deploy/flexprice (their database was down for the same window)."
fi
