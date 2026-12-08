#!/usr/bin/env bash
# s10 — the app root (gateway, orchestrator, Cloud Run, SPA): DELEGATES to
# deploy/gcp/deploy.sh unchanged. Independent of s03-s09 — runnable any time
# after s01; it owns the ai-fleet/gcp state prefix and nothing else does.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s10 — app root via deploy/gcp/deploy.sh (delegated)"

probe gcloud storage ls -b "gs://$BUCKET" >/dev/null 2>&1 \
  || die "state bucket gs://$BUCKET is missing — run s01 (bootstrap.sh creates it)."

plan "# from the repo root — idempotent; builds images, stages SM versions, applies prefix ai-fleet/gcp"
plan "PROJECT_ID=$PROJECT SPA_BUCKET=${PROJECT}-aifleet-spa TF_STATE_BUCKET=$BUCKET ./deploy/gcp/deploy.sh"
plan "# (TF_STATE_PREFIX defaults to ai-fleet/gcp; IMAGE_TAG defaults to the git short SHA)"

paste_block
say "STEP10 OK — after the block: 'gcloud run services list' shows the fleet services at the new revision."
echo "next: s11-verify.sh"
