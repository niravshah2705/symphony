#!/usr/bin/env bash
# s12 — seed the TELEMETRY-plane Secret Manager containers, once.
#
# Prerequisite of deploy.yml's `reconcile telemetry plane (gke)` job, whose
# "Mirror the Secret Manager values into the cluster" step only READS Secret
# Manager and fails closed. Terraform declares the container names and never a
# value (an operator with container.admin could otherwise read secrets out of
# state), so on a fresh project the containers exist empty and the mirror dies
# — exactly the 2026-12-08 failure this script exists to prevent.
#
# The half-pair trap is why both grafana ids seed together: Grafana reads
# admin-user and admin-password from the ONE k8s Secret grafana-admin-password,
# so a populated password with an empty user is "pod starts, refuses every
# login" — healthy probes, unusable UI (APPLY.md §2, §7).
#
# Prereq: s01 (project + containers may exist via the observability root's
# bootstrap or CI's ensure step). Independent of s03-s09.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s12 — seed telemetry-plane containers (recipes printed; values never minted here)"

GRAFANA_OWNED="grafana-admin-user grafana-admin-password"
JUDGE_OWNED="agentevals-judge-openai-api-key"

u=0; p=0
has_version grafana-admin-user     && u=1 || true
has_version grafana-admin-password && p=1 || true
case "$u$p" in
  11) echo "  grafana pair — already seeded, keeping it" ;;
  10) warn "grafana-admin-user seeded but grafana-admin-password is EMPTY — half pair: the pod starts and refuses every login. Seed the other half below." ;;
  01) warn "grafana-admin-password seeded but grafana-admin-user is EMPTY — half pair, same failure. Seed the other half below." ;;
  *)  plan_block <<'BLOCK'
# Both grafana keys land in the one k8s Secret the deployment references, so
# seed them together. User is the login name (operator's choice; "admin" is the
# conventional default). Password generated locally, written to a 0600 file,
# never echoed:
printf '%s' 'admin' | gcloud secrets versions add grafana-admin-user --data-file=- --project $PROJECT
openssl rand -base64 24 | tee /dev/tty >./grafana-admin-password.txt && chmod 600 ./grafana-admin-password.txt
gcloud secrets versions add grafana-admin-password --data-file=./grafana-admin-password.txt --project $PROJECT
# (record the printed password in your vault, then shred -u ./grafana-admin-password.txt)
BLOCK
      ;;
esac

# The judge container is only read when the plane runs with agentevals enabled
# (repo variable, not a dispatch input — deploy.yml ~2426). Unreadable variable
# is not a reason to skip the recipe; print it unless the variable says false.
judge="$( [ -n "${REPO:-}" ] && gh_var OBSERVABILITY_AGENTEVALS_ENABLED || true )"
if has_version "$JUDGE_OWNED"; then
  echo "  $JUDGE_OWNED — already seeded, keeping it"
elif [ "$judge" = "false" ]; then
  echo "  $JUDGE_OWNED — not needed: OBSERVABILITY_AGENTEVALS_ENABLED=false (seed it before you flip that flag)"
else
  plan_block <<BLOCK
# Only required while OBSERVABILITY_AGENTEVALS_ENABLED is true; the mirror step
# otherwise skips it. An empty value is the silent failure: the judge boots with
# an empty OPENAI_API_KEY and scores nothing (APPLY.md §7).
printf '%s' '<sk-proj-... OpenRouter/OpenAI key>' | gcloud secrets versions add $JUDGE_OWNED --data-file=- --project \$PROJECT
BLOCK
fi

say "recipe notes (deploy/gcp/terraform-observability/APPLY.md §2, §7)"
cat <<'EOF'
  * One home per credential: these two ids belong to the telemetry plane only —
    the mirror copies them into the in-cluster grafana-admin-password Secret;
    nothing else reads the containers.
  * Rotation: add a new version and disable the old one; the mirror takes
    `latest` enabled, so the next reconcile propagates it. Grafana stores its
    own bcrypt hash after first login — changing this Secret afterwards does
    NOT reset an existing admin password; it only seeds first boot.
EOF

paste_block
say "STEP12 OK — after the block: versions list --filter=state:enabled answers >=1 for the grafana pair (and the judge id, if agentevals is on)."
echo "then re-run: gh workflow run deploy.yml (the telemetry job converges on its own)"
