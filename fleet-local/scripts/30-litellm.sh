#!/usr/bin/env bash
# Wire the fleet cost-header bridge into LiteLLM:
#   1. vendored flexprice_callback.py (bare UUID + baggage fallbacks) + fleet_metadata.py
#   2. langfuse callback keys from a Secret (no plaintext in helm values)
#   3. helm upgrade --reuse-values: callbacks chain + environmentSecrets
#
# Usage: scripts/30-litellm.sh [--callbacks-only]
#
# The bridge has two halves and they take effect differently. values-patch.yaml is the
# helm half (which modules the config lists, what envFrom supplies); litellm-callback is
# the CODE half (/callbacks/*.py + credit-rates.yaml, mounted at /callbacks).
#
# litellm-helm does put checksum/config on the pod template, but it hashes
# configmap-litellm.yaml and nothing else (litellm-helm 1.109.1,
# templates/deployment.yaml:30). litellm-callback is built here and by
# scripts/setup/s03-litellm.sh with kubectl, outside the chart, so a Python-only edit
# re-applied through either writer renders a byte-identical Deployment: helm reports
# success, kubelet refreshes the mounted file, and the proxy keeps running the modules it
# imported at boot. The change is invisible until something else restarts the pod.
#
# --callbacks-only is therefore the iterate-on-callback-code mode: push the code half and
# bounce the pod. No helm upgrade means no migrations job and no second boot, so it costs
# about a minute instead of the ~5 min a full step-3 re-run pays. Run without the flag
# when the values half changes too.
set -euo pipefail
cd "$(dirname "$0")/.."
NS=litellm

CALLBACKS_ONLY=0
case "${1:-}" in
  '') ;;
  --callbacks-only) CALLBACKS_ONLY=1 ;;
  *) printf 'usage: %s [--callbacks-only]\n' "$0" >&2; exit 2 ;;
esac

# The file list is shared with scripts/setup/s03-litellm.sh through
# deploy/litellm/callback-files.sh: one ConfigMap, two writers, and a list that
# drifts silently reverts whichever callback was added only in the other script.
source deploy/litellm/callback-files.sh
# Also provides litellm_proxy_pod: `kubectl -n litellm <verb> deploy/litellm` lands on the
# migrations pod half the time, because the chart labels both the same way.
source deploy/litellm/helm-guard.sh
sync_litellm_callbacks kubectl "$NS"

if [ "$CALLBACKS_ONLY" = 1 ]; then
  # An unconditional restart is the point: nothing else in this mode changes the pod
  # template, so the alternative is the silent no-op described above. Budget is the cold
  # boot, not the reschedule: `import litellm` alone measures ~53s of page-cache I/O on
  # this node and boot waits on the migrations job, so 180s reports a timeout on a pod
  # that comes up fine minutes later (T-25).
  kubectl -n "$NS" rollout restart deploy/litellm >/dev/null
  kubectl -n "$NS" rollout status deploy/litellm --timeout=900s
  # `kubectl exec deploy/litellm` resolves the litellm-migrations pod, not the proxy: the
  # chart labels both with app.kubernetes.io/name=litellm, so the selector is not enough to
  # disambiguate — and the migrations job mounts /callbacks too, so a wrong-pod exec still
  # returns a plausible listing. Pick the running pod owned by a ReplicaSet, name the container.
  POD=$(litellm_proxy_pod kubectl "$NS")
  echo "=== /callbacks contents on the running proxy pod ($POD; must match deploy/litellm/) ==="
  [ -n "$POD" ] && kubectl -n "$NS" exec "$POD" -c litellm -- sh -c 'ls -l /callbacks' \
    || echo "could not find a running proxy pod — check 'kubectl -n $NS get pod -l app.kubernetes.io/name=litellm'"
  exit 0
fi

LFSK=$(kubectl -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
kubectl -n "$NS" create secret generic litellm-langfuse-keys \
  --from-literal=LANGFUSE_PUBLIC_KEY=pk-lf-fleet-local \
  --from-literal=LANGFUSE_SECRET_KEY="$LFSK" \
  --from-literal=LANGFUSE_HOST=http://langfuse-web.langfuse.svc.cluster.local:3000 \
  --dry-run=client -o yaml | kubectl apply -f -

# envVars reaches the immutable litellm-migrations Job too, so an upgrade that changes a
# flag cannot apply it in place — clear_stale_migration_job, sourced above (T-26).
clear_stale_migration_job kubectl "$NS"

helm upgrade litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 -n "$NS" \
  --reuse-values -f deploy/litellm/values-patch.yaml --timeout 15m --wait

echo "=== helm status (authoritative) ==="
helm status litellm -n "$NS" | sed -n '1,5p'
kubectl -n "$NS" rollout status deploy/litellm --timeout=900s
echo "=== langfuse env present on pod ==="
kubectl -n "$NS" get deploy litellm -o jsonpath='{range .spec.template.spec.containers[0].envFrom[*]}{.secretRef.name}{"\n"}{end}'