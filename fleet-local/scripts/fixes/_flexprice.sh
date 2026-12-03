#!/usr/bin/env bash
# Where the Flexprice admin credentials and the seeded plan id actually live, so a
# repair script reads the cluster instead of a copy that can go stale.
#
# Two silent failures this replaces:
#   * Reading the key from the litellm Deployment env. On a chart-installed litellm
#     those values come from Secret/litellm-fleet-secrets via environmentSecrets, so the
#     env lookup returns empty — and curl then sends `x-api-key:` with nothing in it.
#     Flexprice answers 401 as HTML, which reaches jq as "Invalid numeric literal":
#     a broken auth path that looks like a broken parser.
#   * Hardcoding the plan id. deploy/bff/configmap.yaml carries a placeholder, and
#     scripts/seed-flexprice.sh patches the real id into fleet-bff-config after each
#     fresh Flexprice database mints one. A hardcoded copy 404s on
#     POST /v1/subscriptions once the database is re-seeded — the BFF reads the live
#     value, so the script must too.
#
# Usage:
#   source "$(dirname "$0")/_flexprice.sh"
#   resolve_flexprice          # sets FP_KEY FP_ENV FP_PLAN API H R
#   curl -sS "${R[@]}" -H "x-api-key: $FP_KEY" "${H[@]}" "$API/v1/plans/$FP_PLAN"
#
# FP_KEY is never echoed. Override any of it with FP_KEY / FP_ENV / FP_PLAN / FP_BASE.

resolve_flexprice() {
  local ctx=${KCTX:-kind-flexprice-local}

  _fp_from_secret() {
    kubectl --context "$ctx" -n litellm get secret litellm-fleet-secrets \
      -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d
  }
  _fp_from_deploy_env() {
    kubectl --context "$ctx" -n litellm get deploy litellm \
      -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name==\"$1\")].value}" 2>/dev/null
  }

  FP_KEY=${FP_KEY:-$(_fp_from_secret FLEXPRICE_API_KEY)}
  [ -n "$FP_KEY" ] || FP_KEY=$(_fp_from_deploy_env FLEXPRICE_API_KEY)
  FP_ENV=${FP_ENV:-$(_fp_from_secret FLEXPRICE_ENVIRONMENT_ID)}
  [ -n "$FP_ENV" ] || FP_ENV=$(_fp_from_deploy_env FLEXPRICE_ENVIRONMENT_ID)
  if [ -z "$FP_KEY" ]; then
    echo "no FLEXPRICE_API_KEY (Secret/litellm-fleet-secrets and the litellm deploy env are both empty) — run setup steps 2+3" >&2
    return 1
  fi

  FP_PLAN=${FP_PLAN:-$(kubectl --context "$ctx" -n fleet-system get cm fleet-bff-config \
    -o jsonpath='{.data.FLEXPRICE_PLAN_ID}' 2>/dev/null)}
  if [ -z "$FP_PLAN" ]; then
    echo "no FLEXPRICE_PLAN_ID in cm/fleet-bff-config — run scripts/seed-flexprice.sh" >&2
    return 1
  fi

  API=${FP_BASE:-http://api.flexprice.local}
  H=(-H "x-api-key: $FP_KEY" -H "X-Environment-ID: $FP_ENV" -H 'content-type: application/json')
  R=(--resolve api.flexprice.local:80:127.0.0.1)
}
