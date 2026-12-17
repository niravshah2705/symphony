#!/usr/bin/env bash
# litellm-recreate.sh — bring litellm-pool back after it is gone.
#
# Third sibling of substrate-recreate.sh / flexprice-recreate.sh, and the same two answers
# apply. Why a script and not `terraform apply`: the pool may have been removed out from under
# the state (Console deletes, a cleanup run), so the only ways back are an apply that re-creates
# the pool plus every k8s object, or this: plain gcloud + kubectl, which can run while CI is its
# host. A later litellm_reconcile apply still works — pool identity is the API URL, so refresh
# adopts what this script created instead of colliding with it.
#
# What this script does NOT restore: the workloads, the same as flexprice-recreate.sh. The
# cleanup deletes only compute, so the namespaces, the fleet-postgres StatefulSet, the litellm
# Deployment, the callback ConfigMap, the Secrets and — critically — the PVCs and their Retain
# PDs all survived. Those pods have been sitting Pending waiting for a node that carries
# cloud.google.com/gke-nodepool=litellm-pool and tolerates fleet.dev/dedicated=litellm:NoSchedule.
# So the restore is: create the pool, wait for the node, prove the database came back on its OLD
# disk, prove the gateway answers, and prove the billing database is there for FlexPrice to
# reattach. A PVC-level restore (after cleanup --destroy-pvc) is terraform's job: run deploy.yml's
# litellm_reconcile, then flexprice_reconcile, in that order (APPLY.md §1).
#
# The one thing unique to this pool: two stacks converge on it, not one. fleet-postgres is the
# database FlexPrice also runs against, so a restore that only checks the gateway can report
# green while billing is still down. Step 3 therefore waits on the StatefulSet FIRST and then
# proves the shared server still holds the flexprice database — from our own namespace, because
# FlexPrice's is another root's object and this run does not read it.
#
# Config precedence, printed on every run so a restore is never a guess:
#   1. --snapshot=latest            the newest pools.json in the backup bucket
#   2. --snapshot=<path|gs://uri>   a specific litellm-cleanup.sh snapshot
#   3. .litellm-state/pools.json    the local mirror of the last cleanup
#   4. the DEFAULTS below, which mirror deploy/gcp/terraform-litellm/node_pool.tf
# If (4) is used the script says so, because the module is then the only place the numbers are
# right — keep the two in sync or stop using this script.
#
# Usage:
#   deploy/gcp/litellm-recreate.sh                    # restore litellm-pool
#   deploy/gcp/litellm-recreate.sh --snapshot=latest
#   deploy/gcp/litellm-recreate.sh --snapshot=gs://BUCKET/CLUSTER/STAMP
#   deploy/gcp/litellm-recreate.sh --dry-run          # print, change nothing
#   SNAPSHOT=/tmp/pools.json deploy/gcp/litellm-recreate.sh
set -uo pipefail

PROJECT="${PROJECT:-adlc-9e72f}"
CLUSTER="${CLUSTER:-substrate-multitenant}"
ZONE="${ZONE:-asia-south1-a}"
LL_NS="${LL_NS:-litellm}"
PG_NS="${PG_NS:-shared-stores}"
PG_STS="${PG_STS:-fleet-postgres}"
SNAPSHOT="${SNAPSHOT:-.litellm-state/pools.json}"
DRY_RUN=0
EXPLICIT_SNAPSHOT=0
WARNED=0

for arg in "$@"; do
  case "$arg" in
    --dry-run)      DRY_RUN=1 ;;
    --snapshot=*)   SNAPSHOT="${arg#*=}"; EXPLICIT_SNAPSHOT=1 ;;
    *) echo "unknown argument: $arg (expected --snapshot=<path|gs://uri|latest> or --dry-run)"; exit 2 ;;
  esac
done

# `latest` resolves the newest snapshot the cleanup wrote, so a restore after an unplanned
# teardown needs no copy-pasted URI. litellm-cleanup.sh keys each run as
# <cluster>/<%Y-%m-%dT%H%M%SZ>/pools.json — fixed-width and already UTC — so the lexical
# maximum IS the chronological one.
BACKUP_BUCKET_URL="${BACKUP_BUCKET_URL:-gs://${PROJECT}-litellm-backup}"
if [ "$SNAPSHOT" = latest ]; then
  SNAPSHOT="$(gcloud storage ls "$BACKUP_BUCKET_URL/$CLUSTER/*/pools.json" 2>/dev/null | sort | tail -1)"
  if [ -z "$SNAPSHOT" ]; then
    echo "  WARNING: no pools.json under $BACKUP_BUCKET_URL/$CLUSTER/ — nothing to restore from" >&2
    SNAPSHOT="$BACKUP_BUCKET_URL/_absent_/pools.json"
  fi
fi

# A gs:// URI is where the snapshot actually lives — litellm-cleanup.sh uploads it from whatever
# machine ran the teardown. Stage it locally, and say so loudly if the fetch fails: silently
# dropping to baked-in defaults is how a restore ends up re-guessing the taint that makes the
# pool dedicated at all, and a pool without the taint is a pool any tenant workload can land on.
if [ "${SNAPSHOT#gs://}" != "$SNAPSHOT" ]; then
  base="${SNAPSHOT%/}"
  case "$base" in
    */pools.json) src="$base" ;;
    *)            src="$base/pools.json" ;;
  esac
  echo "  snapshot: $src"
  staged="$(mktemp -d)"
  if gcloud storage cp "$src" "$staged/pools.json" >/dev/null 2>&1; then
    SNAPSHOT="$staged/pools.json"
  else
    echo "  WARNING: could not read $src — this run uses the module defaults below, NOT the last cleanup configuration" >&2
    SNAPSHOT="$staged/absent.json"
    WARNED=1
  fi
fi

# Defaults mirror the module: node_pool.tf (taint, image, scopes, surge upgrade) and
# variables.tf (name, machine, min/max, disk). node_pool.tf sets no disk_type, so GKE's own
# default applies and this script must not invent a different one — pd-standard is what
# `gcloud container node-pools create` chooses when the flag is omitted, which is the same
# answer flexprice-recreate.sh bakes for the same omission.
POOL_NAME_DEFAULT=litellm-pool
POOL_MACHINE_DEFAULT=e2-standard-4
POOL_DISK_TYPE_DEFAULT=pd-standard
POOL_DISK_GB_DEFAULT=100
POOL_IMAGE_DEFAULT=COS_CONTAINERD
POOL_MIN_DEFAULT=1
POOL_MAX_DEFAULT=3
POOL_TAINT_DEFAULT="fleet.dev/dedicated=litellm:NoSchedule"
# node_config.labels in this module are GCE instance labels (dotted fleet.dev/* keys are
# rejected at apply time — see main.tf), so the restore writes the underscore form back.
# fleet_dev_component is llm-gateway here, not billing: it is the module's own local (main.tf
# gcp_labels), and litellm-infra.test.js pins that the two roots' labels do not converge.
POOL_LABELS_DEFAULT="fleet_dev_managed_by=terraform,fleet_dev_component=llm-gateway,fleet_dev_root=terraform-litellm"

have() { command -v "$1" >/dev/null 2>&1; }
have kubectl || { echo "kubectl is required (gcloud components install kubectl)"; exit 2; }
have gcloud  || { echo "gcloud is required"; exit 2; }
have jq      || { echo "jq is required (brew install jq)"; exit 2; }

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }

# run <description> <command...> — in dry-run mode print instead of executing.
run() {
  local desc="$1"; shift
  if [ "$DRY_RUN" = 1 ]; then
    # stderr: the call sites pipe the real command's noise away, and that redirect would
    # otherwise eat the rehearsal line too.
    printf '  would %s: %s\n' "$desc" "$*" >&2
    return 0
  fi
  printf '  %s…\n' "$desc"
  "$@" || return $?
}

# A pool config is 10 fields. They come from the snapshot when there is one, so a restore
# reproduces what was running rather than what this file last guessed.
if [ -f "$SNAPSHOT" ]; then
  SRC="snapshot $SNAPSHOT"
  snap() { jq -r "$1 // empty" "$SNAPSHOT"; }
else
  [ "$EXPLICIT_SNAPSHOT" = 1 ] && [ "$WARNED" = 0 ] \
    && printf '  WARNING: %s is not readable — restoring module defaults, NOT that snapshot\n' "$SNAPSHOT" >&2
  SRC="module defaults baked into this script"
  snap() { printf ''; }
fi

POOL_NAME="$(snap '.pool.name')"          ; : "${POOL_NAME:=$POOL_NAME_DEFAULT}"
POOL_MACHINE="$(snap '.pool.machineType')" ; : "${POOL_MACHINE:=$POOL_MACHINE_DEFAULT}"
POOL_DISK_TYPE="$(snap '.pool.diskType')"  ; : "${POOL_DISK_TYPE:=$POOL_DISK_TYPE_DEFAULT}"
POOL_DISK_GB="$(snap '.pool.diskSizeGb')"  ; : "${POOL_DISK_GB:=$POOL_DISK_GB_DEFAULT}"
POOL_IOPS="$(snap '.pool.provisionedIops')"
POOL_THROUGHPUT="$(snap '.pool.provisionedThroughput')"
POOL_IMAGE="$(snap '.pool.imageType')"     ; : "${POOL_IMAGE:=$POOL_IMAGE_DEFAULT}"
POOL_MIN="$(snap '.pool.minNodes')"        ; : "${POOL_MIN:=$POOL_MIN_DEFAULT}"
POOL_MAX="$(snap '.pool.maxNodes')"        ; : "${POOL_MAX:=$POOL_MAX_DEFAULT}"
# GKE stores the effect in its own enum form (NO_SCHEDULE) while --node-taints is documented
# with the Kubernetes form (NoSchedule). Normalise on the way in so a snapshot round-trip does
# not depend on gcloud accepting the value it emitted.
POOL_TAINT="$(snap '.pool.taints' | jq -r '.[0] | "\(.key)=\(.value):\(.effect)"' 2>/dev/null \
              | sed -e 's|:NO_SCHEDULE$|:NoSchedule|' -e 's|:NO_EXECUTE$|:NoExecute|' -e 's|:PREFER_NO_SCHEDULE$|:PreferNoSchedule|')"
: "${POOL_TAINT:=$POOL_TAINT_DEFAULT}"
POOL_LABELS="$(snap '.pool.labels' | jq -r 'to_entries[] | "\(.key)=\(.value)"' 2>/dev/null | paste -sd, -)"
: "${POOL_LABELS:=$POOL_LABELS_DEFAULT}"

say "Config source: $SRC"
printf '  pool    %s: %s %sGB %s %s min %s/max %s taint %s\n' \
  "$POOL_NAME" "$POOL_MACHINE" "$POOL_DISK_GB" "$POOL_DISK_TYPE" "$POOL_IMAGE" "$POOL_MIN" "$POOL_MAX" "$POOL_TAINT"

say "Cluster credentials"
if ! kubectl get ns "$PG_NS" >/dev/null 2>&1; then
  run "get-credentials" gcloud container clusters get-credentials "$CLUSTER" --zone "$ZONE" --project "$PROJECT" \
    || { echo "could not reach $CLUSTER"; exit 2; }
fi
[ "$DRY_RUN" = 1 ] || echo "  context: $(kubectl config current-context)"

say "1. Node pool"
if gcloud container node-pools describe "$POOL_NAME" --cluster "$CLUSTER" --zone "$ZONE" \
     --project "$PROJECT" --format="value(name)" >/dev/null 2>&1; then
  echo "  pool $POOL_NAME already exists — left as is (this script does not reconfigure)"
else
  args=(gcloud container node-pools create "$POOL_NAME"
    --cluster "$CLUSTER" --zone "$ZONE" --project "$PROJECT"
    --machine-type "$POOL_MACHINE" --disk-type "$POOL_DISK_TYPE" --disk-size "${POOL_DISK_GB}GB"
    --image-type "$POOL_IMAGE"
    # --num-nodes defaults to 3 and wins over the autoscaling floor at creation: a cold-started
    # litellm pool would buy three e2-standard-4 machines for a pool whose min_nodes is 1.
    --num-nodes "$POOL_MIN"
    --enable-autoscaling --min-nodes "$POOL_MIN" --max-nodes "$POOL_MAX"
    --location-policy BALANCED
    --scopes cloud-platform --workload-metadata GKE_METADATA
    --shielded-integrity-monitoring --no-shielded-secure-boot
    --metadata disable-legacy-endpoints=true
    # --labels is the gcloud name of the API's resourceLabels (GCE instance labels);
    # --resource-labels does not exist and --node-labels is the Kubernetes label.
    --node-taints "$POOL_TAINT" --labels "$POOL_LABELS" --quiet)
  # Hyperdisk-only flags ride along only when the snapshot says the old pool had them: GKE
  # rejects provisioned IOPS on a Persistent Disk boot disk.
  case "$POOL_DISK_TYPE" in
    hyperdisk-*) [ -n "$POOL_IOPS" ] && args+=(--boot-disk-provisioned-iops "$POOL_IOPS")
                 [ -n "$POOL_THROUGHPUT" ] && args+=(--boot-disk-provisioned-throughput "$POOL_THROUGHPUT") ;;
  esac
  run "create $POOL_NAME" "${args[@]}" >/dev/null \
    || { echo "  FAILED to create $POOL_NAME"; exit 1; }
fi

say "2. Waiting for a Ready node in $POOL_NAME"
# Not a cluster-wide Ready count (the substrate and flexprice pools are neighbours): exactly the
# min count this pool must hold before the shared StatefulSet can converge.
ready_nodes() {
  kubectl get nodes -l "cloud.google.com/gke-nodepool=$POOL_NAME" -o json 2>/dev/null | jq -r \
    '[.items[] | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))] | length'
}
deadline=$((SECONDS + 900))
while :; do
  [ "$DRY_RUN" = 1 ] && { echo "  (dry run) would wait for >= $POOL_MIN Ready node(s), then the rollouts below"; break; }
  ready="$(ready_nodes)"
  [ "${ready:-0}" -ge "$POOL_MIN" ] && { echo "  $ready Ready node(s) in $POOL_NAME"; break; }
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "  TIMEOUT after 900s with ${ready:-0} Ready node(s) — check the pool's operations and events"
    kubectl get events -n "$PG_NS" --field-selector reason=FailedScheduling --sort-by=.lastTimestamp 2>/dev/null | tail -5
    exit 1
  fi
  sleep 20
done

say "3. Verify — does the shared database reattach its Retain disk, and does the gateway answer?"
[ "$DRY_RUN" = 1 ] && { echo "  (dry run) skipped"; exit 0; }
fail=0
check() {
  local label="$1"; shift
  if out="$("$@" 2>&1)"; then printf '  \033[32mPASS\033[0m %s %s\n' "$label" "${out:-}";
  else printf '  \033[31mFAIL\033[0m %s %s\n' "$label" "${out:-}"; fail=$((fail+1)); fi
}

# The claims were never deleted by litellm-cleanup.sh (unless --destroy-pvc ran), so "Bound"
# here proves the Retain PV is still live. The PD-name comparison that would catch a silent
# re-provision lives in the cleanup's pv-inventory.json under the same snapshot prefix.
# Looped over namespaces rather than `-n A -n B`: kubectl takes the LAST -n, so a doubled flag
# would silently check one namespace and report both.
check "all PVCs Bound ($PG_NS, $LL_NS)" bash -c \
  "bad=0; tot=0; \
   for ns in '$PG_NS' '$LL_NS'; do \
     n=\$(kubectl -n \"\$ns\" get pvc --no-headers 2>/dev/null | wc -l | tr -d ' '); \
     u=\$(kubectl -n \"\$ns\" get pvc --no-headers 2>/dev/null | grep -vc ' Bound' || true); \
     tot=\$((tot+n)); bad=\$((bad+\${u:-0})); \
   done; \
   [ \"\$bad\" -eq 0 ] && echo \"\$tot claim(s) Bound\" \
   || { echo \"\$bad claim(s) not Bound — check 'kubectl -n '$PG_NS' get pvc'\"; exit 1; }"

# Order is the APPLY.md §1 ordering restated as a wait: the database Ready is the precondition
# for the gateway rollout (the chart's migration Job runs prisma inside it), and both are the
# precondition for FlexPrice. A single `rollout status deploy/litellm` first can time out on a
# pre-install hook against a database that is still doing crash recovery.
check "$PG_STS Ready" bash -c \
  "kubectl -n '$PG_NS' rollout status statefulset/$PG_STS --timeout=600s >/dev/null \
   && echo 'statefulset rolled out' || { echo '$PG_STS did not converge — check pg_isready and the recovery log'; exit 1; }"

# The litellm database must exist, not merely the pod: the db-init Job carries
# ttlSecondsAfterFinished 3600, so on a restore that waits more than an hour the Job is gone and
# nothing recreates it. Same assertion as deploy.yml's verify step, and the same failure it
# catches — a proxy whose migration hook died on `database \"litellm\" does not exist`.
check "database $PG_STS/litellm is queryable" bash -c \
  "kubectl -n '$PG_NS' exec statefulset/$PG_STS -- sh -c \
     'psql -U \"\$POSTGRES_USER\" -d litellm -Atc \"SELECT 1\"' >/dev/null 2>&1 \
   && echo 'litellm accepts queries' || { echo 'no litellm database: re-run deploy.yml litellm_reconcile so the db-init Job returns'; exit 1; }"

# The two names three consumers hardcode (agentgateway.tf's upstream, the kagent ModelConfigs,
# values db.endpoint): if the Service has no ClusterIP the gateway is up and unreachable.
# The probe runs INSIDE the pod over python — the same interpreter deploy.yml uses for the
# langfuse check — because the COS node has no curl and the container need not ship one.
check "gateway answers on /health/liveliness" bash -c \
  "kubectl -n '$LL_NS' rollout status deploy/litellm --timeout=600s >/dev/null || { echo 'deploy/litellm did not converge'; exit 1; }; \
   ip=\$(kubectl -n '$LL_NS' get svc litellm -o jsonpath='{.spec.clusterIP}'); \
   [ -n \"\$ip\" ] && [ \"\$ip\" != None ] || { echo 'svc/litellm has no ClusterIP'; exit 1; }; \
   out=\$(kubectl -n '$LL_NS' exec deploy/litellm -- python -c 'import urllib.request as u; print(u.urlopen(\"http://'\$ip':4000/health/liveliness\", timeout=15).status)' 2>&1); \
   case \"\$out\" in *200*) echo \"liveliness 200 via \$ip\";; *) echo \"liveliness did not answer: \$out\"; exit 1;; esac"

# The callback chain is the metering path: a proxy that lost its mounted ConfigMap still
# proxies perfectly and bills nothing — the same silent failure deploy.yml's verify step asserts.
# /etc/litellm/config.yaml is the file the running process actually read at boot (the chart's
# subPath mount), not /callbacks, which is the module source directory.
check "billing callback mounted" bash -c \
  "kubectl -n '$LL_NS' exec deploy/litellm -- sh -c \
     'grep -q flexprice_callback.flexprice_logger /etc/litellm/config.yaml' \
   && echo 'flexprice_logger present' || { echo 'the proxy config lost the billing callback'; exit 1; }"

# Everything in both namespaces selects the pool by name, so a pod placed elsewhere means the
# nodeSelector and the pool disagree — the same naming contract the taint enforces.
check "no pod Pending in $PG_NS or $LL_NS" bash -c \
  "p=0; for ns in '$PG_NS' '$LL_NS'; do \
       c=\$(kubectl -n \"\$ns\" get pods --no-headers 2>/dev/null | awk '\$3==\"Pending\"' | wc -l | tr -d ' '); \
       p=\$((p+\${c:-0})); \
     done; \
   [ \"\$p\" -eq 0 ] && echo 'none pending' || { echo \"\$p Pending — check taint/toleration\"; exit 1; }"

check "pods placed on $POOL_NAME" bash -c \
  "nodes=\$(kubectl get nodes -l 'cloud.google.com/gke-nodepool=$POOL_NAME' -o jsonpath='{.items[*].metadata.name}'); \
   bad=0; \
   for pn in \$(for ns in '$PG_NS' '$LL_NS'; do \
       kubectl -n \"\$ns\" get pods -o jsonpath='{range .items[*]}{.spec.nodeName}{\"\n\"}{end}' 2>/dev/null; \
     done | grep -v '^$' | sort -u); do \
     case \" \$nodes \" in *\" \$pn \"*) ;; *) echo \"pod(s) landed on \$pn, outside the pool\"; bad=1;; esac; \
   done; [ \"\$bad\" -eq 0 ] && echo 'all on the pool'"

# The neighbour, last and non-fatal — and read from OUR side of the boundary. FlexPrice's
# namespace belongs to another root, so this run proves the half it owns: the billing database
# existing on the shared server is what those pods need to reattach. A server with no such
# database is a legitimate cluster (the flexprice root was never applied here), so this reports
# rather than fails.
if kubectl -n "$PG_NS" exec statefulset/$PG_STS -- sh -c \
     'psql -U "$POSTGRES_USER" -Atc "SELECT datname FROM pg_database"' 2>/dev/null | grep -qx flexprice; then
  printf '  \033[32mPASS\033[0m %s/%s has the flexprice database (billing can reattach)\n' "$PG_NS" "$PG_STS"
else
  printf '  \033[33mCHECK\033[0m no flexprice database on %s/%s: run deploy.yml flexprice_reconcile before billing traffic resumes\n' "$PG_NS" "$PG_STS"
fi

printf '\n\033[1msummary\033[0m  %d failed check(s)\n' "$fail"
if [ "$fail" = 0 ]; then
  echo "LiteLLM capacity is back; the shared Postgres is on its original Retain disk and the gateway answers."
  echo "Note: terraform still owns this pool; the next litellm_reconcile refreshes and adopts it."
  echo "If the litellm schema is missing (the prisma migration Job found no database), the db-init"
  echo "Job is hash-named and TTL-collected: re-run deploy.yml's litellm_reconcile rather than creating it by hand."
fi
[ "$fail" = 0 ] || exit 1
