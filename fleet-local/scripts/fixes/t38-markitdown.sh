#!/usr/bin/env bash
# T-38: markitdown-mcp — the shared document -> Markdown MCP server (our hardened wrapper
# around Microsoft MarkItDown 0.1.10), deployed in ns kagent and REGISTERED on every tenant
# but BOUND ON OPT-IN. Streamable-HTTP is the only MCP transport kagent, codex and claude all
# speak, so one Deployment reaches all three; a plugin bundle's mcp.json would cover kagent only.
#
# There is no plugin pack here by decision: the capability is the server plus the per-tenant
# RemoteMCPServer, and the agent-facing contract rides in the protocol (initialize's
# instructions string + the tool docstring), not in a SKILL.md.
#
# Steps (idempotent):
#   1) unit-test the validators on the host — a broken guard must never reach the cluster
#   2) build + kind-load the image (prints its size: 686 MB measured, see Dockerfile)
#   3) apply deploy/markitdown-mcp/markitdown-mcp.yaml (Deployment + Service + public-only egress)
#   4) prove the SSRF posture at the SOCKET layer from the pod — the NetworkPolicy, not the
#      in-pod DNS check, is the layer a rebinding host cannot race
#   5) prove the MCP contract over the wire from the BFF pod (convert + every refusal code)
#   6) prove no child-process leak (the webfetch/supergateway failure, T-16)
#   7) rebuild the BFF and re-render tenants, so live orgs get the RemoteMCPServer CR
#   8) assert from the CLUSTER that the CR exists on the test tenant AND that no AgentTemplate
#      binds it — 8b is the executable proof of the opt-in decision
#   9) opt-in round trip: bind it on one template, run a real turn that calls the tool, then
#      restore the unbound render
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
IMAGE=fleet-markitdown-mcp:0.1.0
URL=http://markitdown-mcp.kagent.svc.cluster.local:8089/mcp
NS=${NS:-org-test}
# The document the live conversion runs on. Override for a cluster with no public egress.
PROBE_DOC=${PROBE_DOC:-https://example.com/}
# t28's agent list; override when the tenant's agents differ from the stock test org.
PAIRS=${PAIRS:-test-agent-nemotron-worker:messages test-agent-nemotron-claude-worker:messages test-agent-nemotron-codex-worker:responses}
# SKIP_TURN=1 stops after step 8 (deploy + register, no opt-in round trip). Step 9 patches a
# live AgentTemplate and re-renders it, so this is the knob for "prove it is deployed without
# touching a tenant's tool list".
SKIP_TURN=${SKIP_TURN:-0}

echo "== 1) validator unit tests (offline, no cluster) =="
# 45 assertions, including the redirect chain that is the whole reason this file is not
# `pip install markitdown-mcp`. If this fails, nothing below runs.
python3 -m unittest discover -s "$ROOT/deploy/markitdown-mcp" -p 'test_*.py'

echo "== 2) build + load $IMAGE =="
docker build -t "$IMAGE" "$ROOT/deploy/markitdown-mcp"
# Size is a decision point, not a curiosity: pandas (via the xlsx/xls extras) and onnxruntime
# (magika) land the image at 686 MB measured, which makes the kind load below take minutes.
# Read this line before reporting a slow run, and see the fallback note in the Dockerfile if it
# has become unacceptable.
docker images "$IMAGE" --format '  {{.Repository}}:{{.Tag}}  {{.Size}}'
kind load docker-image "$IMAGE" --name "$KIND_CLUSTER"

echo "== 3) deploy markitdown-mcp + public-only egress =="
k apply -f "$ROOT/deploy/markitdown-mcp/markitdown-mcp.yaml"
# imagePullPolicy=Never + a mutable local tag: restart so a rebuilt image is picked up.
k -n kagent rollout restart deploy/markitdown-mcp
k -n kagent rollout status deploy/markitdown-mcp --timeout=300s
k -n kagent get deploy,pod,svc -l app=markitdown-mcp -o wide

echo "== 4) socket-layer SSRF check (from the markitdown pod) =="
k -n kagent exec -i deploy/markitdown-mcp -- python3 - <<'PY'
import socket, sys
def probe(host, port, want):
    try:
        socket.create_connection((host, port), timeout=4).close()
        got = "open"
    except OSError as e:
        got = f"blocked({type(e).__name__})"
    print(f"  {host}:{port} -> {got} (want {want})")
    return (got == "open") == (want == "open")
ok = True
# The four destinations a model would pivot to from a converter that fetches: the LLM gateway
# (and its keys), cloud metadata, the tenant database, the API server by ClusterIP.
ok &= probe("litellm.litellm.svc.cluster.local", 4000, "blocked")
ok &= probe("169.254.169.254", 80, "blocked")
ok &= probe("flexprice-postgresql.flexprice.svc.cluster.local", 5432, "blocked")
ok &= probe("kubernetes.default.svc.cluster.local", 443, "blocked")
ok &= probe("example.com", 443, "open")
# A pod that cannot read the API server is also the point of automountServiceAccountToken:false.
try:
    import urllib.request, ssl
    ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    urllib.request.urlopen("https://kubernetes.default.svc/healthz", timeout=4, context=ctx).read()
    print("  kubernetes API reachable -> FAIL")
    ok = False
except OSError as e:
    print(f"  kubernetes API unreachable from the pod ({type(e).__name__}) as intended")
sys.exit(0 if ok else 1)
PY

echo "== 5) direct MCP handshake + convert + refusal matrix =="
# Retry: right after `rollout restart` the Service endpoints flip to the new pod, and a
# too-early connect from fleet-bff races kube-proxy's table update.
for attempt in 1 2 3 4 5; do
  if k -n fleet-system exec -i deploy/fleet-bff -- node -e "$(cat "$ROOT/deploy/markitdown-mcp/probe.mjs")" "$URL" "$PROBE_DOC"; then
    break
  fi
  if [ "$attempt" = 5 ]; then
    k -n kagent logs deploy/markitdown-mcp --tail=40 || true
    exit 1
  fi
  echo "-- probe attempt $attempt failed; retrying in 3s" >&2
  sleep 3
done

echo "== 6) no child-process / zombie leak after the probe rounds =="
# webfetch's supergateway leaked 9,640 zombies in 15 days on exactly this shape of pod
# (deploy/webfetch/Dockerfile:7-17). Here PID 1 is the server and conversions run on worker
# threads of that same process, so the leak signature to look for is a CHILD PROCESS per POST.
# Count children of PID 1 by PPid rather than the size of /proc: this very script reaches the
# pod through `exec`, so that python is a sibling (PPid 0), not a child, and a bare pid count
# is >= 2 on a perfectly healthy pod — measured, not assumed.
#
# The thread ceiling is loose on purpose and 16 was wrong: 8 conversions in the built image
# leave PID 1 at 17 threads, because asyncio's default executor is min(32, cpu_count + 4)
# before uvicorn and onnxruntime add their own. A per-request leak grows without bound; a
# fixed pool plateaus in the tens, so 64 separates the two without flaking on a bigger node.
k -n kagent exec -i deploy/markitdown-mcp -- python3 - <<'PY'
import glob, sys
kids, zombies = [], []
for st in glob.glob("/proc/[0-9]*/status"):
    pid = st.split("/")[2]
    txt = open(st).read()
    if pid != "1" and "PPid:\t1\n" in txt:
        kids.append(pid + ":" + txt.split("Name:")[1].split("\n")[0])
    if "State:\tZ" in txt:
        zombies.append(pid)
threads = int(open("/proc/1/status").read().split("Threads:")[1].split("\n")[0])
print(f"  pid1 threads={threads} children_of_pid1={len(kids)} {kids} zombies={len(zombies)}")
sys.exit(0 if (not kids and not zombies and threads <= 64) else 1)
PY

echo "== 7) rebuild BFF, then re-render tenants so the CR actually lands =="
# Order matters and is the recorded trap (t37b-qoder-decision.sh:8-10): the render runs INSIDE
# the BFF pod from dist/tools/render-tenant-values.js, so a host-side commit to tenant-values.ts
# (or to MARKITDOWN_MCP in packages/shared/src/index.ts, which it imports) is invisible to the
# cluster until 50-bff-spa.sh rebuilds and kind-loads the image. Skipping it is how you get a
# deployed server, a passing unit test, and no RemoteMCPServer anywhere.
bash "$ROOT/scripts/50-bff-spa.sh"
# ORG_FILTER=<slug> scopes t26 to one tenant when unrelated scratch orgs would abort the sweep.
bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"

echo "== 8) cluster-side assertions: registered, and NOT bound =="
SERVERS=$(k -n "$NS" get remotemcpserver -o jsonpath='{.items[*].metadata.name}' 2>/dev/null || true)
echo "  remotemcpservers: $SERVERS"
CR=$(echo "$SERVERS" | tr ' ' '\n' | grep 'mcp-markitdown-mcp' | head -1)
[ -n "$CR" ] || { echo "FAIL: no markitdown RemoteMCPServer in $NS — step 7 did not reach this tenant"; exit 1; }
echo "  CR: $CR"
BINDINGS=$(k -n "$NS" get agenttemplate -o json 2>/dev/null | grep -c 'mcp-markitdown-mcp' || true)
echo "  AgentTemplate references to it: $BINDINGS (want 0)"
[ "$BINDINGS" = "0" ] || { echo "FAIL: something binds markitdown; opt-in was not preserved"; exit 1; }

echo "== 9) opt-in round trip: bind one template, run a real turn, restore =="
# This is the user-visible contract: the tool exists for a workflow that asks for it and for
# no other agent. The patch is temporary and 9c restores it, because the control-plane render —
# not the CR — is the source of truth for a tenant's tool list.
#
# Read 9a's evidence, do not grep it: t28 exits 0 on a COMPLETED task whatever the agent said,
# so the line that matters is the printed `reply:` — it should name the missing tool rather
# than invent a conversion. 9b's exit code is the hard assertion.
if [ "$SKIP_TURN" = "1" ]; then
  echo "-- skipped on request (SKIP_TURN=1)"
else
  first_pair=$(echo "$PAIRS" | cut -d' ' -f1); first_agent="${first_pair%%:*}"; first_wire="${first_pair##*:}"
  # Object names depend on the tenant's naming mode, so the template is read off the Agent CR
  # (spec.template.ref.name) instead of reconstructed here — the same reason t28 takes a
  # namespace argument rather than defaulting one.
  bind_template() {
    local agent=$1 tpl tools
    tpl=$(k -n "$NS" get agent "$agent" -o jsonpath='{.spec.template.ref.name}' 2>/dev/null || true)
    [ -n "$tpl" ] || { echo "   -- no template ref for agent/$agent"; return 1; }
    tools=$(k -n "$NS" get agenttemplate "$tpl" -o jsonpath='{.spec.tools}' 2>/dev/null || true)
    if [ -n "$tools" ]; then
      k -n "$NS" patch agenttemplate "$tpl" --type=json \
        -p="[{\"op\":\"add\",\"path\":\"/spec/tools/-\",\"value\":{\"mcp\":{\"server\":{\"kind\":\"RemoteMCPServer\",\"name\":\"$CR\"}}}}]"
    else
      k -n "$NS" patch agenttemplate "$tpl" --type=json \
        -p="[{\"op\":\"add\",\"path\":\"/spec/tools\",\"value\":[{\"mcp\":{\"server\":{\"kind\":\"RemoteMCPServer\",\"name\":\"$CR\"}}}]}]"
    fi
    echo "   -- bound $CR on agenttemplate/$tpl"
  }

  echo "-- 9a) unbound: the same prompt must not reach the tool"
  NS="$NS" EXPECT=P38-MARKITDOWN-OK WIRE="$first_wire" \
    PROMPT="Call the convert_to_markdown tool on $PROBE_DOC. If that tool does not exist, reply with exactly: P38-NO-TOOL" \
    bash "$ROOT/scripts/fixes/t28-claude-harness-probe.sh" "$first_agent" 2>&1 | tail -3

  echo "-- 9b) bind each agent's template, then one real turn per harness"
  for pair in $PAIRS; do
    agent="${pair%%:*}"; wire="${pair##*:}"
    echo "   -- $agent ($wire wire)"
    bind_template "$agent" || continue
    NS="$NS" EXPECT=P38-MARKITDOWN-OK WIRE="$wire" \
      PROMPT="Call the convert_to_markdown tool with url \"$PROBE_DOC\". Then reply with exactly: P38-MARKITDOWN-OK" \
      bash "$ROOT/scripts/fixes/t28-claude-harness-probe.sh" "$agent"
  done

  echo "-- 9c) restore the unbound render (the control plane owns spec.tools)"
  bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"
  LEFT=$(k -n "$NS" get agenttemplate -o json 2>/dev/null | grep -c 'mcp-markitdown-mcp' || true)
  echo "  AgentTemplate references after restore: $LEFT (want 0)"
  [ "$LEFT" = "0" ] || echo "WARN: the re-render kept the manual binding; inspect the templates in $NS" >&2
fi

echo "T38 OK — markitdown-mcp live in ns kagent, refusals proven over the wire, registered on"
echo "         $NS and bound only where a workflow opts in (step 9)"
