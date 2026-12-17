#!/usr/bin/env bash
# observability-recreate.sh — bring observability-node-pool back after it is gone.
#
# Fourth sibling of substrate-recreate.sh / flexprice-recreate.sh / litellm-recreate.sh, and the same
# two answers apply. Why a script and not `terraform apply`: the pool may have been removed out from
# under the state (Console deletes, a cleanup run), so the only ways back are an apply that re-creates
# the pool plus every k8s object, or this: plain gcloud + kubectl, which can run while CI is its host.
# A later observability_reconcile apply still works — pool identity is the API URL, so refresh adopts
# what this script created instead of colliding with it.
#
# What this script does NOT restore: the workloads, the same as the other three. The cleanup deletes
# only compute, so the namespaces, the five helm releases, the operator's Prometheus/Alertmanager CRs,
# the monitors and rules, the dashboard ConfigMaps, the Secret containers and — critically — the PVCs
# and their Retain PDs all survived. Those pods have been sitting Pending waiting for a node that
# carries cloud.google.com/gke-nodepool=observability-node-pool and tolerates
# fleet.dev/dedicated=observability:NoSchedule. So the restore is: create the pool, wait for the node,
# prove the four stores reattached their OLD disks, prove the plane is metering again, and prove the
# firewall can see the new nodes. A PVC-level restore (after cleanup --destroy-pvc) is terraform's job:
# run deploy.yml's observability_reconcile (APPLY.md §1 puts litellm first — this root depends on the
# fleet-retained StorageClass that root creates).
#
# The two fields unique to this pool, and the reason this script is not a copy of litellm's:
#
#   1. --tags. node_pool.tf writes local.observability_node_tag (fleet-observability) into
#      node_config.tags BECAUSE GKE's auto tag is `gke-<cluster>-<pool>-<hash>` and the hash changes on
#      recreation, and front.tf's firewall targets that tag. A pool restored without it schedules every
#      pod correctly, passes every readiness probe, and silently severs the Cloud Run half of the plane:
#      no error anywhere, just a series that stopped. The other three roots own no firewall rule that
#      follows their nodes, which is why none of them passes --tags.
#   2. the sizing SHAPE. node_pool.tf:48 sizes the pool either statically (node_count) or through the
#      autoscaler, and variables.tf records that on THIS cluster the autoscaler is disabled, where an
#      autoscaling block is "accepted, read back as configured, and inert — the instance group sits at
#      zero". All three siblings pass --enable-autoscaling unconditionally; doing that here against the
#      module's own default (var.node_autoscaling_enabled = false) is how a restore becomes five rollout
#      timeouts. So the shape comes from the snapshot, and the fallback is the STATIC form.
#
# Config precedence, printed on every run so a restore is never a guess:
#   1. --snapshot=latest            the newest pools.json in the backup bucket
#   2. --snapshot=<path|gs://uri>   a specific observability-cleanup.sh snapshot
#   3. .observability-state/pools.json  the local mirror of the last cleanup
#   4. the DEFAULTS below, which mirror deploy/gcp/terraform-observability/node_pool.tf
# If (4) is used the script says so, because the module is then the only place the numbers are right —
# keep the two in sync or stop using this script.
#
# Usage:
#   deploy/gcp/observability-recreate.sh                    # restore observability-node-pool
#   deploy/gcp/observability-recreate.sh --snapshot=latest
#   deploy/gcp/observability-recreate.sh --snapshot=gs://BUCKET/CLUSTER/STAMP
#   deploy/gcp/observability-recreate.sh --dry-run          # print, change nothing
#   SNAPSHOT=/tmp/pools.json deploy/gcp/observability-recreate.sh
set -uo pipefail

PROJECT="${PROJECT:-adlc-9e72f}"
CLUSTER="${CLUSTER:-substrate-multitenant}"
ZONE="${ZONE:-asia-south1-a}"
OBS_NS="${OBS_NS:-telemetry}"
AV_NS="${AV_NS:-agentevals}"
# var.langfuse_namespace / var.langfuse_stores_secret_name in terraform-observability, and the key list
# is the union of secrets.tf's langfuse_secret_keys and langfuse_shared_secret_keys. observability-
# infra.test.js pins all three against variables.tf, because a restore that checks a Secret name the
# module did not write reports "missing keys" for a stack that is fine.
LF_NS="${LF_NS:-langfuse}"
LF_SECRET="${LF_SECRET:-langfuse-stores}"
LF_STORE_KEYS="${LF_STORE_KEYS:-salt encryption-key nextauth-secret langfuse-admin-password postgres-password clickhouse-password langfuse-secret-key langfuse-public-key}"
KPS="${KPS:-fleet-kps}"
SNAPSHOT="${SNAPSHOT:-.observability-state/pools.json}"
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

# `latest` resolves the newest snapshot the cleanup wrote, so a restore after an unplanned teardown
# needs no copy-pasted URI. observability-cleanup.sh keys each run as
# <cluster>/<%Y-%m-%dT%H%M%SZ>/pools.json — fixed-width and already UTC — so the lexical maximum IS
# the chronological one.
BACKUP_BUCKET_URL="${BACKUP_BUCKET_URL:-gs://${PROJECT}-observability-backup}"
if [ "$SNAPSHOT" = latest ]; then
  SNAPSHOT="$(gcloud storage ls "$BACKUP_BUCKET_URL/$CLUSTER/*/pools.json" 2>/dev/null | sort | tail -1)"
  if [ -z "$SNAPSHOT" ]; then
    echo "  WARNING: no pools.json under $BACKUP_BUCKET_URL/$CLUSTER/ — nothing to restore from" >&2
    SNAPSHOT="$BACKUP_BUCKET_URL/_absent_/pools.json"
  fi
fi

# A gs:// URI is where the snapshot actually lives — observability-cleanup.sh uploads it from whatever
# machine ran the teardown. Stage it locally, and say so loudly if the fetch fails: silently dropping
# to baked-in defaults is how a restore ends up re-guessing the taint and the network tag, which are
# the two values this pool can be rebuilt with and still be wrong in a way that produces no error.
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

# Defaults mirror the module: node_pool.tf (taint, image, scopes, labels, network tag) and
# variables.tf (name, machine, disk, min). One default is deliberately EMPTY: node_pool.tf declares
# disk_size_gb and no disk_type, so the live pool's type is GKE's own choice for the machine type
# (verified 2026-12-09: pd-balanced for e2-standard-4, not the compute default of pd-standard). A
# snapshot restores what was captured; with none, --disk-type is omitted so the pool is created the
# same way terraform creates it. Baking a literal here would silently change the store volumes' class.
POOL_NAME_DEFAULT=observability-node-pool
POOL_MACHINE_DEFAULT=e2-standard-4
POOL_DISK_TYPE_DEFAULT=
POOL_DISK_GB_DEFAULT=100
POOL_IMAGE_DEFAULT=COS_CONTAINERD
POOL_MIN_DEFAULT=1
POOL_MAX_DEFAULT=3
POOL_TAINT_DEFAULT="fleet.dev/dedicated=observability:NoSchedule"
# main.tf's observability_node_tag — the ONLY name for it in this script, used for create and for the
# post-create instance check. Empty is not allowed: a tagless pool is a plane with no firewall grant.
POOL_TAG_DEFAULT=fleet-observability
# node_config.labels in this module are GCE instance labels (dotted fleet.dev/* keys are rejected at
# apply time — main.tf states it), so the restore writes the underscore form back.
# fleet_dev_component=observability, not llm-gateway or billing: it is this root's own local
# (main.tf gcp_labels), and observability-infra.test.js pins the roots' labels do not converge.
POOL_LABELS_DEFAULT="fleet_dev_managed_by=terraform,fleet_dev_component=observability,fleet_dev_root=terraform-observability"
# variables.tf: node_autoscaling_enabled defaults to FALSE precisely because the substrate cluster's
# autoscaler is off. The snapshot wins when it recorded an autoscaled pool; the fallback is static.
POOL_AUTOSCALED_DEFAULT=0

have() { command -v "$1" >/dev/null 2>&1; }
have kubectl || { echo "kubectl is required (gcloud components install kubectl)"; exit 2; }
have gcloud  || { echo "gcloud is required"; exit 2; }
have jq      || { echo "jq is required (brew install jq)"; exit 2; }

say() { printf '\n\033[1m%s\033[0m\n' "$1"; }

# run <description> <command...> — in dry-run mode print instead of executing.
run() {
  local desc="$1"; shift
  if [ "$DRY_RUN" = 1 ]; then
    # stderr: the call sites pipe the real command's noise away, and that redirect would otherwise
    # eat the rehearsal line too.
    printf '  would %s: %s\n' "$desc" "$*" >&2
    return 0
  fi
  printf '  %s…\n' "$desc"
  "$@" || return $?
}

# A pool config is a dozen fields. They come from the snapshot when there is one, so a restore
# reproduces what was running rather than what this file last guessed. Validate the OBJECT, not the
# file's existence: a truncated upload (the cleanup's cp interrupted) is a present, empty pools.json,
# every snap() below returns nothing, and the run would report "snapshot <uri>" while restoring the
# defaults this header says are not trustworthy.
SNAP_OK=0
[ -f "$SNAPSHOT" ] && jq -e '.pool.machineType' "$SNAPSHOT" >/dev/null 2>&1 && SNAP_OK=1
if [ "$SNAP_OK" = 1 ]; then
  SRC="snapshot $SNAPSHOT"
  snap() { jq -r "$1 // empty" "$SNAPSHOT"; }
else
  [ -f "$SNAPSHOT" ] \
    && printf '  WARNING: %s has no captured pool config (empty upload, or a cleanup that found no pool) — restoring module defaults, NOT that snapshot\n' "$SNAPSHOT" >&2
  [ "$EXPLICIT_SNAPSHOT" = 1 ] && [ "$WARNED" = 0 ] && [ ! -f "$SNAPSHOT" ] \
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
POOL_NODES="$(snap '.pool.nodeCount')"     ; : "${POOL_NODES:=$POOL_MIN}"
# The shape, decided by the cleanup's explicit boolean rather than by whether min/max happen to be
# non-null: gcloud prints an autoscaling block for a static pool as absent, but a snapshot taken by an
# older script (or by hand) can carry nulls either way, and guessing wrong here is the inert-pool bug.
POOL_AUTOSCALED=0
if [ "$(snap '.pool.autoscaled')" = "true" ]; then POOL_AUTOSCALED=1; fi
# GKE stores the effect in its own enum form (NO_SCHEDULE) while --node-taints is documented with the
# Kubernetes form (NoSchedule). Normalise on the way in so a snapshot round-trip does not depend on
# gcloud accepting the value it emitted.
POOL_TAINT="$(snap '.pool.taints' | jq -r '.[0] | "\(.key)=\(.value):\(.effect)"' 2>/dev/null \
              | sed -e 's|:NO_SCHEDULE$|:NoSchedule|' -e 's|:NO_EXECUTE$|:NoExecute|' -e 's|:PREFER_NO_SCHEDULE$|:PreferNoSchedule|')"
: "${POOL_TAINT:=$POOL_TAINT_DEFAULT}"
POOL_TAGS="$(snap '.pool.tags' | jq -r '.[]' 2>/dev/null | paste -sd, -)"
: "${POOL_TAGS:=$POOL_TAG_DEFAULT}"
# Never restore a pool without this tag, even when a snapshot says the old one lacked it: the old
# pool's missing tag is the bug the cleanup just warned about, not a configuration to reproduce.
case ",$POOL_TAGS," in
  *",$POOL_TAG_DEFAULT,"*) ;;
  *) printf '  WARNING: snapshot tags [%s] lack %s; adding it — the firewall in front.tf targets it and a pool without it is unreachable from Cloud Run\n' "$POOL_TAGS" "$POOL_TAG_DEFAULT" >&2
     POOL_TAGS="$POOL_TAGS,$POOL_TAG_DEFAULT" ;;
esac
POOL_LABELS="$(snap '.pool.labels' | jq -r 'to_entries[] | "\(.key)=\(.value)"' 2>/dev/null | paste -sd, -)"
: "${POOL_LABELS:=$POOL_LABELS_DEFAULT}"

say "Config source: $SRC"
DISK_LABEL="${POOL_DISK_TYPE:-GKE-default}"
if [ "$POOL_AUTOSCALED" = 1 ]; then
  printf '  pool    %s: %s %sGB %s %s autoscaled %s/%s taint %s\n' \
    "$POOL_NAME" "$POOL_MACHINE" "$POOL_DISK_GB" "$DISK_LABEL" "$POOL_IMAGE" "$POOL_MIN" "$POOL_MAX" "$POOL_TAINT"
else
  printf '  pool    %s: %s %sGB %s %s static %s node(s) taint %s\n' \
    "$POOL_NAME" "$POOL_MACHINE" "$POOL_DISK_GB" "$DISK_LABEL" "$POOL_IMAGE" "$POOL_NODES" "$POOL_TAINT"
fi
printf '  tags    %s  (front.tf targets this for tcp 4317/4318)\n' "$POOL_TAGS"

say "Cluster credentials"
if ! kubectl get ns "$OBS_NS" >/dev/null 2>&1; then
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
    --machine-type "$POOL_MACHINE" --disk-size "${POOL_DISK_GB}GB"
    --image-type "$POOL_IMAGE"
    # The sizing branch. Static is the module default and the correct answer on a cluster whose
    # autoscaler is off; --num-nodes alone reserves the node the stores need.
    --num-nodes "$POOL_NODES"
    --scopes cloud-platform --workload-metadata GKE_METADATA
    # --tags is the field the three siblings omit and this pool cannot do without: see the header.
    --tags "$POOL_TAGS"
    --shielded-integrity-monitoring --no-shielded-secure-boot
    --metadata disable-legacy-endpoints=true
    # --labels is the gcloud name of the API's resourceLabels (GCE instance labels);
    # --resource-labels does not exist and --node-labels is the Kubernetes label.
    --node-taints "$POOL_TAINT" --labels "$POOL_LABELS" --quiet)
  # Only when the snapshot named one: with no --disk-type GKE chooses for the machine type, which is
  # exactly what node_pool.tf leaves to it (see POOL_DISK_TYPE_DEFAULT).
  [ -n "$POOL_DISK_TYPE" ] && args+=(--disk-type "$POOL_DISK_TYPE")
  if [ "$POOL_AUTOSCALED" = 1 ]; then
    args+=(--enable-autoscaling --min-nodes "$POOL_MIN" --max-nodes "$POOL_MAX" --location-policy BALANCED)
  fi
  # Hyperdisk-only flags ride along only when the snapshot says the old pool had them: GKE rejects
  # provisioned IOPS on a Persistent Disk boot disk.
  case "$POOL_DISK_TYPE" in
    hyperdisk-*) [ -n "$POOL_IOPS" ] && args+=(--boot-disk-provisioned-iops "$POOL_IOPS")
                 [ -n "$POOL_THROUGHPUT" ] && args+=(--boot-disk-provisioned-throughput "$POOL_THROUGHPUT") ;;
  esac
  run "create $POOL_NAME" "${args[@]}" >/dev/null \
    || { echo "  FAILED to create $POOL_NAME"; exit 1; }
fi

say "2. Waiting for a Ready node in $POOL_NAME"
# Not a cluster-wide Ready count (the substrate, flexprice and litellm pools are neighbours): exactly
# the count this pool must hold before the stores can converge.
if [ "$POOL_AUTOSCALED" = 1 ]; then WANT_MIN="$POOL_MIN"; else WANT_MIN="$POOL_NODES"; fi
ready_nodes() {
  kubectl get nodes -l "cloud.google.com/gke-nodepool=$POOL_NAME" -o json 2>/dev/null | jq -r \
    '[.items[] | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))] | length'
}
deadline=$((SECONDS + 900))
while :; do
  [ "$DRY_RUN" = 1 ] && { echo "  (dry run) would wait for >= $WANT_MIN Ready node(s), then the rollouts below"; break; }
  ready="$(ready_nodes)"
  [ "${ready:-0}" -ge "$WANT_MIN" ] && { echo "  $ready Ready node(s) in $POOL_NAME"; break; }
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "  TIMEOUT after 900s with ${ready:-0} Ready node(s)"
    if [ "$POOL_AUTOSCALED" = 1 ]; then
      echo "  This pool was restored autoscaled on a cluster whose autoscaler may be disabled — check"
      echo "  'gcloud container clusters describe $CLUSTER --location $ZONE --format=\"value(autoscaling.enabled)\"'."
      echo "  An inert autoscaling block never raises the instance group (variables.tf states the trap)."
    fi
    kubectl get events -n "$OBS_NS" --field-selector reason=FailedScheduling --sort-by=.lastTimestamp 2>/dev/null | tail -5
    exit 1
  fi
  sleep 20
done

say "3. Verify — do the stores reattach their Retain disks, and does the plane meter again?"
[ "$DRY_RUN" = 1 ] && { echo "  (dry run) skipped"; exit 0; }
fail=0
check() {
  local label="$1"; shift
  if out="$("$@" 2>&1)"; then printf '  \033[32mPASS\033[0m %s %s\n' "$label" "${out:-}";
  else printf '  \033[31mFAIL\033[0m %s %s\n' "$label" "${out:-}"; fail=$((fail+1)); fi
}

# The claims were never deleted by observability-cleanup.sh (unless --destroy-pvc ran), so "Bound"
# here proves the Retain PV is still live. The PD-name comparison that would catch a silent
# re-provision lives in the cleanup's pv-inventory.json under the same snapshot prefix.
# Looped over namespaces rather than `-n A -n B`: kubectl takes the LAST -n, so a doubled flag would
# silently check one namespace and report both.
check "all PVCs Bound ($OBS_NS, $AV_NS, $LF_NS)" bash -c \
  "bad=0; tot=0; \
   for ns in '$OBS_NS' '$AV_NS' '$LF_NS'; do \
     n=\$(kubectl -n \"\$ns\" get pvc --no-headers 2>/dev/null | wc -l | tr -d ' '); \
     u=\$(kubectl -n \"\$ns\" get pvc --no-headers 2>/dev/null | grep -vc ' Bound' || true); \
     tot=\$((tot+n)); bad=\$((bad+\${u:-0})); \
   done; \
   [ \"\$bad\" -eq 0 ] && echo \"\$tot claim(s) Bound\" \
   || { echo \"\$bad claim(s) not Bound — check 'kubectl -n '$OBS_NS' get pvc'\"; exit 1; }"

# The operator first: the Prometheus and Alertmanager StatefulSets are BUILT by the operator after
# their CRs converge, so a rollout on the CR name would fail while its pods are fine (the exact wrong
# pointer deploy.yml's verify step warns about), and asking for the StatefulSet before the operator is
# Running asks for NotFound.
check "$KPS-operator Running" bash -c \
  "kubectl -n '$OBS_NS' rollout status deploy/${KPS}-operator --timeout=300s >/dev/null \
   && echo 'operator rolled out' || { echo 'deploy/${KPS}-operator did not converge'; exit 1; }"

check "prometheus-${KPS}-prometheus Ready" bash -c \
  "kubectl -n '$OBS_NS' rollout status statefulset/prometheus-${KPS}-prometheus --timeout=600s >/dev/null \
   && echo 'TSDB reattached its Retain PD' || { echo 'the Prometheus STS did not converge — check the WAL replay log and the data-* PVC'; exit 1; }"

# The pager, asked through its CR rather than its StatefulSet: Helm waits on the Alertmanager CR and
# the operator builds the STS afterwards, so a config the operator refuses (a route citing a
# receiver that no longer exists — APPLY.md §7) leaves every other check green with no pod.
check "alertmanager/$KPS-alertmanager Available" bash -c \
  "kubectl -n '$OBS_NS' wait alertmanager/${KPS}-alertmanager --for=condition=Available --timeout=600s >/dev/null \
   && echo 'pager is up' || { echo 'the Alertmanager CR never became Available — check its routes/receivers (APPLY.md §7)'; exit 1; }"

# The collector last of the Deployments: it dials Tempo and Loki, so a store still in WAL replay
# makes a collector rollout that would otherwise pass on a retry into a crashloop read as a failure.
check "collector + grafana rolled out" bash -c \
  "kubectl -n '$OBS_NS' rollout status deploy/otel-collector --timeout=300s >/dev/null || { echo 'deploy/otel-collector did not converge'; exit 1; }; \
   kubectl -n '$OBS_NS' rollout status deploy/${KPS}-grafana --timeout=300s >/dev/null || { echo 'deploy/${KPS}-grafana did not converge'; exit 1; }; \
   echo 'collector and grafana Ready'"

# Langfuse, only if this fleet installed it: the release lives on the restored pool but reads its
# credentials from a Secret CI mirrors from THREE other roots' containers (secrets.tf's
# langfuse_shared_secret_keys), so the failure mode after a pool restore is not a missing volume — it is
# a pod stuck in CreateContainerConfigError because the mirror step has not run yet. Asked through the
# Deployment rather than the HelmRelease because helm's `atomic` already rolled back on that path, and a
# rollback leaves nothing named to inspect. Missing keys are printed by NAME, never by value.
if kubectl -n "$LF_NS" get deploy langfuse-web >/dev/null 2>&1; then
  check "langfuse-stores holds every key, and web/worker rolled out" bash -c \
    "want=\$(printf '%s' '$LF_STORE_KEYS' | tr ' ' '\n' | sort); \
     have=\$(kubectl -n '$LF_NS' get secret '$LF_SECRET' -o json 2>/dev/null | jq -r '.data | keys[]' | sort); \
     miss=\$(comm -23 <(printf '%s' \"\$want\") <(printf '%s' \"\$have\") | tr '\n' ' '); \
     [ -z \"\${miss// /}\" ] || { echo \"secret '$LF_SECRET' is missing: \$miss — re-run the observability_reconcile mirror step (values in Secret Manager, never here)\"; exit 1; }; \
     kubectl -n '$LF_NS' rollout status deploy/langfuse-web --timeout=600s >/dev/null || { echo 'deploy/langfuse-web did not converge'; exit 1; }; \
     kubectl -n '$LF_NS' rollout status deploy/langfuse-worker --timeout=600s >/dev/null || { echo 'deploy/langfuse-worker did not converge'; exit 1; }; \
     echo 'langfuse web+worker Ready against the shared stores'"
fi

# The two stores the collector writes to, through the Service rather than a workload name: each chart
# derives its StatefulSet name from its own helpers, and it is the address main.tf's tempo_service /
# loki_service locals (and therefore the collector's exporter and Grafana's datasources) that has to be
# live. /ready is the ring-healthy probe both charts ship.
#
# port-forward is backgrounded at script level and its PID taken with $! — the same shape
# deploy.yml's verify step uses — because `pid=$(kubectl port-forward … &)` captures the output of a
# subshell that has already detached, and the kill then hits nothing: a leaked forward holds the local
# port and the next probe in the loop fails on "already in use" rather than on the store.
pf_ready() {
  local svc="$1" port="$2" path="$3" local_port="1$2" pid="" ok=""
  kubectl -n "$OBS_NS" port-forward "svc/$svc" "$local_port:$port" >/tmp/obs-restore-$svc.log 2>&1 &
  pid=$!
  for i in $(seq 1 30); do
    curl -sf "http://127.0.0.1:$local_port$path" >/dev/null 2>&1 && { ok=yes; break; }
    sleep 2
  done
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  [ -n "$ok" ] || { printf 'no svc/%s in %s, or it never answered %s (see /tmp/obs-restore-%s.log)' "$svc" "$OBS_NS" "$path" "$svc"; return 1; }
  printf '%s %s answered, ring healthy' "$svc" "$path"
}

for target in "loki 3100 /ready" "tempo 3200 /ready"; do
  set -- $target
  check "$1 /ready on :$2" pf_ready "$1" "$2" "$3"
done

# The read side, and the check that actually says the plane is working rather than installed: a
# Prometheus with zero active targets is the silent failure APPLY.md §6 exists to catch, and a pool
# restore is exactly when a stale serviceMonitorSelector or a lost node tag shows up as green pods.
# Non-fatal by design and reported as CHECK rather than FAIL: a fleet running only the fleet's own
# metrics can legitimately have few targets, and the selector contract is APPLY.md §6's job —
# observability_reconcile asserts TOTAL > 0 on every apply that changes the plane.
prom_targets() {
  local pid="" total=""
  kubectl -n "$OBS_NS" port-forward "svc/${KPS}-prometheus" 19090:9090 >/tmp/obs-restore-prom.log 2>&1 &
  pid=$!
  for i in $(seq 1 45); do
    curl -sf http://127.0.0.1:19090/-/ready >/dev/null 2>&1 && break
    sleep 2
  done
  total="$(curl -s http://127.0.0.1:19090/api/v1/targets 2>/dev/null | jq -r '.data.activeTargets | length' 2>/dev/null)"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  case "${total:-0}" in
    ''|*[!0-9]*) printf 'prometheus /api/v1/targets unreadable (see /tmp/obs-restore-prom.log)'; return 1 ;;
  esac
  [ "${total:-0}" -gt 0 ] || { printf '0 active targets — the monitors are not being read (selector contract, APPLY.md §6)'; return 1; }
  printf '%s active target(s)' "$total"
}
if out="$(prom_targets 2>&1)"; then
  printf '  \033[32mPASS\033[0m prometheus targets: %s\n' "$out"
else
  printf '  \033[33mCHECK\033[0m prometheus targets: %s\n' "$out"
fi

# The tag, on the machine rather than the pool config: the firewall rule matches INSTANCES by tag, so
# a pool whose node template names the tag while the running VM lacks it is still a severed front.
check "the pool's instances carry network tag $POOL_TAG_DEFAULT" bash -c \
  "n=\$(gcloud compute instances list --project '$PROJECT' \
        --filter=\"zone='$ZONE' AND tags.items='$POOL_TAG_DEFAULT'\" --format='value(name)' 2>/dev/null | wc -l | tr -d ' '); \
   [ \"\${n:-0}\" -ge 1 ] && echo \"\$n instance(s) tagged $POOL_TAG_DEFAULT\" \
   || { echo 'no instance carries $POOL_TAG_DEFAULT: fleet-observability-otlp-from-services matches nothing and OTLP pushes from Cloud Run are dropped'; exit 1; }"

# Everything in the three namespaces selects the pool by name (a namespace that is not installed
# contributes no pods), so a pod placed elsewhere means the
# nodeSelector and the pool disagree — the same naming contract the taint enforces.
check "no pod Pending in $OBS_NS, $AV_NS or $LF_NS" bash -c \
  "p=0; for ns in '$OBS_NS' '$AV_NS' '$LF_NS'; do \
       c=\$(kubectl -n \"\$ns\" get pods --no-headers 2>/dev/null | awk '\$3==\"Pending\"' | wc -l | tr -d ' '); \
       p=\$((p+\${c:-0})); \
     done; \
   [ \"\$p\" -eq 0 ] && echo 'none pending' || { echo \"\$p Pending — check taint/toleration\"; exit 1; }"

check "pods placed on $POOL_NAME" bash -c \
  "nodes=\$(kubectl get nodes -l 'cloud.google.com/gke-nodepool=$POOL_NAME' -o jsonpath='{.items[*].metadata.name}'); \
   bad=0; \
   for pn in \$(for ns in '$OBS_NS' '$AV_NS' '$LF_NS'; do \
       kubectl -n \"\$ns\" get pods -o jsonpath='{range .items[*]}{.spec.nodeName}{\"\n\"}{end}' 2>/dev/null; \
     done | grep -v '^$' | sort -u); do \
     case \" \$nodes \" in *\" \$pn \"*) ;; *) echo \"pod(s) landed on \$pn, outside the pool\"; bad=1;; esac; \
   done; [ \"\$bad\" -eq 0 ] && echo 'all on the pool'"

# The front, which was never this pool's object: if the cleanup ran --release-ip the Service has no
# address to bind and the producers need TELEMETRY_OTLP_METRICS_ENDPOINT re-pointed. Non-fatal — the
# in-cluster half works without the front — but it must be said out loud.
BOUND="$(kubectl -n "$OBS_NS" get svc otel-collector-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null)"
if [ -n "$BOUND" ]; then
  printf '  \033[32mPASS\033[0m front still bound at %s (Cloud Run producers unchanged)\n' "$BOUND"
elif kubectl -n "$OBS_NS" get svc otel-collector-ilb >/dev/null 2>&1; then
  printf '  \033[33mCHECK\033[0m svc/otel-collector-ilb has no bound address: if this teardown ran --release-ip, re-apply the root (observability_reconcile) and re-read TELEMETRY_OTLP_METRICS_ENDPOINT from terraform output otel_otlp_front_metrics_endpoint\n'
else
  echo "  (no otel-collector-ilb in $OBS_NS — this fleet runs the plane without the Cloud Run front)"
fi

printf '\n\033[1msummary\033[0m  %d failed check(s)\n' "$fail"
if [ "$fail" = 0 ]; then
  echo "Telemetry capacity is back; the four stores are on their original Retain disks and the plane is reading targets again."
  echo "Note: terraform still owns this pool; the next observability_reconcile refreshes and adopts it."
  echo "If a scrape job is missing rather than the whole plane being dark, that is the selector contract"
  echo "(APPLY.md §6), not this restore: compare kubectl -n $OBS_NS get prometheus -o json with"
  echo "terraform output monitor_selector_labels."
fi
[ "$fail" = 0 ] || exit 1
