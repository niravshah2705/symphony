#!/usr/bin/env bash
# s05 — seed the three litellm-owned Secret Manager containers ONCE.
#
# WHAT IS PRINTED vs RUN: enabled-version presence is probed live, and a
# container that already has a version is skipped ("already seeded — keeping
# it" — rotation is deliberately out of scope, APPLY.md). The seeding commands
# themselves are printed as recipes with placeholders; this script NEVER mints,
# reads, or prints a secret value (APPLY.md §2: terraform declares names, the
# material is the operator's).
#
# Formats that are contract, not taste (litellm_reconcile mirror step,
# fleet-local/scripts/setup/s03-litellm.sh, APPLY.md §2):
#   fleet-postgres-password  = the EXACT password already in the running DB
#                              (reuse, never a fresh random — a new value and
#                              the retained PGDATA hash disagree, and the pod
#                              then crashloops on auth while /health stays up).
#   litellm-masterkey        = sk-<48 hex>              (sk- prefix required)
#   LITELLM_SALT_KEY         = sk-salt-<64 hex>, STABLE (rotate = orphan every
#                              sealed BYOK credential in the litellm DB)
#   no trailing newline      = jq -j, not jq -r
#
# Prereq: s04 (the containers must exist to receive versions).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s05 — seed litellm Secret Manager containers (recipes printed, values never minted here)"

FLEET_KEYS="OPENROUTER_API_KEY FLEXPRICE_API_KEY FLEXPRICE_API_URL FLEXPRICE_ENVIRONMENT_ID LITELLM_SALT_KEY"
TENANT="00000000-0000-0000-0000-000000000000"

seeded=0; todo=0
check() { if has_version "$1"; then echo "  $1 — already seeded, keeping it"; seeded=$((seeded+1)); else echo "  $1 — NO enabled version"; todo=$((todo+1)); return 1; fi; }

# --- 1/3 fleet-postgres-password ------------------------------------------------
if check fleet-postgres-password; then :; else
  plan_block <<'BLOCK'
# Reuse the password the live shared DB already runs on (the same value
# flexprice's in-cluster Secret carries). Verify by hash BEFORE adding, so a
# wrong seed cannot become the next CreateContainerConfigError mystery:
LIVE_HASH=$(kubectl -n shared-stores get secret shared-postgres-credentials \
  -o jsonpath='{.data.postgres-password}' | base64 -d | shasum -a 256 | cut -d' ' -f1)
CAND_HASH=$(printf '%s' "$PG_PASSWORD" | shasum -a 256 | cut -d' ' -f1)
[ "$LIVE_HASH" = "$CAND_HASH" ] || { echo "MISMATCH — do not seed"; exit 1; }
printf '%s' "$PG_PASSWORD" | gcloud secrets versions add fleet-postgres-password \
  --data-file=/dev/stdin --project "$PROJECT_ID"
BLOCK
fi

# --- 2/3 litellm-masterkey ------------------------------------------------------
if check litellm-masterkey; then :; else
  plan_block <<'BLOCK'
# <generated> = sk- then 48 hex, e.g. "sk-$(openssl rand -hex 24)" — generate
# it on the operator machine, keep it out of shell history (read from a file):
gcloud secrets versions add litellm-masterkey --data-file=./masterkey.txt --project "$PROJECT_ID"
BLOCK
fi

# --- 3/3 litellm-fleet-secrets --------------------------------------------------
if check litellm-fleet-secrets; then :; else
  plan_block <<BLOCK
# The JSON shape is a contract (litellm-infra.test.js pins this key list, and
# the mirror step fails per-key by name if one is empty). Build with jq so no
# value lands on argv; FLEXPRICE_API_KEY is the INGEST-plane key, and
# LITELLM_SALT_KEY (sk-salt- + 64 hex) must never change once sealed creds exist:
jq -jn --arg or_key "<OPENROUTER_API_KEY>" --arg fk "<flexprice-api-key-ingest value>" \
  --arg url "http://flexprice-api.flexprice.svc.cluster.local" \
  --arg env "$TENANT" --arg salt "<sk-salt-64hex, STABLE>" '
  {OPENROUTER_API_KEY: \$or_key, FLEXPRICE_API_KEY: \$fk,
   FLEXPRICE_API_URL: \$url, FLEXPRICE_ENVIRONMENT_ID: \$env,
   LITELLM_SALT_KEY: \$salt}' \
  | gcloud secrets versions add litellm-fleet-secrets --data-file=/dev/stdin --project "\$PROJECT_ID"
BLOCK
fi

say "format guards (why the recipes look the way they do)"
cat <<'EOF'
  * jq -j / printf '%s' — a trailing \n in an API key is invisible in every
    log and reads upstream as an invalid credential (APPLY.md §2).
  * OPENROUTER_API_KEY: seed a key you are willing to rotate afterwards if it
    ever transits a chat/ticket; and NO cloud container exists for the
    LiteLLM management key — that stays local-only (README).
  * FLEXPRICE_ENVIRONMENT_ID is the single seeded tenant id — it must equal
    the tenant key inside flexprice-api-key-keys (s08) or every call 401s.
EOF

echo
echo "  skipped (already seeded): $seeded   needing a seed: $todo"
paste_block
say "STEP5 OK — after running the block: 'gcloud secrets versions list <id> --filter=state:enabled' shows >=1 for all three."
echo "next: s06-litellm.sh"
