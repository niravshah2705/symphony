#!/usr/bin/env bash
# s01 — one-time project bootstrap. DELEGATES deploy/gcp/bootstrap.sh unchanged.
#
# WHY A DELEGATE AND NOT A COPY: bootstrap.sh is already idempotent and owns the
# whole bootstrap layer (APIs, tfstate bucket, gh-deployer SA + roles + WIF,
# Secret Manager seeds, gh repo vars/secrets, and the `terraform import` of the
# seeded secrets so the first push deploys cleanly). Reimplementing it here
# would create a second bootstrap with divergent seeds. This step only prints
# the invocation and pre-checks the inputs it reads.
#
# Prereq: a GCP project with a billing account linked (bootstrap cannot do
# that), and `gh auth login` for the target repo.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s01 — bootstrap the project (delegates deploy/gcp/bootstrap.sh)"

[ -n "${REPO:-}" ] || die "export REPO=owner/repo first — bootstrap.sh writes the gh variables/secrets under that repo."
probe gh auth status >/dev/null 2>&1 || die "gh is not authenticated for $REPO — run 'gh auth login'."

# Read-only view of what bootstrap.sh expects from the environment.
say "environment bootstrap.sh will use (unset entries take its documented defaults)"
for v in REGION SPA_BUCKET TF_STATE_BUCKET FIRESTORE_LOCATION SPA_ORIGIN \
         GOOGLE_ANALYTICS_MEASUREMENT_ID LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY \
         EMAIL_SMTP_HOST EMAIL_FROM; do
  val="${!v:-}"
  case "$v" in *KEY*|*PASSWORD*) [ -n "$val" ] && printf '  %-32s <set, not printed>\n' "$v" || printf '  %-32s <unset>\n' "$v" ;;
                    *)            printf '  %-32s %s\n' "$v" "${val:-<default>}" ;;
  esac
done

plan "# from the repo root — takes several minutes; re-runnable (idempotent)"
plan "PROJECT_ID=$PROJECT REPO=$REPO ./deploy/gcp/bootstrap.sh"

say "three things bootstrap.sh cannot do (its own header says so)"
cat <<'EOF'
  1. Link a BILLING account to the project (console).
  2. Firebase console -> Authentication -> enable Google sign-in
     (creates the OAuth client; no API exists for it).
  3. DNS for the marketing domain (registrar CNAME). See docs/SEO_AEO.md.
EOF

say "STEP1 OK — after running the block: 'gsutil ls -b gs://$PROJECT-tfstate' answers, and 'gh variable list' shows the bootstrap variables."
echo "next: s02-cluster-creds.sh"
