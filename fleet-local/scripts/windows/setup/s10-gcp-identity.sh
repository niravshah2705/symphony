#!/usr/bin/env bash
# Setup step 10 (hosted GKE only) — give the fleet-bff control-plane a GCP
# identity so it can read + burn secret_shares documents in the platform's
# Firestore, which is where secrets.archagentix.com writes the browser-encrypted
# BYOK credential (see fleet-local/apps/control-plane/src/clients/secretShare.ts).
#
# The BFF reaches Firestore with the Node Admin SDK, so it authenticates via
# Application Default Credentials — NOT a Firestore security rule. On a kind
# cluster there is no ADC and no platform Firestore to reach, so the whole step
# is a no-op (the Credentials tab reads source=none). On GKE we bind the k8s SA
# fleet-system/fleet-bff to a dedicated GCP SA via Workload Identity:
#
#   GCP SA  fleet-bff-firestore@<FLEET_GCP_PROJECT>.iam.gserviceaccount.com
#     └─ custom role  projects/<P>/roles/fleetSecretShareConsumer
#          firestore.documents.get + firestore.documents.delete  (project-level)
#     └─ roles/iam.workloadIdentityUser  → <WI_PROJECT>.svc.id.goog[fleet-system/fleet-bff]
#   k8s SA  fleet-system/fleet-bff  ← annotation iam.gke.io/gcp-service-account
#   config   fleet-bff-config.SECRETS_FIRESTORE_PROJECT = <FLEET_GCP_PROJECT>
#
# Least privilege: get + delete only. The consume path never lists, writes, or
# reads any other collection, so it holds no grant on the org vault data that
# lives in the same database.
#
# Prereqs: run AFTER step 9 (50-bff-spa.sh applies deploy/bff/rbac.yaml, which
# is what creates the fleet-bff k8s SA this script annotates), on a machine with
# gcloud authenticated to the project that hosts the platform Firestore.
#
# Usage (all inputs via env; nothing is committed):
#   FLEET_GCP_PROJECT=my-platform-project \
#   FLEET_GKE_CLUSTER=fleet-prod FLEET_GKE_LOCATION=us-central1 \
#   scripts/setup/s10-gcp-identity.sh
#
# Optional overrides:
#   FLEET_CLUSTER_PROJECT   the cluster's own project, if it differs from the
#                           Firestore project (used for the Workload Identity
#                           pool member). Defaults to FLEET_GCP_PROJECT.
#   GCP_SA_NAME             the GCP SA to create/attach (default fleet-bff-firestore)
#   FIRESTORE_PROJECT       alias for FLEET_GCP_PROJECT (either may be set)
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

NS=fleet-system
KSA=fleet-bff
GCP_SA_NAME="${GCP_SA_NAME:-fleet-bff-firestore}"
FIRESTORE_PROJECT="${FLEET_GCP_PROJECT:-${FIRESTORE_PROJECT:-}}"
CLUSTER_PROJECT="${FLEET_CLUSTER_PROJECT:-$FIRESTORE_PROJECT}"

# --- is this a GKE cluster at all? --------------------------------------------
# kind nodes report providerID "kind://…"; GKE nodes report "gce://…".
provider_id="$(kc get nodes -o jsonpath='{.items[0].spec.providerID}' 2>/dev/null || true)"
case "$provider_id" in
  gce://*) : ;;
  *)
    say "STEP10 SKIP — context '$CTX' is not a GKE cluster (providerID='${provider_id:-unknown}')."
    echo "On local kind the BFF has no platform Firestore to reach: the Credentials tab still"
    echo "renders for owners and its status read (k8s Secrets) works, but the browser-encrypted"
    echo "consume path cannot run — POST /secure-credential fails with 'collection is not"
    echo "configured' because SECRETS_FIRESTORE_PROJECT is empty. See docs/AUTH-CONFIGURATION.md §7."
    echo "To bind a hosted GKE workload, re-run this step with KUBE_CONTEXT pointing at"
    echo "the fleet GKE cluster and FLEET_GCP_PROJECT set. See docs/AUTH-CONFIGURATION.md §7."
    exit 0
    ;;
esac

# --- GKE path: validate inputs, fail closed -----------------------------------
if [ -z "$FIRESTORE_PROJECT" ]; then
  die "GKE cluster detected but no Firestore project. Set FLEET_GCP_PROJECT=<project hosting secret_shares> (see docs/AUTH-CONFIGURATION.md §7). Nothing was changed."
fi
command -v gcloud >/dev/null 2>&1 || die "gcloud is required on the GKE path (install the GCP CLI and 'gcloud auth application-default login')."
[ -n "$CLUSTER_PROJECT" ] || die "FLEET_CLUSTER_PROJECT could not be resolved; set it if the cluster lives in a different project than Firestore."

say "Binding k8s SA $NS/$KSA → GCP SA $GCP_SA_NAME in project $FIRESTORE_PROJECT (WI pool $CLUSTER_PROJECT)"

# 0. Soft precondition: Workload Identity must be ENABLED on the GKE cluster or
#    the binding below is inert (the pod gets no token). Only checked when the
#    operator names the cluster; a non-GKE-admin gcloud or a missing flag just
#    skips the check rather than failing the run.
if [ -n "${FLEET_GKE_CLUSTER:-}" ] && [ -n "${FLEET_GKE_LOCATION:-}" ]; then
  wi_pool="$(gcloud container clusters describe "$FLEET_GKE_CLUSTER" \
    --location "$FLEET_GKE_LOCATION" --project "$CLUSTER_PROJECT" \
    --format 'value(workloadIdentityConfig.workloadPool)' 2>/dev/null || true)"
  if [ -z "$wi_pool" ]; then
    warn "Workload Identity pool not detected on $FLEET_GKE_CLUSTER. Bindings will be applied but the pod gets no token until it is enabled: gcloud container clusters update $FLEET_GKE_CLUSTER --location $FLEET_GKE_LOCATION --workload-pool=$CLUSTER_PROJECT.svc.id.goog"
  elif [ "$wi_pool" != "$CLUSTER_PROJECT.svc.id.goog" ]; then
    warn "Cluster WI pool is '$wi_pool' but the binding member uses '$CLUSTER_PROJECT.svc.id.goog'. They must match — set FLEET_CLUSTER_PROJECT to the pool's project, or the consume path will 403 on the token mint."
  else
    echo "Workload Identity pool verified enabled: $wi_pool"
  fi
else
  echo "Set FLEET_GKE_CLUSTER + FLEET_GKE_LOCATION to also verify the cluster's Workload Identity pool is enabled (skipped)."
fi

# 1. GCP service account (idempotent).
if ! gcloud iam service-accounts describe "$GCP_SA_NAME@$FIRESTORE_PROJECT.iam.gserviceaccount.com" --project "$FIRESTORE_PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$GCP_SA_NAME" \
    --project "$FIRESTORE_PROJECT" \
    --display-name "fleet-bff secret-share consumer"
  echo "created GCP SA $GCP_SA_NAME@$FIRESTORE_PROJECT.iam.gserviceaccount.com"
else
  echo "GCP SA already exists — keeping it"
fi
GCP_SA_EMAIL="$GCP_SA_NAME@$FIRESTORE_PROJECT.iam.gserviceaccount.com"

# 2. Narrow custom role: get + delete on Firestore documents only (idempotent).
#    Role IDs are project-scoped and cannot be reused across projects.
FLEET_ROLE="projects/$FIRESTORE_PROJECT/roles/fleetSecretShareConsumer"
if ! gcloud iam roles describe fleetSecretShareConsumer --project "$FIRESTORE_PROJECT" >/dev/null 2>&1; then
  gcloud iam roles create fleetSecretShareConsumer \
    --project "$FIRESTORE_PROJECT" \
    --title "Fleet secret-share consumer" \
    --description "Read and burn secret_shares documents for fleet-local BYOK credential intake. No list, write, or access to any other collection." \
    --permissions "firestore.documents.get,firestore.documents.delete" \
    --stage GA
  echo "created custom role $FLEET_ROLE"
else
  echo "custom role fleetSecretShareConsumer already exists — keeping it"
fi

# 3. Grant the role to the SA on the project (add-iam-policy-binding is idempotent).
gcloud projects add-iam-policy-binding "$FIRESTORE_PROJECT" \
  --member "serviceAccount:$GCP_SA_EMAIL" \
  --role "$FLEET_ROLE" --quiet >/dev/null
echo "granted $FLEET_ROLE to $GCP_SA_EMAIL"

# 4. Allow the fleet-bff k8s SA to impersonate the GCP SA (Workload Identity).
gcloud iam service-accounts add-iam-policy-binding "$GCP_SA_EMAIL" \
  --role "roles/iam.workloadIdentityUser" \
  --member "serviceAccount:$CLUSTER_PROJECT.svc.id.goog[$NS/$KSA]" --quiet >/dev/null
echo "granted roles/iam.workloadIdentityUser to $CLUSTER_PROJECT.svc.id.goog[$NS/$KSA]"

# 5. Point the k8s SA at the GCP SA. Apply the manifest first so the SA exists
#    (50-bff-spa may not have run in this context), then annotate — the annotation
#    is out-of-band, so a later bare `kubectl apply` of rbac.yaml (which has no
#    annotation) will not strip it.
kc apply -f deploy/bff/rbac.yaml >/dev/null
kc -n "$NS" annotate serviceaccount "$KSA" \
  "iam.gke.io/gcp-service-account=$GCP_SA_EMAIL" --overwrite >/dev/null
echo "annotated k8s SA $NS/$KSA with iam.gke.io/gcp-service-account=$GCP_SA_EMAIL"

# 6. Tell the BFF which project hosts the shares, then restart so it re-reads env
#    and picks up the new ADC token.
kc -n "$NS" patch configmap fleet-bff-config --type merge \
  -p "{\"data\":{\"SECRETS_FIRESTORE_PROJECT\":\"$FIRESTORE_PROJECT\"}}" >/dev/null
echo "set fleet-bff-config.SECRETS_FIRESTORE_PROJECT=$FIRESTORE_PROJECT"

if kc -n "$NS" get deploy fleet-bff >/dev/null 2>&1; then
  kc -n "$NS" rollout restart deploy/fleet-bff >/dev/null
  kc -n "$NS" rollout status deploy/fleet-bff --timeout=240s
else
  warn "deploy/fleet-bff not present yet — run step 9 (scripts/50-bff-spa.sh), then restart the BFF to pick up the new config."
fi

say "STEP10 OK — fleet-bff now has Workload Identity on $GCP_SA_EMAIL (Firestore get+delete on $FIRESTORE_PROJECT)."
echo "Verify the config landed (node is the base image, no shell required):"
echo "  kubectl --context $CTX -n $NS exec deploy/fleet-bff -- node -p 'process.env.SECRETS_FIRESTORE_PROJECT'"
echo "No credential was written to a repo file or printed above; the ADC token is minted by GKE at pod start."
