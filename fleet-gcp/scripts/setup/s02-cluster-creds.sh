#!/usr/bin/env bash
# s02 — point kubectl at the fleet cluster and preflight the repo variables CI
# needs. This is the ONLY step that writes anything: the kubeconfig entry, which
# is local, reversible, and non-billable. The repo-variable reads decide whether
# a later step's printed command will even work in CI.
#
# Prereq: s01 (bootstrap). If the cluster does not exist yet, this step says so
# and points at s03 — terraform-substrate-gke builds it.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s02 — cluster credentials + repo-variable preflight"

# The plugin GKE 1.30+ kubeconfigs shell out to; without it every kubectl call
# dies with "gke-gcloud-auth-plugin: not found" (deploy.yml says the same).
probe command -v gke-gcloud-auth-plugin >/dev/null 2>&1 \
  || warn "gke-gcloud-auth-plugin missing — run: gcloud components install kubectl gke-gcloud-auth-plugin --quiet"

if probe gcloud container clusters describe "$CLUSTER" --location "$ZONE" --project "$PROJECT" >/dev/null 2>&1; then
  say "cluster $CLUSTER exists in $ZONE — fetching credentials (local kubeconfig write, safe to re-run)"
  probe gcloud container clusters get-credentials "$CLUSTER" --zone "$ZONE" --project "$PROJECT"
  probe kubectl --context "$CTX" get nodes >/dev/null \
    && echo "  nodes visible via context $CTX" \
    || warn "credentials fetched but 'kubectl get nodes' failed — check the plugin and RBAC (roles/container.admin on the gh-deployer SA)."
else
  say "cluster $CLUSTER not found in $ZONE/$PROJECT — nothing to fetch."
  echo "  run s03-substrate-gke.sh first: that root CREATES the cluster; this step only learns to talk to it."
  exit 0
fi

say "repo variables the reconcile jobs read (gh variable set NAME --body VALUE)"
missing=0
for pair in \
  "SUBSTRATE_CERT_EMAIL:ACME email, required by gke_reconcile (deploy.yml:1048-1052)" \
  "TF_STATE_BUCKET:state bucket, defaults to <project>-tfstate when unset" \
  "GCP_REGION:Artifact Registry host region, defaults to asia-south1" \
  "SUBSTRATE_ENABLED:opt-in substrate.tf block" \
  "SUBSTRATE_INGRESS_HOSTNAME:substrate ingress host" \
  "SUBSTRATE_NODE_POOL:substrate worker pool (live bounds are read back per reconcile)" \
  "KAGENT_ENABLED:kagent RBAC + publisher grants" \
  "SUBSTRATE_ATESPACE_BY_ORG:org->atespace map the gateway resolves" \
  "LITELLM_LANGFUSE_ENABLED:litellm langfuse callback (needs LITELLM_LANGFUSE_HOST too)" \
  "FLEXPRICE_CHART_VERSION:staged chart version, default 1.12.1+fleet.3"; do
  name="${pair%%:*}"; why="${pair#*:}"
  if [ -n "$(gh_var "$name")" ]; then printf '  %-32s set\n' "$name"
  else printf '  %-32s UNSET  %s\n' "$name" "$why"; missing=1; fi
done
[ "$missing" = 1 ] && warn "unset variables above are defaults where documented, REQUIRED where the job errors on absence (CERT_EMAIL). CI's own error text names the fix." || true

say "STEP2 OK — context $CTX resolves nodes (or s03 was named), and the repo-variable table printed."
echo "next: s03-substrate-gke.sh"
