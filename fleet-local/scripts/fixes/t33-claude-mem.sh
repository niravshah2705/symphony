#!/usr/bin/env bash
# T-33 (fleet-local): claude-mem memory service, deployed locally and proven live
# over the SAME streamable-HTTP MCP the harnesses bind.
#
# Steps (idempotent):
#   1) build + kind-load the claude-mem image (mcp-server.cjs behind supergateway,
#      streamableHttp on :3123)
#   2) apply deploy/claude-mem/claude-mem.yaml (Namespace + PVC + Deployment +
#      Service + DNS-only egress NetworkPolicy) and wait for rollout
#   3) prove the MCP contract from the BFF pod: initialize -> tools/list shows the
#      claude-mem tool family (search / save_memory / session_start_context)
#   4) best-effort persistence round-trip through the PVC: save_memory then search,
#      and a direct sqlite peek at the DB rows on the volume
#   5) flip the single switch on: set CLAUDE_MEM_URL on fleet-bff-config, rebuild
#      the BFF, and re-render live tenants (t26) so each org namespace gains the
#      <tenant>-mcp-claude-mem RemoteMCPServer bound on every template
#
# The feature is gated by CLAUDE_MEM_URL end to end (BFF observer/injector + the
# kagent MCP binding), so step 5 is what actually turns claude-mem on for chats.
# Set ENABLE_TENANTS=0 to stop after the service probe (verify the pod only).
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=fleet-claude-mem:0.1.0
NS_SVC=claude-mem
URL="http://claude-mem.${NS_SVC}.svc.cluster.local:3123/mcp"
ENABLE_TENANTS=${ENABLE_TENANTS:-1}
k() { kubectl --context "$CTX" "$@"; }

echo "== 1) build + load $IMAGE =="
docker build -t "$IMAGE" "$ROOT/deploy/claude-mem"
kind load docker-image "$IMAGE" --name "$KIND_CLUSTER"

echo "== 2) deploy claude-mem + PVC + egress policy =="
k apply -f "$ROOT/deploy/claude-mem/claude-mem.yaml"
# imagePullPolicy=Never + a mutable local tag: restart so a rebuilt image is picked up.
k -n "$NS_SVC" rollout restart deploy/claude-mem
k -n "$NS_SVC" rollout status deploy/claude-mem --timeout=300s
k -n "$NS_SVC" get pvc claude-mem-data -o wide

echo "== 3) MCP handshake + tools/list (from the BFF pod) =="
k -n fleet-system exec -i deploy/fleet-bff -- node -e '
const url = process.argv[1];
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t33", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) { console.error("initialize failed", init.status, itext.slice(0, 200)); process.exit(1); }
  const sid = init.headers.get("mcp-session-id");
  console.log("initialize OK (session:", sid || "stateless", ")");
  const hh = sid ? { ...H, "mcp-session-id": sid } : H;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const tl = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).text());
  const names = (tl.result?.tools ?? []).map((t) => t.name);
  console.log("tools:", names.join(",") || "(none)");
  const have = (re) => names.find((n) => re.test(n));
  const search = have(/search/i);
  const save = have(/save|memory|note|observation/i);
  const ctx = have(/context|session_start/i);
  if (!search) { console.error("no search tool exposed — BFF session_start_context would fall back to nothing"); process.exit(1); }
  console.log("memory tool family present: search=" + search + " save=" + (save||"-") + " context=" + (ctx||"-"));
})().catch((e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
' "$URL"

echo "== 4) persistence round-trip through the PVC (best-effort) =="
k -n fleet-system exec -i deploy/fleet-bff -- node -e '
const url = process.argv[1];
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
const PROJECT = "fleet:t33-smoke:default";
const MARKER = "t33-mem-marker-" + Date.now();
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t33-rt", version: "1" } } }) });
  const sid = init.headers.get("mcp-session-id");
  const hh = sid ? { ...H, "mcp-session-id": sid } : H;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const tl = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).text());
  const names = (tl.result?.tools ?? []).map((t) => t.name);
  const save = names.find((n) => /save|memory|note|observation/i.test(n));
  const search = names.find((n) => /search/i.test(n));
  const call = async (name, args) => parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }) })).text());
  if (save) {
    const r = await call(save, { text: `fleet-local smoke note ${MARKER}: the token is FLEET-MEM-OK`, title: "t33 smoke", project: PROJECT });
    console.log(`save_memory -> ${r.result?.isError ? "ERROR " + JSON.stringify(r).slice(0,160) : "ok"}`);
  } else { console.log("no save tool; skipping write half"); }
  if (search) {
    const r = await call(search, { query: MARKER, project: PROJECT, limit: 5 });
    const text = (r.result?.content ?? []).map((c) => c.text ?? "").join(" ");
    console.log(`search -> ${text ? text.slice(0, 200) : "(empty/no content)"}`);
  } else { console.log("no search tool; skipping read half"); }
  console.log("round-trip complete (a miss here is informational; the hard gate is tools/list)");
})().catch((e) => { console.error("round-trip warn:", String(e).slice(0, 200)); });
' "$URL"

echo "-- DB on the PVC (claude-mem pod):"
k -n "$NS_SVC" exec -i deploy/claude-mem -- sh -c 'ls -la /data 2>/dev/null || true; if [ -f /data/claude-mem.db ]; then sqlite3 /data/claude-mem.db ".tables" 2>/dev/null || echo "(sqlite3 peek unavailable)"; fi' || echo "(exec peek skipped)"

if [ "$ENABLE_TENANTS" != "1" ]; then
  echo "== 5) skipped (ENABLE_TENANTS=0): service deployed + verified only =="
  echo "T33 OK — claude-mem MCP live on :3123; set CLAUDE_MEM_URL + run t26 to attach it to tenants"
  exit 0
fi

echo "== 5) flip the switch: CLAUDE_MEM_URL on the BFF + re-render tenants =="
k -n fleet-system patch configmap fleet-bff-config --type merge \
  -p "{\"data\":{\"CLAUDE_MEM_URL\":\"${URL}\"}}"
bash "$ROOT/scripts/50-bff-spa.sh"
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== verify a tenant now binds the memory MCP =="
NS=${NS:-org-demo}
k get remotemcpservers -n "$NS" 2>/dev/null | grep -i claude-mem \
  || echo "(no <tenant>-mcp-claude-mem in ns ${NS} yet — onboard that tenant or set NS=... and re-run t26)"

echo "T33 OK — claude-mem deployed, MCP tools live, BFF flag set, tenants re-rendered"
