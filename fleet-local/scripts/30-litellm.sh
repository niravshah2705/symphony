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

# Same file list as scripts/setup/s03-litellm.sh — one ConfigMap, two writers. If a file
# is added there and not here, a run of this script takes the callback back to the older
# set (and the proxy comes up pricing from nothing).
kubectl -n "$NS" create configmap litellm-callback \
  --from-file=flexprice_callback.py=deploy/litellm/flexprice_callback.py \
  --from-file=fleet_metadata.py=deploy/litellm/fleet_metadata.py \
  --from-file=fleet_identity.py=deploy/litellm/fleet_identity.py \
  --from-file=credit_rates.py=deploy/litellm/credit_rates.py \
  --from-file=credit-rates.yaml=../deploy/billing/credit-rates.yaml \
  --dry-run=client -o yaml | kubectl apply -f -

if [ "$CALLBACKS_ONLY" = 1 ]; then
  # An unconditional restart is the point: nothing else in this mode changes the pod
  # template, so the alternative is the silent no-op described above.
  kubectl -n "$NS" rollout restart deploy/litellm >/dev/null
  kubectl -n "$NS" rollout status deploy/litellm --timeout=180s
  echo "=== /callbacks contents on the running pod (must match deploy/litellm/) ==="
  kubectl -n "$NS" exec deploy/litellm -- sh -c 'ls -l /callbacks' 2>/dev/null \
    || echo "could not exec into the pod — check 'kubectl -n $NS get pod -l app.kubernetes.io/name=litellm'"
  exit 0
fi

LFSK=$(kubectl -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
kubectl -n "$NS" create secret generic litellm-langfuse-keys \
  --from-literal=LANGFUSE_PUBLIC_KEY=pk-lf-fleet-local \
  --from-literal=LANGFUSE_SECRET_KEY="$LFSK" \
  --from-literal=LANGFUSE_HOST=http://langfuse-web.langfuse.svc.cluster.local:3000 \
  --dry-run=client -o yaml | kubectl apply -f -

helm upgrade litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 -n "$NS" \
  --reuse-values -f deploy/litellm/values-patch.yaml --timeout 5m --wait

echo "=== helm status (authoritative) ==="
helm status litellm -n "$NS" | sed -n '1,5p'
kubectl -n "$NS" rollout status deploy/litellm --timeout=180s
echo "=== langfuse env present on pod ==="
kubectl -n "$NS" get deploy litellm -o jsonpath='{range .spec.template.spec.containers[0].envFrom[*]}{.secretRef.name}{"\n"}{end}'