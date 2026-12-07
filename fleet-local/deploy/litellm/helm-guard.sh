# Shared helm-upgrade guard for the litellm release. One function, two writers
# (scripts/setup/s03-litellm.sh and scripts/30-litellm.sh) — the same reason
# callback-files.sh exists: a trap handled in only one of them reappears in the other.
#
# Why this is needed before ANY upgrade that changes envVars:
# litellm-helm renders the `envVars` map into TWO workloads — the proxy Deployment and the
# litellm-migrations Job (its pod template carries the same env, e.g. FLEXPRICE_CREDIT_SCALE
# and the TOPIC_GUARDRAIL_* flags). Kubernetes makes Job.spec.template immutable, so the
# apply fails with:
#
#   Error: UPGRADE FAILED: server-side apply failed for object litellm/litellm-migrations
#   batch/v1, Kind=Job: Job.batch "litellm-migrations" is invalid: spec.template: ...: field
#   is immutable
#
# and it fails AFTER the Deployment has already been patched. The consequences are both
# misleading: `helm -n litellm list` says `failed` while the running pods carry the new
# values, and the release is left mid-apply. TROUBLESHOOTING.md T-26.
#
# Deleting the finished one-shot job is safe: the chart recreates it on this upgrade and the
# prisma migration it runs is idempotent. A job that did NOT succeed is left alone — a
# failed or still-running migration is a real problem, and cancelling it to make a deploy
# script green is exactly the wrong trade.
#
# Usage:
#   source deploy/litellm/helm-guard.sh
#   clear_stale_migration_job kubectl litellm
#   helm upgrade ...
clear_stale_migration_job() {
  local kc="${1:?usage: clear_stale_migration_job <kubectl> <namespace>}"
  local ns="${2:?usage: clear_stale_migration_job <kubectl> <namespace>}"
  local succeeded
  succeeded="$("$kc" -n "$ns" get job "${ns}-migrations" -o jsonpath='{.status.succeeded}' 2>/dev/null || true)"
  if [ "$succeeded" = 1 ]; then
    printf '=== deleting completed %s-migrations job: Job.spec.template is immutable and the\n' "$ns"
    printf '    chart renders envVars into it, so helm cannot upgrade it in place (T-26) ===\n'
    "$kc" -n "$ns" delete job "${ns}-migrations"
  fi
}

# The second trap when operating on this release from the CLI: litellm-helm labels BOTH the
# proxy pod and the litellm-migrations pod app.kubernetes.io/name=litellm, so
#
#   kubectl -n litellm logs deploy/litellm -c litellm
#
# resolves to whichever pod kubectl picks first and fails with
#   "container litellm is not valid for pod litellm-migrations-xxxxx out of: prisma-migrations"
# — while a bare `exec deploy/litellm -- sh -c 'ls /callbacks'` can succeed against the WRONG
# pod, since the migrations job mounts /callbacks too. That reads as "the callback is not
# mounted" or "the log line is missing" when the target was simply the wrong pod.
#
# The proxy is the only one of the two owned by a ReplicaSet, so filter on the owner kind.
# The path must be `.metadata.ownerReferences`: kubectl's jsonpath has no error for a
# mis-scoped filter, it just selects nothing, and an empty pod name reads as "no proxy pod".
#
# Usage: POD=$(litellm_proxy_pod kubectl litellm); kubectl -n litellm logs "$POD" -c litellm
litellm_proxy_pod() {
  local kc="${1:?usage: litellm_proxy_pod <kubectl> <namespace>}"
  local ns="${2:?usage: litellm_proxy_pod <kubectl> <namespace>}"
  "$kc" -n "$ns" get pods -l app.kubernetes.io/name=litellm \
    --field-selector=status.phase=Running -o \
    'jsonpath={range .items[?(@.metadata.ownerReferences[0].kind=="ReplicaSet")]}{.metadata.name}{"\n"}{end}' | head -1
}
