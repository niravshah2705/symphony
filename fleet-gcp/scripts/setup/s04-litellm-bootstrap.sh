#!/usr/bin/env bash
# s04 — terraform-litellm bootstrap: create the objects the mirror steps need,
# WITHOUT installing the Helm release.
#
# WHY THIS STEP EXISTS (the 2026-12-08 incident): litellm_reconcile mirrors
# Secret Manager VALUES into cluster Secrets BEFORE it applies the root, but the
# Secret CONTAINERS and namespaces are created BY the apply. On a greenfield
# prefix every access() in the mirror step dies with "no enabled version", and
# the job fails before Terraform can create the thing it wanted to read. The CI
# job papers over this with its "Ensure the artifacts" targeted applies
# (deploy.yml ~1849-1868: apis+repo, then namespaces); the secret containers and
# password seeding have NO CI equivalent at all — an operator must create the
# containers and seed versions once, which is exactly what s04+s05 print.
#
# Prereq: s03 (cluster exists — this root reads it via a data source, APPLY.md §0).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s04 — litellm root bootstrap: targeted applies (printed)"

tf_init terraform-litellm substrate/litellm
N="$(tf_state_count terraform-litellm)"
echo "  substrate/litellm state holds $N resources$( [ "$N" -lt 1 ] && echo ' — greenfield: everything below is a create' )"

# Namespaces + the litellm pool need the cluster; verify the data source will resolve.
probe kubectl --context "$CTX" get namespace default >/dev/null 2>&1 \
  || die "cannot reach cluster $CLUSTER via context $CTX — run s02 (or s03 first if the cluster is new)."

PG_USER="${LITELLM_POSTGRES_USER:-flexprice}"   # must equal the module default (deploy.yml PG_USER note)
COMMON="-var=\"project_id=$PROJECT\" -var=\"zone=$ZONE\" -var=\"cluster_name=$CLUSTER\" -var=\"postgres_user=$PG_USER\""

plan_block <<BLOCK
cd deploy/gcp/terraform-litellm
# 1) APIs + the AR repo the image mirror (s06) pushes into — registry.tf owns it.
terraform apply -input=false -auto-approve $COMMON \\
  -target=google_project_service.litellm_apis \\
  -target=google_artifact_registry_repository.litellm_app
# 2) Namespaces (the pool rides in via depends_on — several minutes for a new node).
terraform apply -input=false -auto-approve $COMMON \\
  -target=kubernetes_namespace_v1.shared_stores \\
  -target=kubernetes_namespace_v1.litellm
# 3) The three Secret containers (fleet-postgres-password, litellm-masterkey,
#    litellm-fleet-secrets) + their IAM, so s05 has somewhere to put values and
#    CI's later apply sees them already in state (no ALREADY_EXISTS collision).
terraform apply -input=false -auto-approve $COMMON \\
  -target=google_secret_manager_secret.litellm
BLOCK

say "checks after the block (read-only, run them)"
cat <<'EOF'
  kubectl --context CTX -n shared-stores get ns; kubectl --context CTX -n litellm get ns
  gcloud secrets describe fleet-postgres-password --project PROJECT
EOF

paste_block
say "STEP4 OK — after running the block: 'gcloud secrets describe litellm-fleet-secrets' answers, and both namespaces exist."
echo "next: s05-litellm-seed.sh (values are the operator's; nothing is minted or printed here)"
