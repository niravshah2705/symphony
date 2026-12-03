#!/usr/bin/env bash
# T-26 (P6+P7+P8): upgrade EXISTING tenant releases to the per-model catalog
# (one ModelConfig/AgentTemplate/Agent per FLEET_MODELS entry, plus the P7
# claude-harness / P8 codex-harness for runtime:"claude"/"codex" entries)
# without walking the browser
# wizard again. Mirrors apps/control-plane/src/onboarding/steps/workflow.ts
# values exactly (that file stays canonical for NEW orgs).
#
# Names come from scripts/fixes/_naming.sh, the bash mirror of onboarding/names.ts,
# so one run reaches a legacy org (org-<slug>, <slug>-agent-<id>-worker), a shared
# org (tenant-common, agent-<id>-worker-<uuid8>) and a dedicated org (tenant-<uuid>,
# agent-<id>-worker) without a single hardcoded name.
#
# The catalog comes from scripts/fixes/_catalog.sh, the bash mirror of selectCatalog():
# orgs.agent_ids is a per-org restriction, so everything derived from the catalog is
# computed INSIDE the org loop. A global FLEET_MODELS derivation would re-add every agent
# the operator declined at create, in a namespace where it is then waited on and billed.
#
# MERGE, not mirror — the lesson t32 records in its own header. The release's current
# values are read back with `helm get values -o json` and only the names this run owns are
# replaced or pruned, so anything the control plane renders that this script does not
# build survives verbatim instead of being silently deleted by the upgrade. Ownership:
#   declined row           -> its model/template/agent (and byo harness/egress) are pruned;
#   selected kagent/claude/codex row -> replaced with what the catalog says today;
#   selected byo row       -> left exactly as the release has it: t26 cannot build a byo
#                             workload image, an egress substitution, or a Secret key
#                             reference, so qoder/deepagent/deepseek belong to
#                             t32-qoder-harness.sh and to steps/workflow.ts.
#
# What it does per org/project row in fleet_control:
#   1) LiteLLM /team/update + /key/update  -> models = the DEPLOYMENT catalog + openrouter/*
#      (the existing secret key was minted pre-P6 with just mock-gpt+claude). Deliberately
#      wider than the org's agents, matching steps/key.ts: a declined model is unreachable
#      because no Agent exists for it, and granting one later costs no LiteLLM round-trip.
#   2) helm template pre-flight, then helm upgrade <release> with the merged values
#   3) wait for every selected, non-experimental Agent Ready (substrate golden build per
#      new agent)
#   4) projects.agent_name -> the org's default model's agent (chat default)
# No credential is printed; the master key is read from the BFF pod env in-pod.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
BFF=( -n fleet-system )
BFF_TARGET=deploy/fleet-bff
# shellcheck source=./_naming.sh
. "$(dirname "$0")/_naming.sh"
# shellcheck source=./_catalog.sh
. "$(dirname "$0")/_catalog.sh"

PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }

CATALOG=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEET_MODELS}' | tr -d '\n\r')
[ -n "$CATALOG" ] || { echo "FLEET_MODELS missing from fleet-bff-config — apply deploy/bff/configmap.yaml first" >&2; exit 1; }
CHART=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.TENANT_CHART_PATH}')
SNAPSHOT_ROOT=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.SNAPSHOT_ROOT}')
SNAPSHOT_ROOT=${SNAPSHOT_ROOT:-s3://ate-snapshots}
# The shared namespace is cluster infrastructure; read which one the control plane is
# configured against rather than assuming the default it was written with.
FLEET_SHARED_NAMESPACE=${FLEET_SHARED_NAMESPACE:-$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEET_SHARED_NAMESPACE}')}
export FLEET_SHARED_NAMESPACE
LITELLM_URL=${LITELLM_URL:-http://litellm.litellm.svc.cluster.local:4000}

CLAUDE_IMAGE='ghcr.io/kagent-dev/kagent/claude-harness@sha256:bfbb526739439af92cea2282553500a3863dc66fad30838c68d57b6865e55fe4'
# P7: runtime:"claude" entries compile an Anthropic-provider ModelConfig (no
# defaultHeaders — rejected on claude; key injected as x-api-key by the egress
# gateway) and bind to the claude harness.
# P8: runtime:"codex" entries keep the OpenAI provider but MUST use
# apiFormat:responses and drop defaultHeaders (codex rejects them); the codex
# harness omits workload.image -> the release-bundled codex-harness image.
LMODELS=$(jq -c '[ .[].model, "openrouter/*" ] | unique' <<<"$CATALOG")

rows=$(fp "select o.slug||'|'||o.id||'|'||p.id||'|'||p.slug||'|'||coalesce(p.agent_namespace,'')||'|'||o.dedicated_pool||'|'||coalesce(array_to_string(o.agent_ids,','),'') from orgs o join projects p on p.org_id=o.id;")
[ -n "$rows" ] || { echo "no org/project rows — nothing to do"; exit 0; }

# ORG_FILTER=<slug> restricts the run to one tenant. With uuid slugs the slug is the org
# id, so a new-mode org is filtered by its uuid; the name is easier to read:
#   ORG_FILTER=$(fp "select slug from orgs where name='Demo';")
ORG_FILTER=${ORG_FILTER:-}
while IFS='|' read -r slug orgId projId projSlug projNs dedicated agentIds; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  resolve_tenant_names "$orgId" "$slug" "$dedicated" "$projSlug" "$projNs"
  ns=$TENANT_NS
  secret=$TENANT_SECRET
  echo "== org $slug ($ns, $TENANT_MODE) =="

  OCATALOG=$(org_catalog "$CATALOG" "$agentIds")
  # BYO_RUNTIMES lives in _catalog.sh: the byo rows are preserved, never re-derived here.
  RCATALOG=$(org_rendered "$OCATALOG")
  SEL_BYO=$(org_byo "$OCATALOG")
  echo "  catalog: $(jq -r 'map(.id) | join(",")' <<<"$OCATALOG")$( [ -z "$agentIds" ] && echo " (unrestricted: the whole catalog)" )"
  HAS_CLAUDE=$(jq -c '[ .[] | select(.runtime=="claude") ] | length > 0' <<<"$RCATALOG")
  HAS_CODEX=$(jq -c '[ .[] | select(.runtime=="codex") ] | length > 0' <<<"$RCATALOG")
  MODELS=$(jq -c '[ .[] | if .runtime=="claude" then {name:.id, provider:"Anthropic", model:.model}
                    elif .runtime=="codex" then {name:.id, provider:"OpenAI", model:.model, apiFormat:"responses", noDefaultHeaders:true}
                    else {name:.id, provider:"OpenAI", model:.model, apiFormat:"chatCompletions", stream:true} end ]' <<<"$RCATALOG")
  TMPLS=$(jq -c '[ .[] | {name:(.id+"-coding"), modelConfig:.id, description:("Fleet coding workflow ("+.label+")"), systemPrompt:"You are a concise coding agent. Plan, then act.\n", mcp:["webfetch"]} ]' <<<"$RCATALOG")
  AGENTS=$(jq -c '[ .[] | {name:(.id+"-worker"), template:(.id+"-coding"), harness:(if .runtime=="claude" then "claude" elif .runtime=="codex" then "codex" else "app" end)} ]' <<<"$RCATALOG")
  # The chat default follows the ORG's catalog, a byo row included: that Agent is in the
  # release whether or not this script is able to render it.
  DEF=$(jq -r 'map(select(.default))[0].id // .[0].id' <<<"$OCATALOG")

  # The names this run owns, per values list — see catalog_owned in _catalog.sh.
  OWNED=$(catalog_owned "$CATALOG" "$OCATALOG")

  # 1) LiteLLM team + key model lists (in-pod: keys travel only via stdin/env,
  #    never argv/logs). /key/list on this build exposes only token hashes, so
  #    the tenant key is addressed by its plaintext value from the org Secret.
  k -n "$ns" get secret "$secret" -o jsonpath='{.data.key}' | base64 -d | tr -d "\n" | \
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- node -e '
    const [base, modelsJson, teamId] = process.argv.slice(1);
    const models = JSON.parse(modelsJson);
    const token = require("fs").readFileSync(0, "utf8").trim();
    const H = { "Authorization": "Bearer " + process.env.LITELLM_MASTER_KEY, "Content-Type": "application/json" };
    const post = async (p, body) => {
      const r = await fetch(base + p, { method: "POST", headers: H, body: JSON.stringify(body) });
      const t = await r.text();
      if (!r.ok) throw new Error(p + " -> " + r.status + ": " + t.slice(0, 200));
      return JSON.parse(t);
    };
    (async () => {
      await post("/team/update", { team_id: teamId, models });
      console.log("team models updated");
      if (token) { await post("/key/update", { key: token, models }); console.log("key models updated"); }
      else console.log("WARN: empty tenant key secret (key models not touched)");
    })().catch((e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
  ' "$LITELLM_URL" "$LMODELS" "$projId"

  # 2) helm upgrade with the per-org catalog values (mirror of workflowStep). The name
  #    decorations go in as values: the chart composes every object name from
  #    tenant.namePrefix/<kind>-<name>/tenant.nameSuffix, and only shared mode
  #    carries a suffix — without it two orgs in tenant-common adopt each other.
  derived=$(jq -n --argjson models "$MODELS" --argjson tmpls "$TMPLS" --argjson agents "$AGENTS" \
    --arg ns "$ns" --arg id "$TENANT_ID" --arg snapRoot "$(tenant_snapshot_root "$SNAPSHOT_ROOT")" \
    --arg prefix "$NAME_PREFIX" --arg suffix "$NAME_SUFFIX" --arg pool "$TENANT_POOL" \
    --arg secret "$secret" --arg url "$LITELLM_URL" --arg orgId "$orgId" --arg projId "$projId" \
    --arg cimage "$CLAUDE_IMAGE" --argjson hasClaude "$HAS_CLAUDE" --argjson hasCodex "$HAS_CODEX" '{
    namespace: $ns,
    tenant: { id: $id, namePrefix: $prefix, nameSuffix: $suffix, snapshotRoot: $snapRoot },
    workerPool: { name: $pool },
    litellm: { baseUrl: ($url + "/v1"), anthropicBaseUrl: $url, apiKeySecret: $secret, apiKeySecretKey: "key" },
    models: ($models | map(if (.provider == "Anthropic") or .noDefaultHeaders then . else . + { defaultHeaders: { "x-fleet-org-id": $orgId, "x-fleet-project-id": $projId } } end)),
    harnesses: ([{ name: "app", type: "kagent", env: [
      { name: "OTEL_PROPAGATORS", value: "tracecontext,baggage" },
      { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://opentelemetry-collector.otel-system.svc.cluster.local:4318" },
      { name: "OTEL_RESOURCE_ATTRIBUTES", value: ("fleet.org_id=" + $orgId) } ] }]
      + (if $hasClaude then [{ name: "claude", type: "claude", image: $cimage, env: [
          { name: "OTEL_PROPAGATORS", value: "tracecontext,baggage" },
          { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://opentelemetry-collector.otel-system.svc.cluster.local:4318" },
          { name: "OTEL_RESOURCE_ATTRIBUTES", value: ("fleet.org_id=" + $orgId) } ] }] else [] end)
      + (if $hasCodex then [{ name: "codex", type: "codex", env: [
          { name: "OTEL_PROPAGATORS", value: "tracecontext,baggage" },
          { name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://opentelemetry-collector.otel-system.svc.cluster.local:4318" },
          { name: "OTEL_RESOURCE_ATTRIBUTES", value: ("fleet.org_id=" + $orgId) } ] }] else [] end)),
    mcp: [{ name: "webfetch", url: "http://webfetch.kagent.svc.cluster.local:8087/mcp" }],
    templates: $tmpls,
    agents: $agents,
    commonLabels: { "fleet.local/org-id": $orgId, "fleet.local/project-id": $projId }
  }')
  cur=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm get values "$TENANT_RELEASE" -n "$ns" -o json </dev/null)
  vals=$(catalog_merge "$cur" "$derived" "$OWNED")
  if [ "$(jq -r 'length' <<<"$SEL_BYO")" != "0" ]; then
    echo "  byo rows left exactly as the release has them: $(jq -r 'map(.id) | join(",")' <<<"$SEL_BYO") — sync them with scripts/fixes/t32-qoder-harness.sh (qoder) or a control-plane workflow run"
  fi
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- sh -c "cat > /tmp/t26-values.json" <<<"$vals"
  # A _helpers.tpl rejection must be loud and happen BEFORE anything mutates.
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm template "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t26-values.json >/dev/null </dev/null
  echo "  pre-flight render OK"
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm upgrade --install "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t26-values.json >/dev/null </dev/null
  echo "helm release $TENANT_RELEASE upgraded"

  # 3) every selected, non-experimental Agent Ready (first nemotron/claude golden build
  #    pulls a snapshot). Experimental rows are rendered but never waited on — exactly what
  #    steps/agent.ts does — and a declined row has no Agent to wait for.
  for m in $(jq -r '[ .[] | select(.experimental != true) ] | .[].id' <<<"$OCATALOG"); do
    k -n "$ns" wait --for=condition=Ready "agents.api.kagent.dev/$(tenant_agent "$m")" --timeout=600s
  done

  # 4) chat default follows the org's default model, or its first selected row.
  default_agent=$(tenant_agent "$DEF")
  fp "update projects set agent_name='$default_agent' where id='$projId';" >/dev/null </dev/null
  echo "projects.agent_name -> $default_agent"
done <<<"$rows"
echo "T26 OK — per-model agents live; pick the model in the chat dropdown"
