#!/usr/bin/env bash
# Deploys the in-cluster cluster leg: Deployment/fleet-provisioner running the same image as
# fleet-bff with FLEET_ROLE=cluster (see apps/control-plane/src/roles.ts). It exists so a
# hosted edge on Cloud Run can delegate helm/kubectl without carrying a kube credential.
#
# OPT-IN. On kind the BFF runs role=all, holds its own credentials and shells out directly, so
# this Deployment serves nobody. Run it when preparing the split shape, then point the edge at
# it with FLEET_ROLE=edge + FLEET_PROVISIONER_URL + FLEET_PROVISIONER_TOKEN.
#
# Idempotent. The token is minted once and never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
NS=fleet-system
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}

kubectl -n "$NS" get deploy fleet-bff >/dev/null 2>&1 || {
  echo "deploy/fleet-bff missing — run scripts/50-bff-spa.sh first (this reuses its image and Secret)" >&2; exit 1;
}
if ! kubectl -n "$NS" get deploy fleet-bff -o jsonpath='{.spec.template.spec.containers[0].image}' | grep -q fleet-bff:local; then
  echo "expected fleet-bff:local in the cluster; if the image was rebuilt, kind load it:"
  echo "  kind load docker-image fleet-bff:local --name $KIND_CLUSTER"
fi

# One token, two readers: the edge presents it, this route checks it. Keeping the existing
# value matters — regenerating it strands a deployed edge at 401 on every onboarding step,
# which reads as a broken migration rather than as a rotated secret. config.ts refuses an
# edge whose token is shorter than 32 chars, so the mint is 64 hex.
if [ -z "$(kubectl -n "$NS" get secret fleet-bff-env -o jsonpath='{.data.FLEET_PROVISIONER_TOKEN}' | base64 -d 2>/dev/null)" ]; then
  TOKEN=$(openssl rand -hex 32)
  # tr -d: macOS base64 wraps at 76 columns, and a newline inside the JSON patch is a corrupt
  # Secret value, not a formatting detail.
  ENC=$(printf '%s' "$TOKEN" | base64 | tr -d '\n')
  kubectl -n "$NS" patch secret fleet-bff-env --type merge -p "{\"data\":{\"FLEET_PROVISIONER_TOKEN\":\"$ENC\"}}" >/dev/null
  echo "secret fleet-bff-env: FLEET_PROVISIONER_TOKEN minted"
else
  echo "secret fleet-bff-env: FLEET_PROVISIONER_TOKEN exists — keeping it"
fi

kubectl apply -f deploy/bff/provisioner-rbac.yaml
kubectl apply -f deploy/bff/provisioner-deployment.yaml
# Same mutable-tag trap as 50-bff-spa and T-15.20: an unchanged manifest rolls nothing, so an
# image rebuilt after the last apply keeps running from the old pod.
kubectl -n "$NS" rollout restart deploy/fleet-provisioner
kubectl -n "$NS" rollout status deploy/fleet-provisioner --timeout=180s

echo "=== provisioner pods ==="
kubectl -n "$NS" get pods -l app=fleet-provisioner -o wide
cat <<'EOF'
provisioner OK.

  in-cluster URL   http://fleet-provisioner.fleet-system.svc.cluster.local:8080
  from a laptop     kubectl -n fleet-system port-forward svc/fleet-provisioner 8090:8080
                    FLEET_PROVISIONER_URL=http://127.0.0.1:8090

  To move the BFF to the edge role, read the token out of the same Secret —
  kubectl -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.FLEET_PROVISIONER_TOKEN}' | base64 -d
  — and set it on the edge along with FLEET_ROLE=edge. A Cloud Run edge cannot reach a
  ClusterIP, so it dials the internal LB front instead:

                    FLEET_PROVISIONER_URL=http://provisioner.fleet.internal:8080

  That front (Service fleet-provisioner-internal, VIP .16 of the front carve) is created by
  deploy/gcp/terraform-substrate-gke/internal_fronts.tf and only exists on a hosted GKE with
  internal_fronts_enabled and internal_dns_enabled set; kind provisions no LoadBalancer, so
  on this cluster port-forward above is the only off-node path.
EOF
