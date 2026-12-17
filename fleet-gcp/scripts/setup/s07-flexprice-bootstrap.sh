#!/usr/bin/env bash
# s07 — terraform-flexprice bootstrap: give the build artifacts somewhere to
# land and the Secret mirror a namespace, without installing the release.
# Source of truth: deploy.yml flexprice_reconcile "Ensure the artifacts"
# (~1445-1463) and terraform-flexprice/APPLY.md §1-§2.
#
# ORDER IS LOAD-BEARING: flexprice has no database of its own any more — its
# values set postgres.external.enabled=true and every pod dials the
# fleet-postgres this project's s04-s06 created. CI encodes it as
# needs: [changes, litellm_reconcile] (deploy.yml:1377); by hand, s07 refuses
# to proceed if the shared DB is missing.
#
# Prereq: s06 (shared-stores/fleet-postgres running).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s07 — flexprice bootstrap: targeted applies (printed)"

# Hard predecessor check — this is the assert CI's verify step makes.
probe kubectl --context "$CTX" -n shared-stores get statefulset fleet-postgres >/dev/null 2>&1 \
  || die "shared-stores/fleet-postgres is missing — apply deploy/gcp/terraform-litellm (s04-s06) first; FlexPrice has no database of its own (APPLY.md §1)."

tf_init terraform-flexprice substrate/flexprice
N="$(tf_state_count terraform-flexprice)"
echo "  substrate/flexprice state holds $N resources$( [ "$N" -lt 1 ] && echo ' — greenfield: first plan is all creates' )"

COMMON="-var=\"project_id=$PROJECT\" -var=\"zone=$ZONE\" -var=\"cluster_name=$CLUSTER\""
plan_block <<BLOCK
cd deploy/gcp/terraform-flexprice
# 1) APIs + the two AR repos (app image, chart) the build/push steps need.
terraform apply -input=false -auto-approve $COMMON \\
  -target=google_project_service.flexprice_apis \\
  -target=google_artifact_registry_repository.flexprice_app \\
  -target=google_artifact_registry_repository.flexprice_chart
# 2) The namespace the Secret mirror (s08's consumer) writes into. NOTE: this
#    target drags google_container_node_pool.flexprice in via depends_on —
#    several minutes, and unavoidable (only place the StatefulSets schedule).
terraform apply -input=false -auto-approve $COMMON \\
  -target=kubernetes_namespace_v1.flexprice
BLOCK

paste_block
say "STEP7 OK — after the block: 'gcloud artifacts repositories list --location $REGION' shows flexprice-app and flexprice-chart, and ns/flexprice exists."
echo "next: s08-flexprice-seed.sh"
