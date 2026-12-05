#!/usr/bin/env bash
# T-35: a2ui-tools — shared A2UI v1.0 surface MCP server, bound on EVERY
# harness (kagent + claude + codex) through the tenant chart, exactly like
# webfetch (t29): streamable-HTTP is the only MCP transport all three speak.
# The plugin bundle's mcp.json only covers the kagent engine; this Deployment
# is what makes the tools exist for codex and claude.
#
# Steps (idempotent):
#   1) build + kind-load the a2ui-tools image (FastMCP streamable-http on :8000)
#   2) apply fleet-local/deploy/a2ui-tools/a2ui-tools.yaml (Deployment + Service
#      in ns kagent + deny-all egress: the tool is pure layout, it fetches nothing)
#   3) prove the MCP contract: initialize -> tools/list -> tools/call
#      render_choices, asserting the result carries _meta.a2ui v1.0 messages
#   4) rebuild the BFF (tenant-values now renders the a2ui-tools CR + binding)
#      and re-run t26 so live tenants get the RemoteMCPServer + tools binding
#   5) headless agent probes (t28 with PROMPT) on one agent per runtime
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=fleet-a2ui-tools:0.1.0
URL=http://a2ui-tools.kagent.svc.cluster.local:8000/mcp
NS=${NS:-org-test}

echo "== 1) build + load $IMAGE =="
docker build -t "$IMAGE" "$ROOT/deploy/a2ui-tools"
kind load docker-image "$IMAGE" --name "$KIND_CLUSTER"

echo "== 2) deploy a2ui-tools + deny-all egress =="
k apply -f "$ROOT/deploy/a2ui-tools/a2ui-tools.yaml"
# imagePullPolicy=Never + a mutable local tag: restart so a rebuilt image is picked up.
k -n kagent rollout restart deploy/a2ui-tools
k -n kagent rollout status deploy/a2ui-tools --timeout=300s

echo "== 3) direct MCP handshake + render_choices contract =="
# Retry: right after `rollout restart` the Service endpoints flip to the new
# pod, and a too-early connect from fleet-bff races kube-proxy's table update.
for attempt in 1 2 3 4 5; do
  if k -n fleet-system exec -i deploy/fleet-bff -- node -e "$(cat "$ROOT/deploy/a2ui-tools/probe.mjs")" "$URL"; then
    break
  fi
  if [ "$attempt" = 5 ]; then exit 1; fi
  echo "-- probe attempt $attempt failed; retrying in 3s" >&2
  sleep 3
done

echo "== 4) rebuild BFF (tenant a2ui-tools bindings) + re-render tenants via t26 =="
bash "$ROOT/scripts/50-bff-spa.sh"
# ORG_FILTER=<slug> scopes t26 to one tenant (t26 reads it from the env). Use it
# when unrelated scratch orgs carry stale LiteLLM teams/naming and would abort the
# sweep before the probe tenant is reached.
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== 5) headless agent probes (one per harness) =="
# The agent must CALL the tool; the probe prompt asks for it by name. Surface
# delivery to a human is exercised in the SPA (dev/a2ui-preview.html + HitlCard);
# headless here proves the RemoteMCPServer binding + tools/list per runtime.
# PAIRS overrides the agent list (space-separated "name:wire" words) for clusters
# whose test tenants differ, e.g.:
#   NS=tenant-common PAIRS="agent-nemotron-worker-<org8>:messages ..." bash t35...
PAIRS=${PAIRS:-test-agent-nemotron-worker:messages test-agent-nemotron-claude-worker:messages test-agent-nemotron-codex-worker:responses}
for pair in $PAIRS; do
  agent="${pair%%:*}"
  wire="${pair##*:}"
  echo "-- $agent ($wire wire)"
  NS="$NS" EXPECT=P9-A2UI-OK WIRE="$wire" \
    PROMPT="Call the render_choices tool once with prompt \"Which environment?\" and two options (id staging/label Staging, id prod/label Production). Then reply with exactly: P9-A2UI-OK" \
    bash "$ROOT/scripts/fixes/t28-claude-harness-probe.sh" "$agent"
done

echo "T35 OK — a2ui-tools MCP live on all three harnesses; v1.0 payload contract verified"
