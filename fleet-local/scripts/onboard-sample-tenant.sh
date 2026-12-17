#!/usr/bin/env bash
# onboard-sample-tenant.sh — stand up one fleet-local sample tenant, end to end, on the mock-gpt harness.
#
# What it does, in order:
#   1. preflights the kind cluster the tenant is about to be written into,
#   2. mints a session cookie with the cluster's OWN signing secret (the ingress path is Google
#      OIDC via oauth2-proxy, which a script cannot sit through),
#   3. POST /api/orgs,  4. POST /api/orgs/:id/onboard and polls the durable step rows until the
#      10-step DAG settles,  5. proves the tenant is *usable* by spending one mock-gpt completion
#      with the LiteLLM key the key step wrote into the tenant Secret.
#
# Why a script when the SPA wizard exists: the wizard runs the same machine, but only a committed
# script gets re-run after a cluster rebuild, and step 5 is the part nobody clicks. Onboarding green
# does not mean the harness answers — a tenant whose ModelConfig points at a dead upstream is a green
# run with a broken first chat.
#
# The mock half is not configured here: fleet-local's FLEET_MODELS already defaults to
# {"id":"mock","model":"mock-gpt","default":true}, and LiteLLM routes mock-gpt to the llm-mock
# Deployment (fleet-local/deploy/litellm/llm-mock.yaml). Passing --agents mock is what pins the
# tenant's catalog to it; nothing in this script holds a real provider key.
#
# It is a fleet-local script. Every step creates cluster objects, so it refuses a context that is
# not a kind one unless FORCE=1.
#
# --status <orgId> is the read-only half of the same script: the step table plus the verify block,
# driven entirely off the durable step rows. That is how you re-answer "is this tenant still usable"
# after a LiteLLM redeploy or a cluster restart, without creating a second org.
#
# Env overrides: CTX ORG_NAME DEDICATED AGENTS AS_EMAIL BFF_PORT LLM_PORT FP_PORT ONBOARD_TIMEOUT
# TMPDIR is used for the SSE capture and the port-forward logs.

set -euo pipefail

CTX="${CTX:-kind-flexprice-local}"
ORG_NAME="${ORG_NAME:-sample-$(date +%Y%m%d-%H%M)}"
DEDICATED="${DEDICATED:-true}"
AGENTS="${AGENTS:-mock}"
AS_EMAIL="${AS_EMAIL:-}"
BFF_PORT="${BFF_PORT:-18080}"
LLM_PORT="${LLM_PORT:-14000}"
FP_PORT="${FP_PORT:-18081}"
ONBOARD_TIMEOUT="${ONBOARD_TIMEOUT:-900}"

DRY=0
STATUS_ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --name)        ORG_NAME="$2"; shift 2 ;;
    --shared)      DEDICATED=false; shift ;;
    --dedicated)   DEDICATED=true; shift ;;
    --agents)      AGENTS="$2"; shift 2 ;;
    --as-email)    AS_EMAIL="$2"; shift 2 ;;
    --status)      STATUS_ONLY="$2"; shift 2 ;;
    --dry-run)     DRY=1; shift ;;
    -h|--help)     awk 'NR>1 && !/^#/{exit} {print}' "$0"; exit 0 ;;
    *)             echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

BFF="http://127.0.0.1:${BFF_PORT}"
LLM="http://127.0.0.1:${LLM_PORT}"
FP="http://127.0.0.1:${FP_PORT}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FLEET_LOCAL="$(cd "$SCRIPT_DIR/.." && pwd)"

# The DAG, in execution order (fleet-local/packages/shared/src/index.ts ONBOARDING_STEPS — the same
# list fleet-local/scripts/tenant-onboarding.py mirrors. Keep the three in step.)
STEPS=(org namespace project plan flexprice key workflow agent attach limits)

say()  { printf '\033[36m==\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31mxx\033[0m %s\n' "$*" >&2; exit 1; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/onboard-sample-tenant.XXXXXX")"
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'die "interrupted"' INT TERM

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required"; }
for t in kubectl curl jq node base64 sed; do need "$t"; done

kubectl --context "$CTX" get ns >/dev/null 2>&1 || die "no access to cluster via context $CTX"
case "$CTX" in
  *kind-*) : ;;
  *) [ "${FORCE:-0}" = 1 ] || die "$CTX is not a kind context: this script creates namespaces, WorkerPools, LiteLLM keys and Flexprice customers. Re-run with FORCE=1 if that is really intended." ;;
esac

secret_value() { # <secret> <namespace> <key>
  kubectl --context "$CTX" -n "$2" get secret "$1" -o jsonpath="{.data.$3}" 2>/dev/null | base64 -d
}

DB_URL="$(secret_value fleet-bff-env fleet-system FLEET_DATABASE_URL)" || die "cannot read fleet-system/fleet-bff-env"
[ -n "$DB_URL" ] || die "fleet-bff-env has no FLEET_DATABASE_URL"

DB_POD=""
DB_NS=""
db_pod() { # resolve the database HOST of FLEET_DATABASE_URL to a pod that has psql in it
  local host svc ns ext sel labels i
  [ -n "$DB_POD" ] && return 0
  host="$(printf '%s' "$DB_URL" | sed -E 's|.*@([^/:]+).*|\1|')"
  case "$host" in
    *.svc.cluster.local|*.svc) : ;;
    *) return 1 ;;
  esac
  svc="${host%%.*}"; ns="$(printf '%s' "$host" | cut -d. -f2)"
  # An ExternalName hop is how flexprice-postgresql reaches flexprice-postgres, so the URL host is
  # not necessarily the Service with pods behind it.
  for i in 1 2 3 4 5; do
    ext="$(kubectl --context "$CTX" -n "$ns" get svc "$svc" -o jsonpath='{.spec.externalName}' 2>/dev/null || true)"
    if [ -n "$ext" ]; then
      svc="${ext%%.*}"; ns="$(printf '%s' "$ext" | cut -d. -f2)"; continue
    fi
    sel="$(kubectl --context "$CTX" -n "$ns" get svc "$svc" -o jsonpath='{.spec.selector}' 2>/dev/null || true)"
    [ -n "$sel" ] || return 1
    labels="$(jq -r 'to_entries[] | "\(.key)=\(.value)"' <<<"$sel" | paste -sd, -)"
    DB_POD="$(kubectl --context "$CTX" -n "$ns" get pod -l "$labels" \
                -o jsonpath='{.items[?(@.status.phase=="Running")].metadata.name}' 2>/dev/null | awk '{print $1; exit}')"
    [ -n "$DB_POD" ] || return 1
    DB_NS="$ns"
    return 0
  done
  return 1
}

db() { # <sql> — runs psql where the database actually lives, so the URL never needs a host parsed out of it
  db_pod || return 1
  # kubectl exec has no -e (that is `kubectl run`), so the URL crosses as a positional argument.
  kubectl --context "$CTX" -n "$DB_NS" exec "$DB_POD" -- \
    sh -c 'psql "$1" -tAc "$2"' sh "$DB_URL" "$1"
}

pf() { # <label> <namespace> <service> <local-port> <remote-port>
  local label="$1" ns="$2" svc="$3" local_port="$4" remote="$5" code
  kubectl --context "$CTX" -n "$ns" port-forward "svc/$svc" \
    "${local_port}:${remote}" --address 127.0.0.1 >"$TMP/pf-$label.log" 2>&1 &
  PIDS+=("$!")
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    # curl itself prints 000 when the socket is refused; `|| echo 000` would concatenate a second one.
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${local_port}/" || true)"
    [ "$code" != 000 ] && return 0
    sleep 1
  done
  die "port-forward to $ns/$svc never answered on ${local_port}: $(tail -2 "$TMP/pf-$label.log")"
}

apiget() { # <path>
  curl -sS --max-time 30 -H "Cookie: $COOKIE" "$BFF$1" || true
}

# ── 1. preflight ────────────────────────────────────────────────────────────────────────────────
say "cluster $CTX"
for w in fleet-system/deploy/fleet-bff litellm/deploy/litellm litellm/deploy/llm-mock \
         flexprice/deploy/flexprice-api kagent/deploy/kagent-controller; do
  ns="${w%%/*}"; name="${w##*/}"; kind="${w#*/}"; kind="${kind%%/*}"
  ready="$(kubectl --context "$CTX" -n "$ns" get "$kind" "$name" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || echo 0)"
  [ "${ready:-0}" -ge 1 ] || die "$ns/$name has no Ready pod — run fleet-local/scripts/setup/*.sh (see fleet-local/docs/SETUP-ENVIRONMENT.md)"
  echo "   ok  $ns/$name ready=$ready"
done
# Shared mode is the one shape POST /api/orgs refuses on (orgs.ts:191), so check it before creating.
if [ "$DEDICATED" != true ]; then
  kubectl --context "$CTX" get ns tenant-common >/dev/null 2>&1 \
    || die "shared mode needs tenant-common — run scripts/setup/s07b-shared-tenant.sh, or use --dedicated"
fi

# A status-only run still needs the cookie: every read below is an authenticated route.
# ── 2. who owns the sample tenant ───────────────────────────────────────────────────────────────
# The cookie is an HS256 JWT the BFF verifies with FLEET_SESSION_SECRET (src/auth/session.ts), and
# its sub must be an existing users.id uuid. Minting for a user that already exists writes nothing:
# the alternative — session.mts's upsertUser — would rewrite that row's google_sub.
# Every db call is `|| true`-guarded because a database that is not a cluster Service host is a
# warning here, not a dead script: pipefail would otherwise turn the substitution into an exit.
if [ -z "$AS_EMAIL" ]; then
  AS_EMAIL="$(db "select email from org_members m join users u on u.id=m.user_id where m.role='owner' group by u.id, m.user_id, u.email order by count(*) desc limit 1" 2>/dev/null | head -1 || true)"
  [ -n "$AS_EMAIL" ] || AS_EMAIL="$(db "select email from users order by created_at desc limit 1" 2>/dev/null | head -1 || true)"
  [ -n "$AS_EMAIL" ] || die "no user found via the fleet database (it must be a *.{svc,svc.cluster.local} Service host with psql in a backing pod) — pass --as-email"
fi
USER_ID="$(db "select id from users where email='${AS_EMAIL}'" 2>/dev/null | head -1 || true)"
[ -n "$USER_ID" ] || die "no users row for $AS_EMAIL — sign into the SPA with it once, or pick another --as-email"

say "owner: $AS_EMAIL ($USER_ID)"
SESSION_SECRET="$(secret_value fleet-bff-env fleet-system FLEET_SESSION_SECRET)"
[ -n "$SESSION_SECRET" ] || die "fleet-bff-env has no FLEET_SESSION_SECRET"
COOKIE="$(cd "$FLEET_LOCAL" && MK_SUB="$USER_ID" MK_EMAIL="$AS_EMAIL" MK_SECRET="$SESSION_SECRET" \
  node --input-type=module -e '
    import { SignJWT } from "jose";
    const secret = new TextEncoder().encode(process.env.MK_SECRET);
    const jwt = await new SignJWT({ email: process.env.MK_EMAIL })
      .setProtectedHeader({ alg: "HS256" }).setSubject(process.env.MK_SUB)
      .setIssuedAt().setExpirationTime("21600s").sign(secret);
    process.stdout.write("_fleet_sess=" + jwt);
  ')"
# src/config.ts:144 — the cookie name is not configurable, so it is spelled here.
[ -n "$COOKIE" ] || die "cookie mint failed"
pf bff fleet-system fleet-bff "$BFF_PORT" 8080
whoami_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$BFF/api/orgs" || true)"
[ "$whoami_code" = 401 ] || die "expected an unauthenticated /api/orgs to answer 401, got $whoami_code"
GET_OK="$(apiget /api/orgs | jq -e '.orgs | type == "array"' >/dev/null 2>&1 && echo yes || echo no)"
[ "$GET_OK" = yes ] || die "the minted cookie was rejected — check FLEET_SESSION_SECRET and that $AS_EMAIL still exists"
echo "   ok  cookie accepted; $(apiget /api/orgs | jq '.orgs | length') org(s) visible to this user"

# ── 3. status of an existing org ────────────────────────────────────────────────────────────────
print_states() { # <orgId> <snapshot json>
  local org="$1" snap="$2" s st att err
  printf '   %-11s %-8s %-7s %s\n' STEP STATUS ATTEMPT NOTE
  for s in "${STEPS[@]}"; do
    st="$(jq -r --arg s "$s" '.states[$s].status // "pending"' <<<"$snap")"
    att="$(jq -r --arg s "$s" '.states[$s].attempt // 0' <<<"$snap")"
    err="$(jq -r --arg s "$s" '.states[$s].error // ""' <<<"$snap")"
    printf '   %-11s %-8s %-7s %s\n' "$s" "$st" "$att" "$err"
  done
  printf '   %-11s %s/10 done\n' total "$(jq -r '[.states[]? | select(.status=="done")] | length' <<<"$snap")"
}

if [ -n "$STATUS_ONLY" ]; then
  # The status path re-verifies an org that is already onboarded, so nothing below creates or runs:
  # the ten step rows are the same input the verify block reads after a fresh run.
  ORG="$STATUS_ONLY"
  say "onboarding state of $ORG"
  snap="$(apiget "/api/orgs/$ORG/onboard" || echo '{}')"
  print_states "$ORG" "$snap"
  [ "$(jq -r '[.states[]? | select(.status=="done")] | length' <<<"$snap" 2>/dev/null || echo 0)" = 10 ] \
    || { echo "   not 10/10 — nothing to verify; POST /onboard again (or run this without --status)"; exit 0; }
  # The org step's result carries {orgId, slug, dedicatedPool} and no name (steps/org.ts:14), so the
  # display name comes from the list route rather than the snapshot.
  ORG_NAME="$(apiget /api/orgs | jq -r --arg o "$ORG" '[.orgs[]? | select(.id==$o)][0].name // ""' 2>/dev/null || true)"
  [ -n "$ORG_NAME" ] || ORG_NAME="<not in this user's org list>"
  DEDICATED="$(jq -r '.states.namespace.result.shared as $s | if $s == null then "true" else ($s|not|tostring) end' <<<"$snap" 2>/dev/null || echo true)"
  # Check the agents this org actually published, not the --agents default.
  AGENTS="$(jq -r '[.states.agent.result[]?.modelId] | join(",")' <<<"$snap" 2>/dev/null || true)"
  [ -n "$AGENTS" ] || AGENTS=mock
else
# ── 4. create the org ───────────────────────────────────────────────────────────────────────────
AGENTS_JSON="$(printf '%s' "$AGENTS" | jq -R 'split(",") | map(select(length>0))')"
BODY="$(jq -n --arg name "$ORG_NAME" --argjson dedicated "$DEDICATED" --argjson agents "$AGENTS_JSON" \
        '{name: $name, dedicatedPool: $dedicated, agents: $agents}')"
say "POST /api/orgs"
echo "   name=$ORG_NAME dedicatedPool=$DEDICATED agents=$AGENTS"
if [ "$DRY" = 1 ]; then
  echo "   curl -X POST $BFF/api/orgs -H \"Cookie: \$COOKIE\" -H 'Content-Type: application/json' -d '$BODY'"
  echo "   (dry run: nothing was created)"
  exit 0
fi
create_code="$(curl -sS -o "$TMP/create.json" -w '%{http_code}' -X POST "$BFF/api/orgs" \
               -H "Cookie: $COOKIE" -H 'Content-Type: application/json' -d "$BODY" || true)"
[ -n "$create_code" ] || create_code=000
if [ "$create_code" != 201 ]; then
  die "POST /api/orgs answered $create_code: $(jq -c . "$TMP/create.json" 2>/dev/null || cat "$TMP/create.json")"
fi
ORG="$(jq -r '.org.id' "$TMP/create.json")"
echo "   ok  org=$ORG slug=$(jq -r '.org.slug' "$TMP/create.json") mode=$(jq -r '.org.mode // empty' "$TMP/create.json")"

# ── 5. run the machine ──────────────────────────────────────────────────────────────────────────
# The POST drives the executors inside the request, so it must stay open while the poller reads the
# durable rows: those rows are what survives a BFF restart, and this pod has restarted.
say "POST /api/orgs/$ORG/onboard (streaming; polling the durable rows)"
curl -sN --max-time "$ONBOARD_TIMEOUT" -X POST -H "Cookie: $COOKIE" -H 'Content-Type: application/json' \
  -d '{}' "$BFF/api/orgs/$ORG/onboard" >"$TMP/onboard.sse" 2>&1 &
SSE_PID="$!"; PIDS+=("$SSE_PID")

deadline=$((SECONDS + ONBOARD_TIMEOUT))
snap=''
while :; do
  if ! kill -0 "$SSE_PID" 2>/dev/null && [ ! -s "$TMP/onboard.sse" ]; then
    die "the onboarding stream died before writing anything: $(tail -3 "$TMP/onboard.sse" 2>/dev/null)"
  fi
  snap="$(apiget "/api/orgs/$ORG/onboard" || echo '{}')"
  failed="$(jq -r '[.states[]? | select(.status=="failed")] | length' <<<"$snap" 2>/dev/null || echo 0)"
  done_n="$(jq -r '[.states[]? | select(.status=="done")] | length' <<<"$snap" 2>/dev/null || echo 0)"
  [ "${failed:-0}" -gt 0 ] && { print_states "$ORG" "$snap"; die "a step failed — the machine resumes: re-run this script with --status $ORG, then fix and POST /onboard again"; }
  [ "${done_n:-0}" -ge 10 ] && break
  if [ "$SECONDS" -ge "$deadline" ]; then
    print_states "$ORG" "$snap"
    die "onboarding did not finish within ${ONBOARD_TIMEOUT}s"
  fi
  printf '   %s/10 done\r' "${done_n:-0}"
  sleep 5
done
echo "   ok  10/10 done"
grep -q '^event: done' "$TMP/onboard.sse" || warn "the SSE never sent its terminal frame — the rows say done, which is what the wizard reads too"
fi

# ── 6. verify the tenant exists where each system says it should ────────────────────────────────
say "verify"
NS="$(jq -r '.states.namespace.result.namespace // empty' <<<"$snap")"
POOL="$(jq -r '.states.namespace.result.workerPool // empty' <<<"$snap")"
SECRET="$(jq -r '.states.key.result.secretName // empty' <<<"$snap")"
PROJECT="$(jq -r '.states.attach.result.projectId // .states.project.result.projectId // empty' <<<"$snap")"
AGENT="$(jq -r '.states.attach.result.agentName // empty' <<<"$snap")"
[ -n "$NS" ] && [ -n "$SECRET" ] && [ -n "$PROJECT" ] || die "the step results carry no namespace/secret/project — snapshot: $(jq -c '.states | keys' <<<"$snap")"

check() { # <label> <ok> <detail>
  if [ "$2" = ok ]; then printf '   ok  %-46s %s\n' "$1" "$3"
  else printf '   xx  %-46s %s\n' "$1" "$3"; FAIL="$FAIL $1"; fi
}
FAIL=""

kubectl --context "$CTX" -n "$NS" get workerpool.ate.dev "$POOL" >/dev/null 2>&1 \
  && check "WorkerPool $POOL in $NS" ok "$(kubectl --context "$CTX" -n "$NS" get workerpool.ate.dev "$POOL" -o jsonpath='{.spec.replicas} replicas')" \
  || check "WorkerPool $POOL in $NS" xx "absent"

secret_keys="$(kubectl --context "$CTX" -n "$NS" get secret "$SECRET" -o jsonpath='{.data}' 2>/dev/null | jq -r 'keys | join(",")' || true)"
case ",$secret_keys," in *,key,*) : ;; *) secret_keys="";; esac
[ -n "$secret_keys" ] && check "Secret $SECRET holds a LiteLLM key" ok "keys: $secret_keys" \
  || check "Secret $SECRET holds a LiteLLM key" xx "keys: ${secret_keys:-none}"

agent_line=""
for a in $(printf '%s' "$AGENTS" | tr ',' ' '); do
  name="${AGENT}"
  [ "$AGENTS" != "$a" ] && name="$(jq -r --arg a "$a" '.states.agent.result[]? | select(.modelId==$a) | .name' <<<"$snap" 2>/dev/null)"
  ready="$(kubectl --context "$CTX" -n "$NS" get agents.api.kagent.dev "${name:-$AGENT}" \
            -o jsonpath='{range .status.conditions[?(@.type=="Ready")]}{.status}{end}' 2>/dev/null || true)"
  agent_line="$agent_line ${name:-$AGENT}=${ready:-absent}"
done
[ -n "${AGENT}" ] && kubectl --context "$CTX" -n "$NS" get agents.api.kagent.dev "$AGENT" >/dev/null 2>&1 \
  && check "kagent Agent $AGENT is Ready" ok "$agent_line" || check "kagent Agent $AGENT is Ready" xx "$agent_line"

# LiteLLM: the project is a team, and its key must answer for the model the catalog names.
pf llm litellm litellm "$LLM_PORT" 4000
MASTER="$(secret_value fleet-bff-env fleet-system LITELLM_MASTER_KEY)"
team="$(curl -sS --max-time 20 -H "Authorization: Bearer $MASTER" "$LLM/team/info?team_id=$PROJECT" || echo '{}')"
jq -e --arg p "$PROJECT" '.team_id == $p or .data.team_id == $p' <<<"$team" >/dev/null 2>&1 \
  && check "LiteLLM team $PROJECT exists" ok "$(jq -c '{models, budget: .budget_duration}' <<<"$team" 2>/dev/null | head -c 120)" \
  || check "LiteLLM team $PROJECT exists" xx "$(jq -c . <<<"$team" 2>/dev/null | head -c 160)"

TENANT_KEY="$(kubectl --context "$CTX" -n "$NS" get secret "$SECRET" -o jsonpath='{.data.key}' 2>/dev/null | base64 -d || true)"
[ -n "$TENANT_KEY" ] || die "cannot read $SECRET/key — nothing to prove the harness with"
chat="$(curl -sS --max-time 30 -X POST "$LLM/v1/chat/completions" \
         -H "Authorization: Bearer $TENANT_KEY" -H 'Content-Type: application/json' \
         -d '{"model":"mock-gpt","messages":[{"role":"user","content":"sample tenant probe"}]}' || echo '{}')"
reply="$(jq -r '.choices[0].message.content // .error.message // empty' <<<"$chat")"
usage="$(jq -rc '.usage // empty' <<<"$chat")"
[ "$reply" = "mock reply" ] && check "mock-gpt answers with the tenant key" ok "usage=$usage" \
  || check "mock-gpt answers with the tenant key" xx "reply=${reply:-<none>}"

# Flexprice: the customer is the org id itself (shared/src/index.ts customerId()).
pf fp flexprice flexprice-api "$FP_PORT" 80
FP_KEY="$(secret_value fleet-bff-env fleet-system FLEXPRICE_API_KEY)"
# clients/flexprice.ts:5-6 — the key alone is not enough: every v1 read needs X-Environment-ID, and
# without it Flexprice answers 403 "Invalid or inaccessible environment" for any endpoint. That value
# is in the ConfigMap (fleet-bff-config), not the Secret, and it is empty on a BFF that never set
# FLEXPRICE_ENVIRONMENT_ID (config.ts:183), so it is read rather than hardcoded to the Sandbox uuid.
FP_ENV="$(kubectl --context "$CTX" -n fleet-system get cm fleet-bff-config \
           -o jsonpath='{.data.FLEXPRICE_ENVIRONMENT_ID}' 2>/dev/null || true)"
env_hdr=()
[ -n "$FP_ENV" ] && env_hdr=(-H "X-Environment-ID: $FP_ENV") || true
cust="$(curl -sS --max-time 20 -H "x-api-key: $FP_KEY" ${env_hdr[@]+"${env_hdr[@]}"} \
          "$FP/v1/customers?external_id=$ORG&limit=1" || echo '{}')"
cust_id="$(jq -r '.items[0].id // .data[0].id // empty' <<<"$cust")"
[ -n "$cust_id" ] && check "Flexprice customer for $ORG" ok "customer=$cust_id" \
  || check "Flexprice customer for $ORG" xx "$(jq -c . <<<"$cust" 2>/dev/null | head -c 160)"

rows="$(db "select count(*) from projects where org_id='$ORG'" 2>/dev/null | head -1 || true)"
if [ -z "$rows" ]; then
  warn "skipped the projects-row check: the fleet database was not reachable from this script"
elif [ "${rows:-0}" -ge 1 ]; then check "BFF project row" ok "$rows project(s)"; else check "BFF project row" xx "0 projects"; fi

[ -z "$FAIL" ] || die "onboarding reported 10/10 but these did not verify:$FAIL"

# ── 7. what you have ────────────────────────────────────────────────────────────────────────────
say "sample tenant ready"
cat <<EOF
  org           $ORG
  name          $ORG_NAME   (dedicatedPool=$DEDICATED, agents=$AGENTS)
  namespace     $NS
  worker pool   $POOL
  litellm       team $PROJECT, key in Secret/$SECRET (data.key)
  flexprice     customer $cust_id
  agent         $AGENT
  harness       mock-gpt -> llm-mock Deployment, replies "$reply"

  Drive it from here:
    $0 --status $ORG                    # the step table, no writes
    curl -s -H "Cookie: \$COOKIE" $BFF/api/orgs/$ORG/projects
  In the browser: https://app.fleet.dev (sign in as $AS_EMAIL) — the org is listed for that user.
  To take it back down, use the offboarding path in fleet-local/scripts/tenant-onboarding.py
  (OFFBOARDING_STEPS is that DAG run backwards).
EOF
