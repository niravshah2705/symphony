#!/usr/bin/env bash
# observability-cleanup.sh — prove the telemetry stores outlive the pool, then take its compute away.
#
# Fourth sibling of substrate-cleanup.sh (control plane), flexprice-cleanup.sh (billing stores) and
# litellm-cleanup.sh (gateway + shared database), for observability-node-pool. The order is inherited
# unchanged — nothing is destroyed before the recovery path is proven — and the proof is the same one
# (every bound PV is Retain). What differs is what counts as "the backup", and it differs in the
# direction that makes this teardown LESS forgiving, not more:
#
#   * There is no logical dump. Prometheus holds a TSDB, Tempo holds blocks, Loki holds chunks; none
#     of them has a pg_dumpall, and a `tar` of a live TSDB is not a restorable backup either. So the
#     Retain PD is the ONLY path back, which is why step 1's reclaim-policy gate is the whole safety
#     design here and why this script has NO --skip-backup flag: the siblings' optional dump is the
#     step you can skip, and skipping it was already the least of what they protect.
#   * The pool is the plane's only machine. ../terraform-substrate-gke ships
#     `network_policy_config { disabled = true }`, so on this pool the firewall in front.tf is the
#     real boundary and the NetworkPolicy is admitted-but-not-enforced. Nothing in another namespace
#     depends on this pool's data the way FlexPrice depends on shared-stores, so there is no
#     neighbour step — but every producer in the fleet is pointed at a collector that is about to stop
#     resolving, and the OTLP exporters drop rather than block. The run says so in step 5.
#   * This root owns a reserved address. `observability-otlp-ilb` (front.tf) is the private front the
#     Cloud Run services push through, and unlike substrate-ip it is INTERNAL: a parked internal
#     address is not billed the way an external one is, so releasing it buys nothing on a cost
#     teardown. --release-ip exists for a full plane removal, and it is the more dangerous flag here
#     than it is there, because the address VALUE is copied into a repository variable
#     (TELEMETRY_OTLP_METRICS_ENDPOINT) that no apply re-points on its own.
#
# What lands in the bucket (and what deliberately does not):
#   pools.json          the live node-pool config — machine, disk, taint, LABELS, TAGS, and WHICH
#                       SIZING SHAPE the pool had (static node_count vs autoscaling). The tags and
#                       the shape are the two fields the siblings do not capture and this pool cannot
#                       be restored without: see step 2.
#   pv-inventory.json   every PVC in telemetry + agentevals -> PV -> PD + reclaimPolicy
#   pvc.yaml            the workloads and claims of both namespaces
#   monitors.yaml       the ServiceMonitors / PodMonitors / PrometheusRules / AlertmanagerConfigs /
#                       Probes, plus each namespace's pod phases: the evidence that the plane was
#                       metering at teardown time, which is otherwise only visible afterwards as a
#                       panel saying "no data" (APPLY.md §6)
#   front.json          the bound ILB address, the reserved address and ITS LABELS, the firewall
#                       rule and its target_tags, the NetworkPolicy
#   secrets.json        Secret NAMES and data KEYS only, both namespaces. No value.
#   manifest.json       index: what was taken, from where, how to put it back
#
# Usage:
#   deploy/gcp/observability-cleanup.sh                     # backup, then delete the pool
#   deploy/gcp/observability-cleanup.sh --dry-run           # show every step, change nothing
#   deploy/gcp/observability-cleanup.sh --backup-only       # backup, clear nothing
#   deploy/gcp/observability-cleanup.sh --keep-pool         # park at 0 nodes, keep the pool
#   deploy/gcp/observability-cleanup.sh --with-disk-snapshot
#   deploy/gcp/observability-cleanup.sh --release-ip        # also delete observability-otlp-ilb
#   deploy/gcp/observability-cleanup.sh --destroy-pvc --yes # irreversible: the stores' only copy
set -uo pipefail

PROJECT="${PROJECT:-adlc-9e72f}"
CLUSTER="${CLUSTER:-substrate-multitenant}"
ZONE="${ZONE:-asia-south1-a}"
REGION="${REGION:-asia-south1}"
# The module's own defaults, not a local opinion: namespaces.tf renders the namespace from
# var.namespace and var.agentevals_namespace, and every release in this root places its pods with
# nodeSelector cloud.google.com/gke-nodepool = var.node_pool_name. A script pointed at a pool or a
# namespace the module does not create tears down compute nothing selects and leaves the stores
# Pending. deploy/gcp/observability-infra.test.js pins all four against variables.tf / main.tf.
OBS_NS="${OBS_NS:-telemetry}"
AV_NS="${AV_NS:-agentevals}"
POOL="${POOL:-observability-node-pool}"
# main.tf's local.observability_node_tag, written into node_config.tags by node_pool.tf and targeted
# by front.tf's firewall. ONE value, both halves of the grant — the same single-source rule the root
# states in prose. This script reads it back off the live pool in step 2 and refuses to lose it
# silently, because GKE's auto tag for a NEW pool carries a different hash and the firewall then
# matches nothing: for a metrics path that is not an error, it is a series that quietly stops.
TAG="${TAG:-fleet-observability}"
ADDRESS="${ADDRESS:-observability-otlp-ilb}"
FIREWALL="${FIREWALL:-fleet-observability-otlp-from-services}"
# The kube-prometheus-stack release name (main.tf's kps_release_name = the chart's fullnameOverride).
# The four store claims are named from it rather than hardcoded, because the operator builds the
# StatefulSet after the CR and the claim name is derived from the StatefulSet.
KPS="${KPS:-fleet-kps}"
STORE_SC="${STORE_SC:-fleet-retained}"
BACKUP_BUCKET_URL="${BACKUP_BUCKET_URL:-gs://${PROJECT}-observability-backup}"
STATE_DIR="${STATE_DIR:-.observability-state}"

MODE=delete          # delete | park | backup
DRY_RUN=0; CONFIRMED=0; DESTROY_PVC=0; RELEASE_IP=0; DISK_SNAPSHOT=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)            DRY_RUN=1 ;;
    --keep-pool)          MODE=park ;;
    --backup-only)        MODE=backup ;;
    --destroy-pvc)        DESTROY_PVC=1 ;;
    --release-ip)         RELEASE_IP=1 ;;
    --with-disk-snapshot) DISK_SNAPSHOT=1 ;;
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
kubectl get ns "$OBS_NS" >/dev/null 2>&1 || kubectl get ns "$AV_NS" >/dev/null 2>&1 \
  || gcloud container clusters get-credentials "$CLUSTER" --zone "$ZONE" --project "$PROJECT" >/dev/null 2>&1 \
  || die "cannot reach $CLUSTER in $ZONE"
note "context: $(kubectl config current-context)"
note "mode: $MODE$([ "$DRY_RUN" = 1 ] && echo ' (dry run)') | backup target: ${BACKUP_BUCKET_URL}/${PREFIX}"

POOL_LIVE=$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
             --project "$PROJECT" --format="value(name)" 2>/dev/null || true)
[ -n "$POOL_LIVE" ] && note "pool $POOL found" || note "pool $POOL does not exist (nothing to clear)"

# Read now, not after: a pool that already lost the tag is a plane whose Cloud Run half is ALREADY
# dark, and a teardown that reports "backup taken" over that fact hides the real bug.
if [ "$DRY_RUN" != 1 ] && [ -n "$POOL_LIVE" ]; then
  LIVE_TAGS="$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
                --project "$PROJECT" --format='value(config.tags)' 2>/dev/null | tr ',' ' ')"
  case " $LIVE_TAGS " in
    *" $TAG "*) note "pool carries network tag $TAG (front.tf's firewall targets it)" ;;
    *)          note "WARNING: pool tags are [$LIVE_TAGS], which does not include $TAG — the OTLP firewall is not matching this pool today" ;;
  esac
fi

# ---------------------------------------------------------------------------
say "1. Prove the data survives the pool (Retain volumes, both namespaces)"
# The one gate that matters, and here it matters more than it does for the other three roots: their
# databases have a dump behind the Retain PD, this plane's stores do not. A Delete-policy PV under
# this pool is the fleet's entire trace and metric history, and there is no second copy anywhere.
PV_SOURCE_NS="$OBS_NS $AV_NS"
if [ "$DRY_RUN" = 1 ]; then
  note "would list every PVC in $OBS_NS and $AV_NS and assert each bound PV is Retain"
  printf '[]\n' > "$WORK/pv-inventory.json"
else
  printf '[]\n' > "$WORK/pvc.items.json"
  for ns in $PV_SOURCE_NS; do
    kubectl -n "$ns" get pvc -o json > "$WORK/pvc.$ns.json" 2>/dev/null || printf '{"items":[]}\n' > "$WORK/pvc.$ns.json"
    # Namespace-tagged before merging, for the same reason litellm-cleanup.sh does it: a restored
    # inventory that cannot say which namespace a claim lived in is not enough to re-bind it by hand.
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
  if [ -n "$BAD_RETAIN" ]; then
    die "these volumes are NOT Retain:$BAD_RETAIN — a pool teardown could destroy them, and there is no dump of a TSDB, a block store or a chunk store to fall back on. Fix the StorageClass/PV policy, or run --backup-only."
  fi
  # The four claims the plane is expected to have. Named rather than counted: a fifth volume is a
  # store someone added without updating this list, and a missing one is a store that never bound.
  # Both are worth a line in the log; neither is fatal, because a fleet that has only turned on
  # metrics legitimately has no tempo/loki volume yet (var.telemetry_traces_enabled).
  #
  # The two KPS names are NOT `<sts>-db-0`. The operator names the volumeClaimTemplate
  # `db-<statefulset>`, so the claim is <statefulset>-db-<statefulset>-<ordinal> — and the statefulset
  # itself is `prometheus-<cr>`/`alertmanager-<cr>`, with <cr> = `${KPS}-prometheus`. Verified against
  # the live cluster 2026-12-09 (all four Bound on fleet-retained). Loki and Tempo are the plain chart
  # form: STS `<service>-0` with template `storage`, so `storage-loki-0`. observability-infra.test.js
  # pins this list against the release names in main.tf, because a wrong claim name here reads as
  # "no claim named X (dark or not yet installed)" — a silent miss on a volume that DOES exist.
  for want in "prometheus-${KPS}-prometheus-db-prometheus-${KPS}-prometheus-0" \
              "alertmanager-${KPS}-alertmanager-db-alertmanager-${KPS}-alertmanager-0" \
              "storage-loki-0" "storage-tempo-0"; do
    if printf '%s\n' "$INVENTORY" | jq -e --arg c "$want" 'any(.[]; .claim == $c)' >/dev/null 2>&1; then
      note "store claim present: $want"
    else
      note "no claim named $want (dark or not yet installed — the Retain check above covers whatever IS bound)"
    fi
  done
  # Grafana has no volume ON PURPOSE: values/kps/base.yaml sets persistence.enabled false with an
  # emptyDir sizeLimit, because the dashboards are ConfigMaps from dashboards.tf and the datasources
  # are rendered by kps.tf. Recorded so nobody later "restores the Grafana PVC" from this inventory.
  note "grafana: no PVC by design (dashboards come from dashboards.tf as ConfigMaps)"
  [ "$N_PV" -ge 1 ] || note "WARNING: no bound PVCs found in $OBS_NS or $AV_NS — either the plane is already down or a namespace moved"
fi

# ---------------------------------------------------------------------------
say "2. Capture: the pool's shape, the monitors that prove it was metering, the front"
if [ "$DRY_RUN" = 1 ]; then
  printf '{}\n' > "$WORK/pool.clean.json"
else
  # initialNodeCount + autoscaling presence are the two fields the siblings omit and this pool needs.
  # node_pool.tf:48 sizes the pool EITHER way (`node_count = var.node_autoscaling_enabled ? null :
  # var.node_min_count`), and variables.tf records that on a cluster whose autoscaler is disabled an
  # autoscaling block is accepted, read back as configured, and never raises the instance group. So a
  # restore that inferred "autoscaled" from the presence of min/max values alone — which is all the
  # siblings capture — would rebuild a statically-sized pool as an inert autoscaled one at zero nodes,
  # and the only symptom is five Pending releases fifteen minutes later.
  if gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
       --project "$PROJECT" --format="json(name,initialNodeCount,config,autoscaling)" >"$WORK/pool.json" 2>/dev/null; then
    jq '{name: .name, machineType: .config.machineType,
         diskType:  (.config.bootDisk.diskType // .config.diskType),
         diskSizeGb: (.config.bootDisk.sizeGb  // .config.diskSizeGb),
         provisionedIops:       .config.bootDisk.provisionedIops,
         provisionedThroughput: .config.bootDisk.provisionedThroughput,
         imageType: .config.imageType,
         autoscaled: ((.autoscaling.minNodeCount // 0) > 0),
         minNodes: .autoscaling.minNodeCount, maxNodes: .autoscaling.maxNodeCount,
         # initialNodeCount is TOP-LEVEL on a statically-sized pool, not under config: verified against
         # the live pool 2026-12-09, where config.nodeCount is absent entirely. Reading only the config
         # forms here would capture a static pool as `nodeCount: null` and the restore would size it
         # from its own default instead of from what ran.
         nodeCount: (.initialNodeCount // .config.initialNodeCount // .config.nodeCount),
         tags: [(.config.tags // [])[]],
         taints: [(.config.taints // [])[] | {key, value, effect}],
         labels: (.config.labels // {})}' "$WORK/pool.json" > "$WORK/pool.clean.json"
    note "pool: $(jq -r '"\(.machineType) \(.diskSizeGb)GB \(.diskType // "gke-default") \(.imageType) \(if .autoscaled then "autoscaled \(.minNodes)/\(.maxNodes)" else "static \(.nodeCount // "?")" end)"' "$WORK/pool.clean.json")"
    jq -r 'if (.tags | index("'"$TAG"'")) then "    tags: \(.tags | join(","))" else "    WARNING: captured tags [\(.tags | join(","))] lack $TAG — recreate must restore it and the firewall will not match until it does" end' "$WORK/pool.clean.json"
  else
    printf '{}\n' > "$WORK/pool.clean.json"
    note "pool $POOL: absent (nothing to capture — the restore falls back to the module defaults)"
  fi
fi
jq -n --slurpfile p "$WORK/pool.clean.json" --arg tag "$TAG" \
   '{capturedAt: "'"$STAMP"'", cluster: "'"$CLUSTER"'", zone: "'"$ZONE"'", networkTag: $tag, pool: $p[0]}' \
   > "$WORK/pools.json"
publish "$WORK/pools.json"

if [ "$DRY_RUN" = 1 ]; then
  printf '# dry run\n' > "$WORK/pvc.yaml"
  printf '# dry run\n' > "$WORK/monitors.yaml"
else
  kubectl -n "$OBS_NS" get statefulset,deployment,daemonset,persistentvolumeclaim,service -o yaml > "$WORK/pvc.$OBS_NS.yaml" 2>/dev/null || true
  kubectl -n "$AV_NS" get statefulset,deployment,persistentvolumeclaim,service -o yaml > "$WORK/pvc.$AV_NS.yaml" 2>/dev/null || true
  { [ -s "$WORK/pvc.$OBS_NS.yaml" ] && cat "$WORK/pvc.$OBS_NS.yaml"; \
    [ -s "$WORK/pvc.$AV_NS.yaml" ] && echo '---' && cat "$WORK/pvc.$AV_NS.yaml"; } > "$WORK/pvc.yaml"
  note "pvc.yaml: $(wc -c <"$WORK/pvc.yaml" 2>/dev/null | tr -d ' ') bytes across $OBS_NS + $AV_NS"
  # The monitor inventory is the flexprice-dependency.json of this root: it does not restore
  # anything (terraform owns every one of these objects), it records that the plane WAS reading
  # producers. A teardown taken against a namespace with zero ServiceMonitors is a teardown of an
  # install that metered nothing, and the afterwards is indistinguishable from a broken restore.
  for ns in $OBS_NS $AV_NS; do
    kubectl -n "$ns" get servicemonitors,podmonitors,probes,prometheusrules,alertmanagerconfigs -o yaml >> "$WORK/monitors.$ns.yaml" 2>/dev/null || true
  done
  cat "$WORK"/monitors.*.yaml > "$WORK/monitors.yaml" 2>/dev/null || true
  { echo "# pod phases at teardown, per namespace"; \
    for ns in $OBS_NS $AV_NS; do
      kubectl -n "$ns" get pods --no-headers 2>/dev/null | awk -v n="$ns" '{print n" "$1" "$3}'
    done; } >> "$WORK/monitors.yaml"
  note "monitors.yaml: $(kubectl -n "$OBS_NS" get servicemonitors,podmonitors,probes -o name 2>/dev/null | wc -l | tr -d ' ') scrape objects in $OBS_NS, $(kubectl -n "$OBS_NS" get prometheusrules,alertmanagerconfigs -o name 2>/dev/null | wc -l | tr -d ' ') rule/receiver objects"
fi
publish "$WORK/pvc.yaml"
publish "$WORK/monitors.yaml"

# The front, as data. Two of these three objects outlive the pool by themselves (the address and the
# firewall are regional/global compute, not node objects), and the third — the NetworkPolicy — is
# admitted but not enforced until ../terraform-substrate-gke flips network_policy_config. Recorded
# together because the question a restore asks is "did the front survive, or only the pool?"
if [ "$DRY_RUN" = 1 ]; then
  printf '{}\n' > "$WORK/front.json"
else
  BOUND_IP="$(kubectl -n "$OBS_NS" get svc otel-collector-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null)"
  ADDR_JSON="$(gcloud compute addresses describe "$ADDRESS" --region "$REGION" --project "$PROJECT" \
                --format='json(address,name,labels,status,purpose)' 2>/dev/null || printf 'null')"
  FW_JSON="$(gcloud compute firewall-rules describe "$FIREWALL" --project "$PROJECT" \
              --format='json(name,sourceRanges,targetTags,disabled)' 2>/dev/null || printf 'null')"
  printf '%s' "${ADDR_JSON:-null}" > "$WORK/addr.json"
  printf '%s' "${FW_JSON:-null}" > "$WORK/fw.json"
  jq -n --arg bound "${BOUND_IP:-none}" --arg tag "$TAG" \
     --argjson addr "$(cat "$WORK/addr.json")" --argjson fw "$(cat "$WORK/fw.json")" \
     --argjson np "$(kubectl -n "$OBS_NS" get networkpolicy otel-collector-otlp-ingress -o json 2>/dev/null || printf 'null')" \
     '{ilbServiceBoundIp: $bound,
       reservedAddress: $addr,
       firewall: $fw,
       networkPolicy: (if $np == null then "absent" else "present (admitted, not enforced: network_policy_config is disabled on this cluster — front.tf records it)" end),
       firewallTargetsTag: (($fw.targetTags // []) | index($tag) != null),
       note: "the address and the firewall are NOT pool objects: they survive a compute teardown on their own"}' \
     > "$WORK/front.json"
  if [ "$(jq -r '.firewallTargetsTag' "$WORK/front.json")" = "true" ]; then
    note "firewall $FIREWALL targets $TAG: the grant follows the pool only as far as the tag does"
  else
    note "WARNING: $FIREWALL does not target $TAG (or is absent) — the Cloud Run half of the front is not open today"
  fi
fi
publish "$WORK/front.json"

# Names and keys only — the inventory a restore needs, with nothing to steal. The values stay in
# Secret Manager (secrets.tf owns the containers; APPLY.md §2 is the seeding contract).
run "inventory secrets (names and keys only, both namespaces)" bash -c \
  "for ns in '$OBS_NS' '$AV_NS'; do kubectl -n \"\$ns\" get secret -o json | jq -c --arg ns \"\$ns\" \
     '[.items[] | {ns: \$ns, name: .metadata.name, type, keys: ((.data // {}) | keys)}]'; \
   done | jq -s 'add // [] | sort_by(.ns, .name)' > '$WORK/secrets.json'"
[ -s "$WORK/secrets.json" ] && note "$(jq -r 'length' "$WORK/secrets.json") secrets inventoried, no values" || printf '[]\n' > "$WORK/secrets.json"
publish "$WORK/secrets.json"

if [ "$DISK_SNAPSHOT" = 1 ]; then
  while read -r disk; do
    [ -n "$disk" ] || continue
    d="${disk##*/}"   # csi.volumeHandle is projects/<p>/zones/<z>/disks/<name> — take the last field
    run "snapshot ${d}" gcloud compute disks snapshot "$d" --zone "$ZONE" --project "$PROJECT" \
      --snapshot-names="${CLUSTER}-obs-${d}-${STAMP}" --quiet >/dev/null \
      && after "disk snapshot ${CLUSTER}-obs-${d}-${STAMP} taken (crash-consistent: a TSDB was being written to)" \
      || note "WARNING: disk snapshot of $d failed"
  done < <([ "$DRY_RUN" = 1 ] && echo "would-snapshot-each-pd" || printf '%s\n' "$INVENTORY" | jq -r '.[].disk' 2>/dev/null)
fi

jq -n --arg stamp "$STAMP" --arg project "$PROJECT" --arg cluster "$CLUSTER" --arg zone "$ZONE" \
   --arg region "$REGION" --arg prefix "$PREFIX" --arg bucket "$BACKUP_BUCKET_URL" \
   --arg mode "$MODE" --arg pool "$POOL" --arg ns "$OBS_NS" --arg avns "$AV_NS" --arg tag "$TAG" \
   --arg addr "$ADDRESS" --arg fw "$FIREWALL" \
   --argjson files "$(printf '%s\n' "${FILES[@]:-}" | jq -R . | jq -s 'map(select(. != ""))')" \
   --argjson volumes "$(cat "$WORK/pv-inventory.json" 2>/dev/null || echo '[]')" \
   --argjson front "$(cat "$WORK/front.json" 2>/dev/null || echo '{}')" \
   '{capturedAt: $stamp, project: $project, cluster: $cluster, zone: $zone, region: $region,
     backupUri: ($bucket + "/" + $prefix + "/"), files: $files, mode: $mode,
     pool: $pool, namespace: $ns, agentevalsNamespace: $avns, networkTag: $tag,
     logicalDump: "none — a Prometheus TSDB, a Tempo block store and a Loki chunk store have no dump format; the Retain PD is the only recovery path",
     front: {ilbServiceBoundIp: ($front.ilbServiceBoundIp // "none"), reservedAddress: $addr, firewall: $fw},
     volumes: $volumes,
     grafanaPersistence: "none by design (values/kps/base.yaml persistence.enabled=false); dashboards are ConfigMaps from dashboards.tf",
     secretsPolicy: "names and keys only; the Secret containers of this plane are owned by secrets.tf and never copied here",
     restore: "observability-recreate.sh reads pools.json from this prefix; the five releases reattach their Retain PVs on their own",
     doNotDelete: "the Retain PDs in volumes[] are the entire metric/trace/log history of the fleet since retention began — --destroy-pvc deletes the only copy that exists"}' \
   > "$WORK/manifest.json"
publish "$WORK/manifest.json"

# ---------------------------------------------------------------------------
say "3. Upload"
if [ "$DRY_RUN" = 1 ]; then
  note "would ensure $BACKUP_BUCKET_URL exists ($REGION, uniform access) and cp ${#FILES[@]} objects to ${BACKUP_BUCKET_URL}/${PREFIX}/"
  note "would mirror pools.json + manifest.json into $STATE_DIR/ for observability-recreate.sh"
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
say "4. Clear"
if [ "$DESTROY_PVC" = 1 ] && [ "$CONFIRMED" != 1 ]; then
  die "--destroy-pvc needs --yes as well: unlike the other three roots there is no dump behind these claims, so deleting them deletes the fleet's telemetry history outright"
fi
if [ "$RELEASE_IP" = 1 ] && [ "$CONFIRMED" != 1 ]; then
  die "--release-ip needs --yes as well: the address VALUE is copied into the TELEMETRY_OTLP_METRICS_ENDPOINT repository variable, and no apply re-points it on its own"
fi
if [ "$MODE" = backup ] && { [ "$DESTROY_PVC" = 1 ] || [ "$RELEASE_IP" = 1 ]; }; then
  die "--backup-only takes no teardown flag"
fi
if [ "$DRY_RUN" != 1 ] && [ "${#FILES[@]}" -lt 5 ]; then
  die "the backup produced only ${#FILES[@]} files — not clearing anything"
fi

if [ "$MODE" = backup ]; then
  note "--backup-only: ${#FILES[@]} files under ${BACKUP_BUCKET_URL}/${PREFIX}/ — no pool, node, address or disk was touched"
else
  if [ -z "$POOL_LIVE" ]; then
    note "pool $POOL is already gone — nothing to park or delete"
  else
    # Park first, then delete, for the reason litellm-cleanup.sh states: a StatefulSet pod whose only
    # toleration points at this pool blocks its own eviction during a pool drain, and here that is
    # three pods (prometheus, tempo, loki), not one.
    #
    # The park follows the pool's OWN sizing shape, for the reason observability-recreate.sh restores it
    # that way: this cluster runs with the autoscaler off (variables.tf records it), and on a pool sized
    # by node_count an --enable-autoscaling --min-nodes=0 update is accepted, read back as configured,
    # and nothing reconciles it — the run would print "parked" over a node that is still running and
    # still billing, which is the same silent-no-op class as an inert pool placement. A static pool is
    # therefore parked with --node-count=0, the manual resize that works without an autoscaler.
    POOL_AUTOSCALED_LIVE=0
    if [ -n "$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
                --project "$PROJECT" --format='value(autoscaling.minNodeCount)' 2>/dev/null)" ]; then
      POOL_AUTOSCALED_LIVE=1
    fi
    park() {
      local shape=()
      if [ "$POOL_AUTOSCALED_LIVE" = 1 ]; then
        shape=(--enable-autoscaling --min-nodes=0 --max-nodes=0)
        echo "  parking $1: autoscaled bounds to 0/0" >&2
      else
        shape=(--node-count=0)
        echo "  parking $1: static resize to 0 nodes" >&2
      fi
      run "park $1" gcloud container node-pools update "$1" --cluster "$CLUSTER" --zone "$ZONE" \
        --project "$PROJECT" "${shape[@]}" --quiet >/dev/null \
        && after "parked $1" || note "could not park $1 (continuing)"
    }
    park "$POOL"
    # And prove it, rather than trusting the update's exit code: the claim in the next line is about
    # nodes, and an inert update returns 0.
    PARKED_NODES=""
    if [ "$DRY_RUN" != 1 ]; then
      PARKED_NODES="$(gcloud container node-pools describe "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
                        --project "$PROJECT" --format='value(status.nodeCount)' 2>/dev/null || true)"
      [ -n "$PARKED_NODES" ] || PARKED_NODES="$(kubectl get nodes -l "cloud.google.com/gke-nodepool=$POOL" --no-headers 2>/dev/null | wc -l | tr -d ' ')"
    fi
    if [ "$MODE" = park ]; then
      if [ "$DRY_RUN" != 1 ] && [ "${PARKED_NODES:-?}" != "0" ]; then
        note "--keep-pool: WARNING — the pool still reports $PARKED_NODES node(s). Nothing parked; the PDs stay ATTACHED to a running node, so this run neither saved the cost nor made the disks safely detachable."
      else
        note "--keep-pool: the pool is at 0 nodes and reversible with observability-recreate.sh or a terraform apply (the disks detach; the zonal PDs survive as Retain)"
      fi
    else
      run "delete $POOL" gcloud container node-pools delete "$POOL" --cluster "$CLUSTER" --zone "$ZONE" \
        --project "$PROJECT" --quiet >/dev/null \
        && after "deleted $POOL" || note "FAILED to delete $POOL"
    fi
  fi
  if [ "$DESTROY_PVC" = 1 ]; then
    run "delete all PVCs in $OBS_NS and $AV_NS" bash -c \
      "kubectl -n '$OBS_NS' delete pvc --all --wait=false --force >/dev/null; \
       kubectl -n '$AV_NS' delete pvc --all --wait=false --force >/dev/null" \
      && after "claims deleted — the Retain PDs survive as orphaned Released PVs until a human deletes the disks"
  fi
  if [ "$RELEASE_IP" = 1 ]; then
    # Name AND label, not a name regex. substrate-cleanup.sh deletes the first match of
    # name~'substrate', which is safe there because substrate-ip is the only such name; here an
    # operator who set var.telemetry_ilb_ip adopted an address this root does not own, and front.tf
    # stamps `labels = local.gcp_labels` on the one IT creates and on no borrowed one. That label is
    # therefore the ownership test, and a run without it must not delete the address.
    OWNED=""
    if [ "$DRY_RUN" = 1 ]; then
      note "would describe $ADDRESS and delete it only if labels.fleet_dev_root == terraform-observability"
      OWNED=1
    else
      OWNED="$(gcloud compute addresses describe "$ADDRESS" --region "$REGION" --project "$PROJECT" \
                --format='value(labels.fleet_dev_root)' 2>/dev/null | grep -c '^terraform-observability$' || true)"
    fi
    if [ "${OWNED:-0}" -ge 1 ]; then
      run "delete address $ADDRESS" gcloud compute addresses delete "$ADDRESS" --region "$REGION" \
        --project "$PROJECT" --quiet >/dev/null \
        && after "deleted $ADDRESS — re-point TELEMETRY_OTLP_METRICS_ENDPOINT after the restore, or leave the front off" \
        || note "FAILED to delete $ADDRESS"
    else
      note "kept $ADDRESS: it is absent or lacks fleet_dev_root=terraform-observability, so this root borrowed it rather than created it"
    fi
  fi
fi

# ---------------------------------------------------------------------------
say "5. What is left (and what still bills)"
if [ "$DRY_RUN" = 1 ]; then
  note "would report the pool, the retained PDs, the address, the firewall and the bucket"
  exit 0
fi
printf '  pools:     %s\n' "$(gcloud container node-pools list --cluster "$CLUSTER" --zone "$ZONE" --project "$PROJECT" --format='value(name)' 2>/dev/null | tr '\n' ' ')"
printf '  instances: %s\n' "$(gcloud compute instances list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name)' 2>/dev/null | grep -c gke || true)"
printf '  disks:     %s\n' "$(gcloud compute disks list --project "$PROJECT" --filter="zone=$ZONE" --format='value(name,sizeGb,type)' 2>/dev/null | tr '\n' ' ')"
printf '  address:   %s\n' "$(gcloud compute addresses list --project "$PROJECT" --filter="name=$ADDRESS" --format='value(name,address,status)' 2>/dev/null | tr '\n' ' ')"
printf '  firewall:  %s\n' "$(gcloud compute firewall-rules list --project "$PROJECT" --filter="name=$FIREWALL" --format='value(name,disabled)' 2>/dev/null | tr '\n' ' ')"
printf '  backup:    %s/%s/\n' "$BACKUP_BUCKET_URL" "$PREFIX"
if [ "$MODE" != park ]; then
  note "the Retain PDs were kept on purpose: they are the only copy of the plane's history. ~\$3/month per 100Gi pd-ssd."
  note "Restore capacity with: deploy/gcp/observability-recreate.sh --snapshot=${BACKUP_BUCKET_URL}/${PREFIX}"
  note "  (or --snapshot=latest once this run's prefix is the newest one in the bucket)"
  note "Or from CI: the 'Observability node pool (cleanup / recreate)' workflow, action=recreate."
  note "Producers are dark for this window: every OTEL_EXPORTER_OTLP_ENDPOINT naming"
  note "  otel-collector.${OBS_NS}.svc.cluster.local:4317 gets a dropped push, not a blocked one —"
  note "  an OTLP exporter with nowhere to send does not hold the pipeline open, so the gap is silent."
  note "Check the front after the restore: kubectl -n $OBS_NS get svc otel-collector-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}'"
fi
