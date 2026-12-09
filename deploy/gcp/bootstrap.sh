#!/usr/bin/env bash
# =============================================================================
# One-time project bootstrap for a NEW ai-fleet customer / GCP project.
# Idempotent — safe to re-run.
# =============================================================================
# Sets up everything the CD pipeline (.github/workflows/deploy.yml) and Terraform
# need but cannot manage themselves (the bootstrap layer): enabled APIs, the
# Terraform state bucket, the keyless deployer SA + roles, Workload Identity
# Federation, the Pub/Sub service agent, seeded Secret Manager values, and the
# GitHub repo secrets/variables. It also imports the seeded secrets into TF state
# so the very first `git push` deploys cleanly (no chicken-and-egg on secret
# versions).
#
# After this, THREE things remain manual:
#   1. Link a BILLING account to the project.
#   2. Firebase console -> Authentication -> enable the Google sign-in provider
#      (creates the Google OAuth client; there is no API/Terraform to create it).
#   3. DNS for the marketing domain — www.archagentix.com is hosted on GCP now
#      (second Firebase Hosting site <project>-marketing + deploy-www.yml CD), so the
#      registrar CNAME must move off Hostinger. See the epilogue and
#      docs/SEO_AEO.md.
# Then: push to main (first run: Actions -> Deploy to GCP -> Run workflow with
# deploy_all=true so all images build), and CD does the rest.
#
# Usage:
#   PROJECT_ID=my-proj REPO=owner/repo \
#     ./deploy/gcp/bootstrap.sh
#
# Optional env: REGION (asia-south1), SPA_BUCKET (<project>-aifleet-spa),
#   TF_STATE_BUCKET (<project>-tfstate), FIRESTORE_LOCATION (nam5),
#   SPA_ORIGIN (https://<project>.web.app), FIREBASE_ALLOWED_DOMAIN, FIREBASE_CUSTOM_DOMAIN,
#   MARKETING_CUSTOM_DOMAIN (www.archagentix.com — the second Hosting site's
#   domain; the marketing site moved from Hostinger FTP to GCP Firebase Hosting),
#   GOOGLE_ANALYTICS_MEASUREMENT_ID (public GA4 G-... id; empty disables analytics),
#   GITHUB_TOKEN, LANGSMITH_API_KEY, LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY
#   (managed trace-ingest pair; mount on var.managed_provider_secrets),
#   STREAM_TOKEN_SECRET (auto-generated if unset),
#   IDENTITY_HASH_PEPPER (auto-generated if unset),
#   EMAIL_SMTP_USER, EMAIL_SMTP_PASSWORD, EMAIL_SMTP_HOST, EMAIL_SMTP_PORT,
#   EMAIL_SMTP_SECURE, EMAIL_SMTP_REQUIRE_TLS, EMAIL_FROM, EMAIL_PUBLIC_APP_URL,
#   FLEET_BFF_SERVICE_NAME (fleet-bff) / FLEET_BFF_PUBLIC_ORIGIN (the edge's run.app URL,
#   derived from the service name, project number and region) / FLEET_BFF_ALLOWED_ORIGINS
#   (JSON array; derived from SPA_ORIGIN + FIREBASE_CUSTOM_DOMAIN) / FLEET_BFF_URLS /
#   FLEET_BFF_AUTH_PROJECT_ID / FLEET_BFF_GOOGLE_CLIENT_ID / VPC_NETWORK (default) /
#   VPC_SUBNET (substrate-subnet) / INTERNAL_FRONTS_ENABLED (false) / INTERNAL_DNS_ENABLED
#   (false) — all for the hosted fleet edge, which stays dark (FLEET_BFF_ENABLED=false); see
#   "Hosted fleet edge" in docs/GCP_DEPLOY.md.
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
: "${REPO:?set REPO (the GitHub owner/repo the CD workflow lives in)}"

REGION="${REGION:-asia-south1}"
SPA_BUCKET="${SPA_BUCKET:-${PROJECT_ID}-aifleet-spa}"
TF_STATE_BUCKET="${TF_STATE_BUCKET:-${PROJECT_ID}-tfstate}"
TF_STATE_PREFIX="${TF_STATE_PREFIX:-ai-fleet/gcp}"
FIRESTORE_LOCATION="${FIRESTORE_LOCATION:-nam5}"
SPA_ORIGIN="${SPA_ORIGIN:-https://${PROJECT_ID}.web.app}"
FIREBASE_CUSTOM_DOMAIN="${FIREBASE_CUSTOM_DOMAIN:-platform.archagentix.com}"
# www.archagentix.com now lives on GCP: a second Firebase Hosting site
# (${PROJECT_ID}-marketing) managed by Terraform and published by deploy-www.yml
# (moved off the old Hostinger FTP push). Empty detaches the domain.
MARKETING_CUSTOM_DOMAIN="${MARKETING_CUSTOM_DOMAIN:-www.archagentix.com}"
EMAIL_PUBLIC_APP_URL="${EMAIL_PUBLIC_APP_URL:-https://${PROJECT_ID}.web.app}"
GOOGLE_ANALYTICS_MEASUREMENT_ID="${GOOGLE_ANALYTICS_MEASUREMENT_ID:-}"
DEPLOYER="gh-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
TF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/terraform" && pwd)"

if [[ -n "$GOOGLE_ANALYTICS_MEASUREMENT_ID" && ! "$GOOGLE_ANALYTICS_MEASUREMENT_ID" =~ ^G-[A-Z0-9]+$ ]]; then
  echo "ERROR: GOOGLE_ANALYTICS_MEASUREMENT_ID must be empty or a GA4 id such as G-XXXXXXXXXX." >&2
  exit 1
fi

if { [ -n "${EMAIL_SMTP_USER:-}" ] && [ -z "${EMAIL_SMTP_PASSWORD:-}" ]; } || \
   { [ -z "${EMAIL_SMTP_USER:-}" ] && [ -n "${EMAIL_SMTP_PASSWORD:-}" ]; }; then
  echo "ERROR: EMAIL_SMTP_USER and EMAIL_SMTP_PASSWORD must both be set (or both omitted)." >&2
  exit 1
fi

log() { printf '\n\033[1m== %s\033[0m\n' "$1"; }

# A CORS origin, in the one shape both the gateway and fleet_bff_allowed_origins accept:
# scheme + host (+ port), no path. Firebase hands out custom domains bare, so accept both.
fleet_origin_host() {
  local host="${1#*://}"
  printf 'https://%s' "${host%%/*}"
}

PROJNUM="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
[ -n "$PROJNUM" ] || { echo "Cannot read project $PROJECT_ID — does it exist and are you authenticated?"; exit 1; }

# --- 1. Enable APIs ----------------------------------------------------------
log "Enabling APIs"
gcloud services enable --project "$PROJECT_ID" \
  serviceusage.googleapis.com cloudresourcemanager.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  run.googleapis.com artifactregistry.googleapis.com pubsub.googleapis.com \
  cloudscheduler.googleapis.com firestore.googleapis.com \
  secretmanager.googleapis.com cloudbuild.googleapis.com storage.googleapis.com \
  firebase.googleapis.com firebasehosting.googleapis.com identitytoolkit.googleapis.com

# --- 2. Terraform state bucket ----------------------------------------------
log "Terraform state bucket gs://${TF_STATE_BUCKET}"
gcloud storage buckets describe "gs://${TF_STATE_BUCKET}" >/dev/null 2>&1 \
  || gcloud storage buckets create "gs://${TF_STATE_BUCKET}" --project "$PROJECT_ID" \
       --location "$REGION" --uniform-bucket-level-access
gcloud storage buckets update "gs://${TF_STATE_BUCKET}" --versioning >/dev/null 2>&1 || true

# --- 3. Deployer service account + roles ------------------------------------
log "Deployer SA ${DEPLOYER}"
gcloud iam service-accounts describe "$DEPLOYER" --project "$PROJECT_ID" >/dev/null 2>&1 \
  || gcloud iam service-accounts create gh-deployer --project "$PROJECT_ID" \
       --display-name "GitHub Actions deployer"
# compute.viewer is what lets deploy.yml's gke_reconcile job plan the adopted
# GKE state against live GCP: without it a full refresh 403s on the subnet,
# router, NAT, address and firewall objects in that state, and an applied
# node-pool change 403s while it polls the instance group manager.
DEPLOYER_ROLES=(
  roles/run.admin roles/cloudscheduler.admin roles/pubsub.admin
  roles/artifactregistry.admin roles/datastore.owner roles/secretmanager.admin
  roles/storage.admin roles/iam.serviceAccountAdmin roles/iam.serviceAccountUser
  roles/resourcemanager.projectIamAdmin roles/serviceusage.serviceUsageAdmin
  roles/firebase.admin roles/firebasehosting.admin roles/identityplatform.admin
  roles/container.admin roles/compute.viewer
)
for role in "${DEPLOYER_ROLES[@]}"; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${DEPLOYER}" --role="$role" --condition=None >/dev/null
done
echo "  granted ${#DEPLOYER_ROLES[@]} roles"

# The Envoy fronts publish on regional static addresses Terraform owns
# (substrate-ip, substrate-ip-internal, agentgateway-ip). compute.viewer reads them but cannot create one,
# and the substrate apply 403s on exactly that. substrate-ip-internal is the one the
# front uses by default now (substrate_front_internal); substrate-ip is listed because
# the resource still exists and rollback recreates it. Grant only addresses, not
# compute.networkAdmin — that would also hand CI this project's firewalls,
# subnetworks and NAT configuration.
#
# setLabels is not optional: google_compute_address writes the resource's labels
# in a second call after the address exists, so a role that has only `create`
# succeeds on the first verb and 403s on the next one, leaving the address
# half-made. Re-apply the list on an existing role so a project bootstrapped
# before that grant landed converges instead of keeping the stale set.
STATIC_IP_PERMS="compute.addresses.create,compute.addresses.delete,compute.addresses.update,compute.addresses.get,compute.addresses.list,compute.addresses.setLabels"
if gcloud iam roles describe substrateStaticIpAdmin --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam roles update substrateStaticIpAdmin --project "$PROJECT_ID" --quiet \
    --permissions "$STATIC_IP_PERMS" >/dev/null
else
  log "Custom role projects/${PROJECT_ID}/roles/substrateStaticIpAdmin"
  gcloud iam roles create substrateStaticIpAdmin --project "$PROJECT_ID" --quiet \
    --title "Static IP provisioner" \
    --description "Create/update/delete and label the regional static addresses the Substrate and agentgateway Envoy fronts publish on." \
    --stage GA \
    --permissions "$STATIC_IP_PERMS" >/dev/null
fi
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${DEPLOYER}" \
  --role="projects/${PROJECT_ID}/roles/substrateStaticIpAdmin" --condition=None >/dev/null
echo "  granted the static-IP custom role"

# Substrate provisions its own network objects (subnet, router/NAT, firewalls)
# under the substrate GKE root. Grant only those resources, not
# compute.networkAdmin — that would also cover addresses, which the narrower
# substrateStaticIpAdmin above already handles. Re-apply the list on an
# existing role so a project bootstrapped before a permission landed converges
# instead of staying stale.
NET_PERMS="compute.subnetworks.create,compute.subnetworks.delete,compute.subnetworks.get,compute.subnetworks.list,compute.subnetworks.update,compute.subnetworks.use,compute.subnetworks.setPrivateIpGoogleAccess,compute.networks.get,compute.networks.list,compute.networks.use,compute.networks.updatePolicy,compute.routers.create,compute.routers.delete,compute.routers.get,compute.routers.list,compute.routers.update,compute.routers.use,compute.firewalls.create,compute.firewalls.delete,compute.firewalls.get,compute.firewalls.list,compute.firewalls.update,compute.globalOperations.get,compute.globalOperations.list,compute.regionOperations.get,compute.regionOperations.list,compute.regions.get,compute.regions.list"
if gcloud iam roles describe substrateNetworkProvisioner --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam roles update substrateNetworkProvisioner --project "$PROJECT_ID" --quiet \
    --permissions "$NET_PERMS" >/dev/null
else
  log "Custom role projects/${PROJECT_ID}/roles/substrateNetworkProvisioner"
  gcloud iam roles create substrateNetworkProvisioner --project "$PROJECT_ID" --quiet \
    --title "Substrate network provisioner" \
    --description "Create/update/delete the subnet, router, NAT and firewall the substrate GKE root owns." \
    --stage GA \
    --permissions "$NET_PERMS" >/dev/null
fi
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${DEPLOYER}" \
  --role="projects/${PROJECT_ID}/roles/substrateNetworkProvisioner" --condition=None >/dev/null
echo "  granted the network-provisioner custom role"

# The internal substrate front (substrate_front_internal, the default) is resolved
# inside the VPC by a private shadow zone and renewed by a DNS-01 challenge zone,
# both of which this root creates from terraform-substrate-gke/dns01.tf and
# network.tf. Nothing in the list above touches Cloud DNS, so the first apply after
# turning the switch on 403s on the zone create — and because the same plan releases
# the external address, that failure lands mid-cutover.
#
# This is the predefined roles/dns.admin rather than a fourth narrow custom role on
# purpose: the root also WRITES a zone's IAM policy (it hands dns.admin on the
# challenge zone to the cert-manager solver identity), and a principal may only bind
# a role it already holds. A custom role listing the zone and record verbs would
# still be refused the moment it tried to grant dns.admin it does not possess.
# Project scope is therefore unavoidable; what it costs here is bounded by the fact
# that these two zones are the only Cloud DNS resources this project holds.
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${DEPLOYER}" \
  --role="roles/dns.admin" --condition=None >/dev/null
echo "  granted dns.admin for the front's split-horizon and ACME zones"

# --- 4. Workload Identity Federation (bind the repo to the deployer SA) ------
log "Workload Identity Federation for ${REPO}"
gcloud iam workload-identity-pools describe github \
  --project "$PROJECT_ID" --location global >/dev/null 2>&1 \
  || gcloud iam workload-identity-pools create github \
       --project "$PROJECT_ID" --location global --display-name "GitHub"
gcloud iam workload-identity-pools providers describe github-oidc \
  --project "$PROJECT_ID" --location global --workload-identity-pool github >/dev/null 2>&1 \
  || gcloud iam workload-identity-pools providers create-oidc github-oidc \
       --project "$PROJECT_ID" --location global --workload-identity-pool github \
       --display-name "GitHub OIDC" \
       --issuer-uri "https://token.actions.githubusercontent.com" \
       --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository" \
       --attribute-condition "assertion.repository=='${REPO}'"
gcloud iam service-accounts add-iam-policy-binding "$DEPLOYER" --project "$PROJECT_ID" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PROJNUM}/locations/global/workloadIdentityPools/github/attribute.repository/${REPO}" >/dev/null
WIF_PROVIDER="projects/${PROJNUM}/locations/global/workloadIdentityPools/github/providers/github-oidc"

# --- 5. Pub/Sub service agent (mints OIDC push tokens; must exist for IAM) ---
log "Pub/Sub service agent"
gcloud beta services identity create --service=pubsub.googleapis.com --project "$PROJECT_ID" >/dev/null 2>&1 \
  && echo "  ready" || echo "  (already exists or beta component missing — safe to ignore)"

# --- 6. Seed Secret Manager values ------------------------------------------
# Containers + versions created here (out of band) so the first CD apply finds
# populated secrets and Cloud Run boots. Step 8 imports the containers into TF
# state so Terraform adopts (not re-creates) them.
log "Secret Manager values"
ensure_secret() { gcloud secrets describe "$1" --project "$PROJECT_ID" >/dev/null 2>&1 \
  || gcloud secrets create "$1" --project "$PROJECT_ID" --replication-policy=automatic >/dev/null; }
has_version() { gcloud secrets versions list "$1" --project "$PROJECT_ID" \
  --filter='state=ENABLED' --format='value(name)' 2>/dev/null | grep -q .; }
seed() { ensure_secret "$1"; if has_version "$1"; then echo "  $1: has a version (unchanged)";
  else printf '%s' "$2" | gcloud secrets versions add "$1" --project "$PROJECT_ID" --data-file=- >/dev/null; echo "  $1: seeded"; fi; }

STREAM_TOKEN_SECRET="${STREAM_TOKEN_SECRET:-$(openssl rand -base64 32 2>/dev/null | tr -d '\n' || head -c 32 /dev/urandom | base64 | tr -d '\n')}"
seed stream-token-secret "$STREAM_TOKEN_SECRET"
IDENTITY_HASH_PEPPER="${IDENTITY_HASH_PEPPER:-$(openssl rand -base64 48 2>/dev/null | tr -d '\n' || head -c 48 /dev/urandom | base64 | tr -d '\n')}"
seed identity-hash-pepper "$IDENTITY_HASH_PEPPER"
# org-jwt-secret is Terraform-managed (random_password + version) — no seed here.
ensure_secret github-token;     [ -n "${GITHUB_TOKEN:-}" ]      && seed github-token     "$GITHUB_TOKEN"      || true
ensure_secret langsmith-api-key;[ -n "${LANGSMITH_API_KEY:-}" ] && seed langsmith-api-key "$LANGSMITH_API_KEY" || true
ensure_secret langfuse-public-key;[ -n "${LANGFUSE_PUBLIC_KEY:-}" ] && seed langfuse-public-key "$LANGFUSE_PUBLIC_KEY" || true
ensure_secret langfuse-secret-key;[ -n "${LANGFUSE_SECRET_KEY:-}" ] && seed langfuse-secret-key "$LANGFUSE_SECRET_KEY" || true
ensure_secret email-smtp-user
ensure_secret email-smtp-password
if [ -n "${EMAIL_SMTP_USER:-}" ]; then seed email-smtp-user "$EMAIL_SMTP_USER"; fi
if [ -n "${EMAIL_SMTP_PASSWORD:-}" ]; then seed email-smtp-password "$EMAIL_SMTP_PASSWORD"; fi

enabled_version() { gcloud secrets versions list "$1" --project "$PROJECT_ID" \
  --filter='state=ENABLED' --limit=1 --format='value(name)'; }
EMAIL_SMTP_USER_VERSION="$(enabled_version email-smtp-user)"
EMAIL_SMTP_PASSWORD_VERSION="$(enabled_version email-smtp-password)"
EMAIL_SMTP_AUTH_ENABLED=false
EMAIL_SMTP_USER_READY=false
EMAIL_SMTP_PASSWORD_READY=false
[ -n "$EMAIL_SMTP_USER_VERSION" ] && EMAIL_SMTP_USER_READY=true
[ -n "$EMAIL_SMTP_PASSWORD_VERSION" ] && EMAIL_SMTP_PASSWORD_READY=true
if [ "$EMAIL_SMTP_USER_READY" != "$EMAIL_SMTP_PASSWORD_READY" ]; then
  echo "ERROR: email-smtp-user and email-smtp-password must both have an enabled version (or neither may)." >&2
  exit 1
fi
[ "$EMAIL_SMTP_USER_READY" = true ] && EMAIL_SMTP_AUTH_ENABLED=true

# --- 6b. Hosted fleet edge (deploy/gcp/terraform/fleet_bff_service.tf) --------
# Derive the edge's repo variables here so both branches of section 7 report the same
# values. Dark by design: FLEET_BFF_ENABLED stays false, so every value below is
# staged and unread until an operator flips it (docs/GCP_DEPLOY.md).
FLEET_BFF_SERVICE_NAME="${FLEET_BFF_SERVICE_NAME:-fleet-bff}"
FLEET_BFF_PUBLIC_ORIGIN="${FLEET_BFF_PUBLIC_ORIGIN:-https://${FLEET_BFF_SERVICE_NAME}-${PROJNUM}.${REGION}.run.app}"
FLEET_BFF_PUBLIC_ORIGIN="${FLEET_BFF_PUBLIC_ORIGIN%/}"
if ! [[ "$FLEET_BFF_PUBLIC_ORIGIN" =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]]; then
  echo "ERROR: FLEET_BFF_PUBLIC_ORIGIN must be an HTTPS origin with no path (fleet_bff_public_origin validation): $FLEET_BFF_PUBLIC_ORIGIN" >&2
  exit 1
fi
edge_origins="\"$(fleet_origin_host "$SPA_ORIGIN")\""
[ -n "${FIREBASE_CUSTOM_DOMAIN:-}" ] && edge_origins="${edge_origins},\"$(fleet_origin_host "$FIREBASE_CUSTOM_DOMAIN")\""
FLEET_BFF_ALLOWED_ORIGINS="${FLEET_BFF_ALLOWED_ORIGINS:-[${edge_origins}]}"
# FLEET_BFF_URLS has no default here on purpose: every value is an address this script cannot
# observe (the delegate the edge dials is the Cloud Run provisioner on one stack and the
# internal front http://provisioner.fleet.internal:8080 on another), and fleet_bff_service.tf
# refuses to plan an enabled edge with FLEET_PROVISIONER_URL empty. Forwarded only if named.
FLEET_BFF_AUTH_PROJECT_ID="${FLEET_BFF_AUTH_PROJECT_ID:-$PROJECT_ID}"
VPC_NETWORK="${VPC_NETWORK:-default}"
VPC_SUBNET="${VPC_SUBNET:-substrate-subnet}"
# Staged false and left false: each front is an L4 internal load balancer plus a reserved VIP,
# and the DNS switch is a private zone on the VPC. Both match the roots' own defaults, so
# writing them makes the switch visible in the repo instead of absent from it.
INTERNAL_FRONTS_ENABLED="${INTERNAL_FRONTS_ENABLED:-false}"
INTERNAL_DNS_ENABLED="${INTERNAL_DNS_ENABLED:-false}"

# --- 7. GitHub repo secrets + variables -------------------------------------
if command -v gh >/dev/null 2>&1; then
  log "GitHub repo secrets + variables (${REPO})"
  gh secret   set GCP_WIF_PROVIDER    --repo "$REPO" --body "$WIF_PROVIDER"
  gh secret   set GCP_DEPLOYER_SA     --repo "$REPO" --body "$DEPLOYER"
  gh variable set GCP_PROJECT_ID      --repo "$REPO" --body "$PROJECT_ID"
  gh variable set GCP_REGION          --repo "$REPO" --body "$REGION"
  gh variable set SPA_BUCKET          --repo "$REPO" --body "$SPA_BUCKET"
  gh variable set TF_STATE_BUCKET     --repo "$REPO" --body "$TF_STATE_BUCKET"
  gh variable set FIRESTORE_LOCATION  --repo "$REPO" --body "$FIRESTORE_LOCATION"
  gh variable set SPA_ORIGIN          --repo "$REPO" --body "$SPA_ORIGIN"
  if [ -n "$GOOGLE_ANALYTICS_MEASUREMENT_ID" ]; then
    gh variable set GOOGLE_ANALYTICS_MEASUREMENT_ID --repo "$REPO" --body "$GOOGLE_ANALYTICS_MEASUREMENT_ID"
  else
    REPO_VARIABLE_NAMES="$(gh variable list --repo "$REPO" --json name --jq '.[].name')"
    if printf '%s\n' "$REPO_VARIABLE_NAMES" | grep -Fxq GOOGLE_ANALYTICS_MEASUREMENT_ID; then
      gh variable delete GOOGLE_ANALYTICS_MEASUREMENT_ID --repo "$REPO"
    fi
  fi
  [ -n "${EMAIL_SMTP_HOST:-}" ] && gh variable set EMAIL_SMTP_HOST --repo "$REPO" --body "$EMAIL_SMTP_HOST" || true
  gh variable set EMAIL_SMTP_PORT --repo "$REPO" --body "${EMAIL_SMTP_PORT:-587}"
  gh variable set EMAIL_SMTP_SECURE --repo "$REPO" --body "${EMAIL_SMTP_SECURE:-false}"
  gh variable set EMAIL_SMTP_REQUIRE_TLS --repo "$REPO" --body "${EMAIL_SMTP_REQUIRE_TLS:-true}"
  [ -n "${EMAIL_FROM:-}" ] && gh variable set EMAIL_FROM --repo "$REPO" --body "$EMAIL_FROM" || true
  gh variable set EMAIL_SMTP_AUTH_ENABLED --repo "$REPO" --body "$EMAIL_SMTP_AUTH_ENABLED"
  gh variable set EMAIL_PUBLIC_APP_URL --repo "$REPO" --body "$EMAIL_PUBLIC_APP_URL"
  [ -n "${FIREBASE_ALLOWED_DOMAIN:-}" ] && gh variable set FIREBASE_ALLOWED_DOMAIN --repo "$REPO" --body "$FIREBASE_ALLOWED_DOMAIN" || true
  [ -n "${FIREBASE_CUSTOM_DOMAIN:-}" ] && gh variable set FIREBASE_CUSTOM_DOMAIN --repo "$REPO" --body "$FIREBASE_CUSTOM_DOMAIN" || true
  [ -n "${MARKETING_CUSTOM_DOMAIN:-}" ] && gh variable set MARKETING_CUSTOM_DOMAIN --repo "$REPO" --body "$MARKETING_CUSTOM_DOMAIN" || true

  log "GitHub repo variables — hosted fleet edge (dark)"
  gh variable set FLEET_BFF_ENABLED           --repo "$REPO" --body "false"
  gh variable set FLEET_BFF_SERVICE_NAME      --repo "$REPO" --body "$FLEET_BFF_SERVICE_NAME"
  gh variable set FLEET_BFF_PUBLIC_ORIGIN     --repo "$REPO" --body "$FLEET_BFF_PUBLIC_ORIGIN"
  gh variable set FLEET_BFF_ALLOWED_ORIGINS   --repo "$REPO" --body "$FLEET_BFF_ALLOWED_ORIGINS"
  gh variable set FLEET_BFF_AUTH_PROJECT_ID   --repo "$REPO" --body "$FLEET_BFF_AUTH_PROJECT_ID"
  [ -n "${FLEET_BFF_URLS:-}" ] && gh variable set FLEET_BFF_URLS --repo "$REPO" --body "$FLEET_BFF_URLS" || true
  gh variable set VPC_NETWORK                 --repo "$REPO" --body "$VPC_NETWORK"
  gh variable set VPC_SUBNET                  --repo "$REPO" --body "$VPC_SUBNET"
  [ -n "${FLEET_BFF_GOOGLE_CLIENT_ID:-}" ] && gh variable set FLEET_BFF_GOOGLE_CLIENT_ID --repo "$REPO" --body "$FLEET_BFF_GOOGLE_CLIENT_ID" || true
  gh variable set INTERNAL_FRONTS_ENABLED     --repo "$REPO" --body "$INTERNAL_FRONTS_ENABLED"
  gh variable set INTERNAL_DNS_ENABLED        --repo "$REPO" --body "$INTERNAL_DNS_ENABLED"
  echo "  edge origin: $FLEET_BFF_PUBLIC_ORIGIN (enable with gh variable set FLEET_BFF_ENABLED --repo $REPO --body true)"
  echo "  set (FIREBASE_API_KEY is NOT needed — Terraform derives it from the web app)"
else
  log "gh CLI not found — set these repo secrets/variables manually"
  echo "  secret GCP_WIF_PROVIDER = $WIF_PROVIDER"
  echo "  secret GCP_DEPLOYER_SA  = $DEPLOYER"
  echo "  vars: GCP_PROJECT_ID=$PROJECT_ID GCP_REGION=$REGION SPA_BUCKET=$SPA_BUCKET"
  echo "        TF_STATE_BUCKET=$TF_STATE_BUCKET FIRESTORE_LOCATION=$FIRESTORE_LOCATION SPA_ORIGIN=$SPA_ORIGIN FIREBASE_CUSTOM_DOMAIN=$FIREBASE_CUSTOM_DOMAIN MARKETING_CUSTOM_DOMAIN=$MARKETING_CUSTOM_DOMAIN"
  [ -n "$GOOGLE_ANALYTICS_MEASUREMENT_ID" ] && echo "        GOOGLE_ANALYTICS_MEASUREMENT_ID=$GOOGLE_ANALYTICS_MEASUREMENT_ID"
  echo "        EMAIL_SMTP_AUTH_ENABLED=$EMAIL_SMTP_AUTH_ENABLED EMAIL_PUBLIC_APP_URL=$EMAIL_PUBLIC_APP_URL"
  echo "        FLEET_BFF_ENABLED=false FLEET_BFF_SERVICE_NAME=$FLEET_BFF_SERVICE_NAME FLEET_BFF_PUBLIC_ORIGIN=$FLEET_BFF_PUBLIC_ORIGIN"
  echo "        FLEET_BFF_ALLOWED_ORIGINS=$FLEET_BFF_ALLOWED_ORIGINS FLEET_BFF_AUTH_PROJECT_ID=$FLEET_BFF_AUTH_PROJECT_ID"
  [ -n "${FLEET_BFF_URLS:-}" ] && echo "        FLEET_BFF_URLS=$FLEET_BFF_URLS"
  echo "        VPC_NETWORK=$VPC_NETWORK VPC_SUBNET=$VPC_SUBNET"
  echo "        INTERNAL_FRONTS_ENABLED=$INTERNAL_FRONTS_ENABLED INTERNAL_DNS_ENABLED=$INTERNAL_DNS_ENABLED"
fi

# --- 8. Import seeded secrets into TF state (so first `git push` applies clean)
if command -v terraform >/dev/null 2>&1; then
  log "Importing secret containers into Terraform state"
  terraform -chdir="$TF_DIR" init -input=false -reconfigure \
    -backend-config="bucket=${TF_STATE_BUCKET}" -backend-config="prefix=${TF_STATE_PREFIX}" >/dev/null
  tfimport() { # <address> <id>
    if terraform -chdir="$TF_DIR" state list 2>/dev/null | grep -qxF "$1"; then echo "  $1: already in state";
    else terraform -chdir="$TF_DIR" import -input=false \
      -var="project_id=${PROJECT_ID}" -var="region=${REGION}" -var="spa_bucket_name=${SPA_BUCKET}" \
      -var="email_public_app_url=${EMAIL_PUBLIC_APP_URL}" \
      "$1" "$2" >/dev/null && echo "  $1: imported"; fi; }
  tfimport 'google_secret_manager_secret.stream_token_secret' "projects/${PROJECT_ID}/secrets/stream-token-secret"
  tfimport 'google_secret_manager_secret.identity_hash_pepper' "projects/${PROJECT_ID}/secrets/identity-hash-pepper"
  tfimport 'google_secret_manager_secret.extra["github-token"]'     "projects/${PROJECT_ID}/secrets/github-token"
  tfimport 'google_secret_manager_secret.extra["langsmith-api-key"]' "projects/${PROJECT_ID}/secrets/langsmith-api-key"
  tfimport 'google_secret_manager_secret.extra["langfuse-public-key"]' "projects/${PROJECT_ID}/secrets/langfuse-public-key"
  tfimport 'google_secret_manager_secret.extra["langfuse-secret-key"]' "projects/${PROJECT_ID}/secrets/langfuse-secret-key"
  tfimport 'google_secret_manager_secret.email_smtp_user' "projects/${PROJECT_ID}/secrets/email-smtp-user"
  tfimport 'google_secret_manager_secret.email_smtp_password' "projects/${PROJECT_ID}/secrets/email-smtp-password"
else
  log "terraform not found — skipping secret import"
  echo "  Run the first deploy with ./deploy/gcp/deploy.sh instead of git push"
  echo "  (it stages secret creation), then use git push for subsequent deploys."
fi

# --- Done -------------------------------------------------------------------
cat <<EOF

────────────────────────────────────────────────────────────────────────────
Bootstrap complete for ${PROJECT_ID} (${REGION}).

THREE manual steps remain:
  1. Link a BILLING account:
     https://console.cloud.google.com/billing/linkedaccount?project=${PROJECT_ID}
  2. Firebase -> Authentication -> Sign-in method -> enable Google:
     https://console.firebase.google.com/project/${PROJECT_ID}/authentication/providers
     (Terraform manages the web app, Hosting and authorized domains; only the
      Google OAuth client must be created via this console toggle.)
  3. Point the MARKETING domain at GCP (www.archagentix.com moved off the old
     Hostinger FTP host onto the second Firebase Hosting site
     ${PROJECT_ID}-marketing, created by Terraform on the first apply):
       - DNS at the registrar: CNAME ${MARKETING_CUSTOM_DOMAIN:-www} ->
         ${PROJECT_ID}-marketing.ghs.googlehosted.com (remove the old Hostinger records);
       - wait for the domain to go ACTIVE (TLS is automatic), then publish once:
         gh workflow run deploy-www.yml --repo ${REPO} --ref main
     Full checklist: docs/SEO_AEO.md.

Then deploy: push to main. For the FIRST run, trigger it with all images built:
  gh workflow run deploy.yml -f deploy_all=true --repo ${REPO}

The hosted fleet edge is staged but DARK (FLEET_BFF_ENABLED=false, plus
INTERNAL_FRONTS_ENABLED=false / INTERNAL_DNS_ENABLED=false, origin
${FLEET_BFF_PUBLIC_ORIGIN}); enabling it is an operator decision with its own
preconditions — see "Hosted fleet edge" in docs/GCP_DEPLOY.md.
────────────────────────────────────────────────────────────────────────────
EOF
