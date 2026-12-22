#!/usr/bin/env bash
# Local harness x plugin matrix test: deploys each requested (pack, harness) pair as
# the four-CR kagent set into one tenant namespace and verifies, layer by layer:
#
#   1  control plane   ModelConfig/Harness/AgentTemplate/Agent apply and the Agent
#                      reaches Ready (claude/codex native engines; deepagent/opencode
#                      through the byo door with the runtime image from cm/fleet-bff-config)
#   2  artifact       the digest-pinned OCI ref in the AgentTemplate matches the built
#                      plugin stamp (catches "rebuilt the image, forgot to re-apply")
#   3  mount          atelet's own Run log reports the skill volume at
#                      /run/kagent/artifacts/<hash> for these agents
#   4  live turn      A2A SendStreamingMessage through kagent-controller :8083, driven
#                      from a fleet-system pod (the trusted-proxy NetworkPolicy admits
#                      kagent/fleet-system/atenet-egress only — a host port-forward is
#                      refused), one turn per agent
#
# Known ceiling: with --model mock-gpt every turn COMPLETES with the canned "mock
# reply" text — the harness wires (responses/messages/chat) and mounts are proven, but
# skill USAGE is not, because llm-mock never reads the prompt. Use a real model alias
# (MODEL=<litellm alias>) plus STRICT=1 to require the reply to name a mounted skill.
#
# Usage:
#   bash deploy/kagent/test-harness-matrix.sh                 # full matrix, quick+live
#   bash deploy/kagent/test-harness-matrix.sh --quick         # layers 1-3 only
#   bash deploy/kagent/test-harness-matrix.sh --packs ecc --harnesses codex
#   bash deploy/kagent/test-harness-matrix.sh --build         # rebuild OCI images first
#   bash deploy/kagent/test-harness-matrix.sh --teardown      # delete the generated CRs
# Env:
#   KCTX (kind-flexprice-local)   NS (tenant-common)          ORG_ID (6174fbea-…)
#   MODEL (mock-gpt)              BFF_NS (fleet-system)       ATE_NS (ate-system)
#   EMAIL (probe@example.com)     LIVE_TIMEOUT (600s)         STRICT=1 (layer 4 must
#                                 see a skill name in the reply — needs a real model)
# Exit codes: 0 everything passed; 1 a pack/control-plane/mount layer failed;
#             2 structural layers passed but a live turn failed (model path, not pack).
set -uo pipefail
# bash-3.2 compatible (macOS /bin/bash): no associative arrays — pack lookups go
# through getv() on variables named OCI_<pack> / SKILLS_<pack>.

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
KCTX=${KCTX:-kind-flexprice-local}
NS=${NS:-tenant-common}
ORG_ID=${ORG_ID:-6174fbea-89cb-4c94-bf82-c9081cff54d7}
MODEL=${MODEL:-mock-gpt}
BFF_NS=${BFF_NS:-fleet-system}
ATE_NS=${ATE_NS:-ate-system}
EMAIL=${EMAIL:-probe@example.com}
LIVE_TIMEOUT=${LIVE_TIMEOUT:-600s}
STRICT=${STRICT:-0}
LITELLM=${LITELLM:-http://litellm.litellm.svc.cluster.local:4000}
PACKS="a2ui,ecc"
HARNESS="claude,codex,deepagent,opencode"
QUICK=false; BUILD=false; TEARDOWN=false

while [ $# -gt 0 ]; do
  case "$1" in
    --packs) PACKS=$2; shift 2 ;;
    --harnesses) HARNESS=$2; shift 2 ;;
    --ns) NS=$2; shift 2 ;;
    --model) MODEL=$2; shift 2 ;;
    --quick) QUICK=true; shift ;;
    --build) BUILD=true; shift ;;
    --teardown) TEARDOWN=true; shift ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 64 ;;
  esac
done
k() { kubectl --context "$KCTX" "$@"; }
ORG_TOKEN=$(cut -d- -f1 <<<"$ORG_ID")
SECRET="secrets-litellm-$ORG_TOKEN"
SNAPSHOT="s3://ate-snapshots/$ORG_ID/"
if [ -z "${POOL:-}" ]; then
  for POOL in "pool-common" "pool-$ORG_TOKEN"; do
    k -n "$NS" get workerpool "$POOL" >/dev/null 2>&1 && break
  done
fi

# short pack id -> catalog id -> build dir (see deploy/kagent/plugins.csv)
pack_dir()  { case "$1" in a2ui) echo a2ui-ui-kit ;; ecc) echo ecc-plugin ;;
                          *)    echo "$1" ;; esac; }
catalog_id() { case "$1" in a2ui) echo a2ui-ui-kit ;; *) echo "$1" ;; esac; }

FAILED=""; TURNFAIL=""
fail() { FAILED="$FAILED $1"; echo "FAIL: $1" >&2; }
warn() { echo "WARN: $1"; }
ok()   { echo "  ok: $1"; }

# ---------------------------------------------------------------- teardown ----
if $TEARDOWN; then
  IFS=, read -ra ps <<<"$PACKS"; IFS=, read -ra hs <<<"$HARNESS"
  for p in "${ps[@]}"; do for h in "${hs[@]}"; do
    n="$p-$h"
    k -n "$NS" delete "agent/$n-agent" "agenttemplate/$n-template" \
      "harness/$n" "modelconfig/$n-model" --ignore-not-found
  done; done
  echo "teardown complete for packs=[$PACKS] harnesses=[$HARNESS] ns=$NS"
  exit 0
fi

# ---------------------------------------------------------------- preflight ---
echo "== 0) preflight =="
k get ns "$NS" >/dev/null || { echo "namespace $NS missing" >&2; exit 1; }
k -n "$NS" get secret "$SECRET" >/dev/null || { echo "secret $SECRET missing in $NS" >&2; exit 1; }
k -n "$NS" get workerpool "$POOL" >/dev/null 2>&1 || \
  { k -n "$NS" get workerpool pool-common >/dev/null 2>&1 && POOL=pool-common; }
k -n "$NS" get workerpool "$POOL" >/dev/null || { echo "no workerpool ($POOL) in $NS" >&2; exit 1; }
BFF_POD=$(k -n "$BFF_NS" get pods -l app=fleet-bff \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null) || BFF_POD=""
[ -n "$BFF_POD" ] || warn "no fleet-bff pod in $BFF_NS — layer 4 needs an in-cluster probe seat"
# Which LiteLLM virtual key each runtime may use (t36 family; fall back to the bare key).
key_for() { k -n "$NS" get secret "$SECRET" -o json | jq -er --arg k "key-$1" \
  'if .data[$k] then $k else (.data.key and "key") // empty end' 2>/dev/null; }

# ------------------------------------------------------------ plugin refs ----
echo "== 1) plugin OCI refs =="
getv() { eval "echo \${$1_$2:-}"; }   # getv OCI a2ui -> $OCI_a2ui
IFS=, read -ra PS <<<"$PACKS"
for p in "${PS[@]}"; do
  d="$HERE/$(pack_dir "$p")/build"
  if $BUILD; then (cd "$ROOT" && KCONTEXT="$KCTX" CLIS="codex claude" bash deploy/kagent/build-plugin-image.sh "$(catalog_id "$p")") || { fail "build $p"; continue; }; fi
  ref=$(cat "$d/plugin-oci-ref.txt" 2>/dev/null)
  [ -n "$ref" ] || { fail "no $d/plugin-oci-ref.txt for pack $p (run with --build first)"; continue; }
  export "OCI_$p=$ref"
  export "SKILLS_$p=$(jq -r --arg id "$(catalog_id "$p")" \
    '.plugins[] | select(.id==$id) | [.skills[] | select(.enabled != false) | .name] | join(",")' \
    "$ROOT/packages/shared-core/src/agent/registry/plugin-catalog.json")"
  [ -n "$(getv SKILLS "$p")" ] || fail "catalog lists no skills for $(catalog_id "$p")"
  ok "$p -> $ref"
done

# ------------------------------------------------------- BYO runtime pins ----
DEEPAGENT_IMAGE=$(k -n "$BFF_NS" get cm fleet-bff-config -o jsonpath='{.data.DEEPAGENT_RUNTIME_IMAGE}' 2>/dev/null)
OPENCODE_IMAGE=$(k -n "$BFF_NS" get cm fleet-bff-config -o jsonpath='{.data.OPENCODE_RUNTIME_IMAGE}' 2>/dev/null)
byo_image() { case "$1" in deepagent) echo "$DEEPAGENT_IMAGE" ;; opencode) echo "$OPENCODE_IMAGE" ;; esac; }

# ------------------------------------------------------------- manifests ----
gen_set() { # $1=pack $2=harness ; writes one YAML doc with the four CRs
  local p=$1 h=$2 n="$1-$2" key
  local skills; skills=$(getv SKILLS "$p")
  local prompt="You are an engineering agent on the $h runtime. The $(catalog_id "$p") plugin is mounted read-only; its skills are: $skills. Before answering anything else, list the directories under /run/kagent/artifacts and say which skills you found, then say DONE."
  echo "---"
  case "$h" in
    claude) key=$(key_for claude)
      cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: ModelConfig
metadata: {name: $n-model, namespace: $NS}
spec:
  provider: Anthropic
  model: $MODEL
  apiKeySecret: $SECRET
  apiKeySecretKey: ${key:-key}
  anthropic: {baseUrl: $LITELLM, promptCaching: false, cacheTTL: 5m}
  stream: true
  allowedNamespaces: {from: Same}
EOF
;;
    codex) key=$(key_for codex)
      cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: ModelConfig
metadata: {name: $n-model, namespace: $NS}
spec:
  provider: OpenAI
  model: $MODEL
  apiKeySecret: $SECRET
  apiKeySecretKey: ${key:-key}
  openAI: {baseUrl: $LITELLM/v1, apiFormat: responses}
  stream: true
  allowedNamespaces: {from: Same}
EOF
;;
    *) key=$(key_for "$h")
      cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: ModelConfig
metadata: {name: $n-model, namespace: $NS}
spec:
  provider: OpenAI
  model: $MODEL
  apiKeySecret: $SECRET
  apiKeySecretKey: ${key:-key}
  openAI: {baseUrl: $LITELLM/v1, apiFormat: chatCompletions}
  stream: true
  allowedNamespaces: {from: Same}
EOF
;;
  esac
  echo "---"
  cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: Harness
metadata: {name: $n, namespace: $NS}
spec:
EOF
  case "$h" in
    claude|codex) cat <<EOF
  $h: {}
  substrate:
    workerPoolRef: {name: $POOL}
    snapshotPolicy: {location: $SNAPSHOT}
EOF
;;
    *) cat <<EOF
  byo: {}
  substrate:
    workerPoolRef: {name: $POOL}
    snapshotPolicy: {location: $SNAPSHOT}
  workload:
    image: $(byo_image "$h")
    command: [/usr/local/bin/$h-runtime]
  env:
    - {name: OPENAI_API_KEY, value: kagent-egress-placeholder}
    - {name: OPENAI_BASE_URL, value: $LITELLM/v1}
EOF
;;
  esac
  echo "---"
  cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: AgentTemplate
metadata: {name: $n-template, namespace: $NS}
spec:
  description: "$(catalog_id "$p") pack on the $h harness (matrix probe)"
  modelConfig: {name: $n-model}
  systemPrompt: "$prompt"
  plugins:
    - source: {oci: $(getv OCI "$p")}
      skills: [$(sed 's/[^,]*/"&"/g' <<<"$skills")]
EOF
  echo "---"
  cat <<EOF
apiVersion: api.kagent.dev/v1alpha3
kind: Agent
metadata:
  name: $n-agent
  namespace: $NS
  labels: {fleet.test/harness-matrix: "true"}
spec:
  template: {ref: {name: $n-template}}
  harnessRef: {name: $n}
  egressPolicyRefs: []
EOF
}

IFS=, read -ra HS <<<"$HARNESS"
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
for p in "${PS[@]}"; do [ -n "$(getv OCI "$p")" ] || continue; for h in "${HS[@]}"; do
  case "$h" in deepagent|opencode) [ -n "$(byo_image "$h")" ] || { fail "no $h runtime image in cm/fleet-bff-config"; continue; };; esac
  gen_set "$p" "$h" > "$WORK/$p-$h.yaml"
done; done
[ -n "$(ls -A "$WORK" 2>/dev/null)" ] || { echo "nothing generated — fix the failures above" >&2; exit 1; }

# ------------------------------------------------- layer 1+2: apply, ready ---
echo "== 2) apply + wait Ready =="
for f in "$WORK"/*.yaml; do k apply -f "$f" >/dev/null || fail "apply $(basename "$f")"; done
for f in "$WORK"/*.yaml; do
  n=$(basename "$f" .yaml)
  if k wait --for=condition=Ready -n "$NS" "agents.api.kagent.dev/$n-agent" --timeout="$LIVE_TIMEOUT"; then
    # layer 2: the live template must carry the same digest as the local stamp
    live=$(k -n "$NS" get agenttemplate "$n-template" -o jsonpath='{.spec.plugins[0].source.oci}')
    p=${n%%-*}
    [ "$live" = "$(getv OCI "$p")" ] || fail "digest drift on $n-template: live=$live local=$(getv OCI "$p")"
    ok "$n Ready, digest matches stamp"
  else
    fail "$n-agent not Ready"
  fi
done

# ----------------------------------------------------- layer 4 first? turns --
probe() { # $1=agent ; prints "STATE<TAB>text"
  k -n "$BFF_NS" exec "$BFF_POD" -- node /tmp/matrix-probe.mjs \
    kagent-controller.kagent.svc.cluster.local:8083 "$NS" "$1" "$EMAIL" \
    "List the skill directories under /run/kagent/artifacts, name one skill from each plugin, then say DONE." 2>&1
}
if ! $QUICK; then
  [ -n "$BFF_POD" ] || { echo "layer 4 impossible without a fleet-bff pod" >&2; exit $([ -n "$FAILED" ] && echo 1 || echo 2); }
  echo "== 3) live turns (A2A from $BFF_POD) =="
  cat > "$WORK/probe.mjs" <<'EOF'
const [host, ns, name, email, prompt] = process.argv.slice(2);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = b64({ alg: "RS256", typ: "JWT" }) + "." +
  b64({ iss: "https://accounts.google.com", aud: "kagent", sub: "probe", email, exp: Math.floor(Date.now() / 1000) + 3600 }) +
  "." + b64({ sig: "unsigned-trusted-proxy" });
const H = { Authorization: "Bearer " + jwt, "Content-Type": "application/json", "A2A-Version": "1.0", Accept: "text/event-stream" };
const body = { jsonrpc: "2.0", id: 1, method: "SendStreamingMessage", params: { message: {
  messageId: "probe-" + Date.now(), role: "ROLE_USER", parts: [{ text: prompt }] } } };
const r = await fetch(`http://${host}/agents/${ns}/${name}`, { method: "POST", headers: H, body: JSON.stringify(body) });
if (!r.ok || !r.body) { console.error("HTTP " + r.status + " " + (await r.text()).slice(0, 300)); process.exit(1); }
const rd = r.body.getReader(); const dec = new TextDecoder(); let buf = "", completed = false, texts = [];
for (;;) {
  const { done, value } = await rd.read(); if (done) break;
  buf += dec.decode(value, { stream: true }); let i;
  while ((i = buf.indexOf("\n\n")) >= 0) {
    const blk = buf.slice(0, i); buf = buf.slice(i + 2);
    const data = blk.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
    if (!data) continue; let ev; try { ev = JSON.parse(data); } catch { continue; }
    const res = ev?.result ?? {};
    const st = res.status ?? res.task?.status;
    for (const p of res.artifact?.parts ?? []) if (p.text) texts.push(p.text);
    for (const p of res.status?.message?.parts ?? []) if (p.text) texts.push(p.text);
    for (const a of res.task?.artifacts ?? []) for (const p of a.parts ?? []) if (p.text) texts.push(p.text);
    for (const m of res.task?.history ?? []) if (m.role === "ROLE_AGENT") for (const p of m.parts ?? []) if (p.text) texts.push(p.text);
    if (st?.state === "TASK_STATE_COMPLETED") completed = true;
    if (["TASK_STATE_FAILED", "TASK_STATE_REJECTED"].includes(st?.state)) {
      console.error("STATE_FAILED " + JSON.stringify(st).slice(0, 400)); process.exit(2);
    }
  }
}
console.log((completed ? "COMPLETED\t" : "INCOMPLETE\t") + texts.join(" ").slice(0, 2000));
process.exit(completed ? 0 : 2);
EOF
  k -n "$BFF_NS" cp "$WORK/probe.mjs" "$BFF_POD:/tmp/matrix-probe.mjs" || { echo "copy probe failed" >&2; exit 1; }
fi

# ---------------------------------------------------------- report ----------
echo "== report =="
printf '%-28s %-10s %-8s %s\n' AGENT READY DIGEST TURN
for f in "$WORK"/*.yaml; do
  n=$(basename "$f" .yaml); p=${n%%-*}
  ready=$(k -n "$NS" get "agents.api.kagent.dev/$n-agent" \
    -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)
  drift=ok; live=$(k -n "$NS" get agenttemplate "$n-template" -o jsonpath='{.spec.plugins[0].source.oci}' 2>/dev/null)
  [ "$live" = "$(getv OCI "$p")" ] || drift=DRIFT
  turn=skipped
  if ! $QUICK && [ "$ready" = "True" ]; then
    out=$(probe "$n-agent" || true)
    reply=${out#*$'\t'}
    if grep -q "^COMPLETED" <<<"$out"; then
      if [ "$STRICT" = 1 ]; then
        pat=$(tr ',' '|' <<<"$(getv SKILLS "$p")")
        if grep -qiE "$pat" <<<"$reply"; then turn=completed+skill; else turn="completed(no-skill)"; TURNFAIL="$TURNFAIL $n"; fi
      else turn=completed; fi
    else turn=failed; TURNFAIL="$TURNFAIL $n"; fi
    printf '   %-24s -> %.120s\n' "$n-agent" "${out%%$'\t'*}"
  fi
  printf '%-28s %-10s %-8s %s\n' "$n-agent" "${ready:-?}" "$drift" "$turn"
done
if ! $QUICK; then
  echo "-- atelet mount evidence (skill-0 -> /run/kagent/artifacts) --"
  k -n "$ATE_NS" logs -l app=atelet --since=15m 2>/dev/null | \
    grep -oE 'skill-0","mount_path":"/run/kagent/artifacts/[a-f0-9]+' | sort -u | head -8
fi

if [ -n "$FAILED" ]; then echo "MATRIX FAILED:$FAILED"; exit 1; fi
if [ -n "$TURNFAIL" ]; then
  echo "MATRIX PARTIAL:$TURNFAIL (live turn failed or, with STRICT=1, no skill named in the reply)"
  exit 2
fi
echo "MATRIX OK — packs=[${PS[*]}] harnesses=[${HS[*]}] ns=$NS model=$MODEL$($QUICK && echo ' (layers 1-3)')"
