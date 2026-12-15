#!/usr/bin/env bash
# T-37: the Laya decision path — engine, recording MCP, and the LiteLLM row. Fleet-local only:
# deploy/gcp/pipeline-infra.test.js forbids a laya Cloud Run service, so nothing here may be read
# as a GKE recipe.
#
# Three objects, in the order their dependencies run:
#   laya          ns kagent — CPU Laya 0.6.0 plus a FastAPI adapter that turns the typed
#                 /v1/systemone forward pass into POST /v1/decisions (and an OpenAI
#                 /v1/chat/completions wire for the gateway). One pod, two containers, the engine
#                 on loopback only: the adapter is the only thing that listens on the Service.
#   decision-mcp  ns kagent — the MCP the subagent calls. decide_and_store asks laya, writes the
#                 question and answer into fleet_control.agent_answers, and returns both.
#   laya-decision ns litellm — the same engine as a gateway model row, so a decision leg is
#                 metered, budgeted and traced instead of being a bare in-cluster URL.
#
# Why the database write sits inside the MCP rather than after the delegation: a kagent subAgent
# binding hands the conversation over — the specialist is compiled into its PARENT's runtime and
# its turn is the last word — so a parent that intended to save the result would have to be
# reachable again after it stopped running. One tool call that answers and records is the only
# shape where "stored" means anything.
#
# Steps (idempotent):
#   1) build + kind-load fleet-laya:0.1.0, apply deploy/laya/laya.yaml, wait out the first-boot
#      checkpoint bake (startupProbe allows 10 minutes; after that the image is offline-ready)
#   2) prove the engine contract from inside the cluster: /healthz, then a two-label /v1/decisions
#   3) create fleet_control.agent_answers from apps/control-plane/src/db/schema.sql (the file the
#      control plane boots with — applying it whole is the idempotent path, not a re-spelling)
#   4) mint Secret decision-mcp-db from the Postgres password WITHOUT argv (stdin), then build +
#      load + apply fleet-decision-mcp:0.1.0 and stamp FLEET_ORG_ID with the tenant's org id
#   5) register laya-decision in the RUNNING proxy via /model/new, skipping it when /model/info
#      already lists it — deploy/litellm/values-base.yaml covers the next helm upgrade, this covers
#      the release that is up right now, and the skip is what lets both halves coexist
#   6) prove the MCP contract end to end: initialize -> tools/list -> tools/call decide_and_store,
#      then read the row back with the verification query
#
# The qoder-side half — the catalog row, orgs.agent_ids, the rendered subAgent binding — is t37b.
# Usage: bash scripts/fixes/t37-laya-decision.sh
#        KCTX=... ORG_NAME=qoder REBUILD=1 to override.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
BFF=( -n fleet-system )
BFF_TARGET=deploy/fleet-bff
LAYA_IMAGE=fleet-laya:0.1.0
MCP_IMAGE=fleet-decision-mcp:0.1.0
LAYA_URL=http://laya.kagent.svc.cluster.local:8088
MCP_URL=http://decision-mcp.kagent.svc.cluster.local:8000/mcp
LITELLM_URL=${LITELLM_URL:-http://litellm.litellm.svc.cluster.local:4000}
ORG_NAME=${ORG_NAME:-qoder}

# fleet_control access the same way t36 does: the password is read from the Secret into a shell
# variable and handed to psql in-pod, so it never appears in a log line and never crosses a
# namespace as an argument. It stays set for the whole run because fp() is also the verification
# step's reader; it is dropped at the end rather than after the Secret is minted.
PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }

echo "== 1) build + load $LAYA_IMAGE =="
# ~6 GB: torch (CPU wheels) plus three baked checkpoints, which is what lets the pod run with
# HF_HUB_OFFLINE=1. docker build is layer-cached; kind load has no fast path and is the slow half,
# so REBUILD=1 is the only way to force it and the load is skipped when the nodes already have it.
docker build -t "$LAYA_IMAGE" "$ROOT/deploy/laya" ${REBUILD:+--no-cache}
if [ -n "${REBUILD:-}" ] || ! k -n kagent get deploy/laya >/dev/null 2>&1; then
  kind load docker-image "$LAYA_IMAGE" --name "$KIND_CLUSTER"
fi
k apply -f "$ROOT/deploy/laya/laya.yaml"
# The first pod builds the checkpoint cache before it serves; 1200s is the startupProbe budget
# plus scheduling slack. A later restart is seconds.
k -n kagent rollout status deploy/laya --timeout=1200s

echo "== 2) engine contract: /healthz + a typed decision =="
# Run from the BFF pod rather than the host: the Service address is a cluster name, and this is
# the same vantage point an actor has.
k "${BFF[@]}" exec -i "$BFF_TARGET" -- node -e '
  const [base] = process.argv.slice(1);
  (async () => {
    const h = await (await fetch(base + "/healthz")).json();
    console.log("healthz:", JSON.stringify(h));
    const r = await fetch(base + "/v1/decisions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        question: "Should we ship this patch now or hold it for review?",
        context: "A one-line regex fix; its test was added and passes.",
        choices: ["ship", "hold"],
      }),
    });
    if (!r.ok) throw new Error("/v1/decisions -> " + r.status + ": " + (await r.text()).slice(0, 300));
    const d = await r.json();
    for (const k of ["answer", "abstain", "route", "answer_confidence"]) {
      console.log("  " + k + "=", JSON.stringify(d[k]));
    }
    if (!["ship", "hold"].includes(d.answer)) throw new Error("answer was not one of the labels: " + d.answer);
  })().catch((e) => { console.error(String(e).slice(0, 400)); process.exit(1); });
' "$LAYA_URL"

echo "== 3) agent_answers in fleet_control =="
# schema.sql is idempotent by construction (every statement is CREATE ... IF NOT EXISTS), which is
# why applying it whole beats pasting a copy of one table into a shell script: the copy is the
# second spelling that drifts.
k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -v ON_ERROR_STOP=1 -f - <"$ROOT/apps/control-plane/src/db/schema.sql" >/dev/null
fp "select 'agent_answers columns=' || count(*) from information_schema.columns where table_name='agent_answers';"

echo "== 4) decision-mcp: secret, image, deploy =="
# The DSN is built here and written to the Secret through stdin. `--from-literal` would put the
# password in argv, where any process in the node can read it and `kubectl` logs it on failure.
if ! k -n kagent get secret decision-mcp-db >/dev/null 2>&1; then
  printf 'postgresql://flexprice:%s@flexprice-postgresql.flexprice.svc.cluster.local:5432/fleet_control' "$PGPW" |
    k -n kagent create secret generic decision-mcp-db --from-file=DATABASE_URL=/dev/stdin
fi

docker build -t "$MCP_IMAGE" "$ROOT/deploy/decision-mcp" ${REBUILD:+--no-cache}
kind load docker-image "$MCP_IMAGE" --name "$KIND_CLUSTER"
k apply -f "$ROOT/deploy/decision-mcp/decision-mcp.yaml"
# imagePullPolicy=Never + a mutable local tag: a rebuilt image only lands after a restart.
k -n kagent rollout restart deploy/decision-mcp
k -n kagent rollout status deploy/decision-mcp --timeout=300s
# Which org owns a decision row. Read from the org table, never hardcoded: the id is the tenant
# token every other name in this fleet derives from.
ORG_ID=${ORG_ID:-$(fp "select id from orgs where name='$ORG_NAME' or slug='$ORG_NAME' limit 1;")}
[ -n "$ORG_ID" ] || { echo "no org '$ORG_NAME' — pass ORG_ID=<uuid> or onboard the org first" >&2; exit 1; }
k -n kagent set env deploy/decision-mcp FLEET_ORG_ID="$ORG_ID"
k -n kagent rollout status deploy/decision-mcp --timeout=300s

echo "== 5) laya-decision as a LiteLLM model =="
# The master key stays in the BFF pod: this call runs in there and reads it from process.env, so
# the value never reaches the host, argv, or this script's output. /model/new covers the release
# that is up RIGHT NOW (store_model_in_db keeps it across pod restarts);
# deploy/litellm/values-base.yaml covers the next helm upgrade, and the /model/info skip is what
# lets the two halves run in either order without producing a duplicate row.
k "${BFF[@]}" exec -i "$BFF_TARGET" -- node -e '
  const [proxy, adapter] = process.argv.slice(1);
  const H = { Authorization: "Bearer " + process.env.LITELLM_MASTER_KEY, "Content-Type": "application/json" };
  (async () => {
    const info = await (await fetch(proxy + "/model/info", { headers: H }));
    if (!info.ok) throw new Error("/model/info -> " + info.status + ": " + (await info.text()).slice(0, 200));
    if (((await info.json()).data ?? []).some((d) => d.model_info?.model_name === "laya-decision"))
      return console.log("laya-decision already registered");
    const r = await fetch(proxy + "/model/new", { method: "POST", headers: H, body: JSON.stringify({
      model_name: "laya-decision",
      litellm_params: { model: "openai/laya-decision", api_base: adapter + "/v1", api_key: "laya" },
    }) });
    const t = await r.text();
    if (!r.ok) throw new Error("/model/new -> " + r.status + ": " + t.slice(0, 300));
    console.log("laya-decision registered");
  })().catch((e) => { console.error(String(e).slice(0, 400)); process.exit(1); });
' "$LITELLM_URL" "$LAYA_URL"

echo "== 6) MCP contract + the row it wrote =="
# Retry: the rollout just completed but kube-proxy may still be pointing the Service at the old
# pod, and a streamable-HTTP session opened against a dying pod reads as a tool error.
PROBE=$(cat "$ROOT/deploy/decision-mcp/probe.mjs")
for attempt in 1 2 3 4 5; do
  if k "${BFF[@]}" exec -i "$BFF_TARGET" -- node -e "$PROBE" "$MCP_URL" "t37-verification"; then
    break
  fi
  [ "$attempt" = 5 ] && exit 1
  echo "-- MCP probe $attempt failed; retrying in 3s" >&2
  sleep 3
done

# The verification query from the plan, with the answer beside the gate the engine reported.
fp "select id, org_id, session_id, question, answer, decision->>'route' as route, created_at \
      from agent_answers where session_id='t37-verification' order by created_at desc limit 3;"

unset PGPW

cat <<EOF

t37 done. Next: bash scripts/fixes/t37b-qoder-decision.sh   # catalog row + qoder agent + key grant
      NS=tenant-common kubectl --context $CTX -n tenant-common get agenttemplate,agent -l kagent.dev/tenant
EOF
