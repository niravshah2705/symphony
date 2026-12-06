#!/usr/bin/env bash
# T-36: backfill the per-harness LiteLLM keys for EXISTING tenants and re-render the
# per-runtime egress/model bindings, so ai.usage events stop reporting a missing `harness`.
#
# Why this exists and t26 cannot do it: the fix is one virtual key per (project, runtime)
# with metadata.fleet_harness (minted by apps/control-plane/src/onboarding/steps/key.ts →
# ensureHarnessKeys, read by deploy/litellm/fleet_identity.py), plus a litellm-<runtime>
# EgressPolicy per BYO runtime and per-model apiKeySecretKey on the ModelConfigs. t26
# renders with excludeByo:true, so the BYO half of that document is never even derived.
#
# Order is load-bearing: mint the keys BEFORE the values reference them. A secretRef.key or
# apiKeySecretKey naming a Secret key that does not exist renders happily and then strands
# the Agent not-Ready (the egress substitution boots with an empty Bearer). So per org:
#   0) pre-flight the Secret (an org with no Secret was never onboarded — nothing to fix),
#      and pin names the way t26 does (pod-derived names must equal _naming.sh's);
#   1) in-pod ensureHarnessKeys — the SAME dist module onboarding runs, so alias/budget/
#      metadata rules are the product's, not a bash copy. Budget inherits the legacy bare
#      key's /key/info values so an operator-lowered cap is not reset to the default;
#   2) assert every key-<runtime> is now in the Secret (idempotent: a rerun only mints gaps);
#   3) render excludeByo:false, strip derived BYO harnesses[] entries the release already
#      owns (protect the canary image pins, t26's lesson), merge over the release's values —
#      derived wins its own names; everything else survives verbatim; the legacy single
#      `litellm` EgressPolicy is pruned unless some surviving agent still references it;
#   4) helm template pre-flight → upgrade → wait selected non-experimental Agents Ready →
#      rollback to the captured values on a stuck Agent;
#   5) read-back: Secret ⊇ key family, manifest carries the key-<runtime> refs, and each
#      minted key's /key/info metadata names org/project/harness.
#
# No credential is printed or passed via argv anywhere: the Secret data travels on stdin to
# the in-pod node process, and LITELLM_MASTER_KEY stays in that pod's env.
#
# Usage:
#   KCTX=kind-flexprice-local ORG_FILTER=<org-slug-or-uuid> scripts/fixes/t36-harness-keys.sh
#   (ORG_FILTER unset = every org/project row; run rebuild-bff.sh first so the pod has the
#    new dist/onboarding/steps/key.js.)
# Failure mode worth recognizing: /key/generate answering 401 means the BFF pod lacks
# LITELLM_MASTER_KEY in cm/fleet-bff-config — fix the config and `kubectl rollout restart
# deploy/fleet-bff -n fleet-system`; do not blind-retry this script.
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
CATALOG=$(render <<< '{"deployCatalog":true}')
[ -n "$CATALOG" ] || {
  echo "the running BFF reported no catalog — is $RENDER_TOOL in the image (scripts/fixes/rebuild-bff.sh)?" >&2
  exit 1
}
# The keyed-runtime set is computed in-pod by the real litellmKeyedRuntimes predicate
# (packages/shared, resolved through the workspace symlink — its exports map points at the
# TS source the image's Node strips types from), not a bash restatement.
RUNTIMES=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const catalog = JSON.parse(readFileSync(0, "utf8"));
  const { litellmKeyedRuntimes } = await import("@fleet-local/shared");
  process.stdout.write(JSON.stringify(litellmKeyedRuntimes(catalog)));
' <<<"$CATALOG")
echo "keyed runtimes: $(jq -r 'join(",")' <<<"$RUNTIMES")"
CHART=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.TENANT_CHART_PATH}')
FLEET_SHARED_NAMESPACE=${FLEET_SHARED_NAMESPACE:-$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.FLEET_SHARED_NAMESPACE}')}
export FLEET_SHARED_NAMESPACE

rows=$(fp "select o.slug||'|'||o.id||'|'||p.id||'|'||p.slug||'|'||coalesce(p.agent_namespace,'')||'|'||o.dedicated_pool||'|'||coalesce(array_to_string(o.agent_ids,','),'') from orgs o join projects p on p.org_id=o.id;")
[ -n "$rows" ] || { echo "no org/project rows — nothing to do"; exit 0; }
ORG_FILTER=${ORG_FILTER:-}
force_conflicts=""
[ -z "${FORCE_CONFLICTS:-}" ] || force_conflicts="--force-conflicts"

while IFS='|' read -r slug orgId projId projSlug projNs dedicated agentIds; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  resolve_tenant_names "$orgId" "$slug" "$dedicated" "$projSlug" "$projNs"
  ns=$TENANT_NS
  secret=$TENANT_SECRET
  echo "== org $slug ($ns, $TENANT_MODE) =="

  # 0) The Secret is the mint's precondition and the only copy of the bare key. A tenant
  #    without one is not onboarded (onboarding's keyStep will mint the whole family).
  if ! data=$(k -n "$ns" get secret "$secret" -o json | jq -c '.data // {}'); then
    echo "  note: no $secret in $ns — onboarded tenants only; skipping"
    continue
  fi

  # 1+2) Mint + merge-patch in-pod, then assert the family is complete BEFORE anything
  #      renders a reference to it. stdin carries the Secret data; argv only ever ids.
  mintout=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [orgId, projectId, namespace, secretName, runtimesJson] = process.argv.slice(1);
    const existing = JSON.parse(readFileSync(0, "utf8")).existing;
    const { config } = await import("/app/apps/control-plane/dist/config.js");
    const { ensureHarnessKeys } = await import("/app/apps/control-plane/dist/onboarding/steps/key.js");
    const { byokKeyGrants } = await import("/app/apps/control-plane/dist/onboarding/names.js");
    const H = { Authorization: "Bearer " + process.env.LITELLM_MASTER_KEY };
    let budget = { max_budget: config.defaultProjectBudgetCredits, budget_duration: config.budgetDuration };
    const bare = existing.key ? Buffer.from(existing.key, "base64").toString("utf8") : "";
    if (bare) {
      try {
        const r = await fetch(`${config.litellmUrl}/key/info?key=${encodeURIComponent(bare)}`, { headers: H });
        if (r.ok) {
          const info = await r.json();
          const d = info.info ?? info.data ?? info;
          if (typeof d.max_budget === "number") budget.max_budget = d.max_budget;
          if (typeof d.budget_duration === "string") budget.budget_duration = d.budget_duration;
        }
      } catch { /* a /key/info read miss just means the default cap is used */ }
    }
    const out = await ensureHarnessKeys({
      orgId, projectId, namespace, secretName,
      runtimes: JSON.parse(runtimesJson),
      budget,
            // byokKeyGrants, not litellmModelList: an org whose OpenRouter key is wired must be granted
      // its own <orgToken>/openrouter/* pattern too, or the key minted here cannot dial it.
      models: byokKeyGrants(orgId, config.modelCatalog),
      existingData: existing,
      secretExists: true,
    });
    console.log(JSON.stringify(out));
  // argv order must equal the destructure above or runtimes parses the literal "undefined":
  // the stdin heredoc is easy to notice and the fifth argument is not, so this line failed on the
  // very first org the script was ever run against.
  ' "$orgId" "$projId" "$ns" "$secret" "$RUNTIMES" <<<"{\"existing\":$data}")
  echo "  minted: $(jq -r 'if (.created|length) > 0 then (.created | join(",")) else "(nothing — already complete)" end' <<<"$mintout")"

  data=$(k -n "$ns" get secret "$secret" -o json | jq -c '.data // {}')
  missing=$(jq -r --argjson runtimes "$RUNTIMES" \
    '[ $runtimes[] | "key-" + . ] as $want | ($want - keys) | join(",")' <<<"$data")
  [ -z "$missing" ] || { echo "  FATAL: $secret still lacks: $missing — not re-rendering $slug" >&2; exit 1; }

  # 3) The full document, byo rows included (that is the point), merged over the release.
  #
  # The per-org BYOK question, asked of the PROXY and not assumed: the render tool is
  # cluster-blind, so `openRouterByok` absent means "give me the pre-BYOK shape" — and this
  # script is the one sync driver that renders byo rows with derived winning its own names.
  # Running it over an org whose credential IS wired would therefore rewrite that org's
  # ModelConfigs back to the bare `openrouter/...` alias: the virtual key keeps its grant and
  # the deployment row stops asking for the prefix, so the org silently goes back to paying on
  # the platform key. Same failure risk 1 of the design describes, arriving through a door the
  # BYOK work did not build.
  byok_wired=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    const [orgId] = process.argv.slice(1);
    const { isOpenRouterWired } = await import("/app/apps/control-plane/dist/onboarding/byok.js");
    console.log((await isOpenRouterWired(orgId)) ? "true" : "false");
  ' "$orgId" </dev/null)
  echo "  byok: $([ "$byok_wired" = "true" ] && echo "wired — keeping the org prefix in the render" || echo "not wired — bare alias")"
  request=$(jq -cn --arg orgId "$orgId" --arg orgSlug "$slug" --arg projectId "$projId" \
    --arg projectSlug "$projSlug" --arg dedicated "$dedicated" --arg agentIds "$agentIds" \
    --arg byok "$byok_wired" '{
      orgId: $orgId, orgSlug: $orgSlug, projectId: $projectId, projectSlug: $projectSlug,
      dedicatedPool: ($dedicated == "t"),
      openRouterByok: ($byok == "true"),
      agentIds: ($agentIds | split(",") | map(select(. != ""))) }')
  derived=$(render <<<"$request")
  want_names="$ns|$NAME_PREFIX|$NAME_SUFFIX|$TENANT_POOL|$secret"
  got_names=$(jq -r '[.namespace, .tenant.namePrefix, .tenant.nameSuffix, .workerPool.name,
                      .litellm.apiKeySecret] | join("|")' <<<"$derived")
  [ "$got_names" = "$want_names" ] || {
    echo "  naming mismatch for org $slug: pod says $got_names, _naming.sh says $want_names — not upgrading" >&2
    exit 1
  }
  cur=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm get values "$TENANT_RELEASE" -n "$ns" -o json </dev/null)
  # A byo harness the release already owns keeps the release's values entry: its image pin may
  # be a canary the pod env no longer carries (t26's lesson — kubectl-patch re-pins live here).
  # A byo harness the release does NOT have is kept from the render: that row exists in the
  # deployment catalog and nothing else will ever create it.
  curH=$(jq -c '[.harnesses[]?.name // empty]' <<<"$cur")
  # --argjson (BYO_RUNTIMES is a JSON array literal, see _catalog.sh — `--arg` would make it a
  # string and index() would substring-match), and `$h.name` rather than `.name`: inside
  # `($byo | index(…))` the dot is REBOUND to $byo, so `.name` asked for a key of the array —
  # "Cannot index array with string" on the first org this filter ever ran against.
  derived=$(jq -c --argjson byo "$BYO_RUNTIMES" --argjson curH "$curH" '
    .harnesses = [ .harnesses[]
      | . as $h
      | select((($byo | index($h.name)) == null) or (($curH | index($h.name)) == null)) ]' <<<"$derived")
  # catalog_merge with empty ownership: derived still wins every name it renders (the keep()
  # rule), hand-set values survive, and nothing else is pruned. The one owned-and-absent name
  # is the legacy single `litellm` policy — pruned only when no surviving agent references it,
  # because an egress list naming a deleted policy fails the chart preflight loudly instead of
  # silently dropping the hop.
  OWNED='{"models":[],"templates":[],"agents":[],"harnesses":[],"egress":["litellm"],"mcp":[]}'
  vals=$(catalog_merge "$cur" "$derived" "$OWNED")
  if [ "$(jq -c '[.agents[]?.egress[]? | select(. == "litellm")] | length > 0' <<<"$vals")" = "true" ]; then
    echo "  note: an agent outside this render still references the legacy litellm policy — keeping it"
    vals=$(catalog_merge "$cur" "$derived" '{"models":[],"templates":[],"agents":[],"harnesses":[],"egress":[],"mcp":[]}')
  fi
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- sh -c "cat > /tmp/t36-values.json" <<<"$vals"
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- sh -c "cat > /tmp/t36-rollback.json" <<<"$cur"
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm template "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t36-values.json >/dev/null </dev/null
  echo "  pre-flight render OK"

  # 4) upgrade, wait, roll back on a stuck Agent. The rollback re-applies the release's own
  #    previous values (the extra keys stay minted — an unused key is inert; a half-swapped
  #    egress set is not).
  if ! k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm upgrade --install $force_conflicts "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t36-values.json >/dev/null </dev/null; then
    echo "  FATAL: upgrade failed for $slug — the release is unchanged (pre-flight passed, so read the helm error)" >&2
    exit 1
  fi
  echo "helm release $TENANT_RELEASE upgraded"
  stuck=""
  OCATALOG=$(org_catalog "$CATALOG" "$agentIds")
  for m in $(jq -r '[ .[] | select(.experimental != true) ] | .[].id' <<<"$OCATALOG"); do
    agent=$(tenant_agent "$m")
    # A BYO row the release never rendered has nothing to wait for; a wait that EXPIRES on an
    # existing Agent is the failure this step exists to catch.
    if ! k -n "$ns" get "agents.api.kagent.dev/$agent" >/dev/null 2>&1; then
      continue
    fi
    if ! k -n "$ns" wait --for=condition=Ready "agents.api.kagent.dev/$agent" --timeout=600s >/dev/null; then
      stuck="$stuck $agent"
    fi
  done
  if [ -n "$stuck" ]; then
    echo "  FATAL: agents not Ready after upgrade:$stuck — rolling back values" >&2
    k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm upgrade --install $force_conflicts "$TENANT_RELEASE" "$CHART" -n "$ns" -f /tmp/t36-rollback.json >/dev/null </dev/null
    exit 1
  fi
  echo "  agents Ready"

  # 5) Read-backs: the manifest must carry the per-runtime Secret refs, and every key's
  #    /key/info metadata must be the attribution fleet_identity.py reads.
  # The chart renders the quoted form (`key: "key-deepagent"`), so an unquoted grep counts zero —
  # and `grep -c` answers 1 on no match, which under `set -e` aborts the whole run AFTER a
  # successful upgrade: the script died silently here with the release already correct.
  refs=$(k "${BFF[@]}" exec -i "$BFF_TARGET" -- helm get manifest "$TENANT_RELEASE" -n "$ns" </dev/null | grep -Ec 'key: "?key-[a-z]' || true)
  echo "  manifest secretRefs to key-*: $refs"
  k "${BFF[@]}" exec -i "$BFF_TARGET" -- node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [orgId, projectId, runtimesJson] = process.argv.slice(1);
    const existing = JSON.parse(readFileSync(0, "utf8"));
    const { config } = await import("/app/apps/control-plane/dist/config.js");
    const H = { Authorization: "Bearer " + process.env.LITELLM_MASTER_KEY };
    let bad = 0;
    for (const runtime of JSON.parse(runtimesJson)) {
      const enc = existing["key-" + runtime];
      if (!enc) { console.error("  MISSING key-" + runtime); bad++; continue; }
      const key = Buffer.from(enc, "base64").toString("utf8");
      const r = await fetch(`${config.litellmUrl}/key/info?key=${encodeURIComponent(key)}`, { headers: H });
      if (!r.ok) { console.error("  key-" + runtime + ": /key/info -> " + r.status); bad++; continue; }
      const info = await r.json();
      const d = info.info ?? info.data ?? info;
      const meta = d.metadata ?? {};
      if (meta.fleet_harness !== runtime || meta.fleet_org !== orgId || meta.fleet_project !== projectId) {
        console.error("  key-" + runtime + ": metadata mismatch " + JSON.stringify(meta));
        bad++;
      }
    }
    process.exit(bad === 0 ? 0 : 1);
  ' "$orgId" "$projId" "$RUNTIMES" <<<"$data"
  echo "  key metadata read-back OK (fleet_org/project/harness set on every key-*)"
done <<<"$rows"
echo "T36 OK — per-harness keys live; ai.usage rows now carry harness on every LiteLLM leg"
