#!/usr/bin/env bash
# T-33: prove the UI's "full access" switch reaches the qodercli argv.
#
# The claim being tested is narrow and it is the only one that matters: a run that
# carries forwardedProps["https://fleet.dev/extensions/permissions/v1"] must launch
# the CLI with `--permission-mode bypass_permissions`, and a run that does not carry
# it must not. The driver logs argv at launch (driver.go, "started qoder cli"), which
# is BEFORE any Qoder call — so this gate is valid even on a tenant whose PAT is dead,
# where the turn itself is refused at the first request.
#
# Off is asserted as an EMPTY mode, not a bypass value that argv dropped on the floor:
# the driver always logs what the Turn carried and appends the flag only for the one
# whitelisted value, so a mode-less turn must read permission_mode="". Anything else at
# that key — a bypass that survived the toggle, or an unknown mode — is a real defect.
#
# Reads the worker pod log, never the model's answer, and never prints a token.
set -uo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
BFF_PORT=${BFF_PORT:-18091}
BASE=http://127.0.0.1:$BFF_PORT
ORG_SLUG=${ORG_SLUG:-test}
MODEL=${MODEL:-qoder}
PROBE=${PROBE:-'Create a file named t33-probe.txt containing exactly the word PRESENT, then reply DONE.'}
PERMS='https://fleet.dev/extensions/permissions/v1'
FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS + 1)); }

PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tA -F'|' -c "$1" </dev/null; }

# A member of the canary org's project, so requireAuth and assertMember both pass.
ROW=$(fp "select u.id, u.email, p.org_id, p.id from users u
           join org_members m on m.user_id = u.id
           join projects p on p.org_id = m.org_id
           join orgs o on o.id = p.org_id
          where o.slug = '$ORG_SLUG' and p.agent_namespace is not null
          order by p.created_at limit 1;")
read -r USER_ID EMAIL ORG PROJ <<<"$(echo "$ROW" | tr -d '[:space:]' | sed 's/|/ /g')"
[ -n "${PROJ:-}" ] || { echo "no onboarded project for org slug $ORG_SLUG" >&2; exit 1; }
NS=$(fp "select agent_namespace from projects where id = '$PROJ';" | tr -d '[:space:]')
NS=${NS:-org-$ORG_SLUG}
echo "   org=$ORG_SLUG ns=$NS project=$PROJ user=$EMAIL model=$MODEL"

SESS=$(k -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.FLEET_SESSION_SECRET}' | base64 -d)
[ -n "$SESS" ] || { echo "fleet-bff-env/FLEET_SESSION_SECRET not found" >&2; exit 1; }
TOKEN=$(node -e '
const [secret, uid, email] = process.argv.slice(1);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const head = b64({ alg: "HS256", typ: "JWT" });
const body = b64({ sub: uid, email, iat: now, exp: now + 1800 });
const sig = require("crypto").createHmac("sha256", secret).update(head + "." + body).digest("base64url");
process.stdout.write(`${head}.${body}.${sig}`);' "$SESS" "$USER_ID" "$EMAIL")
C=( -H "Cookie: _fleet_sess=$TOKEN" )
AGUI="$BASE/api/agui/orgs/$ORG/projects/$PROJ/agent"
uuid() { node -e 'process.stdout.write(crypto.randomUUID())'; }

# The actor container's stdout is the ateworker pod's log; the golden pod carries the
# worker-pool name as its prefix.
worker() { k -n "$NS" get pods -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null | grep "^$NS-" | head -1; }
WP=$(worker)
[ -n "$WP" ] || { echo "no ateworker pod in $NS — the agent is not running" >&2; exit 1; }
echo "   worker pod: $WP"

k -n fleet-system port-forward svc/fleet-bff "$BFF_PORT:8080" >/dev/null 2>&1 &
PF=$!
trap 'kill $PF 2>/dev/null || true' EXIT
until curl -sf -o /dev/null --max-time 3 "$BASE/healthz"; do
  sleep 2
done

# One run, then the argv line it produced. The marker separates this run's log from
# the turns before it, because the pod is long-lived and its log is cumulative.
run_turn() {
  local label=$1 perms=$2 thread run out
  thread=$(uuid); run=$(uuid)
  local body
  if [ -n "$perms" ]; then
    body=$(jq -nc --arg th "$thread" --arg rn "$run" --arg t "$PROBE" --arg m "$MODEL" --arg p "$PERMS" \
      '{threadId:$th, runId:$rn, state:{}, tools:[], context:[],
        forwardedProps: {"fleet.dev/model": $m, $p: {permission_mode: "bypass_permissions"}},
        messages:[{id:"m-1",role:"user",content:$t}]}')
  else
    body=$(jq -nc --arg th "$thread" --arg rn "$run" --arg t "$PROBE" --arg m "$MODEL" \
      '{threadId:$th, runId:$rn, state:{}, tools:[], context:[],
        forwardedProps: {"fleet.dev/model": $m},
        messages:[{id:"m-1",role:"user",content:$t}]}')
  fi
  out="/tmp/t33-$label.txt"
  # One ateworker per pool locally, and the previous turn's actor is not released the
  # instant its stream closes, so a second run can be refused with "retry after the
  # session becomes available". That is capacity, not the feature: wait and re-issue
  # rather than reporting a missing argv line.
  local attempt=0
  while :; do
    curl -sN "${C[@]}" -H 'Content-Type: application/json' -H 'Accept: text/event-stream' \
      -X POST --max-time ${STREAM_TIMEOUT:-200} -d "$body" "$AGUI" >"$out" 2>/dev/null
    grep -qi 'session becomes available' "$out" || break
    attempt=$((attempt + 1))
    if [ "$attempt" -ge "${SESSION_RETRY:-8}" ]; then
      echo "   [$label] still refused after $attempt waits — the prior actor never released" >&2
      break
    fi
    echo "   [$label] session busy, waiting for the prior actor to release ($attempt)" >&2
    sleep 15
  done
  local term
  term=$(grep '^data:' "$out" | sed 's/^data: *//' | jq -r '.type // empty' | grep -xE 'RUN_FINISHED|RUN_ERROR' | head -1)
  local err
  err=$(grep '^data:' "$out" | sed 's/^data: *//' | jq -r 'select(.type=="RUN_ERROR") | .message // empty' | head -1)
  echo "   [$label] settled=${term:-none}${err:+ error=\"$err\"}" >&2
  # The A2A/AG-UI reply is not what this gate reads, but a refused run would also
  # mean no CLI launch, so surface the reason rather than reporting a missing log line.
  grep -q 'RUN_STARTED' "$out" || echo "   [$label] no RUN_STARTED — the run was refused before dispatch: $(head -c 200 "$out")" >&2
}

# The runtime writes slog TEXT, and substrate wraps that line in its own JSON under
# .message, so the match is on the text and the mode is read back out of it. An
# off turn logs `permission_mode=""` (empty), not a missing key: the driver always
# reports what the Turn carried, and only appends the flag for the bypass value.
argv_line() {
  k -n "$NS" logs "$WP" --all-containers --since=${LOG_WINDOW:-12m} 2>/dev/null \
    | grep -F 'started qoder cli' | tail -1
}

say_mode() { # json_line -> the logged permission_mode value, or NO_LOG
  local line=$1 msg
  [ -n "$line" ] || { echo "NO_LOG"; return; }
  msg=$(jq -r '.message // empty' <<<"$line" 2>/dev/null)
  [ -n "$msg" ] || { echo "UNPARSEABLE"; return; }
  # Greedy `.*` lands on the last permission_mode=, then the value is cut at the first
  # space and unquoted. No BRE alternation here on purpose: macOS sed does not
  # implement `\|`, and a pattern that silently fails to match reads as an empty mode
  # — which is exactly the value "off" is supposed to produce, so the gate would pass
  # while testing nothing.
  local mode
  mode=$(sed -n 's/.*permission_mode=//p' <<<"$msg")
  mode=${mode%% *}
  mode=${mode//\"/}
  case "$mode" in
    "") if grep -q 'permission_mode=' <<<"$msg"; then echo "EMPTY"; else echo "NO_FIELD"; fi ;;
    bypass_permissions) echo "bypass_permissions" ;;
    *) echo "$mode" ;;
  esac
}

echo
echo "== 1) full access OFF (no permissions prop) — the CLI must get no bypass flag =="
BEFORE=$(argv_line)
run_turn off ""
OFF=$(argv_line)
[ "$OFF" != "$BEFORE" ] && [ -n "$OFF" ] \
  && pass "the off-run launched the CLI (argv line advanced)" \
  || fail "no new CLI launch after the off-run (agent not dispatching?)"
echo "   argv log: $(jq -r '.message // empty' <<<"$OFF" 2>/dev/null | head -c 200)"
case "$(say_mode "$OFF")" in
  EMPTY) pass "off-run launched with no permission mode (permission_mode=\"\")" ;;
  NO_LOG|NO_FIELD) fail "off-run argv line unreadable: $(say_mode "$OFF")" ;;
  *) fail "off-run leaked a permission mode: $(say_mode "$OFF") — the switch is not off" ;;
esac

echo
echo "== 2) full access ON — the CLI must be launched with --permission-mode bypass_permissions =="
BEFORE2=$(argv_line)
run_turn on "yes"
ON=$(argv_line)
[ "$ON" != "$BEFORE2" ] && [ -n "$ON" ] \
  && pass "the on-run launched the CLI" \
  || fail "no new CLI launch after the on-run"
echo "   argv log: $(jq -r '.message // empty' <<<"$ON" 2>/dev/null | head -c 200)"
ON_MODE=$(say_mode "$ON")
[ "$ON_MODE" = "bypass_permissions" ] \
  && pass "on-run reached the driver as permission_mode=bypass_permissions" \
  || fail "on-run permission_mode=$ON_MODE (want bypass_permissions)"

echo
echo "== 3) the mode is one turn's choice, not a sticky image setting =="
# Same agent, same pod, back to off: if the toggle had leaked into the harness or the
# snapshot, this run would still carry the mode.
BEFORE3=$(argv_line)
run_turn off2 ""
OFF2=$(argv_line)
OFF2_MODE=$(say_mode "$OFF2")
[ "$OFF2" != "$BEFORE3" ] && [ -n "$OFF2" ] \
  && pass "the third run launched the CLI" \
  || fail "no new CLI launch after the off2-run"
[ "$OFF2_MODE" = "EMPTY" ] \
  && pass "turn-off is immediate on the next run (per-turn, not sticky)" \
  || fail "the mode survived the toggle being turned off: $OFF2_MODE"

echo
echo "== 4) a mode the CLI does not implement is refused, not downgraded =="
code=$(curl -s -o /tmp/t33-bogus.json -w '%{http_code}' "${C[@]}" -H 'Content-Type: application/json' \
  -X POST --max-time 30 -d "$(jq -nc --arg th "$(uuid)" --arg rn "$(uuid)" --arg m "$MODEL" --arg p "$PERMS" \
    '{threadId:$th, runId:$rn, state:{}, tools:[], context:[],
      forwardedProps:{"fleet.dev/model":$m, $p:{permission_mode:"accept_edits"}},
      messages:[{id:"m-1",role:"user",content:"hi"}]}')" "$AGUI")
reason=$(jq -r '.error.reason // empty' /tmp/t33-bogus.json 2>/dev/null)
[ "$code" = 400 ] && [ "$reason" = "permission_mode_unsupported" ] \
  && pass "accept_edits -> 400 permission_mode_unsupported (would have silently run as default)" \
  || fail "accept_edits -> $code reason=${reason:-none}: $(head -c 200 /tmp/t33-bogus.json)"

echo
if [ "$FAILS" = 0 ]; then
  echo "t33: the UI toggle provably reaches the qodercli argv."
  echo "     NOT proven here: that qodercli honoured the flag (no tool cards on this"
  echo "     driver, and a dead PAT stops the turn before any tool runs)."
  exit 0
fi
echo "t33: $FAILS gate(s) failed."
exit 1
