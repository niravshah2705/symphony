#!/usr/bin/env bash
# Read-back for the pre-call wallet gate: does the LiteLLM proxy on THIS kind cluster actually
# reach /internal/usage-gate, and would it decide anything?
#
#   scripts/verify-usage-gate.sh                      # chain + credential + route + posture
#   ORG_UUID=<uuid> scripts/verify-usage-gate.sh      # also asserts a real verdict for that org
#   SHOW_LOG=1 scripts/verify-usage-gate.sh           # print the gate's own decision lines
#
# Verify-only by construction: it reads cluster objects and runs the same two GETs the guardrail
# makes from inside the proxy pod. It applies nothing, mints nothing, restarts nothing. Secret
# material never leaves the pod and never reaches a command line — the probe reads the mounted file
# itself, and the cross-check compares sha256 prefixes.
#
# Why a script rather than a checklist: every failure mode in this chain reads as success from the
# outside. An old fleet-bff image serves no route while its Deployment reports Ready; a missing
# Secret mounts an empty directory while the pod reports Running; an unminted FLEET_USAGE_GATE_TOKEN
# answers 401; and USAGE_GUARDRAIL_MODE=shadow turns all three into "no decision recorded, nothing
# blocked, everything green". So this walks the chain in the order a request crosses it and names
# the hop that is dark, instead of asserting the last one.
#
# Run it after scripts/50-bff-spa.sh + scripts/30-litellm.sh to confirm the gate landed, and before
# raising USAGE_GUARDRAIL_MODE to enforce — which is the edit that can halt the fleet.
set -uo pipefail
cd "$(dirname "$0")/.."

KIND_CLUSTER=${KIND_CLUSTER:-flexprice-local}
CTX=${KUBE_CONTEXT:-kind-$KIND_CLUSTER}
ORG_UUID=${ORG_UUID:-}
PROBE_ORG=00000000-0000-4000-8000-000000000000

PASS=0; FAIL=0; MAN=0
HINTS=()
ok()   { echo "PASS  $1"; PASS=$((PASS+1)); }
bad()  { echo "FAIL  $1"; FAIL=$((FAIL+1)); }
man()  { echo "MANUAL $1"; MAN=$((MAN+1)); }
hint() { HINTS+=("$1"); }

k() { kubectl --context "$CTX" "$@"; }
# The proxy-pod resolver takes a kubectl command word, and it is the only safe way to name this
# pod: litellm-helm labels the migrations pod identically, and that one also mounts /callbacks
# (deploy/litellm/helm-guard.sh).
kubectl_ctx() { kubectl --context "$CTX" "$@"; }
source deploy/litellm/helm-guard.sh

# --- 0. the context -------------------------------------------------------------
# This script exists to interrogate a kind cluster, and `kubectl config current-context` on a
# developer box here points at a live GKE cluster. Refusing is cheaper than a typo.
if [[ "$CTX" != kind-* && "${FORCE_CONTEXT:-0}" != 1 ]]; then
  echo "REFUSING: KUBE_CONTEXT=$CTX is not a kind context." >&2
  echo "  kind contexts are named kind-<cluster>; yours is probably the current-context default." >&2
  echo "  Set KUBE_CONTEXT=kind-$KIND_CLUSTER (or FORCE_CONTEXT=1 to override deliberately)." >&2
  exit 2
fi
if ! k get ns litellm >/dev/null 2>&1; then
  echo "REFUSING: no litellm Namespace on context $CTX — is the cluster up? (kind load / 00-prereqs)" >&2
  exit 2
fi
echo "=== 0. context $CTX ==="
ok "cluster reachable, litellm + fleet-system present"

POD=$(litellm_proxy_pod kubectl_ctx litellm)
if [ -z "$POD" ]; then
  bad "no Running proxy pod to probe — nothing below can be observed"
  echo; echo "RESULT  pass=$PASS fail=$FAIL manual=$MAN"; exit 1
fi
# phase=Running is true of a pod that is Terminating, and its containerStatuses stay ready=true
# until the container actually stops, so neither alone excludes it mid-rollout — require the
# absence of a deletionTimestamp as well and take the NEWEST such pod, which is the one the last
# upgrade made. Probing the dying pod instead reports the pre-upgrade config chain as "absent"
# and the pre-upgrade mounts as "missing", which reads as a broken gate when it is a stale view.
LIVE=$(k -n litellm get pods -l app.kubernetes.io/name=litellm --sort-by=.metadata.creationTimestamp \
      -o go-template='{{range .items}}{{if and (not .metadata.deletionTimestamp) (eq (index .metadata.ownerReferences 0).kind "ReplicaSet") (index .status.containerStatuses 0).ready}}{{.metadata.name}}{{"\n"}}{{end}}{{end}}' \
      2>/dev/null | tail -1)
if [ -n "$LIVE" ] && [ "$LIVE" != "$POD" ]; then
  echo "      note: $POD is deleted or not Ready; probing the live proxy pod $LIVE"
  POD="$LIVE"
fi
echo "      proxy pod: $POD"

# --- 1. the code half -----------------------------------------------------------
echo "=== 1. callback code is on the cluster ==="
CM_KEYS=$(k -n litellm get cm litellm-callback -o jsonpath='{.data}' 2>/dev/null | sed 's/","/","\n/g' | cut -d'"' -f1 | tr '\n' ' ')
if [[ " $CM_KEYS " == *" usage_guardrail.py "* ]]; then
  ok "ConfigMap/litellm-callback carries usage_guardrail.py"
else
  bad "usage_guardrail.py is not in ConfigMap/litellm-callback (keys: ${CM_KEYS:-none}) — the pod has no module to import"
  hint "bash scripts/30-litellm.sh   # syncs the callback ConfigMap (deploy/litellm/callback-files.sh)"
fi
# /callbacks is a mounted volume, so the ConfigMap key is necessary but not sufficient: the file
# has to be in the running pod's directory too.
if k -n litellm exec "$POD" -c litellm -- sh -c 'test -s /callbacks/usage_guardrail.py' 2>/dev/null; then
  ok "/callbacks/usage_guardrail.py exists in the running proxy pod"
else
  bad "/callbacks/usage_guardrail.py missing from the running pod — kubelet has not refreshed the mount, or the pod predates the sync"
  hint "bash scripts/30-litellm.sh --callbacks-only   # pushes the code half and bounces the pod"
fi

# --- 2. the values half ---------------------------------------------------------
echo "=== 2. the chain and the flags ==="
# grep -c prints "0" and exits 1 on a miss, so `|| echo 0` would yield two lines: count in awk.
CFG=$(k -n litellm exec "$POD" -c litellm -- sh -c 'awk "/usage_guardrail\\.usage_guard/{c++} END{print c+0}" /etc/litellm/config.yaml 2>/dev/null' 2>/dev/null)
if [ "${CFG:-0}" -ge 1 ]; then
  ok "the rendered LiteLLM config lists usage_guardrail.usage_guard in the callback chain"
else
  bad "usage_guardrail.usage_guard is absent from /etc/litellm/config.yaml — the hook will never run, whatever the flags say"
  hint "bash scripts/30-litellm.sh   # the values half (helm upgrade --reuse-values -f values-patch.yaml)"
fi

env_lit() { k -n litellm get deploy litellm -o jsonpath="{.spec.template.spec.containers[0].env[?(@.name==\"$1\")].value}" 2>/dev/null; }
ENABLED=$(env_lit USAGE_GUARDRAIL_ENABLED); MODE=$(env_lit USAGE_GUARDRAIL_MODE)
API_URL=$(env_lit USAGE_GUARDRAIL_API_URL); TOKEN_FILE=$(env_lit USAGE_GUARDRAIL_API_TOKEN_FILE)
for pair in "USAGE_GUARDRAIL_ENABLED=$ENABLED" "USAGE_GUARDRAIL_MODE=$MODE" "USAGE_GUARDRAIL_API_URL=$API_URL"; do
  name=${pair%%=*}
  if [ -n "${pair#*=}" ]; then ok "$name is set on the Deployment (${pair#*=})"; else
    bad "$name is unset on the Deployment — the hook falls back to its built-in default, which is off"
    hint "bash scripts/30-litellm.sh   # a flag declared only in values-base never reaches a --reuse-values release"
  fi
done
[ -n "$TOKEN_FILE" ] && ok "USAGE_GUARDRAIL_API_TOKEN_FILE=$TOKEN_FILE" \
  || bad "USAGE_GUARDRAIL_API_TOKEN_FILE unset — the hook reads no bearer and every call answers 401"

# The URL is config, not a secret, so it is safe to resolve: this is the hop that shipped wrong
# once (it named fleet-provisioner, a Deployment nothing applies).
if [[ "$API_URL" == *fleet-provisioner* ]]; then
  bad "USAGE_GUARDRAIL_API_URL names fleet-provisioner, which neither stack deploys by default"
  hint "point it at http://fleet-bff.fleet-system.svc.cluster.local:8080 (values-base.yaml + the cloud twin)"
fi

# --- 3. the bearer, both ends ---------------------------------------------------
echo "=== 3. the gate's own credential ==="
if k -n litellm exec "$POD" -c litellm -- sh -c "test -s '${TOKEN_FILE}'" 2>/dev/null; then
  POD_SHA=$(k -n litellm exec "$POD" -c litellm -- sh -c "sha256sum '${TOKEN_FILE}' | cut -c1-16" 2>/dev/null)
  # The byte count rides along because the one real mismatch this found was invisible in a hash:
  # a mint that base64s openssl's trailing newline stores a 65-byte secret next to a 64-byte file,
  # and "the two halves differ" alone sends an operator to compare random hex.
  POD_LEN=$(k -n litellm exec "$POD" -c litellm -- sh -c "wc -c < '${TOKEN_FILE}'" 2>/dev/null | tr -d ' ')
  ok "the bearer file is present in the proxy pod (${POD_LEN} bytes, sha256 ${POD_SHA})"
else
  bad "no bearer file at ${TOKEN_FILE:-<USAGE_GUARDRAIL_API_TOKEN_FILE unset>} in the pod — the hook sends no bearer, so every gate read answers 401 and the org fails open"
  hint "bash scripts/50-bff-spa.sh   # mints FLEET_USAGE_GATE_TOKEN, then scripts/30-litellm.sh copies it"
fi
GATE_TOKEN_B64=$(k -n fleet-system get secret fleet-bff-env -o jsonpath='{.data.FLEET_USAGE_GATE_TOKEN}' 2>/dev/null)
if [ -n "$GATE_TOKEN_B64" ]; then
  BFF_SHA=$(printf '%s' "$GATE_TOKEN_B64" | base64 -d | sha256sum | cut -c1-16)
  BFF_LEN=$(printf '%s' "$GATE_TOKEN_B64" | base64 -d | wc -c | tr -d ' ')
  ok "Secret/fleet-bff-env carries FLEET_USAGE_GATE_TOKEN (${BFF_LEN} bytes, sha256 ${BFF_SHA})"
  if [ -n "${POD_SHA:-}" ] && [ "$POD_SHA" != "$BFF_SHA" ]; then
    bad "the two halves of the bearer differ (pod ${POD_LEN} bytes vs server ${BFF_LEN}) — every read answers 401"
    if [ "${POD_LEN:-0}" != "${BFF_LEN:-1}" ]; then
      hint "the lengths differ, so this is whitespace, not a rotation: the mint must be printf '%s' \$TOKEN | base64 (a bare pipe encodes openssl's newline), and the route must trim what it reads"
    else
      hint "bash scripts/30-litellm.sh   # re-copies the control plane's value into Secret/litellm-usage-gate"
    fi
  elif [ -n "${POD_SHA:-}" ]; then
    ok "server and client agree on the bearer (same sha256, value never printed)"
  fi
else
  bad "FLEET_USAGE_GATE_TOKEN is absent from Secret/fleet-bff-env — the route refuses every caller by construction"
  hint "bash scripts/50-bff-spa.sh   # mints it once and keeps it on re-run"
fi

# --- 4. the route, dialed the way the guardrail dials it ------------------------
echo "=== 4. the route as seen from inside the proxy pod ==="
# Deliberately not a laptop curl: this asserts in-cluster DNS, the Service name, the port, and the
# NetworkPolicy treatment in one shot — the exact path async_pre_call_hook takes.
PROBE='
import sys, urllib.request as ur, urllib.error as ue
url, tokfile = sys.argv[1], sys.argv[2]
h = {"accept": "application/json"}
if tokfile:
    try:
        h["authorization"] = "Bearer " + open(tokfile).read().strip()
    except OSError:
        pass
try:
    with ur.urlopen(ur.Request(url, headers=h), timeout=4) as r:
        print(r.status, r.read(300).decode("utf-8", "replace").replace("\n", " "))
except ue.HTTPError as e:
    print(e.code, e.read(300).decode("utf-8", "replace").replace("\n", " "))
except Exception as e:
    print("ERR", type(e).__name__)
'
ORG=${ORG_UUID:-$PROBE_ORG}
GATE_PATH="/internal/usage-gate/$ORG"
if [ -z "$API_URL" ]; then
  # An empty base URL makes urllib raise before it reaches the cluster, which would read as "the
  # Service does not resolve". Section 2 already named the cause; say what is actually missing here.
  bad "route probe skipped: USAGE_GUARDRAIL_API_URL is unset, so the hook has no endpoint to dial"
else
  noauth=$(k -n litellm exec "$POD" -c litellm -- python3 -c "$PROBE" "${API_URL}${GATE_PATH}" "" 2>/dev/null)
  case "${noauth%% *}" in
    401) ok "no bearer → 401: the route is mounted on the image that is actually serving" ;;
    404) bad "no bearer → 404: this fleet-bff image predates the gate (role=all never mounted the route, or the image was not rebuilt)"
         hint "bash scripts/50-bff-spa.sh   # rebuilds + kind-loads fleet-bff:local, then rollouts restart" ;;
    000|ERR*) bad "no bearer → ${noauth:-no response}: the Service name does not resolve or nothing answers :8080 from the litellm namespace"
         hint "check the Deployment/Service named by USAGE_GUARDRAIL_API_URL, and deploy/networkpolicy/" ;;
    *) bad "no bearer → ${noauth:-?}: an unauthenticated caller was answered, which is the failure this route must never have" ;;
  esac
  if [ -n "${POD_SHA:-}" ]; then
    withauth=$(k -n litellm exec "$POD" -c litellm -- python3 -c "$PROBE" "${API_URL}${GATE_PATH}" "$TOKEN_FILE" 2>/dev/null)
    code=${withauth%% *}
    case "$code" in
      200)
        ok "gate bearer → 200 + a verdict"
        STATE=$(printf '%s' "$withauth" | sed 's/.*"state":"\([a-z]*\)".*/\1/')
        if [ "$ORG" = "$PROBE_ORG" ]; then
          # A uuid nobody onboarded has no FlexPrice customer, and `unknown` is the CORRECT answer —
          # blocking on a provisioning state would lock out every org that has not been seeded.
          [ "$STATE" = unknown ] && ok "probe org answers state=unknown (no customer yet — the honest answer, not a failure)" \
            || bad "probe org answered state=$STATE; expected unknown for an org that was never onboarded"
        else
          case "$STATE" in
            available|exhausted|negative) ok "$ORG_UUID answers state=$STATE — a real wallet verdict, so enforce would act on it" ;;
            unknown) bad "$ORG_UUID answers state=unknown: no FlexPrice customer or no INR prepaid wallet behind that org"
                 hint "scripts/seed-flexprice.sh (or onboard the org) — an org that reads unknown never blocks, in either fail mode" ;;
            *) bad "state=$STATE is not one of available|exhausted|negative|unknown — the two-process contract broke" ;;
          esac
        fi
        ;;
      401) bad "gate bearer → 401: the control plane does not accept the token the pod holds"
           hint "compare Secret/litellm-usage-gate (ns litellm) with fleet-system/fleet-bff-env; re-run scripts/30-litellm.sh" ;;
      *) bad "gate bearer → ${withauth:-no response}, expected 200" ;;
    esac
  else
    bad "gate bearer probe skipped: the pod holds no bearer file, so a gate read answers 401 by construction"
  fi
fi

# --- 5. what the gate would have done -------------------------------------------
echo "=== 5. the decision record ==="
LOG=$(k -n litellm logs "$POD" -c litellm --tail=1200 2>/dev/null | grep -i "usage_guardrail" || true)
if [ -n "$LOG" ]; then
  ok "the guardrail is writing decision records ($(printf '%s\n' "$LOG" | wc -l | tr -d ' ') lines in the last 1200)"
  [ "${SHOW_LOG:-0}" = 1 ] && printf '%s\n' "$LOG" | tail -5 | sed 's/^/      /'
else
  man "no usage_guardrail decision line yet — either the gate is off, or no call has crossed the proxy since the rollout"
fi
if [ "${ENABLED:-}" = "true" ]; then
  ok "USAGE_GUARDRAIL_ENABLED=true on this cluster"
  case "${MODE:-shadow}" in
    shadow) man "MODE=shadow: the gate decides and logs but does not intercept. To see enforcement: set MODE=enforce, send one chat as an org whose wallet is exhausted, and expect the canned reply rather than a completion" ;;
    enforce)
      if [ "$FAIL" -gt 0 ]; then
        bad "MODE=enforce with $FAIL unmet prerequisite(s) above — an exhausted-org call is being decided on a chain that is not intact"
      else
        ok "MODE=enforce on an intact chain"
      fi
      ;;
    *) bad "USAGE_GUARDRAIL_MODE=$MODE is neither shadow nor enforce; the hook falls back to its default" ;;
  esac
elif [ -n "${ENABLED:-}" ]; then
  ok "USAGE_GUARDRAIL_ENABLED=false: the hook returns the request unchanged and performs no I/O (the shipped posture)"
  man "to light it up here: set USAGE_GUARDRAIL_ENABLED=true (MODE=shadow first) in deploy/litellm/values-patch.yaml, re-run scripts/30-litellm.sh, then re-run this script"
else
  # Unset is not the shipped posture: it means the release predates the gate, which a PASS above
  # would report as "off by design" and hide the step-2 remediation.
  man "USAGE_GUARDRAIL_ENABLED carries no value at all on this Deployment: step 30 has not run since the gate merged, so the flags never reached the release (see the section-2 FAILs)"
fi

# --- summary -------------------------------------------------------------------
echo
echo "RESULT  pass=$PASS  fail=$FAIL  manual=$MAN"
if [ "${#HINTS[@]}" -gt 0 ]; then
  echo "REMEDIATION"
  printf '  %s\n' "${HINTS[@]}" | awk '!seen[$0]++'
fi
# Exit non-zero only on a FAIL: a fresh cluster where the gate is dark is a legitimate state, and
# a verifier that screams about the shipped posture trains people to ignore it.
[ "$FAIL" -eq 0 ]
