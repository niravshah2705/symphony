#!/usr/bin/env bash
# s08 — seed the four FLEXPRICE-OWNED Secret Manager containers, once.
#
# THE ONE-HOME RULE IN ACTION: fleet-postgres-password is NOT in this list.
# It is created and owned by terraform-litellm (s05 seeds it); the flexprice
# mirror step only READS it into the flexprice-secrets Secret's
# "postgres-password" key (deploy.yml SECRET_KEYS pairs, ~1531). Seeding it
# here would put one credential in two homes — two rotation paths, one audit
# gap. This script asserts that split instead of restating it.
#
# Prereq: s05 (shared password exists), s07 (owner containers created).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s08 — seed flexprice-owned containers (recipes printed; values never minted here)"

FP_OWNED="flexprice-clickhouse-password flexprice-auth-secret flexprice-encryption-key flexprice-api-key-keys"
TENANT="00000000-0000-0000-0000-000000000000"

has_version fleet-postgres-password \
  || die "fleet-postgres-password has no enabled version — s05 owns that seed; run it first (do NOT seed it here)."

for id in $FP_OWNED; do
  if has_version "$id"; then
    echo "  $id — already seeded, keeping it"
    continue
  fi
  case "$id" in
    flexprice-api-key-keys)
      plan_block <<BLOCK
# The tenant->API-key map the flexprice API authenticates against. Only the
# seeded tenant exists; the mirror step greps for it and fails otherwise
# (deploy.yml ~1553). Value = JSON mapping the tenant id to an fk-... key:
printf '%s' '{ "$TENANT": "<fk-... admin key, mint in the flexprice UI once it is up>" }' \\
  | gcloud secrets versions add flexprice-api-key-keys --data-file=/dev/stdin --project $PROJECT
BLOCK
      ;;
    *)
      plan_block <<BLOCK
# <generated>: a random per-purpose value generated ON THE OPERATOR MACHINE
# (e.g. openssl rand -hex 32), stored in a file so it never lands in logs:
gcloud secrets versions add $id --data-file=./$id.txt --project $PROJECT
BLOCK
      ;;
  esac
done

say "recipe notes (flexprice/APPLY.md)"
cat <<'EOF'
  * clickhouse-password / auth-secret / encryption-key: the chart's own
    infra names — one purpose, one container, no reuse of the postgres one.
  * encryption-key rotates = re-encrypt the stored billing rows; treat it as
    immutable until the app supports rotation.
  * api-key-keys must name the SAME tenant id as FLEXPRICE_ENVIRONMENT_ID in
    litellm-fleet-secrets (s05) — one tenant literal across the whole suite.
EOF

paste_block
say "STEP8 OK — after the block: versions list --filter=state:enabled answers >=1 for all four ids."
echo "next: s09-flexprice.sh"
