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
# The map the flexprice API authenticates against — and it is keyed by the
# sha256 of the RAW key, because the server hashes x-api-key and looks the
# digest up (values/base.yaml:547). A map keyed by tenant id instead, which is
# what the container name suggests, authenticates nothing: every call answers
# 401 with the stack entirely healthy. Shape and reasoning: README "Where the
# keys come from". \$FK is the same raw value that goes into
# litellm-fleet-secrets.FLEXPRICE_API_KEY (s05); the mirror step fails the job
# unless every entry key is such a digest and names the active default tenant
# (deploy.yml ~1994).
FK='<fk-... key, from deploy/flexprice/.env or minted in the flexprice UI>'
printf '%s' "{ \"\$(printf '%s' "\$FK" | shasum -a 256 | cut -d' ' -f1)\": {\"tenant_id\": \"$TENANT\", \"user_id\": \"$TENANT\", \"name\": \"fleet-ingest\", \"is_active\": true} }" \\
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
