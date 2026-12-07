#!/usr/bin/env bash
# T-33 (fleet-local): claude-mem memory service, deployed locally and proven live on the
# upstream contract — the runtime's lifecycle hooks post capture at the worker, the MCP
# server answers recall, and the guard in front of both is what makes the tenant project
# key a server-side rule. The BFF is not a participant: it only mints the tokens the guard
# verifies (onboarding bakes one into each tenant Secret).
#
# Steps (idempotent):
#   1) build + kind-load the claude-mem image (bun worker on loopback :3125, the recall
#      server in its own CLAUDE_MEM_MCP_HTTP mode on loopback :3123 — no supergateway
#      shim any more, it leaked a zombie child per session (docs T-16.1); the guard
#      :3124 is the only exposed port)
#   2) create the guard signing key (Secret) + the worker ingest token + the guard script
#      (ConfigMap), then apply deploy/claude-mem/claude-mem.yaml (Namespace + PVC +
#      Deployment + Service + ingress/egress NetworkPolicy) and wait for rollout
#   3) prove the guard's contract, from the BFF pod:
#      - discovery (initialize / tools/list) works with no credential, so kagent-side
#        tool discovery keeps working
#      - tools/call with no credential is refused (401), fail closed — and so is the inert
#        placeholder bearer a harness sends before the gateway substitutes it
#      - a tool outside the project-scoped family is refused
#   4) PROVE THE ISOLATION, not just the shape: write under fleet:<orgA>:<projA> while
#      ASKING for fleet:<orgB>:<projB> (the opt-out attempt the guard exists for), then
#      assert org B cannot read the marker and org A can
#   5) prove CAPTURE, the same way: session-init a session as org A while naming org B's
#      project, ingest a spool entry for it, and read the rows back off the PVC — the
#      session and its event must be attributed to A. A foreign session's ingest, an ingest
#      for a session nobody opened, and every worker admin path must be refused.
#   6) the unguarded ports must be unreachable from another pod — :3123 (recall server) and
#      :3125 (worker), both via the Service DNS AND the pod IP (the second is what the
#      NetworkPolicy has to hold), so the guard is the only way in
#   7) flip the single switch on: CLAUDE_MEM_GUARD_SECRET into fleet-bff-env +
#      CLAUDE_MEM_URL into fleet-bff-config, rebuild the BFF, re-render live tenants
#      (t26) and check the rendered RemoteMCPServer carries the Secret-backed header and
#      that every AgentTemplate of the tenant binds it
#
# The feature is gated by CLAUDE_MEM_URL end to end (the kagent MCP binding + the hook env
# and the egress grant that substitute the tenant token on the guard origin);
# CLAUDE_MEM_GUARD_SECRET is its other half and the BFF refuses to boot with one and not
# the other. Set ENABLE_TENANTS=0 to stop after the service probe.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=fleet-claude-mem:0.1.0
NS_SVC=claude-mem
PORT_GUARD=3124
PORT_MCP=3123
PORT_WORKER=3125
URL="http://claude-mem.${NS_SVC}.svc.cluster.local:${PORT_GUARD}/mcp"
# The capture paths are siblings of /mcp on the SAME guard origin — the hooks build their
# URL from CLAUDE_MEM_WORKER_HOST/PORT, which is this Service, not the loopback server.
CAPTURE_BASE="http://claude-mem.${NS_SVC}.svc.cluster.local:${PORT_GUARD}"
PLACEHOLDER=kagent-egress-placeholder
ENABLE_TENANTS=${ENABLE_TENANTS:-1}
ORG_A_PROJECT="fleet:t33-orgA:projA"
ORG_B_PROJECT="fleet:t33-orgB:projB"
k() { kubectl --context "$CTX" "$@"; }

echo "== 1) build + load $IMAGE =="
# SKIP_BUILD=1 reuses the image already inside kind (imagePullPolicy: Never). Legit when
# only the manifest changed — e.g. the command/env switch off supergateway to the recall
# server's native CLAUDE_MEM_MCP_HTTP mode needs nothing the pinned tag's image lacks.
# Rebuild whenever the Dockerfile or CLAUDE_MEM_VERSION moved.
if [ "${SKIP_BUILD:-0}" != "1" ]; then
  docker build -t "$IMAGE" "$ROOT/deploy/claude-mem"
  kind load docker-image "$IMAGE" --name "$KIND_CLUSTER"
else
  echo "SKIP_BUILD=1 — reusing the loaded image"
fi

echo "== 2) guard key + worker token + script, then deploy =="
k create namespace "$NS_SVC" --dry-run=client -o yaml | k apply -f -
# The signing key is generated here and never committed. Re-running keeps the existing
# key: replacing it invalidates every tenant token already minted into a Secret.
if ! k -n "$NS_SVC" get secret claude-mem-guard-keys >/dev/null 2>&1; then
  k -n "$NS_SVC" create secret generic claude-mem-guard-keys \
    --from-literal=CLAUDE_MEM_GUARD_SECRET="$(openssl rand -hex 32)" \
    --from-literal=MEMORY_WORKER_INGEST_TOKEN="$(openssl rand -hex 32)"
fi
# A Secret predating the supervised worker container has only the guard key. Add the
# worker's own bearer without touching the signing key — without it the worker answers
# 503 on ingest, which reads as "capture silently does nothing" rather than a failure.
if [ -z "$(k -n "$NS_SVC" get secret claude-mem-guard-keys -o jsonpath='{.data.MEMORY_WORKER_INGEST_TOKEN}')" ]; then
  k -n "$NS_SVC" patch secret claude-mem-guard-keys --type merge \
    -p "{\"data\":{\"MEMORY_WORKER_INGEST_TOKEN\":\"$(openssl rand -hex 32 | base64 | tr -d '\n')\"}}"
fi
GUARD_SECRET=$(k -n "$NS_SVC" get secret claude-mem-guard-keys -o jsonpath='{.data.CLAUDE_MEM_GUARD_SECRET}' | base64 -d)

# The other half of the single switch, kept in sync here rather than only in step 7:
# config.ts refuses to boot on a URL without the key, so a BFF that was rebuilt (or simply
# rescheduled) between an earlier run that set CLAUDE_MEM_URL and this one's step 7 sits in
# CrashLoopBackOff for a reason that looks unrelated to memory. Patch it whenever the
# ConfigMap already carries the URL — an empty URL means the feature is off and the BFF must
# not be handed a key it will never use. Never echo the value.
if [ -n "$(k -n fleet-system get configmap fleet-bff-config -o jsonpath='{.data.CLAUDE_MEM_URL}' 2>/dev/null)" ]; then
  if [ "$(k -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.CLAUDE_MEM_GUARD_SECRET}' 2>/dev/null | base64 -d)" != "$GUARD_SECRET" ]; then
    k -n fleet-system patch secret fleet-bff-env --type merge \
      -p "{\"data\":{\"CLAUDE_MEM_GUARD_SECRET\":\"$(printf %s "$GUARD_SECRET" | base64 | tr -d '\n')\"}}"
    echo "fleet-bff-env: CLAUDE_MEM_GUARD_SECRET synced to the guard's key (a BFF rebuild now boots)"
  else
    echo "fleet-bff-env: guard key already matches the service's"
  fi
fi

k apply -f "$ROOT/deploy/claude-mem/claude-mem.yaml"
# The guard script is the file in this repo, not a copy baked into a manifest: editing
# guard.mjs and re-running t33 is enough (no image rebuild).
k -n "$NS_SVC" create configmap claude-mem-guard-script --from-file=guard.mjs="$ROOT/deploy/claude-mem/guard.mjs" \
  --dry-run=client -o yaml | k apply -f -
# Renamed when ingress was added; a stale egress-only policy would not deny anything, but
# leaving two policies selecting the same pods makes the effective posture ambiguous.
k -n "$NS_SVC" delete networkpolicy claude-mem-egress-dns-only --ignore-not-found
# imagePullPolicy=Never + a mutable local tag: restart so a rebuilt image is picked up.
k -n "$NS_SVC" rollout restart deploy/claude-mem
k -n "$NS_SVC" rollout status deploy/claude-mem --timeout=300s
# rollout status is not enough: under strategy Recreate it can report success while the
# replacement pod is still starting, and the MCP server needs seconds to boot.
# Wait for both ports to actually answer, from the pod that will dial them (the BFF), so the
# probe below fails on a guard bug rather than on a cold start.
for i in $(seq 1 60); do
  if k -n fleet-system exec -i deploy/fleet-bff -- node -e '
fetch("http://claude-mem.claude-mem.svc.cluster.local:'"$PORT_GUARD"'/healthz").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));
' </dev/null >/dev/null 2>&1; then
    echo "guard answers /healthz after $((i * 5))s"
    break
  fi
  [ "$i" = 60 ] && { echo "FAIL — guard never answered /healthz on :$PORT_GUARD"; k -n "$NS_SVC" get pods -o wide; k -n "$NS_SVC" logs deploy/claude-mem -c guard --tail=20; exit 1; }
  sleep 5
done
k -n "$NS_SVC" wait --for=condition=Ready pod -l app=claude-mem --timeout=300s
k -n "$NS_SVC" get pvc claude-mem-data -o wide
# The readiness probe already gates this, but a probe that passes for the wrong reason (a
# worker the guard cannot reach, so every capture call 502s) is exactly what the capture
# round trip below would blame on itself. Ask the worker on its own loopback, in-pod.
if ! k -n "$NS_SVC" exec -i deploy/claude-mem -c worker -- curl -fsS --max-time 5 http://127.0.0.1:${PORT_WORKER}/api/health >/dev/null 2>&1 </dev/null; then
  echo "FAIL — the worker never answered /api/health on loopback :$PORT_WORKER"
  k -n "$NS_SVC" logs deploy/claude-mem -c worker --tail=20 || true
  exit 1
fi
echo "worker healthy on loopback :$PORT_WORKER"

# One node program, run from the BFF pod (the tenant's vantage point on the cluster
# network — it is NOT a memory client any more; nothing in the request path dials this
# service), driven by the guard secret on stdin so the key never lands in
# argv or a log line. It mints its own HS256 tokens with node:crypto — the same claims
# and algorithm the control plane mints with jose, and test/guard.test.ts pins that the
# two agree, so this is a faithful caller.
read -r -d '' PROBE <<'NODE' || true
const url = process.argv[1];
const orgA = process.argv[2];
const orgB = process.argv[3];
const placeholder = process.argv[4];
const secret = require("fs").readFileSync(0, "utf8").trim();
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
const b64 = (s) => Buffer.from(s).toString("base64url");
const mint = (claims, ttl = 900) => {
  const iat = Math.floor(Date.now() / 1000);
  const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const b = b64(JSON.stringify({ iss: "fleet-local-claude-mem", aud: "claude-mem-mcp", iat, exp: iat + ttl, ...claims }));
  const sig = require("crypto").createHmac("sha256", secret).update(`${h}.${b}`).digest("base64url");
  return `${h}.${b}.${sig}`;
};
const token = { A: mint({ sub: "t33:orgA", project: orgA }), B: mint({ sub: "t33:orgB", project: orgB }) };
const auth = (t) => ({ ...H, Authorization: `Bearer ${t}` });
const base = url.replace(/\/mcp$/, "");

let failures = 0;
const ok = (label, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"} ${label}${detail ? " — " + String(detail).slice(0, 220) : ""}`);
  if (!pass) failures += 1;
};
// Count the hits rather than substring-match the reply: claude-mem echoes the QUERY into
// its output ("No results found matching \"<marker>\""), so a raw includes(marker) reads as
// a leak on the very response that proves there is none.
const hits = (t) => {
  const m = t.match(/Found (\d+) result/i);
  if (m) return Number(m[1]);
  return /no results found/i.test(t) ? 0 : NaN;
};
const text = (body) => (body.result?.content ?? []).map((c) => c.text ?? "").join(" ");

const session = async (headers) => {
  const init = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t33", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) throw new Error(`initialize failed ${init.status} ${itext.slice(0, 160)}`);
  const sid = init.headers.get("mcp-session-id");
  const hh = sid ? { ...headers, "mcp-session-id": sid } : headers;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const rpc = async (payload) => {
    const res = await fetch(url, { method: "POST", headers: hh, body: JSON.stringify(payload) });
    return { status: res.status, body: parse(await res.text()) };
  };
  return { rpc };
};

(async () => {
  const anon = await session(H);
  const tl = await anon.rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = (tl.body.result?.tools ?? []).map((t) => t.name);
  ok("discovery works unauthenticated", tl.status === 200 && names.length > 0, `${names.length} tools`);
  const wanted = ["search", "save_memory", "session_start_context"];
  ok("project-scoped tool family present", wanted.every((n) => names.includes(n)),
    `missing: ${wanted.filter((n) => !names.includes(n)).join(",") || "none"}`);

  const anonCall = await anon.rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "x", project: orgB } } });
  ok("tools/call without a token is refused", anonCall.status === 401 || anonCall.body.error?.code === 401, `status=${anonCall.status}`);

  const a = await session(auth(token.A));
  const forged = await a.rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_corpora", arguments: {} } });
  ok("a non-project-scoped tool is refused", !!forged.body.error, `status=${forged.status} ${forged.body.error?.message ?? "allowed"}`);

  const marker = "t33-marker-" + Date.now();
  // The opt-out attempt: org A's token, asking to save into org B's project. The guard
  // must rewrite the argument to A's pinned project rather than honour it.
  const save = await a.rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "save_memory",
    arguments: { text: `fleet-local cross-tenant note ${marker}: the token is FLEET-MEM-OK`, title: `t33 ${marker}`, project: orgB } } });
  ok("cross-project write attempt was not an error", !save.body.result?.isError && !save.body.error, `status=${save.status}`);

  const b = await session(auth(token.B));
  const readB = await b.rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "search", arguments: { query: marker, project: orgB, limit: 10 } } });
  const bodyB = text(readB.body);
  ok("org B cannot read the marker", hits(bodyB) === 0 && !bodyB.includes("FLEET-MEM-OK"), `hits=${hits(bodyB)} ${bodyB.slice(0, 120) || "(no content)"}`);

  // A asks for a THIRD project: the guard rewrites it to A's pin, so this returns the
  // note only if the write landed in A rather than in B (or nowhere).
  const readA = await a.rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: marker, project: "any-other-value", limit: 10 } } });
  const bodyA = text(readA.body);
  ok("org A reads its own marker (rewrite landed in A, not nowhere)", hits(bodyA) >= 1, `hits=${hits(bodyA)} ${bodyA.slice(0, 160) || "(no content)"}`);

  // A bad signature must be as refused as no signature.
  const tampered = token.A.split(".").map((p, i) => (i === 2 ? "AAAA" + p.slice(4) : p)).join(".");
  const bad = await (await session(auth(tampered))).rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "search", arguments: { query: marker } } });
  ok("a tampered token is refused", bad.status === 401 || !!bad.body.error, `status=${bad.status}`);

  // ---- capture: the two paths the runtime hooks post, on the same guard origin ----
  const post = async (path, body, headers = {}) => {
    const res = await fetch(base + path, { method: "POST", headers: { ...H, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  };
  const accepted = (r) => r.status >= 200 && r.status < 300;
  const sid = "t33-capture-" + Date.now();
  // Spelled exactly as remoteSpoolEnvelopeSchema requires: a discriminated union on kind,
  // the payload carrying the session, and a top-level protocolVersion the worker matches.
  const entry = (kind, payload = {}, protocolVersion = 1) => JSON.stringify({
    protocolVersion,
    entry: { kind, payload: { contentSessionId: sid, platformSource: "qoder", ...payload }, enqueuedAtEpochMs: Date.now() },
  });

  const anonInit = await post("/api/sessions/init", { contentSessionId: sid, project: orgA });
  ok("session init without a token is refused", anonInit.status === 401, `status=${anonInit.status}`);
  // The value a harness holds in CLAUDE_MEM_WORKER_INGEST_TOKEN until the gateway swaps it.
  const phIngest = await post("/api/spool/ingest", entry("observation", { toolName: "bash" }), { Authorization: `Bearer ${placeholder}` });
  ok("the inert egress placeholder is not a credential", phIngest.status === 401, `status=${phIngest.status}`);

  // The opt-out attempt on the write side: A's token naming B's project, plus a cwd the
  // worker would resolve into a key of its own if the guard let either through.
  const init = await post("/api/sessions/init", {
    contentSessionId: sid, project: orgB, cwd: "/tmp", prompt: `t33 capture prompt ${marker}`, platformSource: "qoder",
  }, auth(token.A));
  ok("session init is accepted for its owner", accepted(init), `status=${init.status} ${init.text.slice(0, 160)}`);
  // The bash step reads the attributed row back out of the DB by this id.
  console.log(`SESSION=${sid}`);

  const foreign = await post("/api/spool/ingest", entry("observation", { toolName: "bash" }), auth(token.B));
  ok("a foreign tenant cannot ingest into another tenant's session", foreign.status === 403, `status=${foreign.status} ${foreign.text.slice(0, 120)}`);
  const unopened = await post("/api/spool/ingest", JSON.stringify({
    protocolVersion: 1, entry: { kind: "observation", payload: { contentSessionId: "t33-never-opened", platformSource: "qoder", toolName: "bash" }, enqueuedAtEpochMs: Date.now() },
  }), auth(token.A));
  ok("an ingest for a session nobody opened is refused", unopened.status === 403, `status=${unopened.status} ${unopened.text.slice(0, 120)}`);
  const wrongVersion = await post("/api/spool/ingest", entry("observation", { toolName: "bash" }, 99), auth(token.A));
  ok("a spool protocol the worker would not accept is refused, not forwarded", wrongVersion.status === 400, `status=${wrongVersion.status}`);
  const unknownKind = await post("/api/spool/ingest", entry("totally_made_up"), auth(token.A));
  ok("an unknown spool kind is refused, not forwarded", unknownKind.status === 400, `status=${unknownKind.status}`);

  const ingest = await post("/api/spool/ingest", entry("observation", { toolName: "bash", toolResponse: `t33 captured ${marker}` }), auth(token.A));
  ok("the owner's hook ingest reaches the worker", accepted(ingest), `status=${ingest.status} ${ingest.text.slice(0, 160)}`);

  // The worker's own surface stays pod-local: a caller gets MCP and capture, nothing else.
  // An admin or direct-write route here is a tenant shutting the memory service down.
  for (const p of ["/api/health", "/api/admin/shutdown", "/api/admin/restart", "/api/backup/run", "/api/memory/save", "/api/context/inject", "/api/settings"]) {
    const r = await post(p, { ping: 1 }, auth(token.A));
    ok(`worker route ${p} is not exposed through the guard`, r.status === 404, `status=${r.status}`);
  }

  // Recall of what capture wrote. The observer is OFF in this deployment (the pod holds no
  // model credential), so an ingested tool-use may store without becoming a searchable
  // observation — the DB attribution below is the gate, this line is the open question.
  const recall = await a.rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "search", arguments: { query: marker, limit: 10 } } });
  console.log(`NOTE recall after ingest — hits=${hits(text(recall.body))} (0 is expected with the observer off)`);
})().then(async () => {
  console.log(failures === 0 ? "PROBE OK" : `PROBE FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((e) => { console.error("PROBE ERROR", String(e).slice(0, 400)); process.exit(1); });
NODE

echo "== 3+4+5) guard contract, cross-tenant isolation, and the capture round trip =="
PROBE_LOG=$(mktemp)
k -n fleet-system exec -i deploy/fleet-bff -- node --input-type=commonjs -e "$PROBE" \
  "$URL" "$ORG_A_PROJECT" "$ORG_B_PROJECT" "$PLACEHOLDER" <<<"$GUARD_SECRET" | tee "$PROBE_LOG"
# The session the probe opened, and nothing else: this id is interpolated into two sqlite3
# statements that run inside the worker container, so anything outside [A-Za-z0-9_-] drops it.
# Compare the id against its own sanitized form — deleting the valid characters leaves the
# invalid ones, so a *non-empty* remainder (or a changed string) is the rejection.
SESSION=$(grep -m1 '^SESSION=' "$PROBE_LOG" | cut -d= -f2 || true)
[ "$SESSION" = "${SESSION//[^a-zA-Z0-9_-]/}" ] || SESSION=

echo "-- guard decisions (pod log):"
k -n "$NS_SVC" logs deploy/claude-mem -c guard --tail=15 2>/dev/null | grep -o '"decision":"[a-z_]*"[^}]*' | tail -12 || echo "(no guard lines yet)"
echo "-- DB rows on the PVC, by project:"
k -n "$NS_SVC" exec -i deploy/claude-mem -c claude-mem -- sh -c 'if [ -f /data/claude-mem.db ]; then sqlite3 /data/claude-mem.db "select project, count(*) from observations group by project;" 2>/dev/null || sqlite3 /data/claude-mem.db ".tables"; else echo "(no db yet)"; fi' || echo "(peek skipped)"

echo "-- capture attribution (the guard's own storage, not the API's word for it):"
if [ -z "$SESSION" ]; then
  echo "FAIL — the probe printed no SESSION= line, so no capture session was opened"
  exit 1
fi
# sqlite3 lives in this image and /data is the same PVC the worker writes. Reading the
# row back is the only way to see what the guard WROTE into the body: a 2xx reply proves
# the worker accepted something, not that it accepted org A's project.
q() { k -n "$NS_SVC" exec -i deploy/claude-mem -c worker -- sqlite3 /data/claude-mem.db "$1" 2>/dev/null; }
ATTR=""
for i in $(seq 1 12); do
  ATTR=$(q "select project from sdk_sessions where content_session_id='$SESSION';" | head -1)
  [ -n "$ATTR" ] && break
  sleep 5
done
if [ "$ATTR" != "$ORG_A_PROJECT" ]; then
  echo "FAIL — the hook session is attributed to '${ATTR:-(none)}', not the caller's project ($ORG_A_PROJECT)"
  q "select content_session_id, project, platform_source from sdk_sessions order by id desc limit 5;"
  exit 1
fi
echo "PASS — session init reached the worker pinned to the caller's project ($ATTR)"
# An ingest is queued, then drained on the worker's own interval, so poll for the drain
# rather than assuming a count. Which tables a drained entry lands in depends on the
# observer, and the observer is OFF here (the pod holds no model credential) — so this
# reports what capture actually stored instead of asserting a shape nobody checked.
STORED=""
for i in $(seq 1 12); do
  STORED=$(q "select 'prompts='||(select count(*) from user_prompts where content_session_id='$SESSION')
              ||' observations='||(select count(*) from observations where memory_session_id=(select memory_session_id from sdk_sessions where content_session_id='$SESSION'))
              ||' tool_uses='||(select count(*) from committed_observation_tool_uses where content_session_id='$SESSION');")
  case "$STORED" in
    *"observations=0"*"tool_uses=0"*) sleep 5 ;;
    *) break ;;
  esac
done
case "$STORED" in
  "prompts=0"*|"") echo "FAIL — the session-init prompt was never stored, so capture does not reach the worker"; exit 1 ;;
esac
echo "   stored for this session: ${STORED:-prompts=? observations=? tool_uses=?}"
case "$STORED" in
  *"observations=0"*"tool_uses=0"*)
    echo "NOTE — capture stored the prompt but no observation: with CLAUDE_MEM_OBSERVER_ENABLED=false"
    echo "       the worker records sessions and prompts and writes no AI summary, so recall has"
    echo "       user_prompts only. Whether search surfaces that is the plan's open question; the"
    echo "       follow-up is CLAUDE_MEM_PROVIDER=openai-compatible at in-cluster LiteLLM, opt-in." ;;
esac
rm -f "$PROBE_LOG"

echo "== 6) the MCP ($PORT_MCP) and worker ($PORT_WORKER) ports are unreachable from another pod =="
# Two targets per port, because the Service and the NetworkPolicy are different guarantees:
# the ClusterIP has no 3123/3125 port at all (so the documented DNS name cannot route to
# it), and the pod IP is only closed off by the ingress policy. If the pod IP answers, this
# cluster's CNI is not enforcing NetworkPolicy and a harness that resolves the pod
# address bypasses the guard entirely — that has to be a loud failure, not a comment.
# 3125 matters most now that the worker is a container of its own: it answers
# /api/admin/shutdown, so a reachable worker port is a tenant-controlled memory service.
POD_IP=$(k -n "$NS_SVC" get pods -l app=claude-mem -o jsonpath='{.items[0].status.podIP}')
probe_port() {
  k -n fleet-system exec -i deploy/fleet-bff -- node -e '
const net = require("net");
const s = net.connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 4000 });
s.on("connect", () => { console.log("REACHABLE"); process.exit(0); });
s.on("timeout", () => { console.log("blocked"); process.exit(1); });
s.on("error", (e) => { console.log("blocked:" + e.code); process.exit(1); });
' "$1" "$2" </dev/null 2>&1
}
np_enforced=1
for port in "$PORT_MCP" "$PORT_WORKER"; do
  for target in "claude-mem.${NS_SVC}.svc.cluster.local service" "$POD_IP pod"; do
    read -r HOST_ LABEL_ <<<"$target"
    if probe_port "$HOST_" "$port"; then
      echo "FAIL — :$port is REACHABLE from the BFF pod via the $LABEL_ ($HOST_)"
      np_enforced=0
    else
      echo "PASS — :$port blocked via the $LABEL_ ($HOST_)"
    fi
  done
done
[ "$np_enforced" = "1" ] || { echo "The guard is bypassable: close :$PORT_MCP and :$PORT_WORKER (Service port list + claude-mem-net ingress), or run a CNI that enforces NetworkPolicy."; exit 1; }

if [ "$ENABLE_TENANTS" != "1" ]; then
  echo "== 7) skipped (ENABLE_TENANTS=0): service deployed + verified only =="
  echo "T33 OK — claude-mem live behind the guard on :${PORT_GUARD}; set CLAUDE_MEM_URL + run t26 to attach it to tenants"
  exit 0
fi

echo "== 8) flip the switch: guard key + CLAUDE_MEM_URL on the BFF, re-render tenants =="
# The key goes to the BFF as a Secret key, never a ConfigMap one: it is the same
# credential the memory pod verifies with.
k -n fleet-system patch secret fleet-bff-env --type merge \
  -p "{\"data\":{\"CLAUDE_MEM_GUARD_SECRET\":\"$(printf %s "$GUARD_SECRET" | base64 | tr -d '\n')\"}}"
k -n fleet-system patch configmap fleet-bff-config --type merge \
  -p "{\"data\":{\"CLAUDE_MEM_URL\":\"${URL}\"}}"
bash "$ROOT/scripts/50-bff-spa.sh"
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== verify every tenant binds the memory MCP with a Secret-backed header =="
# Tenant-wide, not one namespace: the binding is rendered by buildTenantValues, so a
# tenant missing it is a drift bug in the render path, not a per-org choice.
BINDINGS=$(k get remotemcpservers -A -o json | jq -r '
  .items[] | select(.metadata.name | endswith("-mcp-claude-mem"))
  | "\(.metadata.namespace) \(.metadata.name) \(.spec.url) \(
      (.spec.headersFrom // [])[] | select(.name == "authorization")
      | "\(.valueFrom.type // "literal") \(.valueFrom.name // "-") \(.valueFrom.key // "-")")"')
if [ -z "$BINDINGS" ]; then
  echo "FAIL — no <tenant>-mcp-claude-mem RemoteMCPServer anywhere: CLAUDE_MEM_URL did not reach the render"
  exit 1
fi
while read -r NS NAME SRCURL RTYPE RNAME RKEY; do
  echo "-- $NS/$NAME url=$SRCURL"
  # The guard port only: a binding that dials the recall server directly has no enforcement.
  [ "$SRCURL" = "$URL" ] || { echo "FAIL — $NS/$NAME dials $SRCURL, not the guard at $URL"; exit 1; }
  # A literal `value:` would put the tenant's credential into a release manifest, which
  # is the thing this whole design avoids; no header at all means the guard denies the
  # harness on every call.
  [ "$RTYPE" = "Secret" ] || { echo "FAIL — $NS/$NAME authorization header is not Secret-backed ($RTYPE/$RNAME/$RKEY)"; exit 1; }
  # The Secret holds a JWT, so the claims are the middle segment, and base64url needs its
  # padding restored before anything can decode it. An expired or unscoped token is a
  # harness that gets denied on its first memory call, so both are checked here, loudly.
  CLAIMS=$(k -n "$NS" get secret "$RNAME" -o jsonpath="{.data.$RKEY}" | base64 -d | cut -d. -f2 | jq -Rr '
    (gsub("_"; "/") | gsub("-"; "+")) as $b | (($b + "====")[0:(((($b | length) + 3) / 4) | floor) * 4] | @base64d | fromjson)
    | "\(.sub) \(.project // "") \(.exp // 0)"')
  read -r SUB PROJECT EXP <<<"$CLAIMS"
  NOW=$(date +%s)
  [ -n "$PROJECT" ] || { echo "FAIL — $NS/$NAME token $RNAME/$RKEY has no project claim, so the guard authorizes nothing"; exit 1; }
  [ "$EXP" -gt "$NOW" ] || { echo "FAIL — $NS/$NAME token $RNAME/$RKEY expired at $EXP"; exit 1; }
  echo "   token $RNAME/$RKEY: sub=$SUB project=$PROJECT valid_for_days=$(( (EXP - NOW) / 86400 ))"
done <<<"$BINDINGS"
# A RemoteMCPServer nobody references is a passing test and a dead feature: kagent hands a
# server to a harness through spec.tools[].mcp on the AgentTemplate, so every template of
# the tenant must name it. That is the "usable with each harness" requirement, per tenant.
echo "-- memory MCP bound per AgentTemplate:"
while read -r NS NAME; do
  UNBOUND=$(k -n "$NS" get agenttemplates -o json | jq -r --arg n "$NAME" '
    [.items[] | select(([.spec.tools[]? | select(.mcp) | .mcp.server.name] | index($n)) | not) | .metadata.name] | join(" ")')
  [ -n "$UNBOUND" ] && { echo "FAIL — $NS: these AgentTemplates do not bind $NAME: $UNBOUND"; exit 1; }
  echo "   $NS: $(k -n "$NS" get agenttemplates --no-headers 2>/dev/null | wc -l | tr -d ' ') templates bind $NAME"
done <<<"$(printf '%s\n' "$BINDINGS" | awk '{print $1, $2}')"
# Discovery status: kagent dials the server's tools/list from the controller, which the
# guard allows anonymously by design. A False here means the binding is unreachable or the
# URL changed under it — the harness would then see no memory tools at all.
echo "-- discovery status per binding:"
k get remotemcpserver -A -o json | jq -r '
  .items[] | select(.metadata.name | endswith("-mcp-claude-mem"))
  | ((.status.conditions // []) | map([.type, .status, (.reason // "") | tostring] | join("=")) | join(" ")) as $c
  | "   \(.metadata.namespace)/\(.metadata.name) \($c)"'
echo "-- guard traffic seen so far (a decision line per caller):"
k -n "$NS_SVC" logs deploy/claude-mem -c guard --tail=5 2>/dev/null || true

echo "== 9) capture substitution: the hook env and the gateway grant go together =="
# The hooks send the inert placeholder in `authorization`; kagent's gateway swaps it for the
# tenant's MEMORY_GUARD_TOKEN on this exact origin. A harness given the hook env with no
# grant posts a placeholder the guard refuses (401), and the outbox retries forever with
# nobody noticing — so the pairing is what is checked, per tenant, not the presence of one.
# A SHARED-pool tenant is the documented exception: its grant is a plain allow with no
# authentication. Per-tenant guard secrets on one origin inside the single shared atespace
# is an EgressGrantConflict that holds ALL new grants for every tenant (2026-12-07), so the
# render skips the substitution there and capture stays 401-off (see tenant-values.ts).
GRANTS=$(k get egresspolicies -A -o json | jq -r --arg origin "$CAPTURE_BASE" '
  .items[] | select(any(.spec.destinations[]?; .origin == $origin))
  | [ .metadata.namespace, .metadata.name,
      ((.spec.destinations[] | select(.origin == $origin) | .authentication) as $a
        | if $a == null then "plain" else
            [ $a.header // "none",
              $a.secretKeyRef.name // $a.secretRef.name // "LITERAL",
              $a.secretKeyRef.key // $a.secretRef.key // "LITERAL" ] | join(" ")
          end) ] | join(" ")')
printf '%s\n' "${GRANTS:-(no memory egress grant anywhere)}" | sed 's/^/   grant: /'
while read -r GNS GNAME GREST; do
  [ -n "$GNS" ] || continue
  case "$GREST" in
    plain) echo "   note: $GNS/$GNAME is a shared-pool plain grant (no substitution; capture is off there by design)" ;;
    *)
      set -- $GREST
      [ "$1" = "authorization" ] || { echo "FAIL — $GNS/$GNAME substitutes header '$1'; the guard reads Authorization."; exit 1; }
      [ "$3" = "MEMORY_GUARD_TOKEN" ] || { echo "FAIL — $GNS/$GNAME substitutes Secret key $3, not the tenant's guard token"; exit 1; }
      [ "$2" != "LITERAL" ] || { echo "FAIL — $GNS/$GNAME carries a literal credential on the memory origin"; exit 1; }
      ;;
  esac
done <<<"$GRANTS"
GRANT_NAMESPACES=$(printf '%s\n' "$GRANTS" | awk '{print $1}' | sort -u)
# Only harnesses rendered after this change carry the env; a tenant not re-rendered yet
# (t26 not run, onboarding older than the flag) legitimately has neither half.
HOOKED=$(k get harnesses -A -o json | jq -r '
  .items[] | select(any(.spec.env[]?; .name == "CLAUDE_MEM_WORKER_HOST")) | .metadata.namespace' | sort -u)
for NS in $HOOKED; do
  printf '%s\n' "$GRANT_NAMESPACES" | grep -qx "$NS" \
    || { echo "FAIL — $NS: a Harness carries the claude-mem hook env but its namespace has no egress grant"; exit 1; }
done
# The substitution is Secret-referenced by design, so a base64 JWT anywhere in these objects
# means a credential was baked into a release manifest — the thing this whole design avoids.
if k get egresspolicies,remotemcpservers,harnesses -A -o json | grep -q 'eyJ'; then
  echo "FAIL — a rendered memory object contains a literal JWT (base64 header eyJ…)"
  exit 1
fi
echo "PASS — $(printf '%s\n' "$HOOKED" | grep -c . || true) hook-bearing harness namespaces are all substituted from a Secret"

echo "T33 OK — claude-mem deployed, guard enforces project per verified caller, capture wired, tenants re-rendered"
