#!/usr/bin/env bash
# T-39: put the Anthropic cache breakpoints on the deployment rows a wired org already has.
#
# The problem this closes: prompt caching is a property of the DEPLOYMENT ROW, not of the config.
# arc74-probe.py proved that on the live 1.108.14 pod — the tutorial's global
# `litellm_settings.enable_anthropic_prompt_caching` never fires on this fleet's legs, because
# `supports_anthropic_cache_control` gates on the provider and `openrouter` is not `anthropic` or
# `bedrock`. What does work is `litellm_params.cache_control_injection_points` on the row the router
# resolved, and the only thing that writes that field is `clients/litellm.ts` at `/model/new` time.
# So an org wired BEFORE this feature landed has rows that dial the same model with no breakpoint, and
# every turn of it re-sends its system prompt as fresh input — forever, with nothing in the YAML to
# show for it. This script is how those rows get the field.
#
# Two breakpoints, taken from the hook's own defaults rather than the docs example: one on the system
# message (keyed by `role`, so it survives the harness prepending a preamble) and one on the last
# message. `index` is OMITTED on the first, never `null` — the hook partitions its points on
# `index is None`, and the proxy stores a JSON null as the STRING "None", which lands in the other
# branch and silently stops marking. The unit test in apps/control-plane/test/openrouter-byok.test.ts
# pins both halves of that.
#
# Only rows whose upstream is a model OpenRouter actually caches get them (`isCacheableUpstream`:
# claude, gemini, minimax, glm, z-ai). For every other row the create body is byte-identical to what
# the BFF sent before the feature existed, which is what makes a fleet-wide re-run free — a `:free`
# nemotron org is correctly untouched and reports `0 row(s) re-minted`, which is the right answer, not
# a no-op bug.
#
# Why this calls the BFF's function instead of POSTing /model/new itself: the row set is not the only
# state. Wiring derives the row NAME from the org uuid and the model list from THAT ORG's catalog
# slice (`orgs.agent_ids`), and a script that re-spelled either would leave a row nothing dials. So
# this runs `promptCacheStatus` / `refreshByokPromptCache` in the BFF pod — the same module the
# Credentials tab imports.
#
# And why `refreshByokPromptCache` rather than the wiring function: the credential's value cannot be
# read back (the proxy masks it), so `ensureOpenRouterCredential` would re-mint — replacing a tenant's
# own pasted OpenRouter key with a platform workspace key the tenant never asked for. The repair path
# takes a credential NAME and never a value, which is the only way it can be run fleet-wide against
# keys this app does not own.
#
# Preconditions:
#   1) the BFF image is built from this tree (scripts/fixes/rebuild-bff.sh). The pre-flight below
#      checks for the two functions rather than letting every org fail the same import error;
#   2) `store_model_in_db: true` in the proxy's general_settings
#      (deploy/litellm/values-base.yaml:226). Without it a `/model/new` row lives only in the pod that
#      created it, so the repair looks green and vanishes on the next restart;
#   3) the org is wired (T-36). An unwired org is reported `not-wired` and skipped, because creating a
#      deployment that names a credential this script must not write is a route every call fails on.
#
# Modes:
#   --status  read only. Per org: rows held, rows already carrying breakpoints, rows whose upstream is
#             cacheable at all, and how many the write pass would replace — the last counted through
#             the SAME predicate the write uses, so a green status genuinely predicts a no-op write.
#   (default) repair. Delete the stale rows, re-list, create what is missing.
#
# What it does NOT touch: credentials, releases, key grants. A deployment row's NAME is unchanged, so
# the ModelConfig in each tenant release keeps resolving to it. Rollback is `helm rollback` free —
# there is nothing to roll back: delete the rows and re-run T-36, or re-run this after reverting the
# BFF image, and the rows come back in their pre-feature shape (no injection points).
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
BFF_TARGET=deploy/fleet-bff
MODE=${1:-repair}
ORG_FILTER=${ORG_FILTER:-}

# shellcheck source=./_fleetdb.sh
. "$(dirname "$0")/_fleetdb.sh"

# Precondition 2, asserted from the RENDERED config rather than from the file in the tree: the point of
# the check is "will a row written ten seconds from now still exist in a week", and only the live
# ConfigMap answers that.
k -n litellm get cm litellm-config -o jsonpath='{.data.config\.yaml}' 2>/dev/null |
  grep -q 'store_model_in_db: true' || {
    echo "precondition failed: the proxy's rendered config has no store_model_in_db: true." >&2
    echo "  A row created here would live only in the pod that wrote it. Set it in" >&2
    echo "  fleet-local/deploy/litellm/values-base.yaml and run scripts/30-litellm.sh first." >&2
    exit 1; }

# Precondition 1, checked once instead of once per org: a stale dist/ reads as an import error on
# every row of the loop, which is the t36 failure mode this replaces with one sentence.
if ! k -n fleet-system exec -i "$BFF_TARGET" -- node --input-type=module -e '
  const m = await import("/app/apps/control-plane/dist/onboarding/byok.js");
  const missing = ["promptCacheStatus", "refreshByokPromptCache"].filter((n) => typeof m[n] !== "function");
  if (missing.length) { console.error(missing.join(", ")); process.exit(1); }
' </dev/null 2>/tmp/t39-preflight; then
  # Only the first line is the module's answer; kubectl appends its own "command terminated" notice
  # to the same stream, and an operator reading this needs the names, not the exit code twice.
  echo "precondition failed: the BFF pod's dist/onboarding/byok.js is missing $(head -1 /tmp/t39-preflight)." >&2
  echo "  Build this tree into the image: bash fleet-local/scripts/fixes/rebuild-bff.sh" >&2
  rm -f /tmp/t39-preflight
  exit 1
fi
rm -f /tmp/t39-preflight

# One line per org: slug, uuid, and its catalog restriction. `agent_ids` is what makes the model list
# THIS org's — the pod derives the prefixed names from config.modelCatalog selectCatalog'd by it, the
# same way onboarding and the Credentials tab do. No credential value is read, passed, or printed
# anywhere below: the repair needs the name only.
rows=$(fp "select o.slug||'|'||o.id||'|'||coalesce(array_to_string(o.agent_ids,','),'') from orgs o order by o.created_at;")
[ -n "$rows" ] || { echo "no org rows — nothing to do"; exit 0; }

BYOK_SCRIPT='
  const [orgId, agentIds] = process.argv.slice(1);
  const { promptCacheStatus, refreshByokPromptCache } = await import("/app/apps/control-plane/dist/onboarding/byok.js");
  const ids = agentIds.split(",").filter(Boolean);
  if (process.env.T39_MODE === "status") {
    const s = await promptCacheStatus({ orgId, agentIds: ids });
    console.log(JSON.stringify(s));
  } else {
    const r = await refreshByokPromptCache({ orgId, agentIds: ids });
    // `rows` is the full row set after the pass, so this run carries its own verification: a
    // converged org must still list every model the catalog asks it to dial.
    console.log(JSON.stringify({ outcome: r.outcome, detail: r.detail, dir: r.dir, rows: r.rows, replaced: r.replaced }));
  }
'

repaired=0
while IFS='|' read -r slug orgId agentIds; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  echo "== org $slug =="
  # BYOK_MODE is re-spelled for `env NAME=value`: kubectl exec does not forward the caller's
  # environment, and a bare `env T39_MODE node` names the program to run rather than exporting one.
  t39_mode=$([ "$MODE" = "--status" ] && echo status || echo repair)
  if ! out=$(k -n fleet-system exec -i "$BFF_TARGET" -- env "T39_MODE=$t39_mode" \
      node --input-type=module -e "$BYOK_SCRIPT" "$orgId" "$agentIds" </dev/null 2>&1); then
    echo "  error: $(echo "$out" | tail -1)"
    continue
  fi
  if [ "$MODE" = "--status" ]; then
    # The three numbers that are not interchangeable. `cacheable` is the ceiling the feature can reach;
    # `with` is the state of the store; `repair` is the work. A fleet of free models has cacheable=0 and
    # repair=0, and that is a pass, not a miss.
    read -r total with cacheable repair <<<"$(jq -r '[.rows, .rowsWithBreakpoints, .cacheableRows, .needsRepair] | @tsv' <<<"$out")"
    echo "  ${total} row(s): ${with} with breakpoints, ${cacheable} cacheable, ${repair} to repair"
    echo "    $(jq -r '.dir' <<<"$out")  wired=$(jq -r '.wired' <<<"$out")  $(jq -r '.detail' <<<"$out")"
  else
    outcome=$(jq -r '.outcome' <<<"$out")
    echo "  ${outcome}: $(jq -r '.detail' <<<"$out")"
    if [ "$outcome" = "refreshed" ]; then
      replaced=$(jq -r '(.replaced // []) | length' <<<"$out")
      [ "$replaced" -gt 0 ] && repaired=$((repaired + 1))
      echo "    rows after: $(jq -r '(.rows // []) | join(",")' <<<"$out")"
    fi
  fi
done <<<"$rows"

if [ "$MODE" = "--status" ]; then
  echo "T39 status complete (nothing written). A non-zero repair count is this script's default mode."
else
  echo "T39 ${repaired} org(s) had rows re-minted with the breakpoints."
  echo "Verify the effect where it is observable — the provider's usage object, not the proxy's config:"
  echo "  bash fleet-local/scripts/verify-prompt-cache.sh"
fi
