#!/usr/bin/env bash
# Setup step 7b — the SHARED tenant namespace, before any org exists.
#
# Every org created without "dedicated worker pool" gets its kagent objects in
# tenant-common on one WorkerPool, instead of a namespace and an idle pool each. This
# step owns those objects: the BFF never creates, relabels or deletes them, so
# onboarding cannot re-parent the namespace and offboarding cannot delete it out from
# under the other tenants. An org in shared mode that arrives before this has run
# fails with this script's name.
#
# Three things, all idempotent:
#   1. Namespace tenant-common + ServiceAccount sa-common + WorkerPool pool-common
#      from deploy/tenant-common/*.yaml. The pool's workerImage is read from the pool
#      the cluster is ACTUALLY running (kagent/kagent-default, installed by step 7), so
#      a shared-mode actor never lands on a runtime the repo merely remembers.
#   2. ate.dev/api-access on the namespace: Substrate's actor :443 gate. Without the
#      label every agent in the namespace stalls at bootstrap (TROUBLESHOOTING T-08).
#   3. ONE credentialProvider.namespacePolicies entry for tenant-common on the SHARED
#      substrate release, so actors there can fetch their egress credentials.
#
# 3 is additive on purpose. deploy/substrate/values-kind.yaml also declares the entry
# for a fresh cluster, but re-applying that file with helm would REPLACE the list and
# drop the per-tenant entries onboarding appended (helm does not merge lists) — which
# is why this step patches the one entry in instead of re-running step 6.
#
# Prereqs: step 6 (substrate CRDs + release) and step 7 (kagent + its WorkerPool).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

NS="${SHARED_NAMESPACE:-tenant-common}"
POOL="${SHARED_WORKER_POOL:-pool-common}"
SA="${SHARED_SERVICE_ACCOUNT:-sa-common}"
REPLICAS="${WORKER_POOL_REPLICAS:-2}"

# --- 1. the pool image the cluster actually runs -----------------------------------
# Prefer the live WorkerPool over helm values: kagent's chart creates it, and a
# re-installed release with an overridden image says more than the values file does.
worker_image="$(kc -n kagent get workerpool kagent-default -o jsonpath='{.spec.workerImage}' 2>/dev/null || true)"
if [ -z "$worker_image" ]; then
  worker_image="$(helm --kube-context "$CTX" get values kagent -n kagent -o json 2>/dev/null \
    | jq -r '.substrateWorkerPool.workerImage // empty')"
fi
[ -n "$worker_image" ] || die "no WorkerPool image found: run setup step 7 (kagent) before this step"
say "shared pool will run workerImage=$worker_image (from the cluster's kagent pool)"

# --- 2. namespace + SA + pool ------------------------------------------------------
kc apply -f deploy/tenant-common/namespace.yaml
# The two placeholders are the only substitutions: the image tracks the installed
# substrate version and the replica count is a cluster-size judgement, so neither is
# worth a repo value that goes stale.
sed -e "s|__WORKER_IMAGE__|$worker_image|g" -e "s|__REPLICAS__|$REPLICAS|g" \
  deploy/tenant-common/pool.yaml | kc apply -f -

# An org that existed before this step owned the namespace must still not own it: drop
# any fleet.local/org-id a previous run or a hand-apply may have stamped on it.
if [ -n "$(kc -n "$NS" get ns "$NS" -o jsonpath='{.metadata.labels.fleet\.local/org-id}' 2>/dev/null)" ]; then
  warn "removing fleet.local/org-id from $NS: a shared namespace belongs to no org"
  kc label ns "$NS" fleet.local/org-id-
fi

# --- 3. the substrate credential gate ---------------------------------------------
policies="$(helm --kube-context "$CTX" get values substrate -n ate-system -o json 2>/dev/null \
  | jq -c '.credentialProvider.namespacePolicies // []')"
if [ "$policies" = "null" ] || [ -z "$policies" ]; then
  die "substrate release not found in ate-system — run setup step 6 first"
fi

if ! echo "$policies" | jq -e --arg ns "$NS" 'any(.[]; .atespace == $ns)' >/dev/null; then
  merged="$(echo "$policies" | jq -c --arg ns "$NS" '. + [{allowedNamespaces: [$ns], atespace: $ns}]')"
  say "adding $NS to substrate credentialProvider.namespacePolicies"
  helm --kube-context "$CTX" upgrade --install substrate \
    oci://ghcr.io/kagent-dev/substrate/helm/substrate --version 1.0.1 \
    --namespace ate-system \
    --reuse-values --force-conflicts --take-ownership \
    --set-json "credentialProvider.namespacePolicies=$merged" \
    --wait --timeout 10m
fi

# --- gate --------------------------------------------------------------------------
# Every read below is a check, not a fix: a step that reports OK while the pool is
# missing hands the next org an onboarding that fails 3 minutes and 3 steps in.
api_access="$(kc -n "$NS" get ns "$NS" -o jsonpath='{.metadata.labels.ate\.dev/api-access}')"
[ "$api_access" = "true" ] || die "$NS is missing the ate.dev/api-access label — actors cannot reach the substrate control plane"

got_image="$(kc -n "$NS" get workerpool "$POOL" -o jsonpath='{.spec.workerImage}')"
[ "$got_image" = "$worker_image" ] || die "pool $POOL reports workerImage=$got_image, expected $worker_image"
got_sa="$(kc -n "$NS" get workerpool "$POOL" -o jsonpath='{.spec.template.serviceAccountName}')"
[ "$got_sa" = "$SA" ] || die "pool $POOL references serviceaccount $got_sa, expected $SA"
kc -n "$NS" get sa "$SA" >/dev/null || die "serviceaccount $SA missing from $NS"

count="$(helm --kube-context "$CTX" get values substrate -n ate-system -o json \
  | jq --arg ns "$NS" '[.credentialProvider.namespacePolicies // [] | .[] | select(.atespace == $ns)] | length')"
[ "$count" = "1" ] || die "$NS appears $count times in substrate namespacePolicies (expected exactly 1)"

# Workers, not just the spec: an unreachable workerImage or a missing SandboxConfig
# leaves the pool object perfectly valid and its pods never Running, and the next
# shared-mode org would fail at the first actor instead of here.
ready=""
for _ in $(seq 1 40); do
  ready="$(kc -n "$NS" get workerpool "$POOL" -o jsonpath='{.status.readyReplicas}' 2>/dev/null)"
  [ "${ready:-0}" -ge "$REPLICAS" ] && break
  sleep 3
done
[ "${ready:-0}" -ge "$REPLICAS" ] || die "pool $POOL has $ready/$REPLICAS ready workers: kubectl -n $NS get pods,describe"

say "STEP7B OK — $NS/$POOL ($worker_image, replicas=$REPLICAS, ready=$ready) ready; shared-mode orgs can now be created."
say "  check with: kubectl --context $CTX -n $NS get workerpool,sa && helm --kube-context $CTX -n ate-system get values substrate -o json | jq .credentialProvider.namespacePolicies"
