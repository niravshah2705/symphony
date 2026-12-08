#!/usr/bin/env bash
# s11 — cross-root verification. Every check here is READ-ONLY and EXECUTES:
# this step is the report, not a recipe. It finishes by printing the two
# wiring outputs the agentgateway/kagent seam needs and the operator's-job
# trio copied out of the CI summaries.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s11 — cross-root verify (all reads execute)"
fails=0

# 1) one shared database, one host, both roots agreeing (APPLY.md §1).
tf_init terraform-litellm substrate/litellm
LL_HOST="$(cd deploy/gcp/terraform-litellm && terraform output -raw shared_postgres_host 2>/dev/null || true)"
tf_init terraform-flexprice substrate/flexprice
# No postgres_host output exists in that root and terraform show -json carries
# no root inputs in state mode, so read the variable DEFAULT from source — the
# same string comparison deploy/gcp/litellm-infra.test.js pins. If the apply
# passed -var=postgres_host, verify against that plan instead.
FP_HOST="$(sed -n '/variable "postgres_host"/,/^}/p' deploy/gcp/terraform-flexprice/variables.tf \
  | sed -n 's/.*default[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
if [ -z "$LL_HOST" ]; then echo "  shared_postgres_host: <unset — litellm root not applied yet (s06)>"; fails=1
elif [ "$LL_HOST" = "$FP_HOST" ]; then echo "  shared_postgres_host: $LL_HOST == flexprice var.postgres_host"
else echo "  MISMATCH: litellm says $LL_HOST, flexprice says ${FP_HOST:-<unset>}"; fails=1; fi

# 2) the callbacks digest: what terraform shipped vs what the cluster runs.
LL_SHA="$(cd deploy/gcp/terraform-litellm && terraform output -raw litellm_callbacks_sha256 2>/dev/null || true)"
# callbacks.tf stamps the ConfigMap with ai-fleet.internal/callbacks-sha256;
# the helm-rendered path (helm.tf) uses fleet.dev/ — accept whichever is present.
CM_ANN="$(kc -n litellm get cm litellm-callback -o json 2>/dev/null | jq -r '.metadata.annotations["ai-fleet.internal/callbacks-sha256"] // .metadata.annotations["fleet.dev/callbacks-sha256"] // empty')"
if [ -z "$LL_SHA" ]; then echo "  callbacks digest: <no output — run s06>"; fails=1
elif [ "$LL_SHA" = "$CM_ANN" ]; then echo "  callbacks ConfigMap digest matches terraform output"
else echo "  DIGEST MISMATCH: terraform $LL_SHA vs cluster ${CM_ANN:-<none>} — the proxy runs a callback set nobody sourced"; fails=1; fi

# 3) the addresses the edge dials.
echo "  consumer wiring (paste into agentgateway.tf vars / kagent ModelConfigs):"
(cd deploy/gcp/terraform-litellm && terraform output -raw litellm_service_fqdn 2>/dev/null && echo " <- agentgateway_llm_upstream_host") || echo "    <none yet — s06>"
(cd deploy/gcp/terraform-litellm && terraform output -raw litellm_internal_url 2>/dev/null && echo " <- kagent api_base") || echo "    <none yet — s06>"

# 4) workloads standing.
for w in "shared-stores statefulset/fleet-postgres" "litellm deploy/litellm" "flexprice deploy/flexprice-api"; do
  ns="${w%% *}"; obj="${w#* }"
  kc -n "$ns" get "$obj" >/dev/null 2>&1 \
    && echo "  $ns/$obj exists" || { echo "  $ns/$obj MISSING"; fails=1; }
done

# 5) second-plan-empty recheck: printed, because a plan is the operator's call.
say "convergence recheck (run after the applies; each must say 'No changes')"
plan "cd deploy/gcp/terraform-substrate-gke && terraform plan -refresh=true -var=project_id=$PROJECT -var=zone=$ZONE -var=cluster_name=$CLUSTER -var=node_pool_name=substrate-node-pool -var=cert_email=<email> | tail -1"
plan "cd deploy/gcp/terraform-litellm    && terraform plan -refresh=true -var=project_id=$PROJECT -var=zone=$ZONE -var=cluster_name=$CLUSTER -var=postgres_user=flexprice -var=image_tag=ci-<digest12> | tail -1"
plan "cd deploy/gcp/terraform-flexprice  && terraform plan -refresh=true -var=project_id=$PROJECT -var=zone=$ZONE -var=cluster_name=$CLUSTER -var=chart_version=${FLEXPRICE_CHART_VERSION:-1.12.1+fleet.3} -var=image_digest=<digest> -var=image_tag=<ref>-ci<digest12> | tail -1"

say "operator's-job trio (from the CI summaries — nothing in-repo does these)"
cat <<'EOF'
  1. scripts/flexprice-provision.js  — mint plane API keys into deploy/flexprice/.env.
  2. The A record: <FLEXPRICE/SUBSTRATE hostnames> -> ingress IP, TTL 300.
  3. DNS for the marketing domain (s01 epilogue) + Firebase Google provider.
EOF

paste_block
[ "$fails" = 0 ] && say "STEP11 OK — shared DB host agrees across roots, callbacks digest matches, all workloads present." \
                  || warn "STEP11 finished with findings above — resolve before trusting the stack."
