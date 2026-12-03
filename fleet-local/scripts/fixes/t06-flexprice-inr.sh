#!/usr/bin/env bash
# T-06: ensure the seeded Flexprice plan has an INR usage price so INR/MONTHLY
# subscriptions validate ("No prices match the subscription criteria" otherwise).
# Idempotent: skips if the plan already carries an INR price.
#
# scripts/seed-flexprice.sh creates this price as part of the seed, so this script is the
# repair for a plan that predates the seed or lost its INR line. Both read the plan id and
# credentials from the cluster via _flexprice.sh — never a literal.
set -euo pipefail
cd "$(dirname "$0")/../.."
source scripts/fixes/_flexprice.sh

resolve_flexprice
PLAN_ID=$FP_PLAN
AMOUNT=${AMOUNT:-83}                                      # USD x 1.10 margin at ~INR 83/USD

# The INR line meters passthrough cost, so it must point at the passthrough meter of THIS
# database. A meter id copied from another cluster resolves to nothing and the price is
# created against a meter that collects no events — silently unbilled.
METER_ID=${METER_ID:-$(curl -sS "${R[@]}" -G "$API/v1/meters" "${H[@]}" \
  --data-urlencode 'limit=200' | jq -r '(.meters // .items // [])[]
    | select(.name=="LLM Passthrough Cost (untagged)") | .id' | head -1)}
if [ -z "$METER_ID" ]; then
  echo "no meter named 'LLM Passthrough Cost (untagged)' — run scripts/seed-flexprice.sh first" >&2
  exit 1
fi

if curl -sS "${R[@]}" "$API/v1/plans/$PLAN_ID" "${H[@]}" | grep -q '"currency":"inr"'; then
  echo "INR price already present on $PLAN_ID — nothing to do"; exit 0
fi

curl -sS "${R[@]}" -X POST "$API/v1/prices" "${H[@]}" -d "{
  \"display_name\": \"LLM Passthrough Cost (INR)\",
  \"type\": \"USAGE\",
  \"entity_type\": \"PLAN\",
  \"entity_id\": \"$PLAN_ID\",
  \"currency\": \"INR\",
  \"amount\": \"$AMOUNT\",
  \"billing_period\": \"MONTHLY\",
  \"billing_period_count\": 1,
  \"billing_model\": \"FLAT_FEE\",
  \"billing_cadence\": \"RECURRING\",
  \"invoice_cadence\": \"ARREAR\",
  \"meter_id\": \"$METER_ID\",
  \"transform_quantity\": {\"divide_by\": 1},
  \"start_date\": \"2026-10-31T00:00:00.000Z\"
}" | jq -c '{id, currency, amount, status}'
echo "INR price created on $PLAN_ID"
