#!/usr/bin/env bash
# T-26 (P6+P7+P8): upgrade EXISTING tenant releases to the per-model catalog
# (one ModelConfig/AgentTemplate/Agent per deployment-catalog entry, plus the harness per
# runtime that catalog uses) without walking the browser
# wizard again. The values document is NOT re-derived here: it is rendered inside the BFF
# container by apps/control-plane/src/tools/render-tenant-values.ts, which calls the same
# buildTenantValues() that steps/workflow.ts calls for a new org. The jq mirror this script
# used to carry had drifted (no MCP description, its own claude digest, no byo harness), and
# a mirror is exactly how a sync run comes to disagree with onboarding.
#
# Names come from scripts/fixes/_naming.sh, the bash mirror of onboarding/names.ts,
# so one run reaches a legacy org (org-<slug>, <slug>-agent-<id>-worker), a shared
# org (tenant-common, agent-<id>-worker-<uuid8>) and a dedicated org (tenant-<uuid>,
# agent-<id>-worker) without a single hardcoded name.
#
# The DEPLOYMENT catalog is read back from the pod, not from cm/fleet-bff-config:
# withByoCatalog appends the BYO rows that a pinned <RUNTIME>_RUNTIME_IMAGE brings, and FLEET_MODELS
# is only that function's input. scripts/fixes/_catalog.sh (the bash mirror of selectCatalog)
# then narrows it per org, because orgs.agent_ids is a restriction and the merge must know which
# NAMES this run owns before it can carry everything else over. A global derivation would re-add
# every agent the operator declined at create, in a namespace where it is then waited on and
# billed.
#
# MERGE, not replace — the lesson t32 records in its own header. The release's current
# values are read back with `helm get values -o json` and only the names this run owns are
# replaced or pruned, so anything the control plane renders that this run does not ask for
# survives verbatim instead of being silently deleted by the upgrade. Ownership:
#   declined row           -> its model/template/agent (and byo harness/egress) are pruned;
#   selected kagent/claude/codex row -> replaced with what the catalog says today;
#   selected byo row       -> left exactly as the release has it. The render request carries
#                             excludeByo, so no byo harness, egress substitution or Secret key
#                             reference is emitted here even though buildTenantValues could
#                             build them: a byo row belongs to steps/workflow.ts
#                             (qoder's image and PAT seed also to t32-qoder-harness.sh), and re-stamping a
#                             running byo Harness from a sync run is how it loses a PAT seed.
#                             Consequence, learned the hard way: `kubectl patch harness …  image`
#                             is NOT a way to re-pin a live tenant. The next run of this script
#                             re-applies the release's own values and reverts the patch (and, until
#                             FORCE_CONFLICTS=1, fails on the field manager the patch left behind).
#                             Re-pin at the values level: `helm get values` → set
#                             .harnesses[] | select(.name==<runtime>).image → helm upgrade -f.
#
# What it does per org/project row in fleet_control:
#   1) LiteLLM /team/update + /key/update  -> models = the DEPLOYMENT catalog + openrouter/*
#      (the existing secret key was minted pre-P6 with just mock-gpt+claude). Deliberately
#      wider than the org's agents, matching steps/key.ts: a declined model is unreachable
#      because no Agent exists for it, and granting one later costs no LiteLLM round-trip.
#   2) render this org's values in-pod, merge them over the release's, helm template
#      pre-flight, then helm upgrade <release>
#   3) wait for every selected, non-experimental Agent Ready (substrate golden build per
#      new agent)
#   4) projects.agent_name -> the org's default model's agent (chat default)
#   5) onboarding_runs(step='agent').result_json.agentNames += the Agents this release now
#      runs, so the picker and the facade can see the rows this run added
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

RENDER_TOOL=/app/apps/control-plane/dist/tools/render-tenant-values.js
render() { k "${BFF[@]}" exec -i "$BFF_TARGET" -- node "$RENDER_TOOL"; }
# The deployment catalog comes from the control plane that will do the rendering, not from the
# configmap key: withByoCatalog appends the BYO rows a pinned image brings, so FLEET_MODELS
# alone is a list of rows this cluster does not have.
CATALOG=$(render <<< '{"deployCatalog":true}')
[ -n "$CATALOG" ] || {
  echo "the running BFF reported no catalog — is $RENDER_TOOL in the image (scripts/fixes/rebuild-bff.sh) and FLEET_MODELS set in cm/fleet-bff-config?" >&2
  exit 1
}
CHART=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.TENANT_CHART_PATH}')
# The shared namespace is cluster infrastructure; read which one the control plane is
# configured against rather than assuming the default it was written with.
FLEET_SHARED_NAMESPACE=${FLEET_SHARED_NAMESPACE:-$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEET_SHARED_NAMESPACE}')}
export FLEET_SHARED_NAMESPACE
# Only for the LiteLLM admin calls below: the values document's own litellm.baseUrl comes from
# the pod's config, and the two are the same key (LITELLM_URL) in cm/fleet-bff-config.
LITELLM_URL=${LITELLM_URL:-http://litellm.litellm.svc.cluster.local:4000}

# P7/P8 shapes — Anthropic provider for runtime:"claude", apiFormat:responses with no
# defaultHeaders for runtime:"codex" — are buildTenantValues' business now. This list is the
# LiteLLM allow-list only, which is deliberately wider than any one org's agents.
#
# It comes from names.ts litellmModelList() — the function onboarding mints with — rather than a
# jq re-spelling of it, because the list carries more than `.model` + the wildcard: a catalog row
# with decisionHook also grants the Laya alias, and a jq copy drops that grant on every run,
# sending the decision leg around the gateway it exists to be behind.
lm_models() {
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    const [catalog] = process.argv.slice(1);
    const { litellmModelList } = await import("/app/apps/control-plane/dist/onboarding/names.js");
    console.log(JSON.stringify(litellmModelList(JSON.parse(catalog))));
  ' "$1" </dev/null
}
LMODELS=$(lm_models "$CATALOG")
# A wired org needs one more grant on top of this list — its own routing pattern — so the list
# becomes per-org below rather than staying global. It is the same byokKeyGrants() onboarding
# mints with; asking the proxy rather than the database is the point, since the deployment row is
# where the fact lives.
byok_alias() {
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    const [orgId] = process.argv.slice(1);
    const { isOpenRouterWired } = await import("/app/apps/control-plane/dist/onboarding/byok.js");
    const { byokModelPrefix } = await import("/app/apps/control-plane/dist/onboarding/names.js");
    console.log((await isOpenRouterWired(orgId)) ? byokModelPrefix(orgId) : "");
  ' "$1" </dev/null
}

rows=$(fp "select o.slug||'|'||o.id||'|'||p.id||'|'||p.slug||'|'||coalesce(p.agent_namespace,'')||'|'||o.dedicated_pool||'|'||coalesce(array_to_string(o.agent_ids,','),'') from orgs o join projects p on p.org_id=o.id;")
[ -n "$rows" ] || { echo "no org/project rows — nothing to do"; exit 0; }

# ORG_FILTER=<slug> restricts the run to one tenant. With uuid slugs the slug is the org
# id, so a new-mode org is filtered by its uuid; the name is easier to read:
#   ORG_FILTER=$(fp "select slug from orgs where name='Demo';")
ORG_FILTER=${ORG_FILTER:-}
# FORCE_CONFLICTS=1 passes --force-conflicts to the upgrade. It exists for one case: a Harness
# whose `.spec.workload.image` was set with `kubectl patch` — the short path to canary a re-pinned
# BYO image without a full re-onboarding — is owned by the `kubectl-patch` field manager, so every
# later helm apply of it fails with "UPGRADE FAILED: conflict occurred while applying object …
# conflict with \"kubectl-patch\" … .spec.workload.image". Forcing hands the field back to helm,
# which is the manager that release expects. Default off: a conflict you did not cause is a fact
# worth reading, not silently overwriting. A scalar flag string, not an array: bash 3.2 expands
# an empty "${arr[@]}" under `set -u` as an unbound variable.
force_conflicts=""
[ -z "${FORCE_CONFLICTS:-}" ] || force_conflicts="--force-conflicts"
while IFS='|' read -r slug orgId projId projSlug projNs dedicated agentIds; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  resolve_tenant_names "$orgId" "$slug" "$dedicated" "$projSlug" "$projNs"
  ns=$TENANT_NS
  secret=$TENANT_SECRET
  echo "== org $slug ($ns, $TENANT_MODE) =="

  OCATALOG=$(org_catalog "$CATALOG" "$agentIds")
  # BYO_RUNTIMES lives in _catalog.sh: the byo rows are preserved, never re-derived here.
  SEL_BYO=$(org_byo "$OCATALOG")
  echo "  catalog: $(jq -r 'map(.id) | join(",")' <<<"$OCATALOG")$( [ -z "$agentIds" ] && echo " (unrestricted: the whole catalog)" )"
  # The chat default follows the ORG's catalog, a byo row included: that Agent is in the
  # release whether or not this run is allowed to render it.
  DEF=$(jq -r 'map(select(.default))[0].id // .[0].id' <<<"$OCATALOG")
  ORGMODELS=$(jq -c --arg p "$(byok_alias "$orgId")" 'if $p == "" then . else . + [$p] end' <<<"$LMODELS")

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
  ' "$LITELLM_URL" "$ORGMODELS" "$projId"

  # 2) the values document, rendered IN THE POD by the same buildTenantValues() that
  #    steps/workflow.ts runs for a new org: the model shapes, the harness set, the egress
  #    substitutions, the MCP description, the snapshot root. What stays here are the facts a
  #    database row holds (org/project ids, the slug, dedicated_pool, agent_ids).
  request=$(jq -cn --arg orgId "$orgId" --arg orgSlug "$slug" --arg projectId "$projId" \
    --arg projectSlug "$projSlug" --arg dedicated "$dedicated" --arg agentIds "$agentIds" '{
      orgId: $orgId, orgSlug: $orgSlug, projectId: $projectId, projectSlug: $projectSlug,
      dedicatedPool: ($dedicated == "t"),
      agentIds: ($agentIds | split(",") | map(select(. != ""))),
      excludeByo: true }')
  derived=$(render <<<"$request")
  # The pod derives the names inside the document and _naming.sh derives the namespace, release
  # and Secret this script points at. If the two ever disagree, the upgrade would write one
  # org's objects under another's decorations, so refuse before anything mutates.
  want_names="$ns|$NAME_PREFIX|$NAME_SUFFIX|$TENANT_POOL|$secret"
  got_names=$(jq -r '[.namespace, .tenant.namePrefix, .tenant.nameSuffix, .workerPool.name,
                      .litellm.apiKeySecret] | join("|")' <<<"$derived")
  [ "$got_names" = "$want_names" ] || {
    echo "  naming mismatch for org $slug: pod says $got_names, _naming.sh says $want_names — not upgrading" >&2
    exit 1
  }
  # The guard token before the release that references it. buildTenantValues binds the
  # claude-mem RemoteMCPServer to <secret>.MEMORY_GUARD_TOKEN, and a header pointing at a
  # key the Secret does not have fails closed at the gateway with nothing naming it. Gated
  # on the document: with memory disabled the render carries no binding, and minting a key
  # nobody references would leave a credential in the tenant Secret the operator never asked for.
  if [ "$(jq -r '[ .mcp[]? | select(.name=="claude-mem") ] | length' <<<"$derived")" != "0" ]; then
    k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
      const [orgId, projectId, namespace, secretName] = process.argv.slice(1);
      const { ensureTenantGuardToken } = await import("/app/apps/control-plane/dist/memory/tenantToken.js");
      if (!await ensureTenantGuardToken({ namespace, secretName, orgId, projectId })) {
        throw new Error("the rendered document binds the claude-mem guard, but this process has memory disabled");
      }
    ' "$orgId" "$projId" "$ns" "$secret" </dev/null
    echo "  guard token ensured in $secret"
  fi

  cur=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm get values "$TENANT_RELEASE" -n "$ns" -o json </dev/null)
  vals=$(catalog_merge "$cur" "$derived" "$OWNED")
  if [ "$(jq -r 'length' <<<"$SEL_BYO")" != "0" ]; then
    echo "  byo rows left exactly as the release has them: $(jq -r 'map(.id) | join(",")' <<<"$SEL_BYO") — sync them with scripts/fixes/t32-qoder-harness.sh (qoder) or a control-plane workflow run"
  fi
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- sh -c "cat > /tmp/t26-values.json" <<<"$vals"
  # A _helpers.tpl rejection must be loud and happen BEFORE anything mutates.
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm template "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t26-values.json >/dev/null </dev/null
  echo "  pre-flight render OK"
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm upgrade --install $force_conflicts "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t26-values.json >/dev/null </dev/null
  echo "helm release $TENANT_RELEASE upgraded"

  # 3) every selected, non-experimental Agent Ready (first nemotron/claude golden build
  #    pulls a snapshot). Experimental rows are rendered but never waited on — exactly what
  #    steps/agent.ts does — and a declined row has no Agent to wait for.
  for m in $(jq -r '[ .[] | select(.experimental != true) ] | .[].id' <<<"$OCATALOG"); do
    agent=$(tenant_agent "$m")
    # A BYO row the release already had is kept verbatim, so the org catalog can name a row
    # this release never rendered. That is a skip, not a failure — but only NotFound is: a
    # wait that expires means the Agent exists and cannot boot, which is what this step is
    # for, so it must still end the run.
    if ! k -n "$ns" get "agents.api.kagent.dev/$agent" >/dev/null 2>&1; then
      echo "  note: no $agent in this release (row kept as the release has it) — nothing to wait for"
      continue
    fi
    k -n "$ns" wait --for=condition=Ready "agents.api.kagent.dev/$agent" --timeout=600s
  done

  # 4) chat default follows the org's default model, or its first selected row.
  default_agent=$(tenant_agent "$DEF")
  fp "update projects set agent_name='$default_agent' where id='$projId';" >/dev/null </dev/null
  echo "projects.agent_name -> $default_agent"

  # 5) tell the onboarding record which agents this release now runs.
  #    availability.ts reads onboarding_runs(step='agent').result_json.agentNames and never
  #    `kubectl get agents`, so a row this sync rendered but did not record stays invisible in
  #    the picker and is refused by name at the facade with model_unavailable. An org with no
  #    agent record is left alone: availability then falls back to the platform catalog, which
  #    is what a tenant provisioned without onboarding needs. Names are restricted to the
  #    object-name charset because the list is interpolated into the statement.
  record=$(fp "select coalesce(string_agg(e,','),'') from (select jsonb_array_elements_text(result_json->'agentNames') as e from onboarding_runs where org_id='$orgId' and step='agent' and jsonb_typeof(result_json->'agentNames')='array') x;")
  if [ -n "$record" ]; then
    want=""
    for m in $(jq -r '[ .[] | select(.experimental != true) ] | .[].id' <<<"$OCATALOG"); do
      agent=$(tenant_agent "$m")
      # `if` and not `&&`: this is the last command of the loop body, and under
      # set -e a missing Agent would otherwise end the run instead of being skipped.
      if k -n "$ns" get "agents.api.kagent.dev/$agent" >/dev/null 2>&1; then
        want="$want $agent"
      fi
    done
    union=$({ tr ',' '\n' <<<"$record"; printf '%s\n' $want; } | awk 'NF && /^[A-Za-z0-9._-]+$/ && !seen[$0]++')
    json=$(jq -R . <<<"$union" | jq -sc .)
    fp "update onboarding_runs set result_json = jsonb_set(result_json, '{agentNames}', '$json'::jsonb), updated_at = now() where org_id='$orgId' and step='agent';" >/dev/null </dev/null
    echo "  agent record now lists $(grep -c . <<<"$union") agents (was $(tr ',' '\n' <<<"$record" | grep -c .))"
  else
    echo "  no agent step record for this org — availability stays on the platform catalog"
  fi
done <<<"$rows"
echo "T26 OK — per-model agents live; pick the model in the chat dropdown"
