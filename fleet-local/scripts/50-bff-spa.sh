#!/usr/bin/env bash
# Build + load the BFF image, assemble Secret/fleet-bff-env inline from existing
# in-cluster secrets (never printed, never committed), and deploy the control plane.
#   docker build -f deploy/bff/Dockerfile -t fleet-bff:local .   (context = workspace root)
#   kind load docker-image fleet-bff:local --name flexprice-local
set -euo pipefail
cd "$(dirname "$0")/.."
NS=fleet-system
CTX=${KCTX:-${KUBE_CONTEXT:-kind-flexprice-local}}
# Derived from CTX, so the node the image is loaded into is the node the Deployment runs on.
KIND_CLUSTER=${KIND_CLUSTER:-${CTX#kind-}}

# Every kubectl below is a WRITE (Secret patch, apply, rollout restart), and this script's
# assumptions are kind-only: it publishes the mutable tag `fleet-bff:local`, which exists solely
# because `kind load` put the bytes on that cluster's node, and it reads sibling Secrets
# (litellm-masterkey, flexprice-postgresql, langfuse-stores) that a hosted cluster holds in
# Secret Manager under terraform-fleet's ownership instead. It used to take the current-context
# — so a session left on the GKE admin context rebuilt a local image and then pointed the
# production Deployment at it: `fleet-bff:local` is un-pullable there, so the fleet comes back
# ErrImagePull on the next un-park. Same KCTX/KUBE_CONTEXT idiom as scripts/30-litellm.sh (T-31),
# and the same conclusion: a hosted fleet-bff is not this script's to deploy.
case "$CTX" in
  kind-*) ;;
  *)
    echo "refusing to deploy: KCTX=$CTX is not a kind cluster." >&2
    echo "  This script loads fleet-bff:local into kind and applies the local manifests;" >&2
    echo "  a hosted fleet-bff is reconciled by deploy/gcp/terraform-fleet (CI: deploy.yml ->" >&2
    echo "  \"reconcile fleet control plane (gke)\"), which owns this Deployment and pins an" >&2
    echo "  Artifact Registry digest. Set KCTX=kind-flexprice-local (the default) or use that." >&2
    exit 1
    ;;
esac
if [ "${CTX#kind-}" != "$KIND_CLUSTER" ]; then
  echo "KCTX=$CTX and KIND_CLUSTER=$KIND_CLUSTER disagree — the image would load where nothing runs it." >&2
  exit 1
fi
command -v docker >/dev/null 2>&1 || { echo "docker required to build the BFF image" >&2; exit 1; }

# --- build + load the arm64 image --------------------------------------------
docker build -f deploy/bff/Dockerfile -t fleet-bff:local .
kind load docker-image fleet-bff:local --name "$KIND_CLUSTER"

# --- assemble fleet-bff-env (keep existing on re-run so sessions survive) -----
if kubectl --context "$CTX" -n "$NS" get secret fleet-bff-env >/dev/null 2>&1; then
  # Self-heal the T-15.20 shape: a secret assembled while the fetch pointed at
  # the litellm Deployment carries an EMPTY FLEXPRICE_API_KEY (the BFF then
  # crash-loops on "missing required env"). Refill from the source of truth.
  if [ -z "$(kubectl --context "$CTX" -n "$NS" get secret fleet-bff-env -o jsonpath='{.data.FLEXPRICE_API_KEY}' | base64 -d)" ]; then
    kubectl --context "$CTX" -n "$NS" patch secret fleet-bff-env --type merge -p "{\"data\":{\"FLEXPRICE_API_KEY\":\"$(kubectl --context "$CTX" -n litellm get secret litellm-fleet-secrets -o jsonpath='{.data.FLEXPRICE_API_KEY}')\"}}" >/dev/null
    echo "secret fleet-bff-env: empty FLEXPRICE_API_KEY refilled from litellm-fleet-secrets"
  fi
  # One bearer, two readers, minted here because this Deployment is the one that SERVES
  # /internal/usage-gate: the LiteLLM proxy's USAGE_GUARDRAIL_API_URL dials it
  # (deploy/litellm/values-base.yaml). Keeping the existing value matters more than the mint does —
  # rotating it strands the proxy at 401, and the failure is quiet: the gate reports `unknown`
  # and, in shadow mode with fail_mode=open, every call passes.
  if [ -z "$(kubectl --context "$CTX" -n "$NS" get secret fleet-bff-env -o jsonpath='{.data.FLEET_USAGE_GATE_TOKEN}' | base64 -d 2>/dev/null | tr -d '[:space:]')" ]; then
    # printf '%s', not a bare pipe: `openssl rand -hex 32` ends in a newline, and base64 ENCODES
    # it — `tr -d '\n'` afterwards only removes base64's own line wrapping, so the secret stores
    # 65 bytes whose last one is invisible. The guardrail strips the file it reads, so the server
    # then expected a bearer nobody could present: 401 on every gate read, and fail_mode=open
    # turned that into a fleet that looks gated and is not. Same shape as the create branch's
    # --from-literal (command substitution there also drops the trailing newline).
    UGT=$(openssl rand -hex 32)
    kubectl --context "$CTX" -n "$NS" patch secret fleet-bff-env --type merge -p "{\"data\":{\"FLEET_USAGE_GATE_TOKEN\":\"$(printf '%s' "$UGT" | base64 | tr -d '\n')\"}}" >/dev/null
    echo "secret fleet-bff-env: FLEET_USAGE_GATE_TOKEN minted"
  else
    echo "secret fleet-bff-env: FLEET_USAGE_GATE_TOKEN exists — keeping it"
  fi
else
  PGPW=$(kubectl --context "$CTX" -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
  LLKEY=$(kubectl --context "$CTX" -n litellm get secret litellm-masterkey -o jsonpath='{.data.masterkey}' | base64 -d)
  # Source = the Secret: the litellm chart injects environmentSecrets refs, it
  # does NOT put FLEXPRICE_API_KEY into the Deployment's env (reading it there
  # silently produced an empty value on a fresh cluster).
  FPKEY=$(kubectl --context "$CTX" -n litellm get secret litellm-fleet-secrets -o jsonpath='{.data.FLEXPRICE_API_KEY}' | base64 -d)
  [ -n "$FPKEY" ] || { echo "litellm-fleet-secrets/FLEXPRICE_API_KEY missing or empty — run setup steps 3+8 first" >&2; exit 1; }
  LFSK=$(kubectl --context "$CTX" -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
  SESS=$(openssl rand -hex 32)
  UGT=$(openssl rand -hex 32)
  kubectl --context "$CTX" -n "$NS" create secret generic fleet-bff-env \
    --from-literal=FLEET_DATABASE_URL="postgres://flexprice:${PGPW}@flexprice-postgresql.flexprice.svc.cluster.local:5432/fleet_control" \
    --from-literal=FLEET_SESSION_SECRET="$SESS" \
    --from-literal=LITELLM_MASTER_KEY="$LLKEY" \
    --from-literal=FLEXPRICE_API_KEY="$FPKEY" \
    --from-literal=LANGFUSE_SECRET_KEY="$LFSK" \
    --from-literal=FLEET_USAGE_GATE_TOKEN="$UGT" \
    --dry-run=client -o yaml | kubectl --context "$CTX" apply -f -
  echo "created secret fleet-bff-env"
fi

# --- config + rbac + deployment ----------------------------------------------
# The three manifests are the kind shape of the control plane: `fleet-bff:local`, the
# in-cluster flexprice DSN above, and no nodeSelector. On GKE the same objects come from
# deploy/gcp/terraform-fleet/workload.tf, which is why the guard at the top refuses to get here
# with a hosted context.
kubectl --context "$CTX" apply -f deploy/bff/configmap.yaml
kubectl --context "$CTX" apply -f deploy/bff/rbac.yaml
kubectl --context "$CTX" apply -f deploy/bff/deployment.yaml
# imagePullPolicy + a mutable fleet-bff:local tag: with an unchanged manifest
# `apply` rolls nothing, and a rebuilt image (e.g. new chart templates under
# deploy/charts) would keep running from the OLD pod. Restart so the new image
# is actually the one serving.
kubectl --context "$CTX" -n "$NS" rollout restart deploy/fleet-bff
kubectl --context "$CTX" -n "$NS" rollout status deploy/fleet-bff --timeout=240s

echo "=== helm status unaffected; BFF pods ==="
kubectl --context "$CTX" -n "$NS" get pods -l app=fleet-bff -o wide
echo "BFF+SPA OK — image fleet-bff:local loaded; SPA served at SPA_ROOT"