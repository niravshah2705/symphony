#!/usr/bin/env bash
# Setup step 6 — Substrate (ATE) control plane in ate-system.
# Two-part, helm-first with one unavoidable exception:
#  1. scripts/windows/install-substrate-local.sh (the Windows variant of the
#     canonical installer — NOT reimplemented here): substrate-crds chart, then the
#     ate-setup bootstrap (signer CA pools + podcertificate-controller +
#     actor-id pools + postgres + egress mitm), then the DB roles/secrets, then
#     the substrate chart itself. The bootstrap cannot be a helm step: the
#     chart's workloads mount PodCertificateRequest volumes from custom signers
#     only ate-setup can create (and kubectl-ate v1.0.1 still probes a dead
#     v1beta1 API on k8s 1.37 — the script explains).
#  2. fleet overlay deploy/substrate/values-kind.yaml (bootstrapOwners = kagent
#     controller SA, router ingress allowlist, kagent namespacePolicy, preview
#     gates) via helm upgrade --reuse-values --force-conflicts. Tenant org-*
#     entries are appended later by the BFF onboarding gate, per org.
# Prereqs: docker + the step-1 cluster, go >= 1.24, and a substrate checkout at
# SUBSTRATE_SRC (default ~/git/ate/substrate; the installer fetches tag v1.0.1
# into a worktree itself).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"
ROOT=..

if ! command -v go >/dev/null 2>&1 && [ -x "$HOME/bin/go/bin/go.exe" ]; then
  export PATH="$HOME/bin/go/bin:$PATH"
fi
command -v go >/dev/null || die "go >= 1.24 is required for the ate-setup bootstrap (on Windows: winget install GoLang.Go, or unzip Go under ~/bin/go)"
# kagent ns must exist before the overlay names its service account as a
# bootstrap owner (the chart validates the reference).
kc create namespace kagent --dry-run=client -o yaml | kc apply -f -

# Pre-pin the CRD chart at 1.0.1 so the CRDs match the v1.0.1 images. Taking ownership
# here matters on re-runs: ate-setup applies workerpools.ate.dev (and the rest) with its
# own field manager, so a later server-side apply conflicts on .spec.versions unless the
# release claims those fields. The installer is pinned to the same version too — without
# it, `helm upgrade --install` on an OCI chart resolves the LATEST chart regardless of
# what the release already has.
helm upgrade --install substrate-crds oci://ghcr.io/kagent-dev/substrate/helm/substrate-crds \
  --version 1.0.1 --namespace ate-system --create-namespace --kube-context "$CTX" \
  --force-conflicts --take-ownership --wait

# NOTE the VERSION quirk: substrate git tags and Substrate OCI charts are looked up as
# v$VERSION / $VERSION while the component images are published as v$VERSION, so the
# installer takes the BARE number and adds the prefix where each consumer needs it.
# The installer also adopts the bootstrap's un-owned NetworkPolicies into the
# substrate release before its own chart install (see step 5 there / T-15.7).
# ate-setup waits a FIXED 60 s for its own workloads (statefulset/postgres, then
# deployment/ate-api-server). A cold image cache blows past that — every substrate image
# pulls at once, incl. the ~400 MB agentgateway (T-15.6) — and so does the capacity
# problem below, because the bootstrap deletes and recreates postgres with its original
# 1Gi memory REQUEST. The bootstrap objects are all applied by the time such a wait
# fails, so trim, let the workloads converge, and retry the idempotent installer once
# rather than aborting before the substrate chart install.
trim_postgres_request() {
  local cur
  cur="$(kc -n ate-system get sts postgres -o jsonpath='{.spec.template.spec.containers[0].resources.requests.memory}' 2>/dev/null || true)"
  [ -n "$cur" ] || return 0
  if [ "$cur" != "1Gi" ]; then
    say "postgres requests already $cur — leaving it alone"
    return 0
  fi
  # Capacity: ate-system/postgres idles near 80Mi but RESERVES 1Gi, and on a small kind
  # node the reservations decide scheduling (kubectl top shows ~70% actual use). Only the
  # request moves; the 2Gi limit still protects the node. This must be a script re-assert,
  # not a hand patch: the substrate chart renders no StatefulSet, so Helm cannot own it.
  kc -n ate-system patch sts postgres --type=json \
    -p '[{"op":"replace","path":"/spec/template/spec/containers/0/resources/requests/memory","value":"256Mi"}]' >/dev/null
  # Patching the template is not enough: a StatefulSet rolls the next pod only once the
  # current one is Running AND Ready, so a pod already stuck Pending under the OLD request
  # blocks its own replacement and the rollout below would time out forever. Deleting it
  # makes the controller recreate postgres-0 from the trimmed template (Ready in ~20s).
  if [ "$(kc -n ate-system get pod postgres-0 -o jsonpath='{.status.phase}' 2>/dev/null || true)" = "Pending" ]; then
    kc -n ate-system delete pod postgres-0 --wait=false >/dev/null 2>&1 || true
  fi
  kc -n ate-system rollout status sts/postgres --timeout=5m >/dev/null \
    || warn "postgres still not ready 5m after the trim — kubectl -n ate-system describe pod postgres-0"
  say "postgres requests 1Gi -> 256Mi (it idles near 80Mi); limit unchanged at 2Gi"
}
install_substrate() {
  CONTEXT="$CTX" VERSION=1.0.1 bash "$ROOT/fleet-local/scripts/windows/install-substrate-local.sh"
}
if ! install_substrate; then
  say "installer hit one of ate-setup's fixed 60s waits — recovering what it already applied"
  trim_postgres_request
  kc -n ate-system rollout status deploy/ate-api-server --timeout=10m \
    || die "ate-api-server never became ready: kubectl -n ate-system describe pods"
  install_substrate
fi
# Every bootstrap recreates the StatefulSet at 1Gi, so this runs on the success path too.
trim_postgres_request

helm upgrade --install substrate oci://ghcr.io/kagent-dev/substrate/helm/substrate \
  --version 1.0.1 --namespace ate-system --kube-context "$CTX" \
  --reuse-values --force-conflicts --take-ownership -f deploy/substrate/values-kind.yaml \
  --wait --timeout 15m

# Captured before testing rather than piped into `grep -q`: grep exits on the first match,
# which can make kubectl fail writing /dev/stdout, and under `set -o pipefail` that would
# turn a successful check into this step's die path.
CTBS="$(kc get clustertrustbundles -o name 2>/dev/null || true)"
case "$CTBS" in
  *podcert.ate.dev*) say "trust bundles published" ;;
  *) die "podcert trust bundles missing — substrate bootstrap did not finish" ;;
esac
kc -n ate-system rollout status deploy/ate-api-server --timeout=5m
say "STEP6 OK — substrate 1.0.1 ready (atenet-egress carries the GoldenEgressPolicy: see T-08)"
