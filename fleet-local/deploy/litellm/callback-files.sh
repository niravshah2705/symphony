#!/usr/bin/env bash
# Single source of truth for the contents of ConfigMap/litellm-callback — the
# /callbacks directory the LiteLLM proxy imports at boot.
#
# Two scripts write this one ConfigMap: scripts/setup/s03-litellm.sh (fresh
# install) and scripts/30-litellm.sh (patch an existing release, including
# --callbacks-only). They used to carry independent --from-file lists, and both
# comments still describe the hazard: a file added to one and not the other means
# re-running the quiet script reverts the callback set, and the proxy comes up
# pricing from nothing or with a hook missing entirely. Sharing the list, plus a
# check that every source exists, is what actually prevents that.
#
# Nothing here restarts the pod. litellm-helm's checksum/config hashes
# configmap-litellm.yaml only, never litellm-callback, so after changing a file in
# this list run `scripts/30-litellm.sh --callbacks-only` to bounce the proxy —
# otherwise kubelet refreshes the mounted file while the running process keeps its
# already-imported modules and the edit is invisible.
#
# Usage, from the fleet-local root:
#   . deploy/litellm/callback-files.sh
#   sync_litellm_callbacks kc litellm      # $1 = kubectl binary or shell function
#
# Paths are relative to the fleet-local root, which is why credit-rates.yaml
# reaches up into the repo's own deploy/billing: the callback must price every call
# from the SAME card the orchestrator uses, and a Python copy of the rates would be
# a fourth rate table.
callback_file_specs() {
  cat <<'SPEC'
flexprice_callback.py=deploy/litellm/flexprice_callback.py
fleet_metadata.py=deploy/litellm/fleet_metadata.py
fleet_identity.py=deploy/litellm/fleet_identity.py
credit_rates.py=deploy/litellm/credit_rates.py
topic_guardrail.py=deploy/litellm/topic_guardrail.py
topic-policy.json=deploy/litellm/topic-policy.json
usage_guardrail.py=deploy/litellm/usage_guardrail.py
credit-rates.yaml=../deploy/billing/credit-rates.yaml
SPEC
}

sync_litellm_callbacks() {
  local kubectl_bin="$1" ns="$2" spec source
  local -a args=()
  while IFS= read -r spec; do
    [ -n "$spec" ] || continue
    source="${spec#*=}"
    if [ ! -f "$source" ]; then
      printf 'litellm-callback: source file missing: %s\n' "$source" >&2
      printf '  (refusing to write a ConfigMap with a dropped callback)\n' >&2
      return 1
    fi
    args+=(--from-file="$spec")
  done < <(callback_file_specs)
  "$kubectl_bin" -n "$ns" create configmap litellm-callback \
    "${args[@]}" --dry-run=client -o yaml | "$kubectl_bin" apply -f -
}
