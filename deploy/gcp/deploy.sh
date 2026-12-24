#!/usr/bin/env bash
#
# Software Factory — one-shot GCP deploy (no-cost design).
#
# Orchestrates the full deploy from an operator machine: enables APIs, creates
# the Terraform state bucket, stages Secret Manager versions, builds + pushes the
# shared images, publishes the SPA to GCS, and applies Terraform. Idempotent —
# safe to re-run. (For CI, prefer cloudbuild.yaml; this is its local sibling.)
#
# The apply is STAGED to fix an ordering constraint: the SPA bucket and the
# Secret Manager secrets must exist BEFORE the SPA is uploaded and BEFORE the
# Cloud Run revisions (which mount secrets) are created.
#
# Usage:
#   PROJECT_ID=my-proj \
#   SPA_BUCKET=my-proj-aifleet-spa \        # globally-unique
#   TF_STATE_BUCKET=my-proj-tfstate \       # created if missing
#   ./deploy/gcp/deploy.sh
#
# The Firebase Web API key is read from the managed web app by Terraform — no
# FIREBASE_API_KEY input is needed.
#
# Optional env: REGION (asia-south1), AR_REPO (ai-fleet), TF_STATE_PREFIX
#   (ai-fleet/gcp), IMAGE_TAG (git short SHA), FIRESTORE_LOCATION (nam5),
#   SPA_ORIGIN (https://storage.googleapis.com), FIREBASE_ALLOWED_DOMAIN (empty =
#   any verified user), FIREBASE_CUSTOM_DOMAIN (app-site domains, comma list),
#   MARKETING_CUSTOM_DOMAIN (www.archagentix.com; the marketing site's domain —
#   empty = create the www Hosting site without attaching a domain),
#   GOOGLE_ANALYTICS_MEASUREMENT_ID (public GA4 G-... id;
#   empty disables analytics), STREAM_TOKEN_SECRET (auto-generated if unset),
#   IDENTITY_HASH_PEPPER (auto-generated if unset),
#   GITHUB_TOKEN, LANGSMITH_API_KEY, SKIP_BUILD=1 (reuse existing images).
#   Agent tracing: LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY (the managed pair the
#   egress sidecar injects; also mount them on managed_provider_secrets),
#   LANGFUSE_BASE_URL (data-region/self-hosted override; empty = cloud.langfuse.com),
#   LANGFUSE_ENVIRONMENT (trace partition; default prod),
#   LANGFUSE_SERVICE_NAME (OTel service.name; default ai-fleet-agent),
#   LANGFUSE_PROJECT_ID (optional; empty = Analytics resolves the project via API).
#   Email delivery: EMAIL_SMTP_HOST, EMAIL_SMTP_PORT, EMAIL_SMTP_SECURE,
#   EMAIL_SMTP_REQUIRE_TLS, EMAIL_SMTP_USER, EMAIL_SMTP_PASSWORD, EMAIL_FROM,
#   EMAIL_PUBLIC_APP_URL. Its default is the GCS SPA entry point published here;
#   empty SMTP host/from values deploy the email service in not-ready state.
set -euo pipefail

# --- Inputs -----------------------------------------------------------------
: "${PROJECT_ID:?set PROJECT_ID}"
: "${SPA_BUCKET:?set SPA_BUCKET (a globally-unique GCS bucket name)}"
: "${TF_STATE_BUCKET:?set TF_STATE_BUCKET (GCS bucket for Terraform remote state)}"

REGION="${REGION:-asia-south1}"
AR_REPO="${AR_REPO:-ai-fleet}"
TF_STATE_PREFIX="${TF_STATE_PREFIX:-ai-fleet/gcp}"
FIRESTORE_LOCATION="${FIRESTORE_LOCATION:-nam5}"
SPA_ORIGIN="${SPA_ORIGIN:-https://storage.googleapis.com}"
FIREBASE_ALLOWED_DOMAIN="${FIREBASE_ALLOWED_DOMAIN:-}"
FIREBASE_CUSTOM_DOMAIN="${FIREBASE_CUSTOM_DOMAIN:-}"
# www.archagentix.com moved from Hostinger FTP to this project's second Firebase
# Hosting site (<project>-www), managed by Terraform (marketing site + custom
# domain). Empty detaches the domain (site still created).
MARKETING_CUSTOM_DOMAIN="${MARKETING_CUSTOM_DOMAIN:-www.archagentix.com}"
GOOGLE_ONE_TAP_CLIENT_ID="${GOOGLE_ONE_TAP_CLIENT_ID:-}"  # public OAuth Web client id for Google One Tap (optional)
GOOGLE_ANALYTICS_MEASUREMENT_ID="${GOOGLE_ANALYTICS_MEASUREMENT_ID:-}"
AUTH_ADMIN_EMAILS="${AUTH_ADMIN_EMAILS:-}"
AUTH_DEFAULT_ROLE="${AUTH_DEFAULT_ROLE:-viewer}"
EMAIL_SMTP_HOST="${EMAIL_SMTP_HOST:-}"
EMAIL_SMTP_PORT="${EMAIL_SMTP_PORT:-587}"
EMAIL_SMTP_SECURE="${EMAIL_SMTP_SECURE:-false}"
EMAIL_SMTP_REQUIRE_TLS="${EMAIL_SMTP_REQUIRE_TLS:-true}"
EMAIL_SMTP_USER="${EMAIL_SMTP_USER:-}"
EMAIL_SMTP_PASSWORD="${EMAIL_SMTP_PASSWORD:-}"
EMAIL_FROM="${EMAIL_FROM:-}"
EMAIL_PUBLIC_APP_URL="${EMAIL_PUBLIC_APP_URL:-https://storage.googleapis.com/${SPA_BUCKET}/index.html}"
PIPELINE_ORCHESTRATOR_ENABLED="${PIPELINE_ORCHESTRATOR_ENABLED:-false}"
SETTINGS_OPERATOR_INVOKER="${SETTINGS_OPERATOR_INVOKER:-}"
# Agent tracing partition + optional origin (both non-secret; the key pair is
# mounted on the settings service only). Empty base URL keeps cloud.langfuse.com.
# service_name is the OTel resource attribute every trace carries — one value means
# every workload lands in one trace directory, so set it per stack. Empty project id
# leaves Analytics resolving the project through the API.
LANGFUSE_ENVIRONMENT="${LANGFUSE_ENVIRONMENT:-prod}"
LANGFUSE_BASE_URL="${LANGFUSE_BASE_URL:-}"
LANGFUSE_SERVICE_NAME="${LANGFUSE_SERVICE_NAME:-ai-fleet-agent}"
LANGFUSE_PROJECT_ID="${LANGFUSE_PROJECT_ID:-}"
INTERNAL_API_TOKEN="${INTERNAL_API_TOKEN:-}"

# https? and not merely https: a self-hosted instance is fronted on an INTERNAL load balancer
# (terraform-observability's langfuse_front_base_url), which is an http origin by construction —
# nothing about it is reachable from outside the VPC. The clause is terraform's own
# (deploy/gcp/terraform/variables.tf `langfuse_base_url` validation, and
# deploy/gcp/langfuse-cloud.test.js refuses the two drifting), because a gate here that is narrower
# than the module's refuses the exact value the module was widened to accept: the self-hosted
# address. `@` stays out so a userinfo origin cannot carry a key in a value this root ships to
# every service's env, and `[[:space:]]` so a pasted trailing space is an error here rather than a
# DNS failure at runtime. An http origin also has to be routable: this script passes no VPC
# variables at all (they come from that root's terraform.tfvars), so pipeline.tf's own precondition
# — an http:// langfuse_base_url needs telemetry_vpc_egress_enabled or substrate_vpc_egress_enabled —
# is what stops a plan that would otherwise export into a network the service cannot reach.
if [[ -n "$LANGFUSE_BASE_URL" && ! "$LANGFUSE_BASE_URL" =~ ^https?://[^/?#@[:space:]]+$ ]]; then
  echo "ERROR: LANGFUSE_BASE_URL must be empty or a path-free http(s) origin: https://us.cloud.langfuse.com for the vendor, or the http://<internal-front-ip>:3000 that terraform-observability emits as langfuse_front_base_url for a self-hosted one." >&2
  exit 1
fi
if [[ ! "$LANGFUSE_SERVICE_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; then
  echo "ERROR: LANGFUSE_SERVICE_NAME must be one OTel service token (alphanumerics plus . _ -, max 64)." >&2
  exit 1
fi

if [[ -n "$GOOGLE_ANALYTICS_MEASUREMENT_ID" && ! "$GOOGLE_ANALYTICS_MEASUREMENT_ID" =~ ^G-[A-Z0-9]+$ ]]; then
  echo "ERROR: GOOGLE_ANALYTICS_MEASUREMENT_ID must be empty or a GA4 id such as G-XXXXXXXXXX." >&2
  exit 1
fi

if { [ -n "$EMAIL_SMTP_USER" ] && [ -z "$EMAIL_SMTP_PASSWORD" ]; } || \
   { [ -z "$EMAIL_SMTP_USER" ] && [ -n "$EMAIL_SMTP_PASSWORD" ]; }; then
  echo "ERROR: EMAIL_SMTP_USER and EMAIL_SMTP_PASSWORD must both be set (or both omitted)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TF_DIR="$SCRIPT_DIR/terraform"
IMAGE_TAG="${IMAGE_TAG:-$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo latest)}"
AR_HOST="${REGION}-docker.pkg.dev"
IMAGE_BASE="${AR_HOST}/${PROJECT_ID}/${AR_REPO}"

log() { printf '\n\033[1;34m▶ %s\033[0m\n' "$*"; }

# Restore the committed SPA config placeholder so the working tree stays clean.
cleanup() { git -C "$REPO_ROOT" checkout -- public/config.js 2>/dev/null || true; }
trap cleanup EXIT

# --- Preflight --------------------------------------------------------------
log "Preflight"
for cmd in gcloud terraform gsutil; do
  command -v "$cmd" >/dev/null || { echo "missing required tool: $cmd"; exit 1; }
done
if [ "${SKIP_BUILD:-}" != "1" ]; then
  command -v docker >/dev/null || { echo "missing docker (or set SKIP_BUILD=1 to reuse pushed images)"; exit 1; }
fi
gcloud config set project "$PROJECT_ID" >/dev/null
gcloud auth print-access-token >/dev/null 2>&1 || { echo "run 'gcloud auth login' first"; exit 1; }

# Terraform vars reused across every apply.
TFVARS=(
  -var="project_id=${PROJECT_ID}"
  -var="region=${REGION}"
  -var="artifact_repo=${AR_REPO}"
  -var="spa_bucket_name=${SPA_BUCKET}"
  -var="firestore_location=${FIRESTORE_LOCATION}"
  -var="image_tag=${IMAGE_TAG}"
  -var="spa_origin=${SPA_ORIGIN}"
  -var="firebase_allowed_domain=${FIREBASE_ALLOWED_DOMAIN}"
  -var="google_one_tap_client_id=${GOOGLE_ONE_TAP_CLIENT_ID}"
  -var="auth_admin_emails=${AUTH_ADMIN_EMAILS}"
  -var="auth_default_role=${AUTH_DEFAULT_ROLE}"
  -var="email_smtp_host=${EMAIL_SMTP_HOST}"
  -var="email_smtp_port=${EMAIL_SMTP_PORT}"
  -var="email_smtp_secure=${EMAIL_SMTP_SECURE}"
  -var="email_smtp_require_tls=${EMAIL_SMTP_REQUIRE_TLS}"
  -var="email_from=${EMAIL_FROM}"
  -var="email_public_app_url=${EMAIL_PUBLIC_APP_URL}"
  -var="pipeline_orchestrator_enabled=${PIPELINE_ORCHESTRATOR_ENABLED}"
  -var="settings_operator_invoker=${SETTINGS_OPERATOR_INVOKER}"
  -var="langfuse_environment=${LANGFUSE_ENVIRONMENT}"
  -var="langfuse_service_name=${LANGFUSE_SERVICE_NAME}"
  -var="langfuse_project_id=${LANGFUSE_PROJECT_ID}"
  -var="langfuse_base_url=${LANGFUSE_BASE_URL}"
  -var="marketing_custom_domain=${MARKETING_CUSTOM_DOMAIN}"
)
if [ -n "$FIREBASE_CUSTOM_DOMAIN" ]; then
  CUSTOM_DOMAIN_JSON="$(echo "$FIREBASE_CUSTOM_DOMAIN" | jq -Rc 'split(",") | map(gsub("^\\s+|\\s+$"; "") | gsub("^https?://"; "") | gsub("/+$"; "")) | map(select(length > 0))')"
  TFVARS+=( -var="custom_domain=${CUSTOM_DOMAIN_JSON}" )
fi

# --- 1. Enable APIs ---------------------------------------------------------
log "Enabling required APIs"
gcloud services enable \
  run.googleapis.com artifactregistry.googleapis.com pubsub.googleapis.com \
  cloudscheduler.googleapis.com firestore.googleapis.com secretmanager.googleapis.com \
  cloudbuild.googleapis.com iam.googleapis.com iamcredentials.googleapis.com \
  storage.googleapis.com

# Reuse the deployed token on subsequent runs; generate it once on the first
# deploy. Keep it out of Terraform command arguments and shell output.
if [ -z "$INTERNAL_API_TOKEN" ]; then
  INTERNAL_API_TOKEN_VERSION="$(gcloud secrets versions list internal-api-token \
    --project "$PROJECT_ID" --filter='state=ENABLED' --limit=1 \
    --format='value(name)' 2>/dev/null || true)"
  if [ -n "$INTERNAL_API_TOKEN_VERSION" ]; then
    INTERNAL_API_TOKEN="$(gcloud secrets versions access "$INTERNAL_API_TOKEN_VERSION" \
      --secret=internal-api-token --project "$PROJECT_ID")"
  else
    INTERNAL_API_TOKEN="$(openssl rand -base64 48 2>/dev/null | tr -d '\n' || head -c 48 /dev/urandom | base64 | tr -d '\n')"
  fi
fi
[ -n "$INTERNAL_API_TOKEN" ] || { echo "Unable to prepare mandatory internal S2S token" >&2; exit 1; }
export TF_VAR_internal_api_token="$INTERNAL_API_TOKEN"

# --- 2. Terraform state bucket (idempotent) ---------------------------------
log "Ensuring Terraform state bucket gs://${TF_STATE_BUCKET}"
if ! gsutil ls -b "gs://${TF_STATE_BUCKET}" >/dev/null 2>&1; then
  gsutil mb -p "$PROJECT_ID" -l "$REGION" -b on "gs://${TF_STATE_BUCKET}"
  gsutil versioning set on "gs://${TF_STATE_BUCKET}"
fi

# --- 3. Terraform init ------------------------------------------------------
log "terraform init"
terraform -chdir="$TF_DIR" init -input=false -reconfigure \
  -backend-config="bucket=${TF_STATE_BUCKET}" \
  -backend-config="prefix=${TF_STATE_PREFIX}"

# --- 4. Bootstrap apply: APIs + Artifact Registry + secrets + SPA bucket -----
# These must exist before we push images, add secret versions, or upload the SPA.
log "Bootstrap apply (registry, secrets, SPA bucket)"
terraform -chdir="$TF_DIR" apply -input=false -auto-approve "${TFVARS[@]}" \
  -target=google_project_service.services \
  -target=google_artifact_registry_repository.docker \
  -target=google_secret_manager_secret.stream_token_secret \
  -target=google_secret_manager_secret.org_jwt_secret \
  -target=google_secret_manager_secret.email_smtp_user \
  -target=google_secret_manager_secret.email_smtp_password \
  -target=google_secret_manager_secret.identity_hash_pepper \
  -target=google_secret_manager_secret.extra \
  -target=google_storage_bucket.spa \
  -target=google_storage_bucket_iam_member.spa_public_read

# --- 5. Secret versions ------------------------------------------------------
# Two policies, deliberately. A secret whose VALUE came from the environment
# CONVERGES onto it: an already-stored wrong value (a truncated Cashfree key
# caused a production 401) must be repairable by re-running this script, and a
# corrected value is added as a new version that `version = "latest"` refs pick
# up on the next revision. A secret we GENERATE stays first-write-wins, because
# converging a freshly generated random would rotate the token on every deploy.
log "Staging Secret Manager versions"
enabled_value() {
  local v
  v=$(gcloud secrets versions list "$1" --project "$PROJECT_ID" \
    --filter='state=ENABLED' --format='value(name)' 2>/dev/null | head -n1)
  [ -n "$v" ] && gcloud secrets versions access "$v" --secret "$1" --project "$PROJECT_ID" 2>/dev/null || true
}
seed_secret() { # id, value — converge onto the provided value
  local id="$1" val="$2" cur
  cur="$(enabled_value "$id")"
  if [ "$val" = "$cur" ]; then echo "  $id: up to date"
  else printf '%s' "$val" | gcloud secrets versions add "$id" --project "$PROJECT_ID" --data-file=- >/dev/null
    echo "  $id: seeded (corrected existing version)"; fi
}
seed_once() { # id, value — never rotate an existing version
  if gcloud secrets versions list "$1" --project "$PROJECT_ID" \
      --filter='state=ENABLED' --format='value(name)' 2>/dev/null | grep -q .
  then echo "  $1: already has a version (unchanged)"
  else printf '%s' "$2" | gcloud secrets versions add "$1" --project "$PROJECT_ID" --data-file=- >/dev/null
    echo "  $1: seeded"; fi
}

# stream-token-secret: never printed; generated once if absent (do NOT rotate on redeploy).
STREAM_TOKEN_SECRET="${STREAM_TOKEN_SECRET:-$(openssl rand -base64 32 2>/dev/null | tr -d '\n' || head -c 32 /dev/urandom | base64 | tr -d '\n')}"
seed_once stream-token-secret "$STREAM_TOKEN_SECRET"
IDENTITY_HASH_PEPPER="${IDENTITY_HASH_PEPPER:-$(openssl rand -base64 48 2>/dev/null | tr -d '\n' || head -c 48 /dev/urandom | base64 | tr -d '\n')}"
seed_once identity-hash-pepper "$IDENTITY_HASH_PEPPER"
# org-jwt-secret is Terraform-managed (random_password + secret version); no seed here.
if [ -n "${GITHUB_TOKEN:-}" ]; then      seed_secret github-token      "$GITHUB_TOKEN"; fi
if [ -n "${LANGSMITH_API_KEY:-}" ]; then seed_secret langsmith-api-key "$LANGSMITH_API_KEY"; fi
if [ -n "${LANGFUSE_PUBLIC_KEY:-}" ]; then seed_secret langfuse-public-key "$LANGFUSE_PUBLIC_KEY"; fi
if [ -n "${LANGFUSE_SECRET_KEY:-}" ]; then seed_secret langfuse-secret-key "$LANGFUSE_SECRET_KEY"; fi
if [ -n "$EMAIL_SMTP_USER" ]; then seed_secret email-smtp-user "$EMAIL_SMTP_USER"; fi
if [ -n "$EMAIL_SMTP_PASSWORD" ]; then seed_secret email-smtp-password "$EMAIL_SMTP_PASSWORD"; fi

# The telemetry plane (deploy/gcp/terraform-observability) holds three values, and
# deploy.sh seeds them only when the operator supplies one. Unlike the containers
# above, their Secret Manager objects are created by THAT root's apply (secrets.tf) and
# not by bootstrap.sh — the flexprice and litellm roots own theirs the same way, so
# pre-creating them here would put one container in two states and make the plane's
# first apply fail with ALREADY_EXISTS. Seeding therefore requires the apply to have
# happened, and says so instead of letting a raw gcloud error stand in for the hint.
# Nothing is generated here, unlike stream-token-secret: a Grafana admin password
# created by a script and never printed is a lockout, and no workload in the plane needs
# the container to be populated to boot (the pods that read it fail visibly, per APPLY.md §7).
seed_plane_secret() { # id, value — refuse to seed a container the plane has not created
  if ! gcloud secrets describe "$1" --project "$PROJECT_ID" >/dev/null 2>&1; then
    echo "ERROR: Secret Manager container '$1' does not exist. deploy/gcp/terraform-observability" >&2
    echo "       creates it (secrets.tf), so apply that root first (APPLY.md §4) — or unset" >&2
    echo "       the variable to deploy without the plane." >&2
    exit 1
  fi
  seed_secret "$1" "$2"
}
if [ -n "${GRAFANA_ADMIN_USER:-}" ];      then seed_plane_secret grafana-admin-user     "$GRAFANA_ADMIN_USER"; fi
if [ -n "${GRAFANA_ADMIN_PASSWORD:-}" ];  then seed_plane_secret grafana-admin-password "$GRAFANA_ADMIN_PASSWORD"; fi
if [ -n "${AGENTEVALS_JUDGE_API_KEY:-}" ]; then seed_plane_secret agentevals-judge-openai-api-key "$AGENTEVALS_JUDGE_API_KEY"; fi

enabled_version() {
  gcloud secrets versions list "$1" --project "$PROJECT_ID" \
    --filter='state=ENABLED' --limit=1 --format='value(name)'
}
# Agent traces need BOTH halves mounted on the settings service (managed_provider_secrets);
# the sidecar rebuilds the Basic pair from them. A missing half only costs observability —
# export is fail-open by design — so this warns instead of blocking the deploy.
if [ -z "$(enabled_version langfuse-public-key)" ] || [ -z "$(enabled_version langfuse-secret-key)" ]; then
  echo "  ! langfuse-public-key / langfuse-secret-key have no enabled version:" >&2
  echo "    agent runs will deploy without traces. Set LANGFUSE_PUBLIC_KEY +" >&2
  echo "    LANGFUSE_SECRET_KEY and add both to var.managed_provider_secrets." >&2
fi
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
TFVARS+=( -var="email_smtp_auth_enabled=${EMAIL_SMTP_AUTH_ENABLED}" )

# kube-prometheus-stack's grafana subchart reads admin-user AND admin-password from ONE
# Secret (admin.existingSecret), so a half-populated pair is the worst state: the pod
# becomes ready and then refuses every login, which reads as a wrong password rather than
# a missing key. A plane that was never applied has NEITHER container, and that is not a
# misconfiguration — so this gate is silent on a stack with no telemetry plane instead of
# warning on every deploy.
GRAFANA_CONTAINERS=0
for id in grafana-admin-user grafana-admin-password; do
  gcloud secrets describe "$id" --project "$PROJECT_ID" >/dev/null 2>&1 && GRAFANA_CONTAINERS=$((GRAFANA_CONTAINERS + 1))
done
if [ "$GRAFANA_CONTAINERS" = 1 ]; then
  echo "ERROR: only one of grafana-admin-user / grafana-admin-password exists in Secret Manager." >&2
  echo "       Both are created together by deploy/gcp/terraform-observability (secrets.tf, on" >&2
  echo "       stack_enabled) and Grafana reads both keys from one Kubernetes Secret. Re-apply" >&2
  echo "       that root, or remove the stray container (APPLY.md §2)." >&2
  exit 1
elif [ "$GRAFANA_CONTAINERS" = 2 ]; then
  # Probed inside `if` conditions, not bare assignments: enabled_version has no redirect,
  # so on an empty container gcloud's non-zero exit would abort the deploy at an assignment.
  GRAFANA_USER_READY=false
  if [ -n "$(enabled_version grafana-admin-user 2>/dev/null)" ]; then GRAFANA_USER_READY=true; fi
  GRAFANA_PASSWORD_READY=false
  if [ -n "$(enabled_version grafana-admin-password 2>/dev/null)" ]; then GRAFANA_PASSWORD_READY=true; fi
  if [ "$GRAFANA_USER_READY" != "$GRAFANA_PASSWORD_READY" ]; then
    echo "ERROR: grafana-admin-user and grafana-admin-password must both have an enabled version (or neither may)." >&2
    exit 1
  elif [ "$GRAFANA_PASSWORD_READY" = false ]; then
    echo "  ! grafana-admin-* have no enabled version: the plane's Grafana will not be loggable" >&2
    echo "    into. Set GRAFANA_ADMIN_USER + GRAFANA_ADMIN_PASSWORD here, or seed and mirror per" >&2
    echo "    deploy/gcp/terraform-observability/APPLY.md §2." >&2
  fi
fi

# --- 6. Build + push images -------------------------------------------------
if [ "${SKIP_BUILD:-}" = "1" ]; then
  log "SKIP_BUILD=1 — reusing images already pushed at tag ${IMAGE_TAG}"
else
  log "Building + pushing images (tag ${IMAGE_TAG})"
  gcloud auth configure-docker "$AR_HOST" -q
  cd "$REPO_ROOT"
  # The Firebase Web SDK ships as committed static assets under public/vendor/firebase/
  # and is published to GCS by the gsutil rsync in step 7 — nothing to stage here.
  build_push() { # service, dockerfile
    docker build -f "deploy/gcp/$2" -t "${IMAGE_BASE}/$1:${IMAGE_TAG}" .
    docker push "${IMAGE_BASE}/$1:${IMAGE_TAG}"
  }
  build_push_context() { # service, dockerfile, context
    docker build -f "$2" -t "${IMAGE_BASE}/$1:${IMAGE_TAG}" "$3"
    docker push "${IMAGE_BASE}/$1:${IMAGE_TAG}"
  }
  build_push gateway       Dockerfile.gateway
  build_push substrate-actor Dockerfile.substrate-actor  # gVisor actor image; digest-pinned into substrate_planner_image at deploy time
  build_push pipeline-orchestrator Dockerfile.orchestrator
  build_push proxy Dockerfile.proxy
  build_push email-service Dockerfile.email
  build_push identity-verification Dockerfile.identity-verification
  build_push provisioner Dockerfile.provisioner
  build_push billing Dockerfile.billing
  build_push_context org-service services/org/Dockerfile services/org
  # Settings copies the shared-core harness catalog, so it builds at repo root.
  build_push_context settings-service services/settings/Dockerfile .
fi

# --- 7. Publish the SPA to GCS ----------------------------------------------
log "Publishing SPA to gs://${SPA_BUCKET}"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
GATEWAY_URL="https://gateway-${PROJECT_NUMBER}.${REGION}.run.app"
# The in-cluster control plane's front host (deploy/gcp/terraform-fleet's var.ingress_hostname,
# the same name the workflow reads). Unset keeps __FLEET_BFF__ empty: the platform Fleet page then
# renders "not configured" instead of dialing a host that does not exist. The line stays in the
# runtime-config set so every deploy path emits the same config.js.
FLEET_BFF_URL=""
[ -n "${FLEET_INGRESS_HOSTNAME:-}" ] && FLEET_BFF_URL="https://${FLEET_INGRESS_HOSTNAME}"
# A browser-reachable Langfuse UI for the fleet app's Costs tab. This path does not build or
# stage public/fleet (only the Firebase deploy-spa job publishes /fleet/), so the value stays
# empty here — the line is kept so every deploy path emits the same config.js.
FLEET_LANGFUSE_UI_URL="${FLEET_LANGFUSE_UI_URL:-}"
# Publishes window.__FLEET_AGENT_CHAT__, which hands the Agent view's conversation pane to the fleet
# app (public/js/views/agent.js). Empty is off: the omnibox transcript and composer stay, because the
# fleet chat runs the organisation's project agent and the omnibox runs the platform's own turn.
# This path also never stages public/fleet-embed, so an on here would only ever show the fallback.
FLEET_AGENT_CHAT="${FLEET_AGENT_CHAT:-}"
if [ -n "$FLEET_AGENT_CHAT" ] && [ "$FLEET_AGENT_CHAT" != "true" ]; then
  echo "FLEET_AGENT_CHAT must be empty or true; it is published as window.__FLEET_AGENT_CHAT__." >&2
  exit 1
fi
printf '%s\n' \
  "window.__API_BASE__='$GATEWAY_URL';" \
  "window.__GA_MEASUREMENT_ID__='$GOOGLE_ANALYTICS_MEASUREMENT_ID';" \
  "window.__FLEET_BFF__='$FLEET_BFF_URL';" \
  "window.__FLEET_LANGFUSE_UI__='$FLEET_LANGFUSE_UI_URL';" \
  "window.__FLEET_AGENT_CHAT__='$FLEET_AGENT_CHAT';" \
  "(()=>{const link=document.createElement('link');link.rel='preconnect';link.href=window.__API_BASE__;link.crossOrigin='anonymous';document.head.appendChild(link);})();" \
  > "$REPO_ROOT/public/config.js"
gsutil -m rsync -r -d "$REPO_ROOT/public" "gs://${SPA_BUCKET}"
gsutil setmeta -h "Cache-Control:no-store" "gs://${SPA_BUCKET}/config.js"
gsutil -m setmeta -h "Content-Type:text/javascript" "gs://${SPA_BUCKET}/**/*.mjs" >/dev/null 2>&1 || true

# --- 8. Full apply ----------------------------------------------------------
log "Full apply (Cloud Run services, Pub/Sub, Scheduler, Firestore, IAM)"

# Idempotently import pre-existing Firestore composite indexes if missing from state
chunks_idx_addr="google_firestore_index.attachment_chunks_by_conversation_and_embedding"
if ! terraform -chdir="$TF_DIR" state list 2>/dev/null | grep -qxF "$chunks_idx_addr"; then
  existing_chunks_idx="$(gcloud firestore indexes composite list --project="${PROJECT_ID}" --format=json 2>/dev/null | jq -r '.[] | select((.queryScope=="COLLECTION_GROUP" or .queryScope==null) and ((.name | contains("/collectionGroups/chunks/indexes/")) or (.fields[0].fieldPath=="conversationId" and .fields[1].fieldPath=="embedding"))) | .name' 2>/dev/null | head -n 1 || true)"
  if [ -n "$existing_chunks_idx" ]; then
    echo "Importing existing Firestore attachment chunks vector index ($existing_chunks_idx) into Terraform state..."
    terraform -chdir="$TF_DIR" import -input=false "${TFVARS[@]}" -var="api_base_url=${GATEWAY_URL}" "$chunks_idx_addr" "$existing_chunks_idx" || true
  fi
fi

users_idx_addr="google_firestore_index.org_users_by_created_at"
if ! terraform -chdir="$TF_DIR" state list 2>/dev/null | grep -qxF "$users_idx_addr"; then
  existing_users_idx="$(gcloud firestore indexes composite list --project="${PROJECT_ID}" --format=json 2>/dev/null | jq -r '.[] | select((.name | contains("/collectionGroups/users/indexes/")) or (.fields[0].fieldPath=="org_id" and .fields[1].fieldPath=="created_at")) | .name' 2>/dev/null | head -n 1 || true)"
  if [ -n "$existing_users_idx" ]; then
    echo "Importing existing Firestore org users index ($existing_users_idx) into Terraform state..."
    terraform -chdir="$TF_DIR" import -input=false "${TFVARS[@]}" -var="api_base_url=${GATEWAY_URL}" "$users_idx_addr" "$existing_users_idx" || true
  fi
fi

terraform -chdir="$TF_DIR" apply -input=false -auto-approve "${TFVARS[@]}" \
  -var="api_base_url=${GATEWAY_URL}"

# --- 9. Report --------------------------------------------------------------
log "Done"
terraform -chdir="$TF_DIR" output || true
cat <<EOF

  Gateway API : ${GATEWAY_URL}
  SPA         : https://storage.googleapis.com/${SPA_BUCKET}/index.html

  www.archagentix.com is served from GCP, not Hostinger any more: Firebase
  Hosting site ${PROJECT_ID}-marketing (created by Terraform above) and published by
  the deploy-www.yml workflow — no FTP push.

  Next, in the Firebase console:
    - enable the Google sign-in provider (Authentication → Sign-in method), and
    - add the SPA origin (${SPA_ORIGIN}) and the gateway URL (${GATEWAY_URL})
      to Authentication → Settings → Authorized domains.

  Manual steps for the ${MARKETING_CUSTOM_DOMAIN:-www} domain (once, if set):
    - CNAME ${MARKETING_CUSTOM_DOMAIN:-www} → ${PROJECT_ID}-marketing.ghs.googlehosted.com
      at the registrar (remove the old Hostinger A records first);
    - Firebase console → Hosting → ${PROJECT_ID}-marketing → wait for ACTIVE + TLS;
    - gh workflow run deploy-www.yml --repo <owner/repo> --ref main   # first CD publish
    - full cutover checklist: docs/SEO_AEO.md
EOF
