#!/usr/bin/env bash
# s09b — deploy ALL platform services (Cloud Run set + org/settings/clm) into the
# flexprice-local kind cluster as normal Deployments, plus the four Firebase
# Hosting targets (public/, marketing/, secrets/, admin/) served by nginx in the
# cluster, reachable at the real archagentix.com hostnames via /etc/hosts.
#
# Idempotent (tokens/certs kept on re-run), like 50-bff-spa.sh. Nothing plaintext
# is written to a repo file or printed.
#
# Auth model: gateway runs AUTH_MODE=firebase — Google sign-in against the public
# Firebase web config committed in deploy/symphony/deployments.yaml, mirroring
# production. PLATFORM_AUTH=disabled restores the open no-login profile, which
# cannot use /api/org/me (see the Google SSO block below). Fixed dev tokens give
# every service its S2S access. Provider keys for the egress proxy are seeded
# through the settings vault UI (env fallback is forbidden by design —
# services/proxy/AGENTS.md).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../.."
FLEET_ROOT=$PWD
REPO_ROOT=$(cd .. && pwd)
NS=symphony
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
MANIFESTS=deploy/symphony
HOSTS="platform.archagentix.com www.archagentix.com secrets.archagentix.com admin.archagentix.com"

command -v docker >/dev/null 2>&1 || { echo "docker required to build the service images" >&2; exit 1; }
command -v kind   >/dev/null 2>&1 || { echo "kind required" >&2; exit 1; }
kind get clusters | grep -qx "$KIND_CLUSTER" || { echo "kind cluster '$KIND_CLUSTER' not found — run setup steps 1+ first" >&2; exit 1; }

kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -

# --- TLS cert (mkcert) for the four archagentix.com hosts ---------------------
if kubectl -n "$NS" get secret platform-tls >/dev/null 2>&1; then
  echo "secret platform-tls exists — keeping existing cert"
else
  command -v mkcert >/dev/null 2>&1 || { echo "mkcert absent: brew install mkcert && mkcert -install" >&2; exit 1; }
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  # shellcheck disable=SC2086
  mkcert -cert-file "$tmp/tls.crt" -key-file "$tmp/tls.key" $HOSTS >/dev/null 2>&1
  kubectl -n "$NS" create secret tls platform-tls --cert="$tmp/tls.crt" --key="$tmp/tls.key" \
    --dry-run=client -o yaml | kubectl apply -f -
  echo "created secret platform-tls ($HOSTS)"
fi

# --- local DNS: /etc/hosts -> the kind ingress on 127.0.0.1:443 ---------------
if grep -qE 'platform\.archagentix\.com' /etc/hosts; then
  echo "/etc/hosts already maps the archagentix.com hosts"
else
  echo "adding $HOSTS to /etc/hosts (sudo)"
  printf '127.0.0.1 %s\n' "$HOSTS" | sudo tee -a /etc/hosts >/dev/null \
    || echo "WARN: could not edit /etc/hosts — add '127.0.0.1 $HOSTS' manually"
fi

# --- fleet control-plane front for the SPA's Fleet view ------------------------
# fleet.archagentix.com → fleet-bff DIRECT (bearer auth, no oauth2-proxy), mirroring
# production's __FLEET_BFF__. Cert + ingress + the BFF's Firebase-token settings.
if ! kubectl -n fleet-system get secret fleet-archagentix-tls >/dev/null 2>&1; then
  command -v mkcert >/dev/null 2>&1 || { echo "mkcert absent: brew install mkcert && mkcert -install" >&2; exit 1; }
  tmpf=$(mktemp -d); trap 'rm -rf "$tmpf"' EXIT
  mkcert -cert-file "$tmpf/tls.crt" -key-file "$tmpf/tls.key" fleet.archagentix.com >/dev/null 2>&1
  kubectl -n fleet-system create secret tls fleet-archagentix-tls --cert="$tmpf/tls.crt" --key="$tmpf/tls.key" \
    --dry-run=client -o yaml | kubectl apply -f -
  echo "created secret fleet-archagentix-tls (fleet.archagentix.com)"
fi
grep -qE 'fleet\.archagentix\.com' /etc/hosts \
  || { echo "adding fleet.archagentix.com to /etc/hosts (sudo)"; printf '127.0.0.1 fleet.archagentix.com\n' | sudo tee -a /etc/hosts >/dev/null \
       || echo "WARN: add '127.0.0.1 fleet.archagentix.com' to /etc/hosts manually"; }

# --- fixed dev tokens (create once, reuse on re-run) --------------------------
if kubectl -n "$NS" get secret symphony-dev-tokens >/dev/null 2>&1; then
  echo "secret symphony-dev-tokens exists — keeping existing tokens"
else
  kubectl -n "$NS" create secret generic symphony-dev-tokens \
    --from-literal=INTERNAL_API_TOKEN="$(openssl rand -hex 32)" \
    --from-literal=ORG_INTERNAL_API_TOKEN="$(openssl rand -hex 32)" \
    --from-literal=STREAM_TOKEN_SECRET="$(openssl rand -hex 32)" \
    --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
    --dry-run=client -o yaml | kubectl apply -f -
  echo "created secret symphony-dev-tokens (4 keys)"
fi

# --- platform-managed provider keys (from the root .env, never printed) -------
# Mirrors services/settings/app/services/secrets_service.py MANAGED_ENV; the
# egress sidecar (no PROXY_ORG_ID) resolves these via /internal/s2s/managed-secrets.
MANAGED_KEYS=(GEMINI_API_KEY GITHUB_TOKEN ANTHROPIC_API_KEY OPENAI_API_KEY HUGGINGFACE_API_KEY LANGSMITH_API_KEY OPENROUTER_API_KEY LANGSMITH_GATEWAY_API_KEY LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY DIGILOCKER_CLIENT_ID DIGILOCKER_CLIENT_SECRET)
ARGS=()
# Two .env locations: the repo root (what the guide at the end of this step names) and
# fleet-local/.env, which is where 00-prereqs.sh already reads the operator's credentials from.
# First match wins per key, because two --from-literal for one name makes kubectl fail with
# "key appears more than once". Stripping whitespace and CR is not cosmetic: a CRLF-authored line
# leaves a trailing \r inside $v, which travels in the Secret to the provider as part of the key
# and comes back as an opaque 401.
for envf in "$REPO_ROOT/.env" "$FLEET_ROOT/.env"; do
  [ -f "$envf" ] || continue
  while IFS='=' read -r k v; do
    v="$(printf %s "$v" | tr -d ' \t\r\n')"
    for m in "${MANAGED_KEYS[@]}"; do
      [ "$k" = "$m" ] || continue
      [ -n "$v" ] || continue
      have=0
      for a in "${ARGS[@]:-}"; do case "$a" in "--from-literal=$k="*) have=1 ;; esac; done
      [ "$have" = 1 ] || ARGS+=("--from-literal=$k=$v")
    done
  done < <(grep -E "^[A-Z_]+=" "$envf")
done
if [ "${#ARGS[@]}" -gt 0 ]; then
  kubectl -n "$NS" create secret generic symphony-managed-keys "${ARGS[@]}" \
    --dry-run=client -o yaml | kubectl apply -f -
  echo "secret symphony-managed-keys updated (${#ARGS[@]} keys from .env)"
else
  echo "no provider keys in $REPO_ROOT/.env or $FLEET_ROOT/.env — skipping symphony-managed-keys (agent egress will fail closed until keys are added)"
fi

# --- build + load images (kind has no registry; --name transfer as in 50-bff) --
# build <image-tag> <dockerfile> [context-dir] — skipped unless FORCE_BUILD=1 or
# the local image is missing (source changes => pass FORCE_BUILD=1).
build() {
  local tag=$1 dockerfile=$2 ctx=${3:-$REPO_ROOT}
  if [ "${FORCE_BUILD:-0}" != "1" ] && docker image inspect "$tag" >/dev/null 2>&1; then
    echo "image $tag exists — skipping build (FORCE_BUILD=1 to rebuild)"
  else
    echo "building $tag from $dockerfile (context $ctx)"
    docker build -f "$dockerfile" -t "$tag" "$ctx"
  fi
  kind load docker-image "$tag" --name "$KIND_CLUSTER"
}

echo "node scripts/build-marketing-site.js (fresh marketing/ for the sites image)"
node "$REPO_ROOT/scripts/build-marketing-site.js"

# The Fleet view mounts the fleet app as an ES module at /fleet-embed/ — built
# from fleet-local/apps/spa and staged into public/ exactly like deploy.yml's
# deploy-spa job (public/fleet-embed/ is gitignored). Skipped when already staged
# unless FORCE_BUILD=1.
if [ "${FORCE_BUILD:-0}" = "1" ] || [ ! -f "$REPO_ROOT/public/fleet-embed/fleet-embed.js" ]; then
  echo "npm ci --prefix fleet-local && build:embed (@fleet-local/spa)"
  npm ci --prefix "$FLEET_ROOT" --no-audit --no-fund
  npm --prefix "$FLEET_ROOT" run build:embed -w @fleet-local/spa
  rm -rf "$REPO_ROOT/public/fleet-embed"
  cp -R "$FLEET_ROOT/apps/spa/dist-embed" "$REPO_ROOT/public/fleet-embed"
fi

build symphony-gateway:local            "$REPO_ROOT/deploy/gcp/Dockerfile.gateway"
build symphony-orchestrator:local       "$REPO_ROOT/deploy/gcp/Dockerfile.orchestrator"
build symphony-provisioner:local        "$REPO_ROOT/deploy/gcp/Dockerfile.provisioner"
build symphony-proxy:local              "$REPO_ROOT/deploy/gcp/Dockerfile.proxy"
build symphony-admin:local              "$REPO_ROOT/deploy/gcp/Dockerfile.admin"
build symphony-billing:local            "$REPO_ROOT/deploy/gcp/Dockerfile.billing"
build symphony-email:local              "$REPO_ROOT/deploy/gcp/Dockerfile.email"
build symphony-identity:local           "$REPO_ROOT/deploy/gcp/Dockerfile.identity-verification"
build symphony-settings:local           "$REPO_ROOT/services/settings/Dockerfile"
build symphony-org:local                "$REPO_ROOT/services/org/Dockerfile"          "$REPO_ROOT/services/org"
build symphony-clm-inference:local      "$REPO_ROOT/services/clm-inference/Dockerfile" "$REPO_ROOT/services/clm-inference"
build symphony-firestore-emulator:local "$MANIFESTS/firestore-emulator/Dockerfile"     "$FLEET_ROOT/$MANIFESTS/firestore-emulator"
build symphony-sites:local              "$MANIFESTS/sites/Dockerfile"                  "$REPO_ROOT"

# --- apply + wait --------------------------------------------------------------
kubectl apply -f "$MANIFESTS/configmap.yaml"
kubectl apply -f "$MANIFESTS/firestore.yaml"
kubectl apply -f "$MANIFESTS/postgres.yaml"
kubectl apply -f "$MANIFESTS/deployments.yaml"
kubectl apply -f "$MANIFESTS/services.yaml"
kubectl apply -f "$MANIFESTS/ingress.yaml"
kubectl apply -f "$MANIFESTS/fleet-bff-ingress.yaml"
# The BFF verifies the platform-forwarded Firebase ID tokens itself; point it at
# the same project the gateway validates against and allow the SPA's origin.
kubectl -n fleet-system set env deploy/fleet-bff \
  FLEET_AUTH_PROJECT_ID=adlc-9e72f \
  FLEET_ALLOWED_ORIGINS=https://platform.archagentix.com >/dev/null

# --- Google SSO on the platform host ------------------------------------------
# symphony-common keeps AUTH_MODE=disabled so a first run never depends on an
# identity provider, but disabled is not a working login: the gateway synthesises
# `user: null` (services/gateway/src/auth.js:133), so public/js/auth.js installs no
# access-token provider, and services/org default-denies every /api/v1/* call lacking
# a bearer (services/org/app/middleware/auth.py) — which is the /api/org/me 401.
# Production sets firebase on the GATEWAY ONLY (deploy/gcp/terraform/locals.tf:113,
# "only the gateway actually enforces app-auth") against the public web config already
# in deployments.yaml:32-36; services/org and settings already carry
# IDP_ENABLED/IDP_FIREBASE_PROJECT, and the SDK verifies over Google's public certs, so
# no service-account key is needed here. PLATFORM_AUTH=disabled opts back out.
# -c gateway because the sibling stream-token-broker container must not inherit it.
# Set after the apply above on purpose: deployments.yaml never declares this key, so a
# later apply cannot undo it (three-way merge leaves it in live state).
PLATFORM_AUTH=${PLATFORM_AUTH:-firebase}
if [ "$PLATFORM_AUTH" = "firebase" ]; then
  kubectl -n "$NS" set env deploy/symphony-gateway -c gateway AUTH_MODE=firebase >/dev/null
  echo "gateway AUTH_MODE=firebase — Google sign-in at https://platform.archagentix.com"
else
  kubectl -n "$NS" set env deploy/symphony-gateway -c gateway AUTH_MODE=disabled >/dev/null
  echo "gateway AUTH_MODE=disabled — /api/org/me stays 401: no bearer is issued for services/org"
fi

PLATFORM_DEPS="symphony-firestore-emulator symphony-postgres symphony-gateway symphony-agent
  symphony-orchestrator symphony-provisioner symphony-org symphony-settings symphony-admin
  symphony-billing symphony-email symphony-identity symphony-clm-inference symphony-sites"
# Restart every deployment first, then wait for them. Mutable :local tags mean `apply` alone
# rolls nothing when the manifest bytes are unchanged but the image was rebuilt, so the restart
# is required — but restarting and waiting per deployment serialises 14 cold starts that share
# one kind node. On a fresh install the firestore emulator is still booting its JVM and seeding
# (and its first pod was just killed by the restart) when a 300 s wait expires, so the step died
# mid-loop with everything else actually healthy. One 20-minute budget, shared across the waits,
# and a lagging deployment accumulates instead of aborting: the guide below still prints and
# every straggler is named together.
for d in $PLATFORM_DEPS; do kubectl -n "$NS" rollout restart "deploy/$d" >/dev/null; done
LATE=""
DEADLINE=$(( $(date +%s) + 1200 ))
for d in $PLATFORM_DEPS; do
  left=$(( DEADLINE - $(date +%s) ))
  if [ "$left" -lt 30 ]; then left=30; fi
  kubectl -n "$NS" rollout status "deploy/$d" --timeout="${left}s" >/dev/null 2>&1 || LATE="$LATE $d"
done
if [ -n "$LATE" ]; then
  echo "these platform deployments were still not ready inside the 20-minute budget:$LATE" >&2
  kubectl -n "$NS" get pods --no-headers | awk '{print "  ", $1, $2, $3, $4}' >&2
  echo "re-check with: kubectl -n $NS describe pod <name> ; kubectl -n $NS get events --sort-by=.lastTimestamp" >&2
  exit 1
fi

# Read the config back through the pod's own loopback, captured before it is tested
# (the grep -q/pipefail rule). node + fetch are guaranteed in this image; curl is not,
# and a host-side curl would also depend on the Windows trust store.
CFG="$(kubectl -n "$NS" exec deploy/symphony-gateway -c gateway -- node -e \
  'fetch("http://127.0.0.1:8080/api/auth/config").then((r)=>r.text()).then((t)=>console.log(t)).catch(()=>console.log(""))' 2>/dev/null)" || true
if [ "$PLATFORM_AUTH" = "firebase" ]; then
  case "$CFG" in
    *'"mode":"firebase"'*)
      echo "/api/auth/config -> mode firebase (SPA renders the Google sign-in card)"
      case "$CFG" in
        *'"googleEnabled":true'*) : ;;
        *) echo "WARN: googleEnabled is not true in /api/auth/config — the SPA hides the Google button" >&2 ;;
      esac
      ;;
    *)
      echo "AUTH_MODE=firebase was set but /api/auth/config reports: ${CFG:-<no response>}" >&2
      echo "re-check with: kubectl -n $NS logs deploy/symphony-gateway -c gateway --tail=50" >&2
      exit 1
      ;;
  esac
fi

# --- operator follow-ups -------------------------------------------------------
cat <<'GUIDE'

symphony namespace is up. Giving the agent egress real credentials, two ways:

  A. Platform-managed keys (default, zero UI work): put the keys in the repo-root
     .env (OPENROUTER_API_KEY, GITHUB_TOKEN, ANTHROPIC_API_KEY, ...), re-run this
     step, then:
       kubectl -n symphony rollout restart deploy/symphony-settings deploy/symphony-agent
     The settings pod mounts them; the egress sidecar (no PROXY_ORG_ID) resolves
     them via /internal/s2s/managed-secrets. Fail-closed per key when missing.

  B. Per-org customer keys (mirrors production): create an organization through
     the UI (an org UUID is generated — it cannot be named "org-local"), open
     Settings -> Secrets for that org and store the keys (they land in the
     settings vault on the Firestore emulator). Then pin the sidecar to that org:
       kubectl -n symphony patch deploy symphony-agent --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/1/env/-","value":{"name":"PROXY_ORG_ID","value":"<org-uuid>"}}]'
       kubectl -n symphony rollout restart deploy/symphony-agent

Verify:
  curl -ks https://platform.archagentix.com/api/auth/config   # -> "mode":"firebase","googleEnabled":true
  curl -ks https://platform.archagentix.com/ | head -c 200    # -> SPA html
  # after an agent run:
  kubectl -n symphony logs deploy/symphony-agent -c egress-proxy | tail -5

Signing in with Google needs two settings in the Firebase console for project
adlc-9e72f, neither of which lives in this repo:
  - Authentication -> Sign-in method -> Google: enabled
  - Authentication -> Settings -> Authorized domains: lists platform.archagentix.com
    (production already serves that host, so it is normally already listed; the hosts
    file entry only re-points the name at this cluster)
The popup itself runs on real Firebase Hosting (adlc-9e72f.firebaseapp.com/__/auth/handler)
and lands back on this origin, so nothing has to be routed locally.
The first signed-in call returns 403 EULA_REQUIRED until the terms prompt is accepted —
that is the gate (services/gateway/src/eula.js auto-accepts only in disabled mode), not a
broken session. To go back to the open no-login profile:
  PLATFORM_AUTH=disabled bash scripts/setup/s09b-platform.sh
GUIDE

echo "PLATFORM SERVICES OK — $NS deployed on $KIND_CLUSTER; sites served at https://platform.archagentix.com"
