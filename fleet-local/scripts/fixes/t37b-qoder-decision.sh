#!/usr/bin/env bash
# T-37b: the qoder half of the decision hook — the catalog row, the org's selection, the rendered
# subAgent binding, and one real turn that leaves a row behind. Run t37 first: this script wires an
# agent to a decision MCP that must already answer.
#
# What it changes, and why the steps are in this order:
#   1) cm/fleet-bff-config gains the qoder-decision row and the BFF image gains the code that reads
#      decisionHook. Both are needed before ANY render: the render runs INSIDE the BFF pod (t26
#      calls dist/tools/render-tenant-values.js), so a host-side commit is invisible to the cluster
#      until the image is rebuilt.
#   2) orgs.agent_ids += 'qoder-decision'. agent_ids is a RESTRICTION, which is what makes step 1
#      safe to run fleet-wide: a row no org selects renders nothing anywhere.
#   3) t26 (ORG_FILTER-scoped) for the LiteLLM team+key grant of the laya-decision alias, then
#      t36-harness-keys for the render itself — qoder is a BYO runtime, and t26 never renders those
#      objects, so it alone would upgrade a tenant that still has no decision binding. t36 owns the
#      merge-not-replace of the release values, the helm pre-flight and upgrade. Re-implementing
#      either here would be a second path past the control plane, and second paths are how tenants
#      end up holding values helm never wrote.
#   4) the rendered objects are asserted from the CLUSTER, not from the values file. The bug this
#      guards is the values flag, the specialist template, and the binding's templateRef being three
#      spellings of one intent that can disagree.
#   5) one headless turn on the new Agent, verified by a NEW agent_answers row rather than by the
#      reply text: a model can print "ship" without ever calling the tool.
#
# Usage: bash scripts/fixes/t37b-qoder-decision.sh
#        KCTX=<ctx> ORG_NAME=qoder ROW=qoder-decision SKIP_BFF=1 SKIP_PROBE=1 WIRE=<messages|responses>
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# The control plane's own renderer, run where its config lives (t26/t36 call it the same way).
RENDER_TOOL=/app/apps/control-plane/dist/tools/render-tenant-values.js
# shellcheck source=./_naming.sh
. "$(dirname "$0")/_naming.sh"
# shellcheck source=./_catalog.sh
. "$(dirname "$0")/_catalog.sh"

ORG_NAME=${ORG_NAME:-qoder}
ROW=${ROW:-qoder-decision}
# The LiteLLM alias from names.ts LITELLM_LAYA_MODEL. Spelled again here because a check script
# that imports the constant would have to build TypeScript; the test in
# apps/control-plane/test/chart-decision.test.ts is what keeps the two in step.
LAYA_ALIAS=${LAYA_ALIAS:-laya-decision}

# shellcheck source=./_fleetdb.sh
. "$(dirname "$0")/_fleetdb.sh"

ORG_ID=$(fp "select id from orgs where name='$ORG_NAME' or slug='$ORG_NAME' limit 1;")
[ -n "$ORG_ID" ] || { echo "no org '$ORG_NAME' in fleet_control" >&2; exit 1; }
PROJ=$(fp "select p.id||'|'||p.slug||'|'||coalesce(p.agent_namespace,'') from orgs o join projects p on p.org_id=o.id
            where o.id='$ORG_ID' order by p.created_at limit 1;")
[ -n "$PROJ" ] || { echo "org $ORG_NAME has no project row — onboard it first" >&2; exit 1; }
PROJ_SLUG=$(cut -d'|' -f2 <<<"$PROJ"); PROJ_NS=$(cut -d'|' -f3 <<<"$PROJ")
DEDICATED=$(fp "select dedicated_pool from orgs where id='$ORG_ID';")
ORG_SLUG=$(fp "select slug from orgs where id='$ORG_ID';")
PROJ_ID=$(cut -d'|' -f1 <<<"$PROJ")
resolve_tenant_names "$ORG_ID" "$ORG_SLUG" "$DEDICATED" "$PROJ_SLUG" "$PROJ_NS"
NS=$TENANT_NS
DEC_TEMPLATE=$(tenant_template "$ROW")
SPECIALIST=$(tenant_obj template decision-specialist)
DEC_MCP=$(tenant_mcp decision)
DEC_AGENT=$(tenant_agent "$ROW")
echo "== org $ORG_NAME ($ORG_ID) — mode $TENANT_MODE, ns $NS =="
echo "   agent=$DEC_AGENT  template=$DEC_TEMPLATE  specialist=$SPECIALIST  mcp=$DEC_MCP"

if [ -z "${SKIP_BFF:-}" ]; then
  echo "== 1) catalog row + BFF image =="
  # 50-bff-spa.sh applies deploy/bff/configmap.yaml AND rebuilds/reloads the image, so one call
  # covers both halves of "the render tool sees the flag".
  bash "$ROOT/scripts/50-bff-spa.sh"
fi

# Fail here rather than after a helm upgrade that renders the old shape: the pod's catalog is what
# every step below assumes. t36 renders from the same config but reads config.modelCatalog, which is
# FLEET_MODELS plus the BYO rows a pinned image brings — so the check mirrors that: the hook row must
# be present either in the pod's catalog or as a BYO runtime row the deployment actually carries.
CATALOG=$(k -n fleet-system exec -i deploy/fleet-bff -- node "$RENDER_TOOL" <<< '{"deployCatalog":true}')
# BYO_RUNTIMES comes from _catalog.sh, the tested bash mirror of packages/shared's constant — the
# image has no importable @fleet-local path to read it from.
jq -e --arg id "$ROW" --argjson byo "$BYO_RUNTIMES" '
  (map(select(.id == $id)) | first) as $row |
  ($row != null) and ($row.decisionHook == true) and (($byo | index($row.runtime // "")) != null)' \
  <<<"$CATALOG" >/dev/null || {
  echo "the running BFF's catalog has no \"$ROW\" row with decisionHook on a byo runtime — cm/fleet-bff-config and the image must BOTH carry it" >&2
  exit 1
}
echo "  catalog carries $ROW with decisionHook=true"
# The row is DATA and the hook is CODE, and they deploy separately: cm/fleet-bff-config can carry
# qoder-decision while the running image predates decisionHook entirely (it happens the moment
# another worktree rebuilds fleet-bff:local — the tag is shared). That failure is silent: the
# renderer just omits the specialist, the MCP and the binding, and the upgrade "succeeds".
# So ask the pod to render the hook row alone and require the three objects it must produce.
PROBE=$(k -n fleet-system exec -i deploy/fleet-bff -- node "$RENDER_TOOL" <<< "$(jq -cn --arg orgId "$ORG_ID" --arg orgSlug "$ORG_SLUG" --arg projectId "$PROJ_ID" --arg projectSlug "$PROJ_SLUG" --arg row "$ROW" '{orgId:$orgId,orgSlug:$orgSlug,projectId:$projectId,projectSlug:$projectSlug,dedicatedPool:false,agentIds:[$row]}')")
jq -e --arg row "$ROW" '
  ([.mcp[].name] | index("decision")) != null and
  ([.templates[].name] | index("decision-specialist")) != null and
  ([.templates[] | select(.name == ($row + "-coding")) | .subAgents[0].template] | index("decision-specialist")) != null' \
  <<<"$PROBE" >/dev/null || {
  echo "FAIL: the running image renders NO decision hook for $ROW — fleet-bff:local predates tenant-values' decisionOn. Rebuild from this worktree (drop SKIP_BFF) before continuing." >&2
  exit 1
}
echo "  the running image renders the specialist, the MCP and the binding"

echo "== 2) orgs.agent_ids += $ROW =="
fp "update orgs set agent_ids = array_append(agent_ids, '$ROW')
      where id = '$ORG_ID' and not ('$ROW' = any (agent_ids)) returning 1;" >/dev/null || true
echo "  selected: $(fp "select array_to_string(agent_ids, ',') from orgs where id='$ORG_ID';")"

echo "== 3) LiteLLM grant, then the render that includes the BYO half =="
# Two scripts, because no one of them writes both halves. t26 owns the team+key model lists — its
# LMODELS comes from litellmModelList(), which is the hook-aware spelling that adds `laya-decision`
# to the tenant key; without it the decision leg would dial Laya's in-cluster URL past the metering,
# the budget and the trace. It deliberately renders with excludeByo:true, and qoder IS a byo runtime
# — so a t26-only run leaves this org exactly as it found it and step 4 would assert against objects
# that were never created. t36-harness-keys is the script that does own that half: it renders
# excludeByo:false, keeps a harness image pin the release already carries, merges over
# `helm get values`, pre-flights with helm template, upgrades, waits, and rolls back on a stuck Agent.
# ORG_FILTER matches o.slug; with uuid slugs the slug IS the org id, so it is read back, never
# assumed from ORG_NAME.
ORG_SLUG=$(fp "select slug from orgs where id='$ORG_ID';")
ORG_FILTER="$ORG_SLUG" bash "$ROOT/scripts/fixes/t26-tenant-model-catalog.sh"
ORG_FILTER="$ORG_SLUG" bash "$ROOT/scripts/fixes/t36-harness-keys.sh"

echo "== 4) what the cluster actually holds =="
k -n "$NS" get remotemcpserver "$DEC_MCP" \
  -o jsonpath='  RemoteMCPServer {.metadata.name} → {.spec.url} ({.spec.protocol}){"\n"}'
# The delegation, read off the parent — a flag that never reached spec.tools is the failure this
# whole script exists to catch, and the values file would happily claim it did.
k -n "$NS" get agenttemplate "$DEC_TEMPLATE" -o json |
  jq -er '.spec.tools[] | select(.subAgent) | "  subAgent \(.subAgent.name) → templateRef \(.subAgent.templateRef.name)"' |
  { grep -q "$SPECIALIST" && echo "  binding points at $SPECIALIST" || { echo "FAIL: $DEC_TEMPLATE has no subAgent binding on $SPECIALIST" >&2; exit 1; }; }
# No ModelConfig on the specialist: a subagent is compiled into its PARENT's runtime, and a BYO
# parent takes its model from the CLI env — an unreferenced ModelConfig would be a dead credential
# surface, which is the same reason the chart refuses an unreferenced egress.
if k -n "$NS" get agenttemplate "$SPECIALIST" -o json | jq -e '.spec | has("modelConfig") | not' >/dev/null; then
  echo "  $SPECIALIST carries no ModelConfig (as intended)"
else
  echo "FAIL: $SPECIALIST has a spec.modelConfig" >&2; exit 1
fi
# And the specialist is not addressable: an Agent on it would open a second WorkerPool subscription
# for an agent nobody dials.
if k -n "$NS" get agent -o json | jq -e --arg t "$SPECIALIST" \
     'any(.items[]; .spec.template.ref.name == $t)' >/dev/null; then
  echo "FAIL: an Agent is bound to $SPECIALIST" >&2; exit 1
else
  echo "  no Agent is bound to the specialist (as intended)"
fi
# The tenant key must be able to NAME the alias, or the decision leg dials Laya's in-cluster URL
# past the metering, the budget and the trace. The key travels on stdin, exactly as in t26: argv
# would put a live credential in the pod's process list.
k -n "$NS" get secret "$TENANT_SECRET" -o jsonpath='{.data.key}' | base64 -d | tr -d '\n' |
k -n fleet-system exec -i deploy/fleet-bff -- node -e '
  const [alias] = process.argv.slice(1);
  const token = require("fs").readFileSync(0, "utf8").trim();
  const base = process.env.LITELLM_URL || "http://litellm.litellm.svc.cluster.local:4000";
  (async () => {
    if (!token) return console.log("  WARN: empty tenant key secret (grant not verified)");
    const r = await fetch(base + "/key/info?key=" + encodeURIComponent(token),
                          { headers: { Authorization: "Bearer " + process.env.LITELLM_MASTER_KEY } });
    if (!r.ok) return console.log("  WARN: /key/info -> " + r.status + " (grant not verified)");
    const info = (await r.json()).info ?? {};
    console.log((info.models ?? []).includes(alias)
      ? "  the tenant key grants " + alias
      : "  FAIL: the tenant key does not grant " + alias + " — it holds " + (info.models ?? []).join(","));
    process.exit((info.models ?? []).includes(alias) ? 0 : 1);
  })().catch((e) => { console.log("  WARN: key/info unreadable: " + String(e).slice(0, 160)); });
' "$LAYA_ALIAS"

# The last hop is the harness IMAGE, and no CR assertion above can see it: a bound RemoteMCPServer
# is discovered by kagent and reported Accepted=True even when the qoder adapter predates the
# http_tools → --mcp-config bridge (5121c817), because the CLI never gets a server to register.
# So compare what the tenant runs against what the control plane renders. A drift here is silent in
# every other assertion in this script.
HARNESS_IMG=$(k -n "$NS" get harness "$(tenant_harness qoder)" -o jsonpath='{.spec.workload.image}')
PIN_IMG=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.QODER_RUNTIME_IMAGE}' | tr -d '\n\r')
if [ "$HARNESS_IMG" = "$PIN_IMG" ]; then
  echo "  harness $(tenant_harness qoder) runs the pinned image"
else
  echo "  NOTE: harness runs ${HARNESS_IMG##*@} while cm/fleet-bff-config pins ${PIN_IMG##*@}."
  echo "        t36 keeps the release's own byo harness entry, so the pin does NOT propagate by itself."
  echo "        Before this probe can pass, the release values must carry the bridge build:"
  echo "          helm get values $TENANT_RELEASE -n $NS -o json | jq '.harnesses |= map(if .name==\"qoder\" then .image=\"\$PIN\" else . end)'"
fi
echo "  waiting for $DEC_AGENT to be Ready (a new Agent builds its substrate golden snapshot)"
k -n "$NS" wait --for=condition=Ready "agent/$DEC_AGENT" --timeout=900s

if [ -n "${SKIP_PROBE:-}" ]; then
  echo "T37b OK (probe skipped) — $DEC_AGENT is Ready with the decision delegation"
  exit 0
fi

echo "== 5) one real turn, verified by the row it writes =="
BEFORE=$(fp "select count(*) from agent_answers;")
# The tool is named in the prompt for the same reason t35 names render_choices: a model that HAS a
# tool still has to be asked to use it for the probe to be about the wiring.
#
# Spelled as the CLI registers it, which is NOT the CR name: the qoder adapter (go/harness/qoder
# /config/config.go mcpConfigArgs) names a bridged server by the URL's first DNS label because the
# ADK bundle carries no server name. So `mcp-decision-1e4d68f4` reaches qodercli as
# `mcp__decision-mcp__decide_and_store`. Reading the label off the RemoteMCPServer rather than
# hardcoding it keeps this probe honest about what the harness was actually handed.
SERVER_LABEL=$(k -n "$NS" get remotemcpserver "$DEC_MCP" -o jsonpath='{.spec.url}' |
  sed -E 's#^[a-z]+://##; s#[:/].*##; s#\..*##')
NS="$NS" EXPECT=T37-DECISION-OK WIRE="${WIRE:-messages}" \
  PROMPT="Call the tool named mcp__${SERVER_LABEL}__decide_and_store exactly once with question \"Ship this patch now, or hold it for review?\" and choices [\"ship\",\"hold\"]. Do not answer from your own judgement and do not use Bash or Write to reach the tool. Read the answer from the tool result. Then reply with exactly: T37-DECISION-OK" \
  bash "$ROOT/scripts/fixes/t28-claude-harness-probe.sh" "$DEC_AGENT"
AFTER=$(fp "select count(*) from agent_answers;")
echo "  agent_answers rows: $BEFORE → $AFTER"
fp "select id, coalesce(org_id,'(none)') as org, session_id, question, answer, decision->>'route' as route, created_at \
      from agent_answers order by created_at desc limit 3;"
[ "$AFTER" -gt "$BEFORE" ] || {
  echo "FAIL: the turn completed but wrote nothing. Suspect, in order: the harness image predates the"
  echo "      qoder MCP bridge (see the NOTE above — the CLI is started with no --mcp-config, so the"
  echo "      tool exists in kagent and nowhere else); the subAgent binding never reached spec.tools;"
  echo "      the actor pod cannot reach decision-mcp.kagent:8000 (NetworkPolicy); DATABASE_URL or"
  echo "      agent_answers is missing." >&2
  exit 1
}
echo "T37b OK — $DEC_AGENT delegates to $SPECIALIST and the answer is in agent_answers"
echo "Browser path: pick \"$ROW\" for org $ORG_NAME in the agent picker, or dial"
echo "  POST /agents/$NS/$DEC_AGENT (A2A) — the same address t28 used."
