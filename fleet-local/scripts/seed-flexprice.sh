#!/usr/bin/env bash
# Idempotent Flexprice seed: the plan's two usage meters (ai-llm-token-credits, the
# ai.usage credit carrier + actor-compute-credits for fleet.actor_compute) + plan
# + the three component prices (Platform Fee 0 / AI Usage 1 / Fleet Compute 1 per
# compute credit, all INR, backdated) + wallet-topup/invoice settings + tenant
# spend-alert toggle + FLEXPRICE_PLAN_ID publish to fleet-bff-config. Configuration only.
set -euo pipefail
cd "$(dirname "$0")/.."

FP_BASE=${FP_BASE:-http://api.flexprice.local}
# Fresh-cluster shape: the litellm chart injects these via environmentSecrets
# (secret litellm-fleet-secrets), NOT as Deployment env literals — reading only
# the env produced empty auth and every curl answered HTML into jq
# ("Invalid numeric literal"). Env-literal fallback kept for the old layout.
fp_from_secret() { kubectl -n litellm get secret litellm-fleet-secrets -o jsonpath="{.data.$1}" 2>/dev/null | base64 -d; }
fp_from_deploy_env() { kubectl -n litellm get deploy litellm -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name==\"$1\")].value}" 2>/dev/null; }
FP_KEY=${FP_KEY:-$(fp_from_secret FLEXPRICE_API_KEY || true)}
[ -n "$FP_KEY" ] || FP_KEY=$(fp_from_deploy_env FLEXPRICE_API_KEY || true)
FP_ENV=${FP_ENV:-$(fp_from_secret FLEXPRICE_ENVIRONMENT_ID || true)}
[ -n "$FP_ENV" ] || FP_ENV=$(fp_from_deploy_env FLEXPRICE_ENVIRONMENT_ID || true)
[ -n "$FP_KEY" ] || { echo "no FLEXPRICE_API_KEY (litellm-fleet-secrets / deploy env both empty) — run setup steps 2+3 first" >&2; exit 1; }
PRICE_START=${PRICE_START:-2026-01-01T00:00:00Z}

curlf() { curl -sS --resolve api.flexprice.local:80:127.0.0.1 \
  -H "x-api-key: $FP_KEY" -H "X-Environment-ID: $FP_ENV" -H 'Content-Type: application/json' "$@"; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

curlf -G "$FP_BASE/v1/meters" --data-urlencode 'limit=200' \
  | jq -r '(.meters // .items // [])[] | [.id, .name] | @tsv' > "$tmp/meters.tsv"
cp "$tmp/meters.tsv" "$tmp/metermap.tsv"
meter_id() { awk -F'\t' -v n="$1" '$2==n{print $1; exit}' "$tmp/metermap.tsv"; }
while read -r m; do
  name=$(jq -r '.name' <<<"$m")
  id=$(meter_id "$name")
  if [ -z "$id" ]; then
    id=$(curlf -X POST "$FP_BASE/v1/meters" -d "$m" | jq -r '.id')
    echo "created meter $name -> $id"
    printf '%s\t%s\n' "$id" "$name" >> "$tmp/metermap.tsv"
  else
    echo "exists  meter $name -> $id"
  fi
done < <(jq -c '.[]' deploy/flexprice/meters.json)

PLAN_NAME=$(jq -r '.plan.name' deploy/flexprice/prices-plan.json)
curlf -G "$FP_BASE/v1/plans" --data-urlencode 'limit=200' \
  | jq -r '(.plans // .items // [])[] | [.id, .name] | @tsv' > "$tmp/plans.tsv"
PLAN_ID=$(awk -F'\t' -v n="$PLAN_NAME" '$2==n{print $1; exit}' "$tmp/plans.tsv")
if [ -z "$PLAN_ID" ]; then
  PLAN_ID=$(curlf -X POST "$FP_BASE/v1/plans" -d "$(jq '.plan' deploy/flexprice/prices-plan.json)" | jq -r '.id')
  echo "created plan $PLAN_NAME -> $PLAN_ID"
else
  echo "exists  plan $PLAN_NAME -> $PLAN_ID"
fi

curlf -G "$FP_BASE/v1/prices" --data-urlencode 'limit=200' \
  --data-urlencode "entity_type=PLAN" --data-urlencode "entity_id=$PLAN_ID" \
  | jq -r '(.prices // .items // [])[] | [.id, .display_name] | @tsv' > "$tmp/prices.tsv"
# A price attaches to its meter through the row's own `meter_name` field (a meters.json
# name), so prices-plan.json and meters.json no longer share an index lockstep. A row
# without `meter_name` is the FIXED platform-fee line and is posted without a meter_id.
# A USAGE row whose meter has no id resolves to an empty meter_id and Flexprice rejects
# the create — now a hard failure rather than a "created price X -> null" line.
while read -r p; do
  display=$(jq -r '.display_name' <<<"$p")
  meter_name=$(jq -r '.meter_name // empty' <<<"$p")
  pid=$(awk -F'\t' -v n="$display" '$2==n{print $1; exit}' "$tmp/prices.tsv")
  if [ -z "$pid" ]; then
    if [ -n "$meter_name" ]; then
      mid=$(meter_id "$meter_name")
      [ -n "$mid" ] || { echo "FAILED to create price $display: meter '$meter_name' has no id (prices-plan.json meter_name not covered by meters.json)" >&2; exit 1; }
      p=$(jq --arg meter "$mid" '.meter_id=$meter' <<<"$p")
    fi
    resp=$(curlf -X POST "$FP_BASE/v1/prices" -d "$(jq --arg plan "$PLAN_ID" --arg start "$PRICE_START" \
      'del(.meter_name) | .entity_id=$plan | .start_date=$start' <<<"$p")")
    pid=$(jq -r '.id // empty' <<<"$resp" 2>/dev/null)
    [ -n "$pid" ] || { echo "FAILED to create price $display: $(head -c 300 <<<"$resp")" >&2; exit 1; }
    echo "created price $display -> $pid"
  else
    echo "exists  price $display -> $pid"
  fi
done < <(jq -c '.prices[]' deploy/flexprice/prices-plan.json)

# The three rows above are the whole plan: a FIXED platform fee of 0 (launch month), the
# AI Usage credit line at 1 (1 token credit = 1 credit = ₹1, the ai-llm-token-credits sum),
# and Fleet Compute at 1 per compute credit (the actor-compute-credits sum of
# compute_credits = stream-seconds/100, i.e. the same ₹0.01/second = ₹36/actor-hour, shown
# as ₹1/1 unit like AI Usage). Both USAGE rows are
# INR/MONTHLY because Flexprice refuses a subscription whose plan has no INR/MONTHLY price
# ("No prices match the subscription criteria") and snapshots the plan's prices into the
# subscription's line items AT CREATE TIME — the missing actor-compute line on the old plan
# is what made every usage-invoice call answer 404 ("No subscription line items found for
# matched prices"). The retired ₹83-per-USD `LLM Passthrough Cost (INR)` and the zero-amount
# `LLM Token Credits (INR)` rows stay only on the old "LiteLLM AI Usage — Payg" plan, which
# existing subscriptions keep; a non-zero credit line beside a live USAGE_DEBIT job would
# bill the same credits twice, and fleet-local runs no such job.
# scripts/fixes/t06-flexprice-inr.sh is the legacy-plan repair, not part of this seed.

# The tenant spend-alert toggle is written by the BFF at onboarding
# (clients/flexprice.ts setAlertConfig); the seed never held an alerts file —
# the old echo catted a path that does not exist.

# Wallet configuration, both keys upserted (idempotent, merge-not-clobber):
#  - wallet_topup_config: a fresh environment only carries the USD top-up minimum;
#    without an INR entry the UI's wallet settings read unconfigured (PUT replaces
#    the whole value, so the existing map is echoed back with INR added).
#  - invoice_config.auto_complete_purchased_credit_transaction: the BFF recharges
#    wallets with PURCHASED_CREDIT_INVOICED top-ups (clients/flexprice.ts), which
#    creates the invoice the flow must have; this flag FINALIZES and pays it in one
#    shot. Without it the top-up invoice sits PENDING forever, because this stack
#    runs no payment gateway.
WT_MIN=$(curlf -G "$FP_BASE/v1/settings/wallet_topup_config" | jq -c '(.value.min_topup_amount_per_currency // {}) | .INR = "1"')
curlf -X PUT "$FP_BASE/v1/settings/wallet_topup_config" \
  -d "{\"value\":{\"free_credit_limit_per_transaction\":\"0\",\"min_topup_amount_per_currency\":$WT_MIN}}" >/dev/null \
  && echo "ok    wallet_topup_config (INR min 1)"
INVCFG=$(curlf -G "$FP_BASE/v1/settings/invoice_config" | jq -c '.value | .auto_complete_purchased_credit_transaction = true')
curlf -X PUT "$FP_BASE/v1/settings/invoice_config" -d "{\"value\":$INVCFG}" >/dev/null \
  && echo "ok    invoice_config (auto-complete purchased-credit top-up invoices)"

# The FLEXPRICE_PLAN_ID literal in deploy/bff/configmap.yaml is a placeholder:
# every fresh Flexprice database mints a new plan ID, and the wizard step 2c
# (subscription) 404s on the stale value. Publish the seeded ID into the live
# ConfigMap and bounce the BFF (it reads config at boot only).
CUR=$(kubectl -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEXPRICE_PLAN_ID}' 2>/dev/null || true)
if [ "$CUR" != "$PLAN_ID" ]; then
  kubectl -n fleet-system patch cm fleet-bff-config \
    -p "{\"data\":{\"FLEXPRICE_PLAN_ID\":\"$PLAN_ID\"}}" >/dev/null
  if kubectl -n fleet-system get deploy fleet-bff >/dev/null 2>&1; then
    kubectl -n fleet-system rollout restart deploy/fleet-bff >/dev/null
    kubectl -n fleet-system rollout status deploy/fleet-bff --timeout=3m >/dev/null
    echo "fleet-bff FLEXPRICE_PLAN_ID -> $PLAN_ID (was ${CUR:-<unset>}; BFF restarted)"
  else
    echo "fleet-bff-config FLEXPRICE_PLAN_ID -> $PLAN_ID (no deploy yet; 50-bff-spa will pick it up)"
  fi
else
  echo "fleet-bff-config FLEXPRICE_PLAN_ID already $PLAN_ID"
fi
echo "SEED OK plan=$PLAN_ID"