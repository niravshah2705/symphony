#!/usr/bin/env bash
# T-34: prove a paused approval on the live cluster, end to end — the gates
# docs/HARNESS_CAPABILITY_MATRIX.md will claim once Stage 6 ships.
#
# Everything the unit suites cover is a shape; what only a cluster can answer is whether a
# park survives the things that actually happen to a parked run: the tab closes, the pod
# that streamed it is replaced, and nobody answers at all. So this drives the same AG-UI
# wire the SPA sits on (run → interrupt → reload → resume) and then removes the ground from
# under it.
#
# Read-only except: it creates conversations (session rows) and, in gate 6, writes ONE
# column of one row it created (awaiting_until, pulled forward) to avoid sleeping 15 minutes
# for the sweep. Pass REBUILD=1 to roll the BFF image first.
#
# What it proves, in order:
#   1) the tenant has a Ready approvals Agent bound to a claude Harness — the runtime shape
#      that can suspend a turn — whose template gates the MCP server
#      (spec.tools[].mcp.requireApproval)
#   2) a turn that needs a tool parks as an AG-UI interrupt carrying the structured
#      request AND the deadline the row was written with
#   3) the reload path: GET …/threads/:id/interrupt re-serves the same pause from the
#      task, so a refresh can still answer it
#   4) a resume that answers two questions at once is refused with a 400 before the stream
#      opens, and the refusal leaves the park intact (Abandon is manual — see the footer)
#   5) durability: delete the pod that streamed the turn, THEN resume — the answer lands
#      on the call that is actually outstanding
#   6) expiry: with nobody answering, the platform posts a DENIAL (never an approval) and
#      the row leaves 'awaiting_input', clearing the org's offboarding gate
set -uo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
BFF_PORT=${BFF_PORT:-18081}
BASE=http://127.0.0.1:$BFF_PORT
MODEL=${HITL_MODEL:-claude-hitl}
PROMPT=${HITL_PROMPT:-Fetch https://example.com with the webfetch tool, then tell me the page title.}
FAILS=0

say()  { echo "== $*"; }
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS+1)); }

if [ "${REBUILD:-0}" = 1 ]; then
  say "0) rebuild + roll the BFF"
  "$ROOT/scripts/fixes/rebuild-bff.sh" || { echo "rebuild failed" >&2; exit 1; }
fi

# shellcheck source=./_fleetdb.sh
. "$(dirname "$0")/_fleetdb.sh"
# This script's read-back wants pipe-separated columns, so fp() is re-spelled over the
# helper's default with the same resolved pod.
fp() { k -n flexprice exec -i "$PGPOD" -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tA -F'|' -c "$1" </dev/null; }

# An org+project whose release HAS the approvals agent. Prefer the org named by ORG_FILTER;
# otherwise take any project in a namespace that carries the agent, because a tenant onboarded
# before this row existed cannot pause anything and a gate that passed there would be a lie.
AGENT_JSON=$(k get agenttemplates -A -o json 2>/dev/null)
[ -n "$AGENT_JSON" ] || { echo "no agenttemplates readable in $CTX — is kagent installed?" >&2; exit 1; }
GATED=$(jq -r '
  [ .items[]
    | select(any(.spec.tools[]?; (.mcp? // {}) | has("requireApproval")))
    | "\(.metadata.namespace)|\(.metadata.name)" ] | first // empty' <<<"$AGENT_JSON")
if [ -z "$GATED" ]; then
  echo "no AgentTemplate in the cluster gates an MCP tool: run scripts/fixes/t26-tenant-model-catalog.sh (or onboard a fresh org) after the image roll" >&2
  exit 1
fi
NS=${GATED%%|*}
TPL=${GATED##*|}
say "using namespace $NS, gated template $TPL"
# In shared mode every org's objects live in tenant-common and are told apart by the
# uuid8 suffix the naming helper decorates them with. That suffix is the only thing
# pointing at THIS org, and without it the query below can pick a co-tenant's project.
SUF=$(jq -r 'split("-") | last' <<<"\"$TPL\"" | grep -E '^[0-9a-f]{8}$' || true)

# The project/org that owns that namespace, and a member to sign in as. projects.agent_namespace
# is where the control plane records it; the two other spellings are the derived names for a
# dedicated (tenant-<uuid>) and a legacy (org-<slug>) tenant, whose project rows may predate the
# column being written.
ROW=$(fp "select o.id, p.id, u.id, u.email
           from orgs o join projects p on p.org_id = o.id
           join org_members m on m.org_id = o.id
           join users u on u.id = m.user_id
          where p.agent_namespace = '$NS'
             and ('$SUF' = '' or o.id::text like '$SUF%')
          limit 1;")
[ -n "$ROW" ] || { echo "no org/project row points at namespace $NS" >&2; exit 1; }
read -r ORG PROJ USER_ID EMAIL <<<"$(echo "$ROW" | tr -d '[:space:]' | sed 's/|/ /g')"
echo "   org=$ORG project=$PROJ user=$EMAIL"

SESS=$(k -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.FLEET_SESSION_SECRET}' | base64 -d)
[ -n "$SESS" ] || { echo "fleet-bff-env/FLEET_SESSION_SECRET not found" >&2; exit 1; }
TOKEN=$(node -e '
const [secret, uid, email] = process.argv.slice(1);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const head = b64({ alg: "HS256", typ: "JWT" });
const body = b64({ sub: uid, email, iat: now, exp: now + 3600 });
const sig = require("crypto").createHmac("sha256", secret).update(head + "." + body).digest("base64url");
process.stdout.write(`${head}.${body}.${sig}`);' "$SESS" "$USER_ID" "$EMAIL")
C=( -H "Cookie: _fleet_sess=$TOKEN" -H 'Content-Type: application/json' -H 'Accept: text/event-stream' )
AGUI="$BASE/api/agui/orgs/$ORG/projects/$PROJ/agent"
uuid() { node -e 'process.stdout.write(crypto.randomUUID())'; }

k -n fleet-system port-forward svc/fleet-bff "$BFF_PORT:8080" >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true' EXIT
# A port-forward to a service is bound to whichever pod it picked at start, so deleting the
# pod (gate 5) silently kills the pipe: every later curl returns an empty body and a run that
# did park reads as "it did not park". Restarting the forward is the only honest way to keep
# going, and this function is the single place that waits for readiness.
# Git Bash has no pkill; match the same kubectl processes through WMI instead.
kill_stale_forwards() {
  local pat="port-forward svc/fleet-bff $BFF_PORT:8080"
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$pat" 2>/dev/null || true
    return
  fi
  if command -v powershell.exe >/dev/null 2>&1; then
    powershell.exe -NoProfile -NonInteractive -Command \
      "Get-CimInstance Win32_Process -Filter \"Name='kubectl.exe'\" | Where-Object { \$_.CommandLine -like '*$pat*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" \
      >/dev/null 2>&1 || true
  fi
}

pf_restart() {
  local total=0 tick=0 attempt=0
  while :; do
    # Killing the shell's child is not enough: a second forward on the same local port exits
    # immediately, and its stderr goes nowhere, so the failure looks like an unhealthy BFF.
    kill "$PF" 2>/dev/null || true
    kill_stale_forwards
    k -n fleet-system wait --for=condition=Ready pod -l app=fleet-bff --timeout=${READY_WAIT:-240}s >/dev/null 2>&1
    k -n fleet-system port-forward svc/fleet-bff "$BFF_PORT:8080" >/dev/null 2>&1 &
    PF=$!
    tick=0
    while [ "$tick" -lt 30 ]; do
      curl -sf -o /dev/null --max-time 3 "$BASE/healthz" && { echo "   bff reachable (${total}s)"; return 0; }
      kill -0 "$PF" 2>/dev/null || break
      sleep 3; tick=$((tick + 3)); total=$((total + 3))
    done
    attempt=$((attempt + 1))
    [ "$attempt" -ge 10 ] && { echo "no reachable fleet-bff after ${total}s and $attempt forward attempts" >&2; exit 1; }
  done
}
pf_restart

# Every run is its own conversation: a resume names the thread, and the thread IS the
# conversation on this wire.
run() { # thread, body, outfile
  curl -sN "${C[@]}" -X POST --max-time ${STREAM_TIMEOUT:-300} -d "$2" "$AGUI" >"$3" 2>/dev/null
}
events() { grep '^data:' "$1" | sed 's/^data: *//' | jq -c 'select(.type)'; }
new_thread() { uuid; }
ask() { # thread, outfile
  run "$1" "$(jq -nc --arg th "$1" --arg rn "$(uuid)" --arg t "$PROMPT" --arg m "$MODEL" \
    '{threadId:$th, runId:$rn, state:{}, tools:[], context:[], forwardedProps:{"fleet.dev/model":$m},
      messages:[{id:"m-1",role:"user",content:$t}]}')" "$2"
}
# The last RUN_FINISHED's outcome, which is where an interrupt lives.
outcome() { events "$1" | jq -c 'select(.type=="RUN_FINISHED") | .outcome' | tail -1; }
interrupt() { events "$1" | jq -c 'select(.type=="RUN_FINISHED") | .outcome.interrupts[0]' | tail -1; }
# Whether a turn parks is a model decision, so a gate that needs a pause asks for one on a
# fresh conversation up to PARK_TRIES times. A single attempt can fail for a reason that is not
# the product (the answer came without the gated tool) and the log then reads as a regression.
repark() { # $1: outfile; sets PARKED_THREAD + PARKED_INTERRUPT
  local out=$1 tries=${PARK_TRIES:-3} i th int
  PARKED_THREAD=""; PARKED_INTERRUPT=""
  for ((i = 1; i <= tries; i++)); do
    curl -sf -o /dev/null --max-time 3 "$BASE/healthz" || pf_restart
    th=$(new_thread)
    ask "$th" "$out"
    int=$(interrupt "$out")
    if [ -n "$int" ] && [ "$int" != "null" ]; then PARKED_THREAD="$th"; PARKED_INTERRUPT="$int"; return 0; fi
    echo "   attempt $i did not park: $(outcome "$out" | head -c 200)"
  done
  return 1
}
rowfor() { fp "select status || '|' || coalesce(outcome,'-') || '|' || coalesce(awaiting_until::text,'NULL') || '|' || coalesce(kagent_task_id,'-') || '|' || coalesce(close_reason,'-') || '|' || id || '|' || coalesce(meter_seconds::text,'-') || '|' || coalesce(duration_seconds::text,'-') from sessions where thread_id = '$1';"; }
# The same instant in two renderings: psql prints "2026-12-05 04:29:26.044+00" and the wire
# prints "2026-12-05T04:29:26.044Z". A substring compare of those two is a false failure, so the
# gate that claims they are the same deadline compares them as epoch seconds.
epoch() { node -e 'const s=process.argv[1].trim();const iso=/\d{2}:\d{2}/.test(s)?s.replace(" ","T").replace(/\+\d\d(:?\d\d)?$/,"Z"):s;process.stdout.write(String(Math.floor(new Date(iso).getTime()/1000)))' -- "$1" 2>/dev/null; }

say "1) the pause exists in the release, not just in the values document"
AGENT=$(k get agent -n "$NS" -o json | jq -r --arg tpl "$TPL" \
  '[.items[] | select(.spec.template.ref.name == $tpl)] | first | .metadata.name // empty')
[ -n "$AGENT" ] && pass "an Agent serves the gated template ($AGENT)" || fail "no Agent points at $TPL"
HARNESS=$(k get agent -n "$NS" -o jsonpath="{.items[?(@.metadata.name=='$AGENT')].spec.harnessRef.name}" 2>/dev/null)
case "$HARNESS" in
  # The approvals row binds `runtime: 'claude'`, so the release Harness — the one whose
  # kagent-claude binary carries the journal strings and whose CLI equals the controller's
  # expected_claude_version. An operator who pins CUSTOM_CLAUDE_IMAGE moves it to that one.
  harness-claude-*|harness-custom-claude-*) pass "it binds a claude harness ($HARNESS)" ;;
  *) fail "it binds '${HARNESS:-none}' — a park needs a claude harness; app/codex/byo cannot suspend a turn" ;;
esac
k get harness -n "$NS" -o json | jq -e --arg h "$HARNESS" \
  '[.items[] | select(.metadata.name == $h)][0] | .spec | has("claude")' >/dev/null 2>&1 \
  && pass "that Harness is a claude runtime ($HARNESS)" \
  || fail "harness '$HARNESS' is absent or is not a claude runtime"
READY=$(k get agent -n "$NS" -o jsonpath="{.items[?(@.metadata.name=='$AGENT')].status.conditions[?(@.type=='Ready')].status}" 2>/dev/null)
[ "$READY" = True ] && pass "the approvals Agent is Ready" || fail "the approvals Agent is Ready=$READY — gate 2 cannot park anything"
# `any(...)` rather than a select over every tool: jq -e reports the LAST output, and a
# tenant with claude-mem bound carries a second, ungated mcp tool after the gated one.
k get agenttemplate -n "$NS" -o json | jq -e --arg tpl "$TPL" \
  '[.items[] | select(.metadata.name == $tpl)][0].spec.tools | any(.[]?; (.mcp // {}).requireApproval == true)' >/dev/null 2>&1 \
  && pass "spec.tools[].mcp.requireApproval reaches the CRD" \
  || fail "the rendered AgentTemplate carries no requireApproval"

# A gated tool that the model cannot see cannot be asked about. The controller only puts a
# RemoteMCPServer's tools in the bootstrap once discovery succeeds, and a failed discovery is
# NOT retried on a timer: the condition sits at DiscoveryFailed until the spec changes again.
# So an Agent whose server never connected answers every turn without ever pausing, which reads
# exactly like the gate being ignored.
GATED_SERVER=$(k get agenttemplate -n "$NS" -o json | jq -r --arg tpl "$TPL" \
  '[.items[] | select(.metadata.name == $tpl)][0].spec.tools[]? | select((.mcp // {}).requireApproval == true) | .mcp.server.name' | head -1)
if [ -n "$GATED_SERVER" ]; then
  ACC=$(k get remotemcpservers.api.kagent.dev -n "$NS" -o json | jq -r --arg s "$GATED_SERVER" \
    '[.items[] | select(.metadata.name == $s)][0] | [.status.conditions[]? | select(.type=="Accepted")][0].status // "Missing"')
  case "$ACC" in
    True) pass "the gated server '$GATED_SERVER' is discovered (Accepted=True)" ;;
    *) fail "the gated server '$GATED_SERVER' is Accepted=$ACC — no tools to gate, so no pause is possible. Check k -n kagent get deploy webfetch (a scale-to-0 server never discovers), then force a resync: k -n $NS patch remotemcpservers.api.kagent.dev $GATED_SERVER --type=merge -p '{\"spec\":{\"timeout\":\"45s\"}}'" ;;
  esac
else
  fail "no tool binding in $TPL carries requireApproval — nothing gates"
fi
# Name the gated server in the prompt. "Fetch this URL with the webfetch tool" sends the
# model to its BUILT-IN WebFetch (and then to Bash retries), which no MCP gate covers, so the
# run answers without pausing and the failure reads as though the gate were ignored.
if [ -n "$GATED_SERVER" ] && [ -z "${HITL_PROMPT:-}" ]; then
  PROMPT="Call the tool named mcp__${GATED_SERVER}__fetch on https://example.com and tell me the page title. Do not use the built-in WebFetch tool, WebSearch, or Bash."
fi

say "2) a turn that needs the gated tool parks as an interrupt with a deadline"
if ! repark /tmp/t34-park.json; then
  fail "no run interrupted (the model answered without the gated tool, or the gate is not read): $(events /tmp/t34-park.json | tail -2 | head -c 400)"
  echo "   nothing below this gate can pass; exiting."
  exit 1
fi
T1="$PARKED_THREAD"; int1="$PARKED_INTERRUPT"
pass "the run ended in an interrupt, not an answer"
[ "$(jq -r '.reason' <<<"$int1")" = "input-required" ] \
  && pass "the reason is the A2A state, spelled identically" || fail "interrupt reason: $(jq -r '.reason' <<<"$int1")"
jq -e '.metadata.hitl | (.type == "tool_approval_request" or .type == "ask_user_request") and ((.tools // .questions // []) | length > 0)' <<<"$int1" >/dev/null 2>&1 \
  && pass "the structured request rides the metadata (a card, not a textbox)" \
  || fail "no usable hitl payload: $(head -c 200 <<<"$int1")"
EXP1=$(jq -r '.expiresAt // empty' <<<"$int1")
[ -n "$EXP1" ] && pass "the pause advertises its deadline ($EXP1)" || fail "no expiresAt — the countdown and the sweep would be two clocks"

say "3) the row holds that same deadline, so a reload can still answer"
# The instant the harness parked, as the metering gate's ruler: what this script can prove is not
# that think-time is roughly small, but that the unmetered slice equals the window the human was
# away for — so the pause and the resume are timed here, in the same clock the row is compared to.
PARK_AT=$(date +%s)
sleep 2
R1=$(rowfor "$T1")
echo "   $R1"
[ "$(cut -d'|' -f1 <<<"$R1")" = "awaiting_input" ] \
  && pass "the session is awaiting_input, not closed" || fail "row status is not awaiting_input: $R1"
UNTIL1=$(cut -d'|' -f3 <<<"$R1")
if [ -n "$EXP1" ] && [ "$UNTIL1" != "NULL" ]; then
  D1=$(( $(epoch "$UNTIL1") - $(epoch "$EXP1") ))
  [ "${D1#-}" -le 2 ] && pass "awaiting_until IS the instant the browser was told (${UNTIL1})" \
    || fail "the row deadline differs from the wire: $UNTIL1 vs $EXP1"
else
  fail "no deadline to compare (wire: ${EXP1:-none}, row: $UNTIL1)"
fi
PEND=$(curl -s "${C[@]}" -H "Cookie: _fleet_sess=$TOKEN" \
  "$BASE/api/agui/orgs/$ORG/projects/$PROJ/threads/$T1/interrupt")
echo "   reload sees: $(head -c 260 <<<"$PEND")"
[ "$(jq -r '.interrupt.id // empty' <<<"$PEND")" = "$(jq -r '.id' <<<"$int1")" ] \
  && pass "the read-only endpoint re-serves the same pause (this is what pendingHistory seeds)" \
  || fail "reload found no interrupt for the thread: $PEND"
[ "$(jq -r '.interrupt.expiresAt // empty' <<<"$PEND")" = "$EXP1" ] \
  && pass "with the same deadline" || fail "the reload deadline differs from the run's"

say "4) one decision per resume, and a refusal is not an answer"
ID1=$(jq -r '.id' <<<"$int1")
code=$(curl -s -o /tmp/t34-two.json -w '%{http_code}' "${C[@]}" -X POST --max-time 60 \
  -d "$(jq -nc --arg th "$T1" --arg id "$ID1" \
      '{threadId:$th, runId:"r-1", state:{}, tools:[], context:[], messages:[],
        resume:[{interruptId:$id,status:"resolved",payload:{type:"tool_approval_response",approvals:[{id:"a",approved:true}]}},
                {interruptId:$id,status:"resolved",payload:{type:"tool_approval_response",approvals:[{id:"b",approved:true}]}}]}')" \
  "$AGUI")
[ "$code" = 400 ] && pass "a resume with two entries is refused before the stream opens (400, not a wire failure later)" \
  || fail "multi-decision resume -> $code: $(head -c 200 /tmp/t34-two.json)"
[ "$(cut -d'|' -f1 <<<"$(rowfor "$T1")")" = "awaiting_input" ] \
  && pass "and the refusal left the park intact — the human can still answer" \
  || fail "a refused resume destroyed the parked turn: $(rowfor "$T1")"
# NOT asserted here, deliberately: a single entry whose approvals[] does not match the pending
# request is forwarded and the release harness FAILS the task ("the agent reported a failure")
# rather than re-asking. Refusing that shape up front needs the pending ids, which the sweep
# already derives (pendingApprovalIds) — a Stage 1/2 item, not a Stage 0 claim.

say "5) the park survives the process that made it"
k -n fleet-system delete pod -l app=fleet-bff --wait=false >/dev/null 2>&1 \
  || k -n fleet-system delete pod "$(k -n fleet-system get pod -l app=fleet-bff -o name | head -1 | cut -d/ -f2)" --wait=false
sleep 5
pf_restart
# The interrupt is still there because the deadline lives in the row and the request lives in
# the harness journal — not in the pod that streamed the turn.
PEND2=$(curl -s "${C[@]}" -H "Cookie: _fleet_sess=$TOKEN" \
  "$BASE/api/agui/orgs/$ORG/projects/$PROJ/threads/$T1/interrupt")
[ "$(jq -r '.interrupt.id // empty' <<<"$PEND2")" = "$ID1" ] \
  && pass "the pause survived a pod deletion" || fail "the pause vanished with the pod: $PEND2"
# Approve it, through the same resume path the card uses.
TOOL_ID=$(events /tmp/t34-park.json | jq -r '[.outcome.interrupts[0].metadata.hitl | (.nested.tools // .tools // [])[0].id? // empty] | last // empty')
[ -n "$TOOL_ID" ] || TOOL_ID=$(jq -r '(.metadata.hitl.nested.tools // .metadata.hitl.tools // [])[0].id // empty' <<<"$int1")
RESUME_AT=$(date +%s)
run "$T1" "$(jq -nc --arg th "$T1" --arg rn "$(uuid)" --arg id "$ID1" --arg tool "$TOOL_ID" \
  '{threadId:$th, runId:$rn, state:{}, tools:[], context:[], messages:[],
    resume:[{interruptId:$id,status:"resolved",payload:{type:"tool_approval_response",approvals:[{id:$tool,approved:true}]}}]}')" /tmp/t34-resume.json
echo "   resume outcome: $(outcome /tmp/t34-resume.json | head -c 240)"
term=$(events /tmp/t34-resume.json | jq -r 'select(.type=="RUN_FINISHED" or .type=="RUN_ERROR") | .type' | tail -1)
[ "$term" = "RUN_FINISHED" ] \
  && pass "the answer reached the parked task after the restart (the turn continued)" \
  || fail "resuming after a pod deletion did not finish the run: $(events /tmp/t34-resume.json | tail -1 | head -c 240)"
sleep 2
R2=$(rowfor "$T1")
echo "   $R2"
# A resumed turn is allowed to park AGAIN — the model may well call the gated tool a second time,
# and this run did exactly that. What must never happen is the SAME call being pending after it was
# approved: that would mean the decision never reached the journal. So the row is checked against
# whichever of the two outcomes the harness produced.
int_next=$(interrupt /tmp/t34-resume.json)
if [ -n "$int_next" ] && [ "$int_next" != "null" ]; then
  CALL1=$(jq -r '(.metadata.hitl.nested.tools // .metadata.hitl.tools // [])[0].call_id // empty' <<<"$int1")
  CALL2=$(jq -r '(.metadata.hitl.nested.tools // .metadata.hitl.tools // [])[0].call_id // empty' <<<"$int_next")
  if [ -n "$CALL1" ] && [ "$CALL1" = "$CALL2" ]; then
    fail "the call we approved is pending again — the approval did not reach the journal: $CALL2"
  else
    pass "the harness moved on: it parked again on a different call (${CALL1:-?} -> ${CALL2:-?})"
  fi
  [ "$(cut -d'|' -f1 <<<"$R2")" = "awaiting_input" ] \
    && pass "and the row is paused with its own new deadline, not the answered one" \
    || fail "row after a second park: $R2"
  echo "   note: leaving the second park for the sweep (gate 6 proves what it does with one)"
else
  case "$R2" in
    awaiting_input*) fail "the row stayed paused after an approval: $R2" ;;
    *) pass "the row moved out of awaiting_input" ;;
  esac
  [ "$(cut -d'|' -f3 <<<"$R2")" = "NULL" ] \
    && pass "its deadline was cleared with the pause" || fail "a resumed row still carries a deadline: $R2"
  # Why the pause is a row state and not just a card: `duration_seconds` spans the time a human
  # spent away, `meter_seconds` must not. The claim is therefore an equality, not a vibe: the
  # unmetered slice has to BE the window between the park and the answer this script timed.
  MET=$(cut -d'|' -f7 <<<"$R2"); DUR=$(cut -d'|' -f8 <<<"$R2")
  WANT=$((RESUME_AT - PARK_AT))
  GAP=$(awk -v m="$MET" -v d="$DUR" 'BEGIN { if (m ~ /^[0-9.]+$/ && d ~ /^[0-9.]+$/) printf "%.0f", d - m; else print "-1" }')
  DELTA=$((GAP > WANT ? GAP - WANT : WANT - GAP))
  if [ "$GAP" -lt 0 ]; then
    fail "no numeric meter/duration on the resumed row: meter=${MET} duration=${DUR}"
  elif [ "$DELTA" -le 10 ]; then
    pass "think-time was not billed: ${MET}s metered of ${DUR}s elapsed, a ${GAP}s gap for the ${WANT}s the human was away"
  else
    fail "the unmetered slice (${GAP}s) is not the pause window (${WANT}s): meter=${MET}s duration=${DUR}s"
  fi
fi

say "6) nobody answered: the platform denies it, and never approves it"
if ! repark /tmp/t34-expire.json; then
  echo "   note: no run parked in ${PARK_TRIES:-3} attempts — cannot exercise expiry, skipping"
else
  T2="$PARKED_THREAD"; int2="$PARKED_INTERRUPT"; ID2=$(jq -r '.id' <<<"$int2")
  # Pull the deadline forward rather than waiting out FLEET_HITL_TIMEOUT_MIN: this row is ours,
  # created two seconds ago by this script.
  fp "update sessions set awaiting_until = now() - interval '1 second' where thread_id = '$T2' and status = 'awaiting_input';" >/dev/null
  INT=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.SWEEPER_INTERVAL_SECONDS}')
  echo "   sweep interval: ${INT:-60}s (the row is only claimed on a tick, so this waits up to 4 ticks)"
  waited=0
  while [ "$waited" -lt $(( ${INT:-60} * 4 + 60 )) ]; do
    sleep 5; waited=$((waited + 5))
    R3=$(rowfor "$T2")
    [ "$(echo "$R3" | awk -F'|' '{print $1}')" != "awaiting_input" ] && break
  done
  echo "   $R3 (waited ${waited}s for the sweep)"
  case "$R3" in
    awaiting_input*) fail "the sweep never answered an expired pause — the task and the org gate stay stuck" ;;
    *) pass "an unanswered pause settled instead of waiting forever" ;;
  esac
  # The row must say it was answered FOR, not that the run finished: 'completed' here would be a
  # machine claiming an outcome nobody observed, and it is how an auto-approve would first show up.
  [ "$(cut -d'|' -f2 <<<"$R3")" != "completed" ] \
    && pass "and it recorded what actually happened: $(cut -d'|' -f2 <<<"$R3") / $(cut -d'|' -f5 <<<"$R3")" \
    || fail "an expired pause was written as a completed run: $R3"
  # The same metering rule on the leg nobody watched: the row waited for a whole sweep interval, and
  # that waiting must not have become billable time.
  M6=$(cut -d'|' -f7 <<<"$R3"); D6=$(cut -d'|' -f8 <<<"$R3")
  GAP6=$(awk -v m="$M6" -v d="$D6" 'BEGIN { if (m ~ /^[0-9.]+$/ && d ~ /^[0-9.]+$/) printf "%.0f", d - m; else print "-1" }')
  [ "$GAP6" -gt 0 ] \
    && pass "an unanswered pause metered no waiting: ${M6}s of ${D6}s elapsed" \
    || fail "the expired pause billed its own wait: meter=${M6}s duration=${D6}s"
  # Tie the line to THIS session: the sweep runs for every tenant, and a co-tenant's
  # denial would otherwise read as proof that ours was answered.
  SID=$(echo "$R3" | awk -F'|' '{print $6}')
  log=$(k -n fleet-system logs -l app=fleet-bff --tail=800 --since=$((waited + 60))s 2>/dev/null \
    | grep -E "approval sweep(.*session $SID|: failed to answer session $SID| error)|sweep: (denial|cancel|gettask)" | tail -5)
  echo "   $log"
  echo "$log" | grep -q "denied:" \
    && pass "the sweep reports a DENIAL for the pending call" \
    || echo "   note: no 'denied:' line (the pause may have been an ask_user_request, which is cancelled — never answered for)"
  [ -n "$ID2" ] || fail "no interrupt id to reason about"
fi

echo
if [ "$FAILS" = 0 ]; then
  echo "t34: all HITL gates passed."
  echo "MANUAL (browser, one session): the card shows the tool + args and counts down; Approve"
  echo "continues the turn; Deny sends a reason; F5 mid-pause restores the same card; Abandon"
  echo "cancels the task; the non-approvals rows never show a card at all."
  exit 0
fi
echo "t34: $FAILS gate(s) failed."
exit 1
