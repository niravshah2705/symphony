#!/usr/bin/env bash
# Setup step 5 — observability stack: OTel collector + Jaeger + Prometheus, then
# Langfuse, then completion of the LiteLLM callback chain.
#
#  a) otel-system: the two ConfigMaps from ../../deploy/flexprice/kind (their
#     count-connector + scrape filters are the billing telemetry contract — see
#     that README; the guard script verifies them) + the three workloads from
#     deploy/observability/otel-system.json (digest-pinned). ClusterIP only:
#     NO Ingress by design — reach them with scripts/port-forwards.sh.
#     OTEL_REPLICAS=0 installs the three workloads at zero replicas (default 1).
#     The collector also exports traces to Langfuse, whose key pair arrives as
#     otel-system/langfuse-otlp-keys — minted from langfuse-stores once Langfuse is up.
#  b) Langfuse v3 (chart 2.2.0, image pinned) on the shared flexprice stores —
#     via the existing scripts/20-langfuse.sh (unchanged). Needs substrate's
#     RustFS (step 6) and the langfuse database/bucket created by step 8
#     (00-prereqs); on a FRESH cluster setup-env.sh therefore re-runs this
#     step as 5b AFTER step 8.
#  c) scripts/30-litellm.sh (unchanged): mints litellm-langfuse-keys from the
#     langfuse-stores Secret and upgrades the release with values-patch.yaml so
#     the callback chain becomes flexprice + fleet_metadata + langfuse.
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../.."
source "$SD/_common.sh"
ROOT=..

kc create namespace otel-system --dry-run=client -o yaml | kc apply -f -
kc -n otel-system apply -f "$ROOT/deploy/flexprice/kind/prometheus-configmap.yaml" \
                        -f "$ROOT/deploy/flexprice/kind/otel-collector-configmap.yaml"
# OTEL_REPLICAS=0 installs the three workloads at zero replicas instead of removing the
# manifests: this node's memory is the constraint (fleet-local/docs/TROUBLESHOOTING.md T-12),
# and the collector/jaeger/prometheus trio is ~1 GiB of it. The override belongs here rather
# than in a `kubectl scale` because the apply below re-reads deploy/observability/otel-system.json
# on every run, and that file says `replicas: 1` — an imperative scale is undone by the next
# setup step, which is exactly what happened when this stack was last turned off by hand.
#
# Consequence while it is off: docs/SUBSTRATE_METRICS.md has actor-session billing reading
# this Prometheus, so local cost graphs and the reconciliation oracle have no source. The
# guard at the bottom says so instead of reporting the cluster's contract as broken.
#
# The path is relative to fleet-local, which the cd at the top of this file established — the
# manifest is fleet-local/deploy/observability/otel-system.json, not a repo-root deploy/ file.
OTEL_REPLICAS="${OTEL_REPLICAS:-1}"
if [ "$OTEL_REPLICAS" = "0" ]; then
  python3 - deploy/observability/otel-system.json <<'PY' | kc apply -f -
import json, sys

doc = json.load(open(sys.argv[1]))
scaled = 0
for item in doc["items"]:
    if item["kind"] == "Deployment":
        item["spec"]["replicas"] = 0
        scaled += 1
# A manifest whose Deployments were silently renamed or moved would otherwise apply a
# zero-item document and report success while the stack stayed up at one replica.
assert scaled == 3, f"expected 3 Deployments in {sys.argv[1]}, rewrote {scaled}"
json.dump(doc, sys.stdout)
PY
  say "OTEL_REPLICAS=0 — otel-system applied at zero replicas (config maps still applied)"
else
  kc apply -f deploy/observability/otel-system.json
  kc -n otel-system rollout status deploy/opentelemetry-collector --timeout=600s
  kc -n otel-system rollout status deploy/jaeger                 --timeout=600s
  kc -n otel-system rollout status deploy/prometheus             --timeout=600s
fi

# The fleet RustFS identity (Langfuse S3 backend + tenant snapshot jobs) was
# created ad-hoc on the original cluster; both scripts/20-langfuse.sh and
# scripts/00-prereqs.sh only READ it. Derive it from the substrate rustfs
# deployment's own credentials (fetched inline, never printed). Never
# overwrite — a rotated secret must survive re-runs.
if kc -n ate-system get deploy rustfs >/dev/null 2>&1 \
   && ! kc -n ate-system get secret kagent-rustfs-credentials >/dev/null 2>&1; then
  RAK=$(kc -n ate-system get deploy rustfs -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="RUSTFS_ACCESS_KEY")].value}')
  RSK=$(kc -n ate-system get deploy rustfs -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="RUSTFS_SECRET_KEY")].value}')
  kc -n ate-system create secret generic kagent-rustfs-credentials \
    --from-literal=AWS_ACCESS_KEY_ID="$RAK" --from-literal=AWS_SECRET_ACCESS_KEY="$RSK" \
    --dry-run=client -o yaml | kc apply -f -
  say "secret ate-system/kagent-rustfs-credentials derived from the substrate rustfs deployment"
fi

if kc -n ate-system get secret kagent-rustfs-credentials >/dev/null 2>&1; then
  bash scripts/20-langfuse.sh

  # The collector's traces pipeline ends in `otlphttp/langfuse`, and that exporter's
  # Authorization header is `Basic ${env:LANGFUSE_OTLP_BASIC}` — an env reference, not a
  # literal, because the collector ConfigMap is readable by anything with get on configmaps
  # in this namespace and the pair is a credential. Two objects carry it, and both were
  # created by hand on the original cluster, so a fresh setup-env.sh came up with a collector
  # that silently dropped every trace: the ConfigMap (deploy/flexprice/kind) and the
  # container's envFrom (deploy/observability/otel-system.json) are in the repo now, this
  # Secret was not. Same source 30-litellm.sh uses below: the langfuse-stores Secret, with
  # the fixed fleet-local project's public key.
  #
  # Compare before writing, and roll after changing: envFrom resolves at container start, so
  # a re-created Secret without a rollout leaves the running pod sending the pair it booted
  # with — which reads as "Langfuse has no traces from before the rotation".
  if kc -n langfuse get secret langfuse-stores >/dev/null 2>&1; then
    LF_SK=$(kc -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
    LF_WANT=$(printf 'pk-lf-fleet-local:%s' "$LF_SK" | base64)
    LF_HAVE=$(kc -n otel-system get secret langfuse-otlp-keys -o jsonpath='{.data.LANGFUSE_OTLP_BASIC}' 2>/dev/null | base64 -d)
    if [ "$LF_HAVE" = "$LF_WANT" ]; then
      say "secret otel-system/langfuse-otlp-keys already matches langfuse-stores"
    else
      kc -n otel-system create secret generic langfuse-otlp-keys \
        --from-literal=LANGFUSE_OTLP_BASIC="$LF_WANT" --dry-run=client -o yaml | kc apply -f -
      say "secret otel-system/langfuse-otlp-keys derived from langfuse/langfuse-stores (value never printed)"
      # Only worth a restart when the collector actually runs; at OTEL_REPLICAS=0 the
      # annotation change is free and the pods arrive with the right env anyway.
      kc -n otel-system rollout restart deploy/opentelemetry-collector
      [ "$OTEL_REPLICAS" = "0" ] || kc -n otel-system rollout status deploy/opentelemetry-collector --timeout=300s
      say "collector restarted so the new envFrom resolves (Langfuse traces resume on the next span batch)"
    fi
  else
    warn "langfuse/langfuse-stores is absent — cannot mint otel-system/langfuse-otlp-keys. The collector will start (its envFrom is optional) but every trace it receives fails to export."
  fi

  bash scripts/30-litellm.sh

  # Langfuse ingest for Actor traces: the collector's otlphttp/langfuse exporter reads
  # LANGFUSE_OTLP_BASIC (base64 of the project key pair) from its env. The pair stays out
  # of the Collector ConfigMap because a ConfigMap is a plain `get`-able object, and the
  # public key is the same one scripts/30-litellm.sh seeds. The `envFrom` ref is optional,
  # so a cluster without Langfuse still boots the collector and only logs a 401 there.
  if kc -n langfuse get secret langfuse-stores >/dev/null 2>&1; then
    LFSK=$(kc -n langfuse get secret langfuse-stores -o jsonpath='{.data.langfuse-secret-key}' | base64 -d)
    kc -n otel-system create secret generic langfuse-otlp-keys \
      --from-literal=LANGFUSE_OTLP_BASIC="$(printf 'pk-lf-fleet-local:%s' "$LFSK" | base64 | tr -d '\n')" \
      --dry-run=client -o yaml | kc apply -f -
    kc -n otel-system rollout restart deploy/opentelemetry-collector
    kc -n otel-system rollout status deploy/opentelemetry-collector --timeout=600s
    say "STEP5 — collector now exports Actor traces to Langfuse (otel-system/langfuse-otlp-keys)"
  fi
else
  warn "substrate/RustFS + the langfuse stores (step 8's 00-prereqs) not in place yet — skipping Langfuse + the litellm langfuse half."
  warn "setup-env.sh re-runs this step as 5b after step 8; manually: bash fleet-local/scripts/setup/s05-observability.sh"
fi
# Verify the telemetry contract the fleet billing reads (fails if the cluster and the in-tree
# copies disagree; changes nothing). Deliberately LAST, rather than right after the ConfigMaps
# are applied: the collector's Langfuse exporter resolves through the Secret minted above, so
# running this guard before the mint reported a supplier gap that setup was about to close.
( cd "$ROOT" && bash scripts/kind-metrics-install.sh ) \
  || warn "kind-metrics-install guard unhappy — read its output before trusting cost graphs"
say "STEP5 OK — collector/jaeger/prometheus up; langfuse + full litellm callback chain where substrate allowed it"
