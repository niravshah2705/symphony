#!/usr/bin/env bash
# Apply the git-backed kagent Sandbox demo to the LOCAL kind cluster and drive the
# code-runner agent that creates a sandbox, clones a repo into /data/workspace at
# runtime, runs code, and tears it down.
#
# It stamps fleet-local/deploy/kagent-sandbox/sandbox-git.yaml into
# fleet-local/build/kagent-sandbox/sandbox-git.local.yaml with the LIVE org values
# (image / worker pool / snapshot root read from the org's existing qoder Harness),
# applies it, waits for the SandboxTemplate to reach Ready, then prints how to invoke
# the agent over the kagent-api MCP.
#
# Why the image is discovered, not hardcoded: the org's qoder Harness for
# 1e4d68f4 runs qoder-runtime@sha256:b0ee1bc8…; reading it from the cluster means a
# re-deployed org never leaves this manifest pointing at an old digest.
#
# Usage:
#   bash fleet-local/scripts/kagent-sandbox-local.sh              # public repo, org 1e4d68f4
#   GIT_URL=https://github.com/you/repo.git GIT_REF=main \
#     bash fleet-local/scripts/kagent-sandbox-local.sh
#   GIT_URL=https://github.com/you/private.git GIT_TOKEN=ghp_xxx \
#     bash fleet-local/scripts/kagent-sandbox-local.sh
#   ORG_ID=<uuid> SANDBOX_IMAGE=<ref> WORKER_POOL=<pool> bash fleet-local/scripts/kagent-sandbox-local.sh
#
# Knobs (env): KUBE_CONTEXT, NAMESPACE, ORG_ID, HARNESS, MODEL_CONFIG, SANDBOX_IMAGE,
#              WORKER_POOL, SNAPSHOT, GIT_URL, GIT_REF, GIT_TOKEN, APPLY=0 (render only),
#              DESTROY=1 (delete the sandbox objects and exit).
set -euo pipefail

SD="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(cd "$SD/../.." && pwd)"
CTX="${KUBE_CONTEXT:-kind-flexprice-local}"
ORG="${ORG_ID:-1e4d68f4-4434-43f0-a970-4634fcde0723}"
SHORT="${ORG:0:8}"
NS="${NAMESPACE:-tenant-common}"
HARNESS="${HARNESS:-harness-qoder-${SHORT}}"
MODEL_CONFIG="${MODEL_CONFIG:-model-qoder-${SHORT}}"
SANDBOX_POOL="${SANDBOX_POOL:-pool-sandbox-${SHORT}}"
# The golden-snapshot actor (cpu 1000m / mem 1Gi) needs a worker with room; a single-replica
# pool intermittently reports "no worker has room for the actor" while its one pod is busy.
# 2 keeps the SandboxTemplate able to compile. Override with SANDBOX_POOL_REPLICAS on a busy cluster.
SANDBOX_POOL_REPLICAS="${SANDBOX_POOL_REPLICAS:-2}"
# The controller's config.sandboxes.guestImage ships empty (the chart has no packaged
# default), and SandboxTemplate compile rejects an empty OR tag-pinned guest. This is the
# kagent 1.0.0 sandbox-guest digest, matching the controller release. Override if you mirror
# registries.
SANDBOX_GUEST_IMAGE="${SANDBOX_GUEST_IMAGE:-ghcr.io/kagent-dev/kagent/sandbox-guest@sha256:354825706868fc4d39300fe7795f4fa04d1eb53c3c93fb5b65b5da76f8222db7}"
GIT_URL="${GIT_URL:-https://github.com/octocat/Hello-World.git}"
GIT_REF="${GIT_REF:-HEAD}"
GIT_TOKEN="${GIT_TOKEN:-}"
TEMPLATE="$ROOT/fleet-local/deploy/kagent-sandbox/sandbox-git.yaml"
BUILD_DIR="$ROOT/fleet-local/build/kagent-sandbox"
RENDERED="$BUILD_DIR/sandbox-git.local.yaml"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31mxx %s\033[0m\n' "$*" >&2; exit 1; }
kc()   { kubectl --context "$CTX" "$@"; }

command -v kubectl >/dev/null || die "kubectl not on PATH"
kc get ns "$NS" >/dev/null 2>&1 || die "namespace '$NS' not found on context '$CTX' (is the kind cluster up / run fleet-local setup?)"

# --- verify CRDs the demo needs -------------------------------------------------
for crd in sandboxtemplates.api.kagent.dev egresspolicies.api.kagent.dev; do
  kc get crd "$crd" >/dev/null 2>&1 || die "CRD $crd missing — kagent (setup step 7) not installed on $CTX"
done
if ! kc get crd sandboxtemplates.api.kagent.dev -o yaml | grep -q 'workspace:'; then
  # Not a broken install: spec.workspace.repositories ships in kagent v1.1.0 (PR #3345, 2026-12-18)
  # and this fleet pins chart 1.0.0 / kagent-crds 1.0.1. The CRD is a structural schema with no
  # x-kubernetes-preserve-unknown-fields, so a workspace block is PRUNED at apply, not rejected --
  # kubectl reports success and the sandbox boots with an empty /data/workspace.
  warn "SandboxTemplate CRD has no spec.workspace (needs kagent >= 1.1.0, pinned 1.0.0): using the runtime-clone path. This is expected on this cluster."
fi

# --- resolve values from the org's existing qoder Harness -----------------------
if ! kc -n "$NS" get harness "$HARNESS" >/dev/null 2>&1; then
  # fall back to any namespace that carries this org's qoder harness
  found="$(kc get harness -A -o json 2>/dev/null \
    | python3 -c 'import json,sys
for h in json.load(sys.stdin).get("items",[]):
    if h["metadata"]["name"]=="'"$HARNESS"'":
        print(h["metadata"]["namespace"]); break' )"
  [ -n "$found" ] && { NS="$found"; warn "harness not in default ns; using $NS"; } \
                  || die "harness '$HARNESS' not found anywhere on $CTX — set HARNESS= or ORG_ID= (expected qoder org on tenant-common)"
fi
[ -n "${SANDBOX_IMAGE:-}" ] || SANDBOX_IMAGE="$(kc -n "$NS" get harness "$HARNESS" -o jsonpath='{.spec.workload.image}')"
[ -n "${WORKER_POOL:-}" ]   || WORKER_POOL="$(kc -n "$NS" get harness "$HARNESS" -o jsonpath='{.spec.substrate.workerPoolRef.name}')"
[ -n "${SNAPSHOT:-}" ]      || SNAPSHOT="$(kc -n "$NS" get harness "$HARNESS" -o jsonpath='{.spec.substrate.snapshotPolicy.location}')"
[ -n "$SANDBOX_IMAGE" ] || die "could not read workload.image from $NS/$HARNESS — set SANDBOX_IMAGE="
[ -n "$WORKER_POOL" ]   || die "could not read workerPoolRef from $NS/$HARNESS — set WORKER_POOL="
[ -n "$SNAPSHOT" ]      || die "could not read snapshotPolicy.location from $NS/$HARNESS — set SNAPSHOT="
SNAPSHOT="${SNAPSHOT%/}/"   # Substrate appends below this root; keep exactly one trailing slash

# --- pin the sandbox pool's guest (worker) image by sha256 digest ----------------
# WORKER_POOL above is the SOURCE pool (read its config); the demo applies to a new
# digest-pinned pool. SandboxTemplate compile rejects a tag, so resolve the running
# image's digest from a live pod's imageID, else crane/skopeo.
guest_raw="$(kc -n "$NS" get workerpool "$WORKER_POOL" -o jsonpath='{.spec.workerImage}')"
[ -n "$guest_raw" ] || die "source pool $NS/$WORKER_POOL has no spec.workerImage — set GUEST_IMAGE= to a @sha256-pinned ref"
SANDBOX_SA="$(kc -n "$NS" get workerpool "$WORKER_POOL" -o jsonpath='{.spec.template.serviceAccountName}')"
SANDBOX_CLASS="$(kc -n "$NS" get workerpool "$WORKER_POOL" -o jsonpath='{.spec.sandboxClasses[0].name}')"
SANDBOX_CONFIG="$(kc -n "$NS" get workerpool "$WORKER_POOL" -o jsonpath='{.spec.sandboxClasses[0].configRef.name}')"
SANDBOX_SA="${SANDBOX_SA:-sa-common}"; SANDBOX_CLASS="${SANDBOX_CLASS:-gvisor}"; SANDBOX_CONFIG="${SANDBOX_CONFIG:-gvisor-default}"

if [ -n "${GUEST_IMAGE:-}" ]; then
  : # explicit override wins
elif printf '%s' "$guest_raw" | grep -q '@sha256:'; then
  GUEST_IMAGE="$guest_raw"
else
  guest_repo="$(printf '%s' "$guest_raw" | sed -E 's#:[^/:]+$##')"   # strip trailing :tag
  GUEST_IMAGE="$(kc get pods -A -o json 2>/dev/null | python3 -c '
import json,sys
repo=sys.argv[1]
for p in json.load(sys.stdin).get("items",[]):
    for cs in (p["status"].get("containerStatuses") or []):
        iid=cs.get("imageID","")
        if iid.startswith(repo+"@sha256:"):
            print(iid); sys.exit()
' "$guest_repo")"
  [ -n "$GUEST_IMAGE" ] || { command -v crane >/dev/null 2>&1 && d="$(crane digest "$guest_raw" 2>/dev/null)" && GUEST_IMAGE="${guest_repo}@${d}"; }
  [ -n "$GUEST_IMAGE" ] || die "cannot resolve a sha256 digest for '$guest_raw' (no running pod, no crane). Set GUEST_IMAGE=ghcr.io/…@sha256:…"
fi

say "org=$ORG ns=$NS"
say "image=$SANDBOX_IMAGE"
say "pool=$WORKER_POOL (source)  snapshot=$SNAPSHOT  model=$MODEL_CONFIG"
say "sandbox-pool=$SANDBOX_POOL  guest=$GUEST_IMAGE (pinned)"
say "repo=$GIT_URL  ref=$GIT_REF  $( [ -n "$GIT_TOKEN" ] && echo 'PRIVATE (token supplied)' || echo 'public' )"

# --- destroy path ---------------------------------------------------------------
if [ "${DESTROY:-0}" = "1" ]; then
  say "destroying sandbox demo objects in $NS"
  kc -n "$NS" delete agent "code-runner-qoder-${SHORT}" \
     sandboxtemplate "repo-qoder-${SHORT}" \
     workerpool "$SANDBOX_POOL" \
     egresspolicy "egress-git-${SHORT}" \
     remotemcpserver kagent-api --ignore-not-found
  [ -n "$GIT_TOKEN" ] && kc -n "$NS" delete secret "git-token-${SHORT}" --ignore-not-found
  say "DESTROY OK"
  exit 0
fi

# --- build the injected YAML blocks ---------------------------------------------
# Egress destinations for the git host(s). GitHub needs the fetch/objects hosts too.
# For a private repo the primary host carries an `Authorization: Basic` grant sourced from
# the git-token secret; the actor egress injects it outside the sandbox, so the clone URL
# the agent runs stays token-free.
git_host="$(printf '%s' "$GIT_URL" | sed -E 's#https?://([^/]+)/.*#\1#')"
case "$git_host" in
  github.com) hosts="github.com api.github.com codeload.github.com objects.githubusercontent.com" ;;
  *)          hosts="$git_host" ;;
esac
AUTH_BLOCK=""
if [ -n "$GIT_TOKEN" ]; then
  AUTH_BLOCK="
      authentication:
        header: authorization
        prefix: \"Basic \"
        secretKeyRef:
          name: git-token-${SHORT}
          key: basic"
fi
EGRESS_DESTS=""
for h in $hosts; do
  if [ "$h" = "$git_host" ] && [ -n "$GIT_TOKEN" ]; then
    EGRESS_DESTS+="    - origin: https://${h}${AUTH_BLOCK}"$'\n'
  else
    EGRESS_DESTS+="    - origin: https://${h}"$'\n'
  fi
done

# Extra agent egress: reuse the org's otel policy only if it exists (the harness may
# advertise the collector endpoint; a policy nothing references is a dead credential grant).
AGENT_EXTRA_EGRESS=""
if kc -n "$NS" get egresspolicy "egress-otel-${SHORT}" >/dev/null 2>&1; then
  AGENT_EXTRA_EGRESS="    - name: egress-otel-${SHORT}"
fi

# --- render ---------------------------------------------------------------------
mkdir -p "$BUILD_DIR"
GIT_URL_E="$GIT_URL" GIT_REF_E="$GIT_REF" SANDBOX_IMAGE_E="$SANDBOX_IMAGE" \
WORKER_POOL_E="$WORKER_POOL" SNAPSHOT_E="$SNAPSHOT" MODEL_CONFIG_E="$MODEL_CONFIG" \
HARNESS_E="$HARNESS" NS_E="$NS" SHORT_E="$SHORT" \
SANDBOX_POOL_E="$SANDBOX_POOL" GUEST_IMAGE_E="$GUEST_IMAGE" SANDBOX_SA_E="$SANDBOX_SA" \
SANDBOX_CLASS_E="$SANDBOX_CLASS" SANDBOX_CONFIG_E="$SANDBOX_CONFIG" SANDBOX_POOL_REPLICAS_E="$SANDBOX_POOL_REPLICAS" \
EGRESS_DESTS_E="$EGRESS_DESTS" AGENT_EXTRA_EGRESS_E="$AGENT_EXTRA_EGRESS" \
python3 - "$TEMPLATE" "$RENDERED" <<'PY'
import os, sys
src, dst = sys.argv[1], sys.argv[2]
text = open(src).read()
sub = {
    "__NS__": os.environ["NS_E"],
    "__ORG_SHORT__": os.environ["SHORT_E"],
    "__SANDBOX_IMAGE__": os.environ["SANDBOX_IMAGE_E"],
    "__WORKER_POOL__": os.environ["WORKER_POOL_E"],
    "__SANDBOX_POOL__": os.environ["SANDBOX_POOL_E"],
    "__SANDBOX_POOL_REPLICAS__": os.environ["SANDBOX_POOL_REPLICAS_E"],
    "__GUEST_IMAGE__": os.environ["GUEST_IMAGE_E"],
    "__SANDBOX_SA__": os.environ["SANDBOX_SA_E"],
    "__SANDBOX_CLASS__": os.environ["SANDBOX_CLASS_E"],
    "__SANDBOX_CONFIG__": os.environ["SANDBOX_CONFIG_E"],
    "__SNAPSHOT__": os.environ["SNAPSHOT_E"],
    "__MODEL_CONFIG__": os.environ["MODEL_CONFIG_E"],
    "__HARNESS__": os.environ["HARNESS_E"],
    "__GIT_URL__": os.environ["GIT_URL_E"],
    "__GIT_REF__": os.environ["GIT_REF_E"],
    "__EGRESS_DESTS__": os.environ["EGRESS_DESTS_E"].rstrip("\n"),
    "__AGENT_EXTRA_EGRESS__": os.environ["AGENT_EXTRA_EGRESS_E"],
}
for k, v in sub.items():
    text = text.replace(k, v)
open(dst, "w").write(text if text.endswith("\n") else text + "\n")
PY
say "rendered -> $RENDERED"

if [ "${APPLY:-1}" = "0" ]; then
  warn "APPLY=0 — rendered only, nothing applied. Inspect: $RENDERED"
  exit 0
fi

# --- optional private-repo secret (egress-injected, never in the sandbox env) ----
if [ -n "$GIT_TOKEN" ]; then
  say "creating git credential secret (private repo; injected by egress, kept out of the workload env)"
  basic_b64="$(printf '%s' "x-access-token:${GIT_TOKEN}" | base64 | tr -d '\n')"
  kc -n "$NS" create secret generic "git-token-${SHORT}" \
    --from-literal=basic="$basic_b64" --dry-run=client -o yaml | kc apply -f -
  unset basic_b64
fi

# --- ensure the controller has a pinned sandbox guest image ---------------------
# Root cause of "sandbox workload and guest images must be pinned": the chart installs
# config.sandboxes.guestImage empty, so NO SandboxTemplate can compile until it is set to a
# digest. Idempotent; restarts the controller only when the value actually changes.
say "ensuring kagent-controller sandboxes.guestImage is digest-pinned"
ctrl_cfg="$(kc -n kagent get cm kagent-controller -o jsonpath='{.data.controller\.yaml}')"
if printf '%s' "$ctrl_cfg" | grep -qF "guestImage: ${SANDBOX_GUEST_IMAGE}"; then
  say "controller guestImage already pinned"
else
  patched_cfg="$(printf '%s' "$ctrl_cfg" | python3 -c '
import sys, re
g = sys.argv[1]
s = sys.stdin.read()
if re.search(r"(?m)^\s*guestImage:", s):
    s = re.sub(r"(?m)^(\s*guestImage:).*$", lambda m: m.group(1) + " \"" + g + "\"", s, count=1)
else:
    s = s.replace("\nsandboxes:", "\nsandboxes:\n  guestImage: \"%s\"" % g, 1)
sys.stdout.write(s)' "$SANDBOX_GUEST_IMAGE")"
  patch_json="$(printf '%s' "$patched_cfg" | python3 -c 'import json,sys; print(json.dumps({"data":{"controller.yaml":sys.stdin.read()}}))')"
  kc -n kagent patch cm kagent-controller --type merge -p "$patch_json" >/dev/null
  say "guestImage set; restarting kagent-controller (brief, agents reconcile back)"
  kc -n kagent rollout restart deploy/kagent-controller >/dev/null
  kc -n kagent rollout status deploy/kagent-controller --timeout=4m
fi

# --- apply ----------------------------------------------------------------------
say "applying"
kc apply -f "$RENDERED"

# --- wait for SandboxTemplate Ready --------------------------------------------
TPL="repo-qoder-${SHORT}"
say "waiting for SandboxTemplate $NS/$TPL to report Ready"
if kc -n "$NS" wait --for=condition=Ready "sandboxtemplate/$TPL" --timeout=180s 2>/dev/null; then
  say "SandboxTemplate Ready"
else
  warn "not Ready within 180s — current conditions:"
  kc -n "$NS" get sandboxtemplate "$TPL" \
    -o jsonpath='{range .status.conditions[*]}{.type}={.status} ({.reason}: {.message}){"\n"}{end}' 2>&1 || true
  warn "common causes: worker image lacks git, snapshot root unreachable, pool not RESOLVED. Check: kc -n $NS get workerpool $WORKER_POOL -o wide"
fi

# Show egress admission separately (Ready stays True even if a grant was rejected).
kc -n "$NS" get sandboxtemplate "$TPL" \
  -o jsonpath='{range .status.conditions[?(@.type=="EgressPoliciesApplied")]}EgressPoliciesApplied={.status} ({.reason}){"\n"}{end}' 2>&1 || true

say "DONE — objects in $NS:"
kc -n "$NS" get remotemcpserver kagent-api 2>&1 || true
kc -n "$NS" get workerpool "$SANDBOX_POOL" 2>&1 || true
kc -n "$NS" get sandboxtemplate "repo-qoder-${SHORT}" 2>&1 || true
kc -n "$NS" get agent "code-runner-qoder-${SHORT}" 2>&1 || true

cat <<EOF

Next — drive the agent (it creates a sandbox, clones $GIT_URL, runs code, deletes the sandbox).
Full procedure, the trusted-proxy JWT, and the known local tool-binding caveat are in
docs/KAGENT_SANDBOX_LOCAL.md. Summary:

  # 1) reach the controller's MCP + API
  kubectl --context $CTX -n kagent port-forward svc/kagent-controller 8083:8083 &

  # 2) this controller runs server.auth.mode=trusted-proxy, so /mcp needs a forwarded
  #    JWT carrying the email claim (alg:none is accepted over loopback; YOU are the proxy)
  JWT=\$(python3 -c 'import base64,json,time;b=lambda o:base64.urlsafe_b64encode(json.dumps(o,separators=(",",":")).encode()).rstrip(b"=").decode();print(b({"alg":"none","typ":"JWT"})+"."+b({"email":"admin@example.com","exp":int(time.time())+3600})+".")')

  # 3) create_session — agent as an OBJECT; args live under params.arguments
  curl -s -X POST http://localhost:8083/mcp -H 'content-type: application/json' \\
    -H 'accept: application/json, text/event-stream' -H "authorization: Bearer \$JWT" \\
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_session","arguments":{"agent":{"name":"code-runner-qoder-${SHORT}","namespace":"${NS}"}}}}'
  #    -> returns a session_id STRING; pass it to invoke_agent (string, not object), e.g.
  #    message "clone the repo and print the checked-out commit, then run main.py if present"

Or drive it from the kagent UI forwarded to namespace ${NS} (the UI carries the caller creds).

Tear it down with:  DESTROY=1 bash $0
EOF
