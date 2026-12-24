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
#
# Usage: scripts/30-litellm.sh [--callbacks-only]
#        KCTX=<other-context> scripts/30-litellm.sh   # non-kind, needs FLEET_LITELLM_REMOTE_OK=1
set -euo pipefail
cd "$(dirname "$0")/.."
NS=litellm

# The context is PINNED, never inherited from `kubectl config current-context`.
#
# This script is a write tool — it applies a ConfigMap, creates Secrets and runs a
# `helm upgrade --reuse-values --wait` — and until now every one of those calls used the
# ambient context. That is not hypothetical: a values change meant for the local sandbox was
# applied against the production substrate cluster from a shell whose current-context had
# been switched earlier in the session. The upgrade died in its pre-upgrade hook (the proxy
# pod there is Pending, so `--wait` never resolves), which is the only reason nothing
# rendered — and a hook that fails FAST is not a guard, it is luck.
#
# So the default is the local sandbox, addressed through a wrapper rather than the ambient
# config. Pointing this at a real cluster
# is still possible and still deliberate: name it in KCTX and say so twice, because the
# values file this script applies is fleet-local's, not the cloud module's
# (deploy/gcp/terraform-litellm renders the same ConfigMap from Terraform, and
# deploy/gcp/litellm-infra.test.js pins the two sides key-for-key).
#
# Both env names the repo already uses are honoured: KCTX (scripts/fixes/t*.sh) and
# KUBE_CONTEXT (scripts/setup/_common.sh:8, which defaults the same way).
CTX=${KCTX:-${KUBE_CONTEXT:-kind-flexprice-local}}
case "$CTX" in
  *kind*) ;;
  '') printf 'KCTX/KUBE_CONTEXT is set but empty — refusing to guess a cluster.\n' >&2; exit 2 ;;
  *)
    if [ "${FLEET_LITELLM_REMOTE_OK:-}" != 1 ]; then
      printf 'refusing to write to %s: this script applies fleet-local/deploy/litellm/*.\n' "$CTX" >&2
      printf 'A non-kind context is a real cluster. For the cloud release the change belongs in\n'         >&2
      printf '  deploy/gcp/terraform-litellm (terraform apply, plan-first via litellm_plan_only).\n'       >&2
      printf 'If you genuinely mean to run the fleet-local bridge against %s, re-run with\n' "$CTX"        >&2
      printf '  FLEET_LITELLM_REMOTE_OK=1 KCTX=%s scripts/30-litellm.sh\n' "$CTX" >&2
      exit 2
    fi ;;
esac
kt() { kubectl --context "$CTX" "$@"; }
printf '=== target: %s (ns %s) — from KCTX, not the ambient current-context ===\n' "$CTX" "$NS"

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
# Also provides litellm_proxy_pod: `kt -n litellm <verb> deploy/litellm` lands on the
# migrations pod half the time, because the chart labels both the same way.
source deploy/litellm/helm-guard.sh
sync_litellm_callbacks kt "$NS"

if [ "$CALLBACKS_ONLY" = 1 ]; then
  # An unconditional restart is the point: nothing else in this mode changes the pod
  # template, so the alternative is the silent no-op described above. Budget is the cold
  # boot, not the reschedule: `import litellm` alone measures ~53s of page-cache I/O on
  # this node and boot waits on the migrations job, so 180s reports a timeout on a pod
  # that comes up fine minutes later (T-25).
  kt -n "$NS" rollout restart deploy/litellm >/dev/null
  kt -n "$NS" rollout status deploy/litellm --timeout=900s
  # `kubectl exec deploy/litellm` resolves the litellm-migrations pod, not the proxy: the
  # chart labels both with app.kubernetes.io/name=litellm, so the selector is not enough to
  # disambiguate — and the migrations job mounts /callbacks too, so a wrong-pod exec still
  # returns a plausible listing. Pick the running pod owned by a ReplicaSet, name the container.
  POD=$(litellm_proxy_pod kt "$NS")
  echo "=== /callbacks contents on the running proxy pod ($POD; must match deploy/litellm/) ==="
  [ -n "$POD" ] && kt -n "$NS" exec "$POD" -c litellm -- sh -c 'ls -l /callbacks' \
    || echo "could not find a running proxy pod — check 'kubectl --context $CTX -n $NS get pod -l app.kubernetes.io/name=litellm'"
  exit 0
fi

# The wallet gate's bearer, copied across the namespace boundary so the proxy reads a file
# and never an env var: a token in a container's env is printable by whatever the agent runs
# in it, and this pod is the one every model call crosses. Cross-namespace Secret refs do not
# resolve, so it is a copy and not a reference — and the copy is why the mount is declared
# `optional` in values-base.yaml: step 3 legitimately runs before step 5 has minted anything,
# and an unresolvable secret name must not put the proxy in ContainerCreating.
if UGT=$(kt -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.FLEET_USAGE_GATE_TOKEN}' 2>/dev/null | base64 -d) && [ -n "$UGT" ]; then
  kt -n "$NS" create secret generic litellm-usage-gate \
    --from-literal=token="$UGT" --dry-run=client -o yaml | kt apply -f -
  # The value is never printed. A pod that started before this Secret existed needs no restart:
  # kubelet reconciles an `optional` secret volume, so the file appears on the next sync.
  echo "litellm-usage-gate: token synced from fleet-system/fleet-bff-env"
else
  echo "litellm-usage-gate: no FLEET_USAGE_GATE_TOKEN in fleet-system/fleet-bff-env yet — the gate stays dark (reads answer 401, state degrades to unknown) until scripts/50-bff-spa.sh has run"
fi

LFSK=$(kt -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
kt -n "$NS" create secret generic litellm-langfuse-keys \
  --from-literal=LANGFUSE_PUBLIC_KEY=pk-lf-fleet-local \
  --from-literal=LANGFUSE_SECRET_KEY="$LFSK" \
  --from-literal=LANGFUSE_HOST=http://langfuse-web.langfuse.svc.cluster.local:3000 \
  --dry-run=client -o yaml | kt apply -f -

# envVars reaches the immutable litellm-migrations Job too, so an upgrade that changes a
# flag cannot apply it in place — clear_stale_migration_job, sourced above (T-26).
clear_stale_migration_job kt "$NS"

# base BEFORE patch, and both of them. `deploy/gcp/terraform-litellm/helm.tf:83-87` renders
# the cloud release as `values = [base.yaml, overlay]`, so an operator editing base gets
# exactly what they wrote. With the patch alone, `--reuse-values` keeps the release's own
# proxy_config and base is never re-read, so a key added to base reaches the cloud and not
# the sandbox the feature was developed against.
#
# This was measured, not inferred: at revision 29 this release's model_list was 3 rows while
# base had had `laya-decision` for 15 days, and ARC-74's `proxy_config.mcp_servers` — a MAP,
# so no list-replacement rule protects it either — rendered 20 keys on GKE and zero locally.
# Both sides' tests stayed green throughout, because they parse the two YAML files against
# each other rather than asking what a release contains.
#
# What this does NOT change: the patch still wins every conflict it names (it is last), so
# the repeated callback chain, envVars, environmentSecrets, volumes and volumeMounts behave
# as they did. What it DOES make authoritative: base's `image`, `db`, `resources` and
# `replicaCount`. That was checked before flipping it — `merge(base, patch)` and this
# release's live values differ in no path that base omits, so nothing hand-set on kind gets
# reverted. A deliberate one-off override belongs in values-patch.yaml for that reason, and
# the block below prints the resolved image and row set so a surprise is visible, not silent.
helm upgrade --kube-context "$CTX" litellm oci://ghcr.io/berriai/litellm-helm --version 1.109.1 -n "$NS" \
  --reuse-values -f deploy/litellm/values-base.yaml -f deploy/litellm/values-patch.yaml \
  --timeout 15m --wait

echo "=== helm status (authoritative) ==="
helm status --kube-context "$CTX" litellm -n "$NS" | sed -n '1,5p'
kt -n "$NS" rollout status deploy/litellm --timeout=900s
echo "=== langfuse env present on pod ==="
kt -n "$NS" get deploy litellm -o jsonpath='{range .spec.template.spec.containers[0].envFrom[*]}{.secretRef.name}{"\n"}{end}'

# The convergence this run exists to achieve, read back from the release rather than from the
# file it was written from. `helm get values`, not the ConfigMap: with store_model_in_db the
# rendered litellm-config is the chart's own slice and the router's rows live in postgres.
echo "=== release values now carry what base declares ==="
helm --kube-context "$CTX" -n "$NS" get values litellm -o json | python3 -c '
import json, sys
v = json.load(sys.stdin)
pc = v.get("proxy_config") or {}
rows = pc.get("model_list") or []
mcp = pc.get("mcp_servers") or {}
print("  image: %s" % ((v.get("image") or {}).get("tag", "?")))
print("  model_list: %s" % ", ".join(str(r.get("model_name")) for r in rows) or "(none)")
for r in rows:
    lp = r.get("litellm_params") or {}
    n = len(lp.get("cache_control_injection_points") or [])
    print("    %-22s %-46s breakpoints=%d" % (r.get("model_name"), lp.get("model"), n))
print("  mcp_servers: %s" % (", ".join(sorted(mcp)) or "NONE — ARC-74 D did not render"))
if not mcp:
    sys.exit(1)
'