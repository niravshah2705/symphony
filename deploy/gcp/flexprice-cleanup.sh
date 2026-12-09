#!/usr/bin/env bash
# flexprice-cleanup.sh — back the FlexPrice stack's config up, then take its compute away.
#
# The order is the whole design (inherited from substrate-cleanup.sh): nothing is
# destroyed before the config backup is proven. But what "cannot be rebuilt" differs
# here, and that difference is the one thing an operator must understand before running
# this.
#
# FlexPrice's databases (postgres, ClickHouse, Kafka, Redis, Temporal) are single-replica
# StatefulSets whose volumes are zonal PersistentDisks under the chart-owned
# `flexprice-retained` StorageClass (reclaimPolicy: Retain). Deleting the NODE POOL does
# not delete those PDs: GKE tears down the instances, the PVs stay Bound-to-Available and
# Retain, and the next recreate reattaches the same disks. So this script can clear a pool
# without a logical DB dump and lose nothing — the disk is the backup.
#
# The logical dumps are still taken when the servers are reachable, because they are cheap and
# they are the only copy that survives a disk-level accident: a postgres that will not open a
# restored disk, or a ClickHouse whose parts a version bump no longer reads, has no path back
# through the PD. Both are NOT preconditions for the teardown the way the substrate control-plane
# dump is: here the Retain volumes are the precondition, and this script VERIFIES them
# (reclaimPolicy + PD name) before it clears anything. A volume that comes back Delete is the
# failure mode this checks for, because a Delete PV behind a torn-down pool is an unrecoverable
# ClickHouse WAL and a Kafka cluster id pointing at a disk that no longer exists.
#
# What lands in the bucket (and what deliberately does not):
#   postgres-<utc>.sql.gz   pg_dumpall of the billing-metadata DB, when reachable
#   clickhouse-<utc>.tar.gz every user table of the event store: schema.sql + Native rows
#   pools.json              the live node-pool config — the input to flexprice-recreate.sh
#   pv-inventory.json       every PVC in the namespace -> PV -> PD name + reclaimPolicy
#   pvc.yaml                the PVCs and their workloads (so a restore knows the shapes)
#   secrets.json            Secret NAMES and data KEYS only. No value is ever written.
#   manifest.json           index: what was taken, from where, how to put it back
#
# Usage:
#   deploy/gcp/flexprice-cleanup.sh                     # backup, then delete the pool
#   deploy/gcp/flexprice-cleanup.sh --dry-run           # show every step, change nothing
#   deploy/gcp/flexprice-cleanup.sh --backup-only       # backup, clear nothing
#   deploy/gcp/flexprice-cleanup.sh --keep-pool         # park at 0 nodes, keep the pool
#   deploy/gcp/flexprice-cleanup.sh --with-disk-snapshot
#   deploy/gcp/flexprice-cleanup.sh --skip-backup       # clear without a DB dump (still proves Retain)
#   deploy/gcp/flexprice-cleanup.sh --destroy-pvc --yes # irreversible: every Retain PD = all billing data
set -uo pipefail

PROJECT="${PROJECT:-adlc-9e72f}"
CLUSTER="${CLUSTER:-substrate-multitenant}"
ZONE="${ZONE:-asia-south1-a}"
REGION="${REGION:-asia-south1}"
FP_NS="${FP_NS:-flexprice}"
POOL="${POOL:-flexprice-pool}"
# The billing metadata database is no longer in $FP_NS: ../gcp/terraform-litellm creates
# one shared Postgres (`fleet-postgres` in `shared-stores`) for FlexPrice and LiteLLM, and
# the flexprice chart runs in external mode against it. Both the dump below and the
# --destroy-pvc guard read these two, so a relocated database is an env override rather
# than a script that quietly dumps nothing and calls it a backup.
PG_NS="${PG_NS:-shared-stores}"
PG_STS="${PG_STS:-fleet-postgres}"
BACKUP_BUCKET_URL="${BACKUP_BUCKET_URL:-gs://${PROJECT}-flexprice-backup}"
STATE_DIR="${STATE_DIR:-.flexprice-state}"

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

# ---------------------------------------------------------------------------
# The dump routine. Every part of it exists because of the sibling run that died with
# "pg_dumpall failed — nothing will be cleared" and no other information: the exec's stderr went
# to /dev/null, so the log could not say whether the server was in crash recovery, whether the
# pod had been replaced a second earlier, or whether the credential was refused. Same shape in
# substrate-cleanup.sh and litellm-cleanup.sh.
#
# preferred_container <want> <comma-separated-names> — the container to exec into: the one named
# <want> when the pod has it, otherwise its first container.
preferred_container() {
  local want="$1" c
  for c in ${2//,/ }; do [ "$c" = "$want" ] && { printf '%s' "$c"; return 0; }; done
  printf '%s' "${2%%,*}"
}

# ready_pod <ns> <statefulset> <preferred-container> — prints "<pod> <container>" for one pod of
# that StatefulSet, and nothing when there is none. It replaces two shortcuts:
#   * `get pods --no-headers | grep ' Running'` — Running is a PHASE, not a health statement. A
#     database still doing crash recovery is Running, refuses every connection, and turns the
#     backup step into the abort this script exists to avoid. Ready means the probe passed.
#   * `exec statefulset/<name>` — kubectl picks a pod of the set, and during a rollout the one it
#     picked can be gone by the time the exec lands. Naming the pod makes the target knowable.
# The container is named for the same reason: a pod with an injected sidecar execs into whichever
# container comes first in the spec, and that is not necessarily the database.
ready_pod() {
  local line
  line="$(kubectl -n "$1" get pods -o json 2>/dev/null | jq -r --arg s "$2" '
    [.items[]
     | select(any(.metadata.ownerReferences[]?; .kind == "StatefulSet" and .name == $s))
     | select(.status.phase == "Running"
              and any(.status.conditions[]?; .type == "Ready" and .status == "True"))]
    | sort_by(.metadata.name) | .[0]
    | select(. != null) | "\(.metadata.name) \([.spec.containers[].name] | join(","))"')"
  [ -n "$line" ] || return 1
  printf '%s %s' "${line%% *}" "$(preferred_container "$3" "${line#* }")"
}

# err_tail <file> — the tail of a captured stderr, safe to print: any scheme://user:pass@ in it is
# reduced to scheme://***@, so an error that echoes a DSN cannot put a credential in the run log.
err_tail() {
  [ -s "$1" ] || { printf '(the pod wrote nothing to stderr)'; return 0; }
  tail -4 "$1" | tr '\n' ' ' | sed -E 's#([A-Za-z][A-Za-z0-9+.-]*://)[^/@[:space:]]*:[^@[:space:]]*@#\1***@#g'
}

# dump_postgres <ns> <sts> — pg_dumpall inside a Ready pod, gzipped, verified, published. On
# success sets DUMP_TAKEN=1, DUMP_POD, DUMP_DBS and returns 0; after three failed attempts it
# returns 1 with the last stderr in $WORK/pg-dump.err. A verification failure dies instead of
# retrying: a dump that wrote a bad file is not going to fix itself in 20 seconds. The
# credential stays inside the pod — the pod's own sh expands it, so nothing here sees it.
dump_postgres() {
  local ns="$1" sts="$2" target pod cont attempt=1 dump="$WORK/postgres-${STAMP}.sql.gz" \
        err="$WORK/pg-dump.err" bytes
  while :; do
    : > "$err"
    if target="$(ready_pod "$ns" "$sts" postgres)"; then
      pod="${target%% *}"; cont="${target#* }"
      # pg_isready first, in the same exec: "the server is rejecting connections" (startup or
      # recovery) and "password authentication failed" look the same from the outside, and exit 3
      # is this script saying which one it was.
      if kubectl -n "$ns" exec "pod/$pod" -c "$cont" -- sh -c \
           'pg_isready -q -U "${POSTGRES_USER:-flexprice}" || exit 3
            PGPASSWORD="${POSTGRES_PASSWORD:-}" pg_dumpall -U "${POSTGRES_USER:-flexprice}" --no-password' \
           2>"$err" | gzip > "$dump"; then
        gzip -t "$dump" || die "the gzip is corrupt — refusing to clear anything"
        bytes="$(wc -c <"$dump" | tr -d ' ')"
        [ "${bytes:-0}" -gt 200 ] || die "the dump is ${bytes} bytes, which is not a billing DB"
        # Deliberately not -q: grep -q exits on the first match while gunzip is still writing, and the
        # resulting SIGPIPE fails the pipeline under pipefail even when the dump is good.
        gunzip -c "$dump" | grep -E 'CREATE ROLE|\\connect' >/dev/null \
          || die "the dump contains no CREATE ROLE or \\connect — it is not a full cluster dump"
        DUMP_DBS="$(gunzip -c "$dump" | sed -n 's/^\\connect \([^ ]*\).*$/\1/p' | grep -v '^postgres$' | tr '\n' ' ')"
        note "dump verified: ${bytes} bytes gzipped from pod $pod (container $cont), databases: ${DUMP_DBS:-none listed}"
        publish "$dump"
        DUMP_TAKEN=1
        DUMP_POD="$pod"
        return 0
      fi
    else
      printf 'no Running+Ready pod of statefulset/%s in %s\n' "$sts" "$ns" > "$err"
    fi
    # Bounded (3 tries, 20s apart) so a database that is genuinely not coming back cannot hang a
    # 45-minute CI job, and re-resolved every try because the pod that failed may no longer exist.
    [ "$attempt" -ge 3 ] && return 1
    note "dump attempt $attempt failed: $(err_tail "$err")"
    note "  retrying in 20s"
    attempt=$((attempt + 1))
    sleep 20
  done
}

say "Preconditions"
kubectl get ns "$FP_NS" >/dev/null 2>&1 \
  || gcloud container clusters get-credentials "$CLUSTER" --zone "$ZONE" --project "$PROJECT" >/dev/null 2>&1 \
  || die "cannot reach $CLUSTER in $ZONE"
note "context: $(kubectl config current-context)"
note "mode: $MODE$([ "$DRY_RUN" = 1 ] && echo ' (dry run)') | backup target: ${BACKUP_BUCKET_URL}/${PREFIX}"

POOL_LIVE=$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
             --project "$PROJECT" --format="value(name)" 2>/dev/null || true)
[ -n "$POOL_LIVE" ] && note "pool $POOL found" || note "pool $POOL does not exist (nothing to clear)"

# ---------------------------------------------------------------------------
say "1. Prove the data survives the pool (Retain volumes)"
# This is the substrate "backup before destroy" step, re-expressed for FlexPrice: the
# backup that matters is the PVs' reclaim policy, not a file we copy. A Delete PV means
# tearing down the pool can take the disk with it — so refuse to proceed on one.
if [ "$DRY_RUN" = 1 ]; then
  note "would list every PVC in $FP_NS and assert its PV is Retain"
  printf '[]\n' > "$WORK/pv-inventory.json"
else
  kubectl -n "$FP_NS" get pvc -o json > "$WORK/pvc.json" 2>/dev/null || printf '{"items":[]}\n' > "$WORK/pvc.json"
  # Map each claim to its bound volume, then read that PV's reclaimPolicy + backing disk.
  PV_LIST=$(jq -r '[.items[] | select(.spec.volumeName) | .spec.volumeName] | .[]' "$WORK/pvc.json")
  INVENTORY='[]'
  BAD_RETAIN=""
  for pv in $PV_LIST; do
    meta="$(kubectl get pv "$pv" -o json 2>/dev/null \
            | jq -c '{name: .metadata.name, reclaimPolicy: .spec.persistentVolumeReclaimPolicy,
                      phase: .status.phase, disk: (.spec.csi.volumeHandle // ""),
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
  printf '%s\n' "$INVENTORY" | jq -r '.[] | "    \(.name) [\(.reclaimPolicy)] \(.sc) disk=\(.disk)"' 2>/dev/null
  # A Delete volume is the exact thing this script cannot undo. The pg_dump cannot rebuild
  # a ClickHouse WAL or re-match a Kafka cluster id, so the run stops here rather than
  # trusting the logical dump to cover a disk it was never able to restore.
  if [ -n "$BAD_RETAIN" ]; then
    die "these volumes are NOT Retain:$BAD_RETAIN — a pool teardown could destroy them and the databases are not rebuildable from a SQL dump. Fix the StorageClass/PV policy, or run --backup-only."
  fi
  [ "$N_PV" -ge 1 ] || note "WARNING: no bound PVCs found in $FP_NS — either the stack is already down or the namespace moved"
fi

# ---------------------------------------------------------------------------
say "2. Backup: the billing-metadata database"
# Postgres is the store a dump most cheaply restores (it is relational and small — the
# variables.tf note says billing metadata is a 5Gi volume). Kafka and Redis are covered by the
# Retain PDs above and by no dump: there is no logical export for a broker's offsets or a
# keyspace's TTLs here. ClickHouse gets its own dump in step 2b, below.
# The sts is the shared `fleet-postgres` in $PG_NS. The pre-shared-shape name
# `flexprice-postgres` in $FP_NS is still tried, because a stack applied before this change
# has both a chart-created database and an app pointed at it, and dumping the wrong one (or
# none) is exactly the silent failure this script exists to avoid. Matching on a label here
# would guess a selector key.
# The shared fleet-postgres first, the legacy in-namespace one second: which of them is up decides
# what the dump is a copy of, so the choice is reported rather than assumed.
PG_NS_CHOICE=""; PG_STS_CHOICE=""; PG_TARGET=""
if [ "$SKIP_BACKUP" = 1 ] || [ "$DRY_RUN" = 1 ]; then
  :
elif PG_TARGET="$(ready_pod "$PG_NS" "$PG_STS" postgres)"; then
  PG_NS_CHOICE="$PG_NS"; PG_STS_CHOICE="$PG_STS"
elif PG_TARGET="$(ready_pod "$FP_NS" flexprice-postgres postgres)"; then
  PG_NS_CHOICE="$FP_NS"; PG_STS_CHOICE="flexprice-postgres"
  note "WARNING: dumping the legacy in-namespace flexprice-postgres; the shared fleet-postgres is not serving"
fi
DUMP_TAKEN=0; DUMP_POD=""; DUMP_DBS=""
if [ "$SKIP_BACKUP" = 1 ]; then
  note "--skip-backup: no dump will be taken (the Retain PDs are the recovery path)"
elif [ "$DRY_RUN" = 1 ]; then
  note "would resolve a Ready pod of statefulset/$PG_STS in $PG_NS (or the legacy flexprice-postgres), run pg_isready + pg_dumpall inside it, | gzip, verify it, upload it (3 attempts, stderr kept)"
elif [ -n "$PG_NS_CHOICE" ]; then
  dump_postgres "$PG_NS_CHOICE" "$PG_STS_CHOICE" \
    || die "pg_dumpall failed after 3 attempts — nothing will be cleared. Last error from the pod: $(err_tail "$WORK/pg-dump.err") (or pass --skip-backup to rely on the Retain PDs)"
else
  note "skipped: no Ready postgres pod in $PG_NS or $FP_NS. The Retain PDs from step 1 are the only recovery path."
fi

# ---------------------------------------------------------------------------
say "2b. Backup: the ClickHouse event store"
# The header comment used to say ClickHouse state is covered by the Retain PDs and needs no dump.
# That is true for a disk that comes back and false for every other way a ClickHouse dies: a
# server that will not start on a restored disk (a merge interrupted mid-flight, a version that no
# longer reads its own parts) has no path back but parts-by-hand. A per-table Native dump is
# restorable with SQL alone, so it is taken here, next to the postgres dump, while the pool is
# still up.
#
# Why not `BACKUP DATABASE … TO File(...)` / `Disk('backups', ...)`, which is ClickHouse's own
# tool: both destinations require server config that the vendored chart does not ship
# (flexprice/infrastructure/helm/flexprice/templates/infra/clickhouse.yaml renders the
# StatefulSet, the headless Service, the data PVC and the syslogs ConfigMap, and nothing else —
# no storage_configuration.<backups> disk and no backups.allowed_path. The emptyDir it does mount
# at /backups is the version-migration init container's scratch space, not a ClickHouse disk, and
# BACKUP to a path the server has not been told to allow fails outright). Making the native dump
# work would be a chart change plus a rollout, in a script whose job is to leave the cluster
# as it found it. So: clickhouse-client, which needs nothing on the server side.
#   schema.sql                     SHOW CREATE TABLE for every user table and view
#   data/<db>.<table>.native.gz    the rows, in ClickHouse's own columnar wire format
#   tables.tsv                     db, table, engine, on-disk bytes
# Restore: CREATE TABLE from schema.sql, then
#   kubectl -n <ns> exec -i pod/<ch-pod> -c clickhouse -- clickhouse-client --query \
#     "INSERT INTO \`<db>\`.\`<table>\` FORMAT Native" < data/<db>.<table>.native.gz
CH_NS="${CH_NS:-$FP_NS}"
CH_STS="${CH_STS:-flexprice-clickhouse}"
CH_TAKEN=0; CH_TABLES=0; CH_BYTES=0; CH_POD=""
ch_query() { # ch_query <sql> [format] — runs SQL inside the pod. The query travels as an
             # environment variable, not as interpolated shell text, and the credential is read by
             # the pod's own shell: nothing here sees it.
  kubectl -n "$CH_NS" exec "pod/$CH_POD" -c "$CH_CONTAINER" -- \
    env CHSQL="$1" CHFORMAT="${2:-TSVRaw}" sh -c \
    'clickhouse-client --user "${CLICKHOUSE_USER:-flexprice}" --password "${CLICKHOUSE_PASSWORD:-}" \
       --database "${CLICKHOUSE_DB:-flexprice}" --query "$CHSQL" --format "$CHFORMAT"'
}
if [ "$SKIP_BACKUP" = 1 ]; then
  note "--skip-backup: no ClickHouse dump will be taken"
elif [ "$DRY_RUN" = 1 ]; then
  note "would resolve a Ready pod of statefulset/$CH_STS in $CH_NS and dump every user table (DDL + Native rows) into clickhouse-${STAMP}.tar.gz"
elif CH_TARGET="$(ready_pod "$CH_NS" "$CH_STS" clickhouse)"; then
  CH_POD="${CH_TARGET%% *}"; CH_CONTAINER="${CH_TARGET#* }"
  CHWORK="$WORK/clickhouse"
  mkdir -p "$CHWORK/data"
  CHERR="$WORK/clickhouse.err"
  # A server that answers SELECT 1 is the precondition; the alternative is three attempts that
  # each fail on a table list and one error message that says nothing about why.
  if ! ch_query "SELECT 1" >/dev/null 2>"$CHERR"; then
    die "clickhouse-client in pod $CH_POD did not answer: $(err_tail "$CHERR") — nothing will be cleared"
  fi
  # Every non-system database, and inside it everything that is not an inner table: a
  # MaterializedView's rows live in its target MergeTree, which this list already contains.
  ch_query "SELECT database, name, engine, formatReadableSize(total_bytes) FROM system.tables
            WHERE database NOT IN ('system','INFORMATION_SCHEMA','information_schema')
              AND name NOT LIKE '.inner%' ORDER BY database, name" > "$CHWORK/tables.tsv" 2>>"$CHERR" \
    || die "the ClickHouse table list could not be read: $(err_tail "$CHERR")"
  : > "$CHWORK/schema.sql"
  # Backtick-quoted identifiers, assembled rather than escaped: a backtick inside double quotes
  # starts a command substitution, and the name is not something this shell should evaluate.
  bt='`'
  while IFS=$'\t' read -r ch_db ch_table ch_engine ch_size; do
    [ -n "$ch_db" ] || continue
    CH_TABLES=$((CH_TABLES + 1))
    q="${bt}${ch_db}${bt}.${bt}${ch_table}${bt}"
    # TSVRaw (ch_query's default) rather than TabSeparated: the plain format escapes the newlines
    # inside the DDL, and a schema file of one long escaped line is not something a restore can read.
    ch_query "SHOW CREATE TABLE $q" >> "$CHWORK/schema.sql" 2>>"$CHERR" \
      || note "WARNING: DDL for $ch_db.$ch_table failed (continuing with the rest)"
    printf ';\n' >> "$CHWORK/schema.sql"
    case "$ch_engine" in
      *MergeTree|Log|TinyLog|StripeLog|Buffer)
        # Native in both places — the clause and the client flag — so the two cannot disagree about
        # what is on the stream, and gzip on the near side so the exec moves fewer bytes.
        if ch_query "SELECT * FROM $q FORMAT Native" Native | gzip -c > "$CHWORK/data/${ch_db}.${ch_table}.native.gz" 2>>"$CHERR"; then
          printf '  %s.%s [%s] on-disk %s -> %s bytes gzipped\n' "$ch_db" "$ch_table" "$ch_engine" "$ch_size" \
            "$(wc -c <"$CHWORK/data/${ch_db}.${ch_table}.native.gz" | tr -d ' ')"
        else
          die "the ClickHouse dump of $ch_db.$ch_table failed: $(err_tail "$CHERR") — nothing will be cleared"
        fi ;;
      *)
        printf '  %s.%s [%s] schema only (its rows live in a target table, or it stores none)\n' "$ch_db" "$ch_table" "$ch_engine" ;;
    esac
  done < "$CHWORK/tables.tsv"
  if [ "$CH_TABLES" = 0 ]; then
    note "ClickHouse has no user tables in $CH_NS/$CH_STS — the store is empty, so there is nothing to dump"
  elif ! grep -qE 'CREATE (TABLE|VIEW|MATERIALIZED VIEW)' "$CHWORK/schema.sql"; then
    die "the ClickHouse schema file has $CH_TABLES tables and no CREATE statement in it — not a dump"
  else
    tar -czf "$WORK/clickhouse-${STAMP}.tar.gz" -C "$CHWORK" tables.tsv schema.sql data \
      || die "the ClickHouse archive could not be written — nothing will be cleared"
    gzip -t "$WORK/clickhouse-${STAMP}.tar.gz" || die "the ClickHouse tar.gz is corrupt — refusing to clear anything"
    CH_BYTES="$(wc -c <"$WORK/clickhouse-${STAMP}.tar.gz" | tr -d ' ')"
    publish "$WORK/clickhouse-${STAMP}.tar.gz"
    CH_TAKEN=1
    note "ClickHouse dump verified: $CH_TABLES table(s), ${CH_BYTES} bytes gzipped from pod $CH_POD"
    note "  restore: CREATE TABLE from schema.sql, then INSERT INTO <db>.<table> FORMAT Native < data/<db>.<table>.native.gz"
  fi
else
  note "skipped: no Ready ClickHouse pod in $CH_NS. Its Retain PD from step 1 is the only recovery path."
fi

if [ "$DISK_SNAPSHOT" = 1 ]; then
  # Snapshot every Retain disk the pool is carrying, so a bad recreate has an offline copy.
  while read -r disk; do
    [ -n "$disk" ] || continue
    d="${disk##*/}"   # csi.volumeHandle is projects/<p>/zones/<z>/disks/<name> — take the last field
    run "snapshot ${d}" gcloud compute disks snapshot "$d" --zone "$ZONE" --project "$PROJECT" \
      --snapshot-names="${CLUSTER}-fp-${d}-${STAMP}" --quiet >/dev/null \
      && after "disk snapshot ${CLUSTER}-fp-${d}-${STAMP} taken (crash-consistent unless the DB was quiesced)" \
      || note "WARNING: disk snapshot of $d failed"
  done < <([ "$DRY_RUN" = 1 ] && echo "would-snapshot-each-pd" || printf '%s\n' "$INVENTORY" | jq -r '.[].disk' 2>/dev/null)
fi

# ---------------------------------------------------------------------------
say "3. Backup: the configuration"
# The pool's live JSON is what turns the recreate into a reproduction, not a re-guess.
# bootDisk is preferred over diskType because GKE mirrors some disk types into both, and
# only bootDisk carries provisioned IOPS/throughput if the pool ever moves to Hyperdisk.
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

# The PVCs and their workloads, so a restore knows what should be scheduled. No Secret
# objects: values must not reach the bucket, and the workloads reference them by name.
if [ "$DRY_RUN" = 1 ]; then
  printf '# dry run\n' > "$WORK/pvc.yaml"
else
  kubectl -n "$FP_NS" get statefulset,deployment,persistentvolumeclaim -o yaml > "$WORK/pvc.yaml" 2>/dev/null || true
fi
publish "$WORK/pvc.yaml"

# Names and keys only — the inventory a restore needs, with nothing to steal.
run "inventory secrets (names and keys only)" bash -c \
  "kubectl -n '$FP_NS' get secret -o json | jq -c '[.items[] | {name: .metadata.name, type, keys: ((.data // {}) | keys)}] | sort_by(.name)' > '$WORK/secrets.json'"
[ -s "$WORK/secrets.json" ] && note "$(jq -r 'length' "$WORK/secrets.json") secrets inventoried, no values" || printf '[]\n' > "$WORK/secrets.json"
publish "$WORK/secrets.json"

ADDR_LINE=$(gcloud compute addresses list --project "$PROJECT" --filter="name~'flexprice'" --format="value(name,address,status)" 2>/dev/null | head -1)
HOST=$(kubectl -n "$FP_NS" get httproute -o jsonpath='{.items[0].spec.hostnames[0]}' 2>/dev/null)
jq -n --arg stamp "$STAMP" --arg project "$PROJECT" --arg cluster "$CLUSTER" --arg zone "$ZONE" \
   --arg region "$REGION" --arg prefix "$PREFIX" --arg bucket "$BACKUP_BUCKET_URL" \
   --arg mode "$MODE" --arg pool "$POOL" --arg ns "$FP_NS" \
   --arg addr "${ADDR_LINE:-none}" --arg host "${HOST:-none}" \
   --arg dump "$DUMP_TAKEN" --arg dumpsrc "${DUMP_POD:-none}" --arg dumpdbs "${DUMP_DBS:-}" \
   --arg ch "$CH_TAKEN" --arg chns "$CH_NS" --arg chsts "$CH_STS" --arg chpod "${CH_POD:-none}" \
   --argjson chtabs "$CH_TABLES" --argjson chbytes "$CH_BYTES" \
   --argjson files "$(printf '%s\n' "${FILES[@]:-}" | jq -R . | jq -s 'map(select(. != ""))')" \
   --argjson volumes "$(cat "$WORK/pv-inventory.json" 2>/dev/null || echo '[]')" \
   '{capturedAt: $stamp, project: $project, cluster: $cluster, zone: $zone, region: $region,
     backupUri: ($bucket + "/" + $prefix + "/"), files: $files, mode: $mode,
     pool: $pool, namespace: $ns, hostname: $host, staticAddress: $addr,
     volumes: $volumes,
     postgresDump: { taken: ($dump == "1"), pod: $dumpsrc, databases: $dumpdbs },
     clickhouseDump: { taken: ($ch == "1"), namespace: $chns, statefulset: $chsts, pod: $chpod,
                       tables: $chtabs, tarGzBytes: $chbytes,
                       restore: "CREATE TABLE from schema.sql, then INSERT INTO <db>.<table> FORMAT Native < data/<db>.<table>.native.gz" },
     secretsPolicy: "names and keys only; substrate-credentials and flexprice-secrets values never copied",
     restore: "flexprice-recreate.sh reads pools.json from this prefix; the workloads reattach their Retain PVs on their own",
     doNotDelete: "the Retain PDs named in volumes[] hold every plan, invoice and usage event — a pool teardown keeps them, a PVC delete does not"}' \
   > "$WORK/manifest.json"
publish "$WORK/manifest.json"

# ---------------------------------------------------------------------------
say "4. Upload"
if [ "$DRY_RUN" = 1 ]; then
  note "would ensure $BACKUP_BUCKET_URL exists ($REGION, uniform access) and cp ${#FILES[@]} objects to ${BACKUP_BUCKET_URL}/${PREFIX}/"
  note "would mirror pools.json + manifest.json into $STATE_DIR/ for flexprice-recreate.sh"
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
  die "--destroy-pvc needs --yes as well: it deletes every claim, and Retain only keeps the orphaned PDs, not a working stack"
fi
if [ "$MODE" = backup ] && [ "$DESTROY_PVC" = 1 ]; then
  die "--backup-only takes no teardown flag"
fi
# Same rule as litellm-cleanup.sh, with the ClickHouse half added: deleting the claims is only
# acceptable without a dump when a dump was impossible to take at all. Two dumps skipped in a run
# that then deletes every claim is a backup directory that is all config and no data.
if [ "$DESTROY_PVC" = 1 ] && [ "$DRY_RUN" != 1 ] && [ "$DUMP_TAKEN" != 1 ] && [ "$CH_TAKEN" != 1 ]; then
  die "--destroy-pvc would delete every claim in $FP_NS with neither a postgres dump nor a ClickHouse dump in this run. The Retain PDs survive orphaned and unreferenced — ClickHouse parts are not readable by any other tool. Run the backup first, or restore the PVs by hand."
fi
if [ "$SKIP_BACKUP" != 1 ] && [ "$DRY_RUN" != 1 ] && [ "${#FILES[@]}" -lt 3 ]; then
  die "the backup produced only ${#FILES[@]} files — not clearing anything"
fi

if [ "$MODE" = backup ]; then
  note "--backup-only: ${#FILES[@]} files under ${BACKUP_BUCKET_URL}/${PREFIX}/ — no pool, node or disk was touched"
else
  if [ -z "$POOL_LIVE" ]; then
    note "pool $POOL is already gone — nothing to park or delete"
  else
    # Park first, then delete. A node-pool delete drains, and a StatefulSet pod with a
    # Retain volume that cannot reschedule anywhere (the pool is the only tainted target)
    # blocks its own eviction; driving the pool to 0 first releases the nodes cleanly.
    park() { run "park $1" gcloud container node-pools update "$1" --cluster "$CLUSTER" --zone "$ZONE" \
               --project "$PROJECT" --enable-autoscaling --min-nodes=0 --max-nodes=0 --quiet >/dev/null \
             && after "parked $1" || note "could not park $1 (continuing)"; }
    park "$POOL"
    if [ "$MODE" = park ]; then
      note "--keep-pool: the pool is at 0 nodes and reversible with flexprice-recreate.sh or a terraform apply"
    else
      run "delete $POOL" gcloud container node-pools delete "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
        --project "$PROJECT" --quiet >/dev/null \
        && after "deleted $POOL" || note "FAILED to delete $POOL"
    fi
  fi
  # The PVC tier, after the pool: deleting claims while nodes still exist just strands
  # Running pods on volumes under deletion. Retain keeps the PDs (orphaned, recoverable
  # by hand); this step is for decommissioning, not for cost-cutting.
  if [ "$DESTROY_PVC" = 1 ]; then
    if [ "$DESTROY_PVC" = 1 ] && [ "$PG_NS" = "$FP_NS" ]; then
      die "--destroy-pvc would delete the SHARED database's claim along with FlexPrice's: the billing DB, LiteLLM's spend rows and Temporal's schemas are all in $PG_NS. Point PG_NS somewhere else, or accept the loss explicitly."
    fi
    run "delete all PVCs in $FP_NS" kubectl -n "$FP_NS" delete pvc --all --wait=false --force >/dev/null \
      && after "claims deleted — the Retain PDs survive as orphaned released PVs until a human deletes them"
  fi
fi

# ---------------------------------------------------------------------------
say "6. What is left (and what still bills)"
if [ "$DRY_RUN" = 1 ]; then
  note "would report the pool, the retained PDs, the address and the bucket"
  exit 0
fi
printf '  pools:     %s\n' "$(gcloud container node-pools list --cluster "$CLUSTER" --zone "$ZONE" --project "$PROJECT" --format='value(name)' 2>/dev/null | tr '\n' ' ')"
printf '  instances: %s\n' "$(gcloud compute instances list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name)' 2>/dev/null | grep -c gke || true)"
printf '  address:   %s\n' "$(gcloud compute addresses list --project "$PROJECT" --filter="name~'flexprice'" --format='value(name,status)' 2>/dev/null | tr '\n' ' ')"
printf '  disks:     %s\n' "$(gcloud compute disks list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name,sizeGb,type)' 2>/dev/null | tr '\n' ' ')"
printf '  backup:    %s/%s/\n' "$BACKUP_BUCKET_URL" "$PREFIX"
if [ "$MODE" != park ]; then
  note "the Retain PDs were kept on purpose: they are the whole billing data plane, and about \$7/month for five 5Gi pd-ssd disks."
  note "Restore capacity with: deploy/gcp/flexprice-recreate.sh --snapshot=${BACKUP_BUCKET_URL}/${PREFIX}"
  note "  (or --snapshot=latest once this run's prefix is the newest one in the bucket)"
  note "Or from CI: the 'FlexPrice node pool (cleanup / recreate)' workflow, action=recreate."
  # An if-block, not `[ cond ] && note`: as the last statement of the script a false test would
  # exit 1 and a green backup would read as a failed run.
  if [ "$CH_TAKEN" = 1 ]; then
    note "The event-store copy is clickhouse-${STAMP}.tar.gz in that prefix: schema.sql plus one Native stream per table, for the case where the Retain disk will not serve."
  fi
fi
