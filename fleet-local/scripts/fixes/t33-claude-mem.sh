#!/usr/bin/env bash
# T-33 (fleet-local): claude-mem memory service, deployed locally and proven live
# over the SAME streamable-HTTP MCP the harnesses bind — including the tenant
# isolation the guard sidecar in front of it is supposed to enforce.
#
# Steps (idempotent):
#   1) build + kind-load the claude-mem image (mcp-server.cjs behind supergateway on
#      loopback :3123; the guard :3124 is the only exposed port)
#   2) create the guard signing key (Secret) + the guard script (ConfigMap), then apply
#      deploy/claude-mem/claude-mem.yaml (Namespace + PVC + Deployment + Service +
#      ingress/egress NetworkPolicy) and wait for rollout
#   3) prove the guard's contract, from the BFF pod:
#      - discovery (initialize / tools/list) works with no credential, so kagent-side
#        tool discovery keeps working
#      - tools/call with no credential is refused (401), fail closed
#      - a tool outside the project-scoped family is refused
#   4) PROVE THE ISOLATION, not just the shape: write under fleet:<orgA>:<projA> while
#      ASKING for fleet:<orgB>:<projB> (the opt-out attempt the guard exists for), then
#      assert org B cannot read the marker and org A can
#   5) supergateway's port must be unreachable from another pod — via the Service DNS AND
#      the pod IP (the second is what the NetworkPolicy has to hold), so the guard is the
#      only way in
#   6) flip the single switch on: CLAUDE_MEM_GUARD_SECRET into fleet-bff-env +
#      CLAUDE_MEM_URL into fleet-bff-config, rebuild the BFF, re-render live tenants
#      (t26) and check the rendered RemoteMCPServer carries the Secret-backed header
#
# The feature is gated by CLAUDE_MEM_URL end to end (BFF observer/injector + the kagent
# MCP binding); CLAUDE_MEM_GUARD_SECRET is its other half and the BFF refuses to boot
# with one and not the other. Set ENABLE_TENANTS=0 to stop after the service probe.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=fleet-claude-mem:0.1.0
NS_SVC=claude-mem
PORT_GUARD=3124
PORT_MCP=3123
URL="http://claude-mem.${NS_SVC}.svc.cluster.local:${PORT_GUARD}/mcp"
ENABLE_TENANTS=${ENABLE_TENANTS:-1}
ORG_A_PROJECT="fleet:t33-orgA:projA"
ORG_B_PROJECT="fleet:t33-orgB:projB"
k() { kubectl --context "$CTX" "$@"; }

echo "== 1) build + load $IMAGE =="
docker build -t "$IMAGE" "$ROOT/deploy/claude-mem"
kind load docker-image "$IMAGE" --name "$KIND_CLUSTER"

echo "== 2) guard key + script, then deploy =="
k create namespace "$NS_SVC" --dry-run=client -o yaml | k apply -f -
# The signing key is generated here and never committed. Re-running keeps the existing
# key: replacing it invalidates every tenant token already minted into a Secret.
if ! k -n "$NS_SVC" get secret claude-mem-guard-keys >/dev/null 2>&1; then
  k -n "$NS_SVC" create secret generic claude-mem-guard-keys \
    --from-literal=CLAUDE_MEM_GUARD_SECRET="$(openssl rand -hex 32)"
fi
GUARD_SECRET=$(k -n "$NS_SVC" get secret claude-mem-guard-keys -o jsonpath='{.data.CLAUDE_MEM_GUARD_SECRET}' | base64 -d)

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
k -n "$NS_SVC" get pvc claude-mem-data -o wide

# One node program, run from the BFF pod (where CLAUDE_MEM_URL resolves and where the
# real client lives), driven by the guard secret on stdin so the key never lands in
# argv or a log line. It mints its own HS256 tokens with node:crypto — the same claims
# and algorithm the control plane mints with jose, and test/guard.test.ts pins that the
# two agree, so this is a faithful caller.
read -r -d '' PROBE <<'NODE' || true
const url = process.argv[1];
const orgA = process.argv[2];
const orgB = process.argv[3];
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

let failures = 0;
const ok = (label, pass, detail = "") => {
  console.log(`${pass ? "PASS" : "FAIL"} ${label}${detail ? " — " + String(detail).slice(0, 220) : ""}`);
  if (!pass) failures += 1;
};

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
  ok("cross-project write attempt was not an error", !save.body.result?.isError, `status=${save.status}`);

  const b = await session(auth(token.B));
  const readB = await b.rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "search", arguments: { query: marker, project: orgB, limit: 10 } } });
  const textB = (readB.body.result?.content ?? []).map((c) => c.text ?? "").join(" ");
  ok("org B cannot read the marker", !textB.includes(marker) && !textB.includes("FLEET-MEM-OK"), `hits: ${textB ? textB.slice(0, 120) : "(no content)"}`);

  const readA = await a.rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: marker, project: "any-other-value", limit: 10 } } });
  const textA = (readA.body.result?.content ?? []).map((c) => c.text ?? "").join(" ");
  ok("org A reads its own marker (rewrite landed in A, not nowhere)", textA.includes(marker) || textA.includes("FLEET-MEM-OK"), `hits: ${textA ? textA.slice(0, 160) : "(no content)"}`);

  // A bad signature must be as refused as no signature.
  const tampered = token.A.split(".").map((p, i) => (i === 2 ? "AAAA" + p.slice(4) : p)).join(".");
  const bad = await (await session(auth(tampered))).rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "search", arguments: { query: marker } } });
  ok("a tampered token is refused", bad.status === 401 || !!bad.body.error, `status=${bad.status}`);
})().then(async () => {
  console.log(failures === 0 ? "PROBE OK" : `PROBE FAILED (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}).catch((e) => { console.error("PROBE ERROR", String(e).slice(0, 400)); process.exit(1); });
NODE

echo "== 3+4) guard contract + cross-tenant isolation =="
k -n fleet-system exec -i deploy/fleet-bff -- node --input-type=commonjs -e "$PROBE" "$URL" "$ORG_A_PROJECT" "$ORG_B_PROJECT" <<<"$GUARD_SECRET"

echo "-- guard decisions (pod log):"
k -n "$NS_SVC" logs deploy/claude-mem -c guard --tail=15 2>/dev/null | grep -o '"decision":"[a-z_]*"[^}]*' | tail -12 || echo "(no guard lines yet)"
echo "-- DB rows on the PVC, by project:"
k -n "$NS_SVC" exec -i deploy/claude-mem -c claude-mem -- sh -c 'if [ -f /data/claude-mem.db ]; then sqlite3 /data/claude-mem.db "select project, count(*) from observations group by project;" 2>/dev/null || sqlite3 /data/claude-mem.db ".tables"; else echo "(no db yet)"; fi' || echo "(peek skipped)"

echo "== 5) supergateway ($PORT_MCP) is unreachable from another pod =="
# Two targets, because the Service and the NetworkPolicy are different guarantees: the
# ClusterIP has no 3123 port at all (so the documented DNS name cannot route to it), and
# the pod IP is only closed off by the ingress policy. If the pod IP answers, this
# cluster's CNI is not enforcing NetworkPolicy and a harness that resolves the pod
# address bypasses the guard entirely — that has to be a loud failure, not a comment.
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
for target in "claude-mem.${NS_SVC}.svc.cluster.local service" "$POD_IP pod"; do
  read -r HOST_ LABEL_ <<<"$target"
  if probe_port "$HOST_" "$PORT_MCP"; then
    echo "FAIL — supergateway :$PORT_MCP is REACHABLE from the BFF pod via the $LABEL_ ($HOST_)"
    np_enforced=0
  else
    echo "PASS — :$PORT_MCP blocked via the $LABEL_ ($HOST_)"
  fi
done
[ "$np_enforced" = "1" ] || { echo "The guard is bypassable: close :$PORT_MCP (Service port list + claude-mem-net ingress), or run a CNI that enforces NetworkPolicy."; exit 1; }

if [ "$ENABLE_TENANTS" != "1" ]; then
  echo "== 6) skipped (ENABLE_TENANTS=0): service deployed + verified only =="
  echo "T33 OK — claude-mem live behind the guard on :${PORT_GUARD}; set CLAUDE_MEM_URL + run t26 to attach it to tenants"
  exit 0
fi

echo "== 6) flip the switch: guard key + CLAUDE_MEM_URL on the BFF, re-render tenants =="
# The key goes to the BFF as a Secret key, never a ConfigMap one: it is the same
# credential the memory pod verifies with.
k -n fleet-system patch secret fleet-bff-env --type merge \
  -p "{\"data\":{\"CLAUDE_MEM_GUARD_SECRET\":\"$(printf %s "$GUARD_SECRET" | base64 | tr -d '\n')\"}}"
k -n fleet-system patch configmap fleet-bff-config --type merge \
  -p "{\"data\":{\"CLAUDE_MEM_URL\":\"${URL}\"}}"
bash "$ROOT/scripts/50-bff-spa.sh"
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== verify a tenant binds the memory MCP with a Secret-backed header =="
NS=${NS:-org-demo}
k get remotemcpservers -n "$NS" 2>/dev/null | grep -i claude-mem \
  || { echo "FAIL — no <tenant>-mcp-claude-mem in ns ${NS}"; exit 1; }
k -n "$NS" get remotemcpservers -o json \
  | jq -r '.items[] | select(.spec.url | contains(":'"${PORT_GUARD}"'/mcp")) | "\(.metadata.name) url=\(.spec.url) headersFrom=\(.spec.headersFrom // [] | map(.name + ":" + (.valueFrom.key // "literal")) | join(","))"'
# The header must be a Secret reference, not a literal: a literal token is a credential
# written into a release manifest, which is the thing this whole design avoids.
REF=$(k -n "$NS" get remotemcpservers -o json | jq -r '
  .items[] | select(.metadata.name | endswith("-mcp-claude-mem"))
  | (.spec.headersFrom // [])[] | select(.name == "authorization") | "\(.valueFrom.type) \(.valueFrom.name) \(.valueFrom.key)"' | head -1)
if [ -n "$REF" ]; then
  read -r RTYPE RNAME RKEY <<<"$REF"
  [ "$RTYPE" = "Secret" ] || { echo "FAIL — tenant header is not Secret-backed ($REF)"; exit 1; }
  k -n "$NS" get secret "$RNAME" -o jsonpath="{.data.$RKEY}" | base64 -d \
    | jq -r '"tenant token secret='"$RNAME"'/'"$RKEY"' sub=\(.sub) project=\(.project) exp=\(.exp)"'
else
  echo "FAIL — the tenant binding carries no authorization header, so the guard would deny every harness call"
  exit 1
fi
echo "-- guard traffic seen so far (a decision line per caller):"
k -n "$NS_SVC" logs deploy/claude-mem -c guard --tail=5 2>/dev/null || true

echo "T33 OK — claude-mem deployed, guard enforces project per verified caller, tenants re-rendered"
