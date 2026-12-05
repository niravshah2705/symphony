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
k -n fleet-system exec -i deploy/fleet-bff -- node -e '
const [url] = process.argv.slice(1);
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t35", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) { console.error("initialize failed", init.status, itext.slice(0, 200)); process.exit(1); }
  const sid = init.headers.get("mcp-session-id");
  console.log("initialize OK (session:", sid || "stateless", ")");
  const hh = sid ? { ...H, "mcp-session-id": sid } : H;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const tl = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).text());
  const names = (tl.result?.tools ?? []).map((t) => t.name);
  for (const want of ["render_choices", "render_confirmation"]) {
    if (!names.includes(want)) { console.error("missing tool", want, "in", names.join(",")); process.exit(1); }
  }
  console.log("tools:", names.join(","));
  const r = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "render_choices", arguments: {
      prompt: "Which environment?", options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Production" }] } } }) })).text());
  const meta = r.result?._meta?.a2ui;
  if (r.result?.isError || !meta) { console.error("no _meta.a2ui in result:", JSON.stringify(r).slice(0, 400)); process.exit(1); }
  if (meta.version !== "1.0" || !Array.isArray(meta.messages) || !meta.messages[0]?.createSurface) {
    console.error("_meta.a2ui shape wrong:", JSON.stringify(meta).slice(0, 300)); process.exit(1);
  }
  const payload = JSON.stringify(meta.messages);
  // v0.9/v0.8 vocabulary would render nothing in the v1.0 processor; fail the probe on it.
  for (const banned of ["literalString", "explicitList", "MultipleChoice", "usageHint"]) {
    if (payload.includes(banned)) { console.error("payload contains pre-v1.0 token", banned); process.exit(1); }
  }
  console.log("render_choices OK; surface", meta.messages[0].createSurface.surfaceId);
})().catch((e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
' "$URL"

echo "== 4) rebuild BFF (tenant a2ui-tools bindings) + re-render tenants via t26 =="
bash "$ROOT/scripts/50-bff-spa.sh"
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== 5) headless agent probes (one per harness) =="
# The agent must CALL the tool; the probe prompt asks for it by name. Surface
# delivery to a human is exercised in the SPA (dev/a2ui-preview.html + HitlCard);
# headless here proves the RemoteMCPServer binding + tools/list per runtime.
for pair in "test-agent-nemotron-worker:messages" "test-agent-nemotron-claude-worker:messages" "test-agent-nemotron-codex-worker:responses"; do
  agent="${pair%%:*}"
  wire="${pair##*:}"
  echo "-- $agent ($wire wire)"
  NS="$NS" EXPECT=P9-A2UI-OK WIRE="$wire" \
    PROMPT="Call the render_choices tool once with prompt \"Which environment?\" and two options (id staging/label Staging, id prod/label Production). Then reply with exactly: P9-A2UI-OK" \
    bash "$ROOT/scripts/fixes/t28-claude-harness-probe.sh" "$agent"
done

echo "T35 OK — a2ui-tools MCP live on all three harnesses; v1.0 payload contract verified"
