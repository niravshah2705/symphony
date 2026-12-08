#!/usr/bin/env bash
# fleet-gcp — shared helpers for scripts/setup/sNN-*.sh.
#
# THE CONTRACT: these scripts mutate NOTHING cloud-side. Read-only probes
# execute so every skip-guard reports live facts; every mutating command is
# printed verbatim for the operator to paste. That asymmetry with
# fleet-local/scripts/setup (which applies by default) is deliberate: one
# wrong -target against the shared cloud state is billable and irrecoverable,
# so the automation stops at the print.
#
# Helpers:
#   say/warn/die      — same visual language as fleet-local; die names the fix.
#   CTX + kc          — kubectl pinned to the fleet cluster, never "current".
#   probe             — executes a READ-ONLY command (gcloud describe, kubectl
#                       get, versions list, terraform init/state/output).
#   plan              — prints one mutating command, verbatim, and records it.
#   plan_block        — same for a multi-command step (heredoc body), so the
#                       paste order is preserved.
#   paste_block       — reprints everything the step planned as one contiguous
#                       fenced block at the end.
# Secrets rule (mirrors fleet-local and both APPLY.md files): no value is ever
# minted, read into a variable that is printed, or echoed — recipes print with
# placeholders instead.
set -euo pipefail

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31mxx %s\033[0m\n' "$*" >&2; exit 1; }

# ---- identities (defaults match the litellm_reconcile/flexprice_reconcile
# ---- env blocks in .github/workflows/deploy.yml; never hardcode a project)
PROJECT="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
[ -n "$PROJECT" ] || die "no project: export PROJECT_ID=<id> or run 'gcloud config set project <id>' (CI reads vars.GCP_PROJECT_ID)."
REGION="${REGION:-asia-south1}"
ZONE="${ZONE:-asia-south1-a}"
CLUSTER="${CLUSTER:-${SUBSTRATE_CLUSTER_NAME:-substrate-multitenant}}"
AR_HOST="${REGION}-docker.pkg.dev"
BUCKET="${TF_STATE_BUCKET:-${PROJECT}-tfstate}"
CTX="${KUBE_CONTEXT:-gke_${PROJECT}_${ZONE}_${CLUSTER}}"
kc() { kubectl --context "$CTX" "$@"; }

# ---- plan: the single choke point for everything mutating. Nothing here
# ---- executes; the recorded lines are reprinted by paste_block at exit.
PLAN_FILE="$(mktemp -d)/plan.sh"; : >"$PLAN_FILE"; chmod 700 "$PLAN_FILE"
trap 'rm -f "$PLAN_FILE"' EXIT
plan()       { printf '  \033[1;32m$\033[0m %s\n' "$*"; printf '%s\n' "$*" >>"$PLAN_FILE"; }
plan_block() {
  # Usage: plan_block <<'BLOCK' ... BLOCK   — body lines print verbatim.
  while IFS= read -r line; do
    printf '  \033[1;32m$\033[0m %s\n' "$line"
    printf '%s\n' "$line" >>"$PLAN_FILE"
  done
}
paste_block() {
  [ -s "$PLAN_FILE" ] || { say "nothing to run — every check already passed"; return 0; }
  say "paste block for this step (in order, from the stated directory)"
  printf '%s\n' '------8<------'
  while IFS= read -r line; do printf '%s\n' "$line"; done <"$PLAN_FILE"
  printf '%s\n' '------8<------'
}

# ---- probe: read-only commands execute. Never pass a mutating verb here.
probe() { "$@"; }

# Terraform roots, in apply order (terraform-litellm/APPLY.md §1).
tf_init() {
  # init reads remote state and writes only the local .terraform/ directory;
  # it is what unlocks the state-list / output probes the skip-guards need.
  local dir="$1" prefix="$2"
  printf '  \033[1;34mi\033[0m terraform init (%s @ %s)\n' "$prefix" "$dir"
  ( cd "deploy/gcp/$dir" && terraform init -input=false \
      -backend-config="bucket=$BUCKET" -backend-config="prefix=$prefix" ) >/dev/null \
    || die "terraform init failed in deploy/gcp/$dir — is the state bucket '$BUCKET' reachable and the prefix '$prefix' correct?"
}
tf_state_count() {
  local dir="$1"
  ( cd "deploy/gcp/$dir" && terraform state list 2>/dev/null | wc -l | tr -d ' ' )
}

# gh repo variables (what CI reads; operator sets these once).
gh_var() { gh api -H "Accept: application/vnd.github+json" \
  "repos/${REPO:?export REPO=owner/repo}/actions/variables/$1" --jq .value 2>/dev/null || true; }

# SM container has >=1 enabled version? (reads the version list, never values)
has_version() {
  gcloud secrets versions list "$1" --project "$PROJECT" --filter='state:enabled' \
    --format='value(name)' 2>/dev/null | grep -q .
}
