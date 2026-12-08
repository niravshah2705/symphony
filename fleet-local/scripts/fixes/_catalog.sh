#!/usr/bin/env bash
# Bash mirrors of the catalog rules in packages/shared/src/index.ts and
# apps/control-plane/src/onboarding/tenant-values.ts, for the scripts that repair live
# tenants from the outside. orgs.agent_ids is a restriction on the deployment catalog, so a
# sync script that reads FLEET_MODELS alone re-provisions the agents an operator declined —
# the same class of drift _naming.sh exists to prevent.
#
# Usage:
#   source "$(dirname "$0")/_catalog.sh"
#   OCATALOG=$(org_catalog "$CATALOG" "$agentIds")      # the org's rows
#   OWNED=$(catalog_owned "$CATALOG" "$OCATALOG")       # which names a sync may write
#   VALS=$(catalog_merge "$CUR" "$DERIVED" "$OWNED")    # the upgrade's values document
#
# Keep these in step with the code; apps/control-plane/test/catalog-scripts.test.ts asserts
# the agreement, because nothing else can. Nothing here touches a credential.

# The runtimes that reach the cluster as a kagent `byo` Harness on a fleet-published image:
# BYO_RUNTIMES in packages/shared/src/index.ts. Override only to match a code change.
BYO_RUNTIMES=${BYO_RUNTIMES:-'["qoder","deepagent","deepseek","opencode","gemini"]'}

# The BYO runtimes that do NOT dial the tenant LiteLLM. Every one of them does except qoder,
# which reaches its own vendor endpoint with a minted job token — so this is the mirror of
# byoDialsTenantLitellm() in packages/shared/src/index.ts, and it is the shorter half of that
# rule precisely so a new LiteLLM-dialing runtime needs no edit here. The test derives the
# expected list from the code predicate, so this mirror cannot drift quietly: a wrong copy
# prunes a litellm EgressPolicy an agent still needs, and the chart preflight refuses it.
BYO_VENDOR_RUNTIMES=${BYO_VENDOR_RUNTIMES:-'["qoder"]'}

# org_catalog <catalog-json> <comma-separated-ids>
#
# Prints the rows those ids select, in CATALOG order (never submission order), as compact
# JSON — selectCatalog() in packages/shared. An empty id list is the whole catalog; a list
# that matches nothing is also the whole catalog, because an org with no rows has no default
# to attach and no model to offer.
org_catalog() {
  local catalog=$1 ids=${2:-}
  if [ -z "$ids" ]; then
    printf '%s' "$catalog"
    return 0
  fi
  jq -c --arg ids "$ids" '
    ($ids | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""))) as $want
    | [ .[] | select(.id as $id | $want | index($id) != null) ] as $picked
    | if ($picked | length) > 0 then $picked else . end' <<<"$catalog"
}

# org_rendered <org-catalog-json> [byo-runtimes-json]
#
# The rows a sync run may rebuild itself: every selected row whose runtime is not byo. t26 no
# longer needs this — it asks the control plane to render the document (tools/render-tenant-values.ts
# with excludeByo) — but the split is the rule the rest of this file keys off, so it stays tested.
org_rendered() {
  local org=$1 byo=${2:-$BYO_RUNTIMES}
  jq -c --argjson byo "$byo" '[ .[] | select((.runtime // "kagent") as $r | ($byo | index($r)) == null) ]' <<<"$org"
}

# org_byo <org-catalog-json> [byo-runtimes-json]
#
# The complement of org_rendered: the rows whose objects must be left as the release has them.
org_byo() {
  local org=$1 byo=${2:-$BYO_RUNTIMES}
  jq -c --argjson byo "$byo" '[ .[] | select((.runtime // "kagent") as $r | ($byo | index($r)) != null) ]' <<<"$org"
}

# catalog_owned <deployment-catalog-json> <org-catalog-json> [byo-runtimes-json] [vendor-runtimes-json]
#
# The object names this sync run owns, per values list. A name it owns is replaced by the
# derived document, or pruned when the document no longer has it (that is how a declined
# agent disappears). A selected byo row is deliberately NOT owned: the image, the egress
# substitution and the Secret key reference come from tenant-values.ts and
# t32-qoder-harness.sh, and a script that re-derived them would replace a working byo
# Harness with an `app`-harness agent that cannot authenticate.
catalog_owned() {
  local all=$1 org=$2 byo=${3:-$BYO_RUNTIMES} vendor=${4:-$BYO_VENDOR_RUNTIMES}
  jq -cn --argjson all "$all" --argjson org "$org" --argjson byo "$byo" --argjson vendor "$vendor" '
    ($org | map(.id)) as $sel
    # Each byo row as {id, runtime}, and the same for the rows this org declined. The grant
    # conditions below key on the RUNTIME and never on an id: an operator-override row
    # ("my-opencode") carries the runtime with a different id, and a row whose id happens to
    # match a runtime is not the same claim. Id-keyed conditions prune a policy the agent
    # still needs, and the chart refuses an agent whose egress list names nothing.
    | [ $org[] | select((.runtime // "kagent") as $r | ($byo | index($r)) != null)
        | {id: .id, runtime: (.runtime // "kagent")} ] as $selByo
    | [ $all[] | .id as $id | (.runtime // "kagent") as $r
        | select( (($byo | index($r)) == null) or (($sel | index($id)) == null) ) | $id ] as $owned
    | [ $all[] | .id as $id | (.runtime // "kagent") as $r
        | select((($byo | index($r)) != null) and (($sel | index($id)) == null))
        | {id: $id, runtime: $r} ] as $declByo
    | [ $declByo[].runtime ] as $declRuntimes
    | { models:    $owned,
        templates: ($owned | map(. + "-coding")),
        agents:    ($owned | map(. + "-worker")),
        # app/claude/codex are derived from the org catalog every run, so they are owned
        # even when no row of that runtime survives: that is the pruning path. A byo harness
        # is owned only once its row is declined, and it is named after its runtime.
        harnesses: (["app","claude","codex"] + ($declRuntimes | unique)),
        # A policy the org no longer has a row for is pruned; one it still has is left as the
        # release has it, because the Secret substitution is not this script to rebuild.
        # The litellm grants are per-runtime (`litellm-<runtime>`), so each declined
        # LiteLLM-dialing runtime prunes exactly its own policy — mirroring the renderer,
        # which only emits one when that row is present.
        egress:    (($declRuntimes | map(select(. as $r | ($vendor | index($r)) != null)) | unique)
                    + ($declRuntimes | map(select(. as $r | ($vendor | index($r)) == null)) | unique | map("litellm-" + .))
                    # otel and npm are the two grants keyed on BYO presence, not on any
                    # runtime: they exist while a selected byo row references them, and only
                    # become prunable once no byo row remains — mirroring the hasByo gate in
                    # tenant-values.ts.
                    + (if ($selByo | length) > 0 then [] else ["otel", "npm"] end)),
        mcp:       ["webfetch"] }'
}

# catalog_merge <helm-get-values-json> <derived-values-json> <owned-json>
#
# The release's current values plus this run's derived entries, owned names replaced and
# everything else carried over verbatim — so a value the control plane renders that the
# script does not build (the custom-claude harness, a byo Harness, an MCP server) survives
# the upgrade instead of being silently deleted by it.
catalog_merge() {
  local cur=$1 derived=$2 owned=$3
  # No -n: the release's values document is jq's input, and `jq -n` would read none of it.
  jq -c --argjson d "$derived" --argjson own "$owned" '
    . as $cur
    | def keep($kind):
        ($own[$kind] // []) as $o
        | ($d[$kind] // []) as $new
        | ($new | map(.name)) as $nn
        # An entry survives only if this run neither owns it nor writes one with the same
        # name: derived always wins its own names, even if OWNED omitted one, because two
        # values entries with one name render two objects with one name and helm refuses.
        | ((($cur[$kind] // [])
            | map(select((.name // "") as $n | (($o | index($n)) == null) and (($nn | index($n)) == null))))
          + $new);
      $cur + { namespace: $d.namespace,
               tenant: $d.tenant,
               workerPool: $d.workerPool,
               litellm: $d.litellm,
               models: keep("models"),
               templates: keep("templates"),
               agents: keep("agents"),
               harnesses: keep("harnesses"),
               egress: keep("egress"),
               mcp: keep("mcp"),
               commonLabels: $d.commonLabels }
    | with_entries(select(.value != null))' <<<"$cur"
}
