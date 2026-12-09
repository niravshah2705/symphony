#!/usr/bin/env bash
# Builds + loads the flexprice-litellm-sync image, assembles Secret/flexprice-litellm-sync-env from
# the Secrets that already own each value (never printed, never committed), and deploys the worker.
#   docker build -f deploy/gcp/Dockerfile.flexprice-litellm-sync -t fleet-flsync:local .
#   kind load docker-image fleet-flsync:local --name flexprice-local
# The build context is the MONOREPO root, not fleet-local: services/flexprice-litellm-sync is an
# outer-workspace package, and the Dockerfile expects that layout.
#
# OPT-IN. Nothing in the stack needs this pod to exist: on a fresh cluster the block mechanism is
# simply off, orgs keep spending on empty credit, and the BFF's own gate.js keeps doing what it did.
# Run it once the wallet-at-zero path is something you want enforced rather than discussed.
#
# Idempotent. The shipped mode is `shadow` and this script never raises it.
set -euo pipefail
cd "$(dirname "$0")/.."
FLEET_LOCAL_DIR="$PWD"
REPO_ROOT="$(cd .. && pwd)"
NS=fleet-system
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}

# --- preconditions ------------------------------------------------------------------------------
# Three live upstreams, or every tick is a skipped_unknown and the pod looks healthy doing nothing.
kubectl -n litellm get svc litellm >/dev/null 2>&1 || { echo "svc/litellm missing in ns litellm — run scripts/30-litellm.sh first" >&2; exit 1; }
kubectl -n flexprice get svc flexprice-api >/dev/null 2>&1 || { echo "svc/flexprice-api missing in ns flexprice — run scripts/setup (steps 3+8) first" >&2; exit 1; }
# fleet_control is the common database: orgs + projects are what a tick joins on. If the Service is
# absent the DB is not there at all and every tick is a skipped_unknown; if it exists but was never
# seeded, the reconcile joins to zero teams forever (that failure is silent by design — check
# /admin/state after a tick, not just the pod's Ready status).
if ! kubectl -n flexprice get svc flexprice-postgresql >/dev/null 2>&1; then
  echo "svc/flexprice-postgresql missing in ns flexprice — no fleet_control to read orgs/projects from" >&2; exit 1;
fi

# --- build + load -------------------------------------------------------------------------------
if [ "${FLSYNC_SKIP_BUILD:-0}" = "1" ]; then
  echo "FLSYNC_SKIP_BUILD=1 — using fleet-flsync:local as it stands in the cluster"
elif command -v docker >/dev/null 2>&1; then
  (cd "$REPO_ROOT" && docker build -f deploy/gcp/Dockerfile.flexprice-litellm-sync -t fleet-flsync:local .)
  kind load docker-image fleet-flsync:local --name "$KIND_CLUSTER"
else
  echo "docker not on PATH; if fleet-flsync:local is already loaded set FLSYNC_SKIP_BUILD=1" >&2; exit 1;
fi

# --- assemble the Secret --------------------------------------------------------------------------
# Sources of truth, all of them pre-existing:
#   litellm/litellm-masterkey      the proxy's own master key
#   litellm/litellm-fleet-secrets  FLEXPRICE_API_KEY (NOT the litellm Deployment's env, which the
#                                  chart leaves empty — reading it there produced an empty value; T-15.20)
#   flexprice/flexprice-postgresql the shared Postgres password
LLKEY=$(kubectl -n litellm get secret litellm-masterkey -o jsonpath='{.data.masterkey}' | base64 -d)
FPKEY=$(kubectl -n litellm get secret litellm-fleet-secrets -o jsonpath='{.data.FLEXPRICE_API_KEY}' | base64 -d)
PGUSER=$(kubectl -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.username}' | base64 -d)
PGPW=$(kubectl -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
[ -n "$LLKEY" ] || { echo "litellm-masterkey/masterkey is empty — the proxy was installed out of band" >&2; exit 1; }
[ -n "$FPKEY" ] || { echo "litellm-fleet-secrets/FLEXPRICE_API_KEY is empty — run setup steps 3+8 first" >&2; exit 1; }

# The admin token is the only value this service originates, so it is minted once and then kept:
# regenerating it strands whoever copied it out for their port-forward session at 401.
if kubectl -n "$NS" get secret flexprice-litellm-sync-env >/dev/null 2>&1; then
  ADMIN=$(kubectl -n "$NS" get secret flexprice-litellm-sync-env -o jsonpath='{.data.FLSYNC_ADMIN_TOKEN}' | base64 -d 2>/dev/null || true)
  [ -n "$ADMIN" ] || ADMIN=$(openssl rand -hex 32)
else
  ADMIN=$(openssl rand -hex 32)
fi
PGHOST=${FLSYNC_PG_HOST:-flexprice-postgresql.flexprice.svc.cluster.local}
DBURL="postgres://${PGUSER}:${PGPW}@${PGHOST}:5432/fleet_control"

# apply (not create-and-skip) because every value above is re-read from its source on each run: a
# master key rotated inside litellm/litellm-masterkey lands here on the next pass instead of leaving
# this pod dialing the old key and every write failing 401 as though the network were broken.
kubectl -n "$NS" create secret generic flexprice-litellm-sync-env \
  --from-literal=FLEET_DATABASE_URL="$DBURL" \
  --from-literal=LITELLM_MASTER_KEY="$LLKEY" \
  --from-literal=FLEXPRICE_API_KEY="$FPKEY" \
  --from-literal=FLSYNC_ADMIN_TOKEN="$ADMIN" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
unset LLKEY FPKEY PGPW PGUSER DBURL ADMIN
echo "secret flexprice-litellm-sync-env applied (values kept on re-run; nothing printed)"

# --- config + policy + deployment -------------------------------------------------------------------
kubectl apply -f deploy/flexprice-litellm-sync/configmap.yaml
kubectl apply -f deploy/networkpolicy/flexprice-litellm-sync.yaml
kubectl apply -f deploy/flexprice-litellm-sync/deployment.yaml
# Mutable tag + unchanged manifest = `apply` rolls nothing, so a rebuilt image keeps running from the
# old pod (the same trap 50-bff-spa and 55-provisioner restart around).
kubectl -n "$NS" rollout restart deploy/flexprice-litellm-sync
kubectl -n "$NS" rollout status deploy/flexprice-litellm-sync --timeout=180s

echo "=== sync pods ==="
kubectl -n "$NS" get pods -l app=flexprice-litellm-sync -o wide
cat <<'EOF'
sync deployed in shadow — it reads, decides, logs, and writes NOTHING.

  what it is logging now       kubectl -n fleet-system logs deploy/flexprice-litellm-sync | tail -20
                               a tick line carries would_block / would_unblock per decision.
  force a tick by hand         kubectl -n fleet-system port-forward svc/flexprice-litellm-sync 4060:4060
                               TOKEN=$(kubectl -n fleet-system get secret flexprice-litellm-sync-env \
                                 -o jsonpath='{.data.FLSYNC_ADMIN_TOKEN}' | base64 -d)
                               curl -sX POST localhost:4060/admin/tick -H "authorization: Bearer $TOKEN"
  who is blocked right now     curl -s localhost:4060/admin/state -H "authorization: Bearer $TOKEN"

BEFORE ENFORCING — probe.js is the gate, not this script:
  cd services/flexprice-litellm-sync
  node --env-file-if-exists=../../.env probe.js                 # read-only gates D H I J
  node --env-file-if-exists=../../.env probe.js --new-team      # + A D2 G (writes to a throwaway team)
  LITELLM_URL=http://127.0.0.1:4000 FLEXPRICE_API_URL=http://127.0.0.1:8080 \
    node probe.js --team <id> --chat                            # + C E F (needs port-forwards + PROBE_MODEL)

  Gate C is the hard stop: if /team/unblock does not restore a key that /team/block stopped, an org
  blocked on a zero wallet cannot be unblocked by the documented call. That is a customer outage this
  service caused and cannot undo, so do not raise the mode on a run where C reports SKIP.

To enforce once C passes:
  kubectl -n fleet-system patch configmap flexprice-litellm-sync-config --type merge \
    -p '{"data":{"FLSYNC_MODE":"enforce"}}'
  kubectl -n fleet-system rollout restart deploy/flexprice-litellm-sync
To stand it all back down (no tick, no writes, routes still answer):
  ... -p '{"data":{"FLSYNC_MODE":"off"}}'
EOF
