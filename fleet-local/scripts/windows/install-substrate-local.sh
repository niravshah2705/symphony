#!/usr/bin/env bash
# Install the Substrate (ATE) control plane on a local kind cluster.
#
# Why not just the two helm commands: the substrate chart deploys workloads
# whose volumes are PodCertificateRequests for the custom signers
# podidentity/servicedns/postgres.podcert.ate.dev. Kubernetes core only signs
# kubernetes.io/*, so the signer controller, its CA pools, the actor-id pools
# and the postgres connection secrets are the installer's job, not the
# chart's. kubectl-ate v1.0.1 would do this, but it hard-requires
# certificates.k8s.io/v1beta1, which kind nodes on k8s 1.37 no longer serve
# (it works on the v1 API; only the installer's check is stale).
#
# Prereqs: running docker, the kind cluster, kubectl on that context, go 1.24+.
# Usage: CONTEXT=kind-flexprice-local [SUBSTRATE_SRC=~/substrate] ./install-substrate-local.sh
set -euo pipefail

CONTEXT="${CONTEXT:-kind-flexprice-local}"
NS="ate-system"
VERSION="${VERSION:-1.0.1}"
# Accept either spelling, then keep it bare: every git reference below writes its
# own "v" (refs/tags/v$VERSION), and the image tag needs one too (see step 3).
VERSION="${VERSION#v}"
IMAGE_REPO="${IMAGE_REPO:-ghcr.io/kagent-dev/substrate}"
CHART_REPO="oci://ghcr.io/kagent-dev/substrate/helm"
SUBSTRATE_SRC="${SUBSTRATE_SRC:-$HOME/git/ate/substrate}"
export KUBECONFIG="${KUBECONFIG:-$HOME/.kube/config}"

# 1. Source checkout at the version matching the images.
if [ ! -d "$SUBSTRATE_SRC/.git" ]; then
  mkdir -p "$(dirname "$SUBSTRATE_SRC")"
  git -c core.autocrlf=false -c core.safecrlf=false \
    clone https://github.com/kagent-dev/substrate.git "$SUBSTRATE_SRC"
fi
# LF working tree, set on this repo (not globally): ate-setup embeds manifests with
# go:embed and this step pipes pkg/postgressetup/setup.sql straight into psql, so a
# checkout that Git for Windows rewrote to CRLF reaches the cluster byte-for-byte.
git -C "$SUBSTRATE_SRC" config core.autocrlf false
git -C "$SUBSTRATE_SRC" config core.safecrlf false
if ! git -C "$SUBSTRATE_SRC" rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null 2>&1; then
  git -C "$SUBSTRATE_SRC" fetch https://github.com/kagent-dev/substrate.git "refs/tags/v$VERSION:refs/tags/v$VERSION"
fi
WORKTREE="$(dirname "$SUBSTRATE_SRC")/substrate-v$VERSION"
git -C "$SUBSTRATE_SRC" worktree add "$WORKTREE" "v$VERSION" 2>/dev/null || true

# 2. CRDs before anything that validates against them.
# Pinned: an unpinned OCI upgrade resolves the LATEST chart even when the release
# already exists at another version (substrate-crds:1.1.0 was pulled over a 1.0.1
# release), and the newer CRD schema then conflicts with the fields ate-setup owns.
helm upgrade --install substrate-crds "$CHART_REPO/substrate-crds" \
  --version "$VERSION" --namespace "$NS" --create-namespace \
  --force-conflicts --take-ownership --wait

# 3. Bootstrap: signer CA pools + podcertificate-controller, actor-id pools,
# api authn config, bundled postgres, egress mitm pool. Idempotent; existing
# CA pools are kept (rotating them invalidates every issued identity).
cd "$WORKTREE"
# Build into a temp dir with a Windows-native path: go.exe on Windows needs the
# .exe suffix and does not understand Git Bash's /tmp spelling.
BIN_DIR="$(mktemp -d)"
trap 'rm -rf "$BIN_DIR"' EXIT
BIN_DIR_NATIVE="$BIN_DIR"
if command -v cygpath >/dev/null 2>&1; then BIN_DIR_NATIVE="$(cygpath -m "$BIN_DIR")"; fi
BIN_NAME="ate-setup"
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) BIN_NAME="ate-setup.exe" ;; esac
go build -o "$BIN_DIR_NATIVE/$BIN_NAME" ./cmd/ate-setup
# Images are published WITH the v prefix (ghcr.io/kagent-dev/substrate/podcertcontroller:
# v1.0.1 exists, :1.0.1 returns 404), which is the opposite of the chart convention
# (helm/substrate:1.0.1). Hence "v$VERSION" here and the bare form for --version.
# --rollout-timeout: every ate-setup workload wait defaults to a fixed 60 s
# (config.DefaultRolloutTimeout), which a cold image cache routinely exceeds on the first
# substrate pull — all images land at once, including the ~400 MB agentgateway (T-15.6).
# This flag is the supported way to widen those waits; without it the only remedy is s06's
# trim-and-retry recovery.
"$BIN_DIR_NATIVE/$BIN_NAME" deploy ate-system --kind --context "$CONTEXT" \
  --rollout-timeout 5m \
  --image-repo "$IMAGE_REPO" --image-tag "v$VERSION" \
  --atenet-dataplane agentgateway \
  --credential-provider='{"name":"k8s.io"}' \
  --sandbox-classes=gvisor

# 4. Database roles/schema + the connection secrets the chart reads.
# Names and DSN format are the substrate chart's defaults; the DSNs point at
# pod certificates, so step 5 mounts them.
kubectl exec -i -n "$NS" postgres-0 -c postgres -- \
  psql --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction \
  --username=postgres --dbname=atepg \
  --set=substrate_schema=substrate --set=substrate_owner_role=substrate_owner \
  --set=substrate_owner_user=substrate_owner_user --set=substrate_owner_password= \
  --set=substrate_readwrite_role=substrate_readwrite \
  --set=substrate_readwrite_user=substrate_readwrite_user --set=substrate_readwrite_password= \
  < pkg/postgressetup/setup.sql
for user_role in "substrate_readwrite_user:substrate-postgres-readwrite:readWriteConnectionString" \
                 "substrate_owner_user:substrate-postgres-owner:ownerConnectionString"; do
  user="${user_role%%:*}"; rest="${user_role#*:}"
  secret="${rest%%:*}"; key="${rest#*:}"
  dsn="postgresql://$user@postgres.$NS.svc:5432/atepg?sslmode=verify-full&sslrootcert=/run/servicedns.podcert.ate.dev/trust-bundle.pem&sslcert=/run/postgres.podcert.ate.dev/$user.pem&sslkey=/run/postgres.podcert.ate.dev/$user.pem"
  kubectl create secret generic "$secret" -n "$NS" \
    --from-literal="$key=$dsn" --dry-run=client -o yaml | kubectl apply -f -
done

# 5. Hand workloads over to the chart (single source of truth for upgrades).
# --force-conflicts: step 3 applied the same fields under a different manager.
# --take-ownership: ate-setup kubectl-applies most of the chart's objects WITHOUT
# Helm ownership metadata (NetworkPolicies, ResourceQuota, Roles/RoleBindings,
# Services), so a first install aborts on "NetworkPolicy default-deny-ingress
# exists and cannot be imported into the current release" (T-15.7). Adoption
# cannot fix Jobs (spec.template is immutable), so completed bootstrap Jobs are
# deleted first; the chart recreates them and bucket-init is idempotent.
kubectl -n "$NS" get job -o jsonpath='{range .items[?(@.status.succeeded)]}{.metadata.name}{"\n"}{end}' \
  | while read -r job; do
      [ -n "$job" ] && kubectl -n "$NS" delete job "$job" --ignore-not-found --wait=false
    done
helm upgrade --install substrate "$CHART_REPO/substrate" \
  --version "$VERSION" --namespace "$NS" --wait --timeout 10m \
  --force-conflicts --take-ownership \
  --set postgres.clientCertificates.enabled=true

# 6. Smoke test: signers running, trust bundles published, everything ready.
kubectl -n "$NS" wait --for=condition=Ready pod -l app=postgres --timeout=5m >/dev/null
kubectl get clustertrustbundles | grep podcert.ate.dev
kubectl rollout status deploy/ate-api-server -n "$NS" --timeout=5m
echo "substrate installed; verify with: kubectl get pods -n $NS"
