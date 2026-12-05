#!/usr/bin/env bash
# T-06: ensure the seeded Flexprice plan has an INR usage price so INR/MONTHLY
# subscriptions validate ("No prices match the subscription criteria" otherwise).
# Idempotent: skips if the plan already carries an INR price.
#
# scripts/seed-flexprice.sh creates this price as part of the seed, so this script is the
# repair for a plan that predates the seed or lost its INR line. Both read the plan id and
# credentials from the cluster via _flexprice.sh — never a literal.
#
# The line moved off `LLM Passthrough Cost (untagged)` and onto the token-credit meter,
# because that meter is what the ai.usage event now prices: the gateway's `response_cost` is
# credits after cost_margin_config, so an INR row on the retired USD field either bills
# nothing (the field is gone) or ₹83 per credit (the old amount, reinterpreted). AMOUNT is
# therefore 0 by default — the per-run debit job (USAGE_DEBIT_ENABLED) is what moves the
# wallet, and a non-zero amount here beside a live debit job double-charges the same tokens.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/fixes/_flexprice.sh

resolve_flexprice
PLAN_ID=$FP_PLAN
AMOUNT=${AMOUNT:-0}                                       # ₹ per token credit; 0 = invoice mirror only

# The INR line meters the credit field, so it must point at the credit meter of THIS
# database. A meter id copied from another cluster resolves to nothing and the price is
# created against a meter that collects no events — silently unbilled.
METER_NAME=${METER_NAME:-ai-llm-token-credits}
METER_ID=${METER_ID:-$(curl -sS "${R[@]}" -G "$API/v1/meters" "${H[@]}" \
  --data-urlencode 'limit=200' | jq -r '(.meters // .items // [])[]
    | select(.name=="'"$METER_NAME"'") | .id' | head -1)}
if [ -z "$METER_ID" ]; then
  echo "no meter named '$METER_NAME' — run scripts/seed-flexprice.sh first" >&2
  exit 1
fi

if curl -sS "${R[@]}" "$API/v1/plans/$PLAN_ID" "${H[@]}" | grep -q '"currency":"inr"'; then
  echo "INR price already present on $PLAN_ID — nothing to do"; exit 0
fi

curl -sS "${R[@]}" -X POST "$API/v1/prices" "${H[@]}" -d "{
  \"display_name\": \"LLM Token Credits (INR)\",
  \"type\": \"USAGE\",
  \"entity_type\": \"PLAN\",
  \"entity_id\": \"$PLAN_ID\",
  \"currency\": \"INR\",
  \"amount\": \"$AMOUNT\",
  \"billing_period\": \"MONTHLY\",
  \"billing_period_count\": 1,
  \"billing_model\": \"PACKAGE\",
  \"billing_cadence\": \"RECURRING\",
  \"invoice_cadence\": \"ARREAR\",
  \"meter_id\": \"$METER_ID\",
  \"transform_quantity\": {\"divide_by\": 1},
  \"start_date\": \"2026-10-31T00:00:00.000Z\"
}" | jq -c '{id, currency, amount, status}'
echo "INR price created on $PLAN_ID"
