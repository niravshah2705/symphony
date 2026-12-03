#!/usr/bin/env bash
# T-26 (P6+P7+P8): upgrade EXISTING tenant releases to the per-model catalog
# (one ModelConfig/AgentTemplate/Agent per FLEET_MODELS entry, plus the P7
# claude-harness / P8 codex-harness for runtime:"claude"/"codex" entries, plus the
# claude-mem guard binding that harnesses use) without walking the browser
# wizard again. It BUILDS the values with apps/control-plane/src/onboarding/tenant-values.ts
# in the BFF pod — the same function workflow.ts calls for NEW orgs — so the two cannot
# drift.
#
# What it does per org/project row in fleet_control:
#   1) LiteLLM /team/update + /key/update  -> models = catalog + openrouter/*
#      (the existing secret key was minted pre-P6 with just mock-gpt+claude)
#   2) helm upgrade <slug>-kagent-tenant with the catalog values (helm prunes
#      the legacy single agent <slug>-agent-worker and renders worker-<id>)
#   3) wait for every Agent Ready (substrate golden build per new agent)
#   4) projects.agent_name -> <slug>-agent-<defaultId>-worker (chat default)
# No credential is printed; the master key is read from the BFF pod env in-pod.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
BFF=( -n fleet-system )
BFF_TARGET=deploy/fleet-bff

PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }

CATALOG=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEET_MODELS}' | tr -d '\n\r')
[ -n "$CATALOG" ] || { echo "FLEET_MODELS missing from fleet-bff-config — apply deploy/bff/configmap.yaml first" >&2; exit 1; }
CHART=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.TENANT_CHART_PATH}')
LITELLM_URL=${LITELLM_URL:-http://litellm.litellm.svc.cluster.local:4000}

# The values document itself is built in-pod by buildTenantValues (step 2), so the
# per-runtime shapes that used to live here as a jq mirror — Anthropic for claude,
# apiFormat:responses and no defaultHeaders for codex, the egress entry for qoder, the
# per-template mcp bindings — exist in exactly one place: onboarding/tenant-values.ts.
DEF=$(jq -r 'map(select(.default))[0].id // .[0].id' <<<"$CATALOG")
LMODELS=$(jq -c '[ .[].model, "openrouter/*" ] | unique' <<<"$CATALOG")

rows=$(fp "select o.slug||'|'||o.id||'|'||p.id||'|'||p.slug||'|'||coalesce(p.agent_namespace,'') from orgs o join projects p on p.org_id=o.id;")
[ -n "$rows" ] || { echo "no org/project rows — nothing to do"; exit 0; }

# ORG_FILTER=<slug> restricts the run to one tenant (verify org-test first).
ORG_FILTER=${ORG_FILTER:-}
while IFS='|' read -r slug orgId projId projSlug projNs; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  ns=${projNs:-org-$slug}
  secret="litellm-$slug-$projSlug"
  echo "== org $slug ($ns) =="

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

  # 2) helm upgrade with the CANONICAL values document. buildTenantValues is the same
  #    pure function the onboarding workflow calls, run in the BFF pod (it has the app
  #    sources, the real config, and kubectl for the credential writes). An earlier jq
  #    mirror of it here silently dropped every binding the wizard rendered but the
  #    mirror did not — the claude-mem RemoteMCPServer included. The mirror is gone, so
  #    main's OTLP 4317→4318 fix here is inherited from ACTOR_OTLP instead.
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    const [orgId, orgSlug, projectId, secretName, ns] = process.argv.slice(1);
    const src = "/app/apps/control-plane/src/";
    const { config } = await import(src + "config.ts");
    const { buildTenantValues } = await import(src + "onboarding/tenant-values.ts");
    const { mintQoderToken } = await import(src + "credentials/qoderTokens.ts");
    const { ensureTenantGuardToken } = await import(src + "memory/tenantToken.ts");
    // Both credentials live in the Secret the CRs reference, so both must exist before
    // the release does: a header or substitution pointing at a missing key fails closed.
    await mintQoderToken({ namespace: ns, secretName, orgId });
    const memory = await ensureTenantGuardToken({ namespace: ns, secretName, orgId, projectId });
    const values = buildTenantValues({ orgId, orgSlug, projectId, secretName, catalog: config.modelCatalog, cfg: config });
    values.namespace = ns;
    const { writeFileSync } = await import("node:fs");
    writeFileSync("/tmp/t26-values.json", JSON.stringify(values));
    console.log("values built; claude-mem binding:", memory ? "on" : "off");
  ' "$orgId" "$slug" "$projId" "$secret" "$ns" </dev/null
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm upgrade --install "$slug-kagent-tenant" "$CHART" -n "$ns" -f /tmp/t26-values.json >/dev/null </dev/null
  echo "helm release $slug-kagent-tenant upgraded"

  # 3) every per-model Agent Ready (first nemotron/claude golden build pulls a snapshot).
  for m in $(jq -r '.[].id' <<<"$CATALOG"); do
    k -n "$ns" wait --for=condition=Ready "agents.api.kagent.dev/$slug-agent-$m-worker" --timeout=600s
  done

  # 4) chat default follows the catalog default model.
  fp "update projects set agent_name='$slug-agent-$DEF-worker' where id='$projId';" >/dev/null </dev/null
  echo "projects.agent_name -> $slug-agent-$DEF-worker"
done <<<"$rows"
echo "T26 OK — per-model agents live; pick the model in the chat dropdown"
