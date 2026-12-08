#!/usr/bin/env bash
# s03 — terraform-substrate-gke: the cluster and everything GKE-native.
# Source of truth: .github/workflows/deploy.yml job gke_reconcile
# (env ~line 1012-1021, bounds ~1058-1100, plan vars ~1206-1215, destroy gate
# ~1260) and deploy/gcp/terraform-substrate-gke/APPLY.md (§1-§4).
#
# The bounds read-back is the step people skip and must not: the
# substrate-cluster-power workflow parks node pools at min=0 to stop the
# cluster, and a reconcile that applies the MODULE default silently starts the
# nodes back up (and pays for them). Read live bounds, pass them back.
#
# Prereq: s01 (state bucket, SA). Nothing here mutates — plan+apply are printed.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s03 — reconcile terraform-substrate-gke (plan + apply printed)"

tf_init terraform-substrate-gke substrate/gke
N="$(tf_state_count terraform-substrate-gke)"
if [ "$N" -lt 1 ]; then
  say "remote state at gs://$BUCKET/substrate/gke is empty — greenfield first apply; everything in plan is a create."
else
  echo "  state holds $N resources"
fi

say "read live autoscaling bounds (executes — read-only; deploy.yml:1058-1100)"
read_pool() { # <pool> -> echoes "min max", or "" when the pool is absent
  local p="$1" j
  [ -n "$p" ] || return 0
  j="$(gcloud container node-pools describe "$p" --cluster "$CLUSTER" \
        --location "$ZONE" --project "$PROJECT" --format json 2>/dev/null)" || return 0
  printf '%s %s' "$(jq -r '.autoscaling.minNodeCount // .initialNodeCount // 0' <<<"$j")" \
                  "$(jq -r '.autoscaling.maxNodeCount // .initialNodeCount // 1' <<<"$j")"
}
SUB_POOL="${SUBSTRATE_NODE_POOL:-$(gh_var SUBSTRATE_NODE_POOL)}"   # CI reads vars.SUBSTRATE_NODE_POOL
T="$(read_pool substrate-node-pool)";   { [ -n "$T" ] && echo "  tenant pool    min/max: $T"; } || echo "  tenant pool not found yet — module defaults stay in plan"
S="$(read_pool "$SUB_POOL")"; { [ -n "$S" ] && echo "  substrate pool   min/max: $S"; } || echo "  substrate pool not named/set — skipped"
Y="$(read_pool substrate-system-node-pool)"; { [ -n "$Y" ] && echo "  system pool      min/max: $Y"; } || echo "  system pool not found yet — module defaults stay in plan"

CERT="$(gh_var SUBSTRATE_CERT_EMAIL)"
[ -n "$CERT" ] || die "SUBSTRATE_CERT_EMAIL is unset: 'gh variable set SUBSTRATE_CERT_EMAIL --body \"<email>\"' (required module variable, no default — deploy.yml:1048-1052)."

VARS="-var=\"project_id=$PROJECT\" -var=\"zone=$ZONE\" -var=\"cluster_name=$CLUSTER\" -var=\"node_pool_name=substrate-node-pool\" -var=\"cert_email=$CERT\""
{ [ -n "$T" ] && VARS="$VARS -var=\"min_nodes=$(cut -d' ' -f1 <<<"$T")\" -var=\"max_nodes=$(cut -d' ' -f2 <<<"$T")\""; } || true
{ [ -n "$Y" ] && VARS="$VARS -var=\"system_min_nodes=$(cut -d' ' -f1 <<<"$Y")\" -var=\"system_max_nodes=$(cut -d' ' -f2 <<<"$Y")\""; } || true
{ [ -n "$S" ] && VARS="$VARS -var=\"substrate_min_nodes=$(cut -d' ' -f1 <<<"$S")\" -var=\"substrate_max_nodes=$(cut -d' ' -f2 <<<"$S")\""; } || true
EN="$(gh_var SUBSTRATE_ENABLED)"; { [ -n "$EN" ] && VARS="$VARS -var=\"substrate_enabled=$EN\""; } || true

plan "cd deploy/gcp/terraform-substrate-gke"
plan "terraform plan -refresh=true -input=false $VARS -out=gke.tfplan"
plan "terraform show -json gke.tfplan | jq '[.resource_changes[]?|select(.change.actions|index(\"delete\"))]|length'   # any delete needs gke_allow_destroy — CI refuses (deploy.yml:1260)"
plan "terraform apply -input=false -auto-approve gke.tfplan"

say "after apply (APPLY.md §4): re-fetch credentials, SECOND PLAN MUST BE EMPTY"
plan "gcloud container clusters get-credentials $CLUSTER --zone $ZONE --project $PROJECT"
plan "terraform plan -refresh=true -input=false $VARS | tail -3   # expect 'No changes'"

say "spot checks (read-only, run these now if the cluster exists)"
cat <<'EOF'
  gcloud container node-pools list --cluster CLUSTER --location ZONE --project PROJECT \
    --format 'table(name,status,autoscaling.minNodeCount,autoscaling.maxNodeCount)'
EOF
paste_block
say "STEP3 OK — after the block: 'kubectl --context $CTX get nodes' lists the pools, and the re-plan says No changes."
echo "next: s04-litellm-bootstrap.sh"
