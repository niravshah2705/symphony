#!/usr/bin/env bash
# T-36: move each tenant's own OpenRouter key onto the model call path — into the proxy.
#
# The problem this closes: the Credentials tab wrote an org's OpenRouter key into that tenant's
# Secret, and for the whole life of the feature nothing read it. LiteLLM dialed OpenRouter with
# the platform key from secret/litellm-fleet-secrets, so a BYOK tenant kept paying on (and failing
# on) the shared credential — the pasted key was write-only.
#
# The reader is LiteLLM's own credential store. apps/control-plane/src/onboarding/byok.ts puts the
# key in one credential row named byok-<orgToken> and routes one wildcard deployment named
# <orgToken>/openrouter/* at it; the tenant's ModelConfig asks for that prefixed name, and the
# router — anchored, so no other org's row can answer it — substitutes the org's key and strips
# the prefix before the upstream call. The call still crosses the proxy, so the Langfuse trace, the
# team budget and the Flexprice `ai.usage` row all survive the switch. That is why this is not an
# EgressPolicy: a direct dial loses all three.
#
# So this script creates no rows of its own. It calls the SAME function the Credentials tab's POST
# calls — src/onboarding/byok.ts, in the BFF pod — which reads the installed release back with
# `helm get values`, moves only the model NAMES (t26's canary lesson: the release's own Harness
# image stays), grants each project key its own prefix, and prunes nothing it did not verify.
#
# Modes:
#   --status   read only. Per org: what the proxy resolves the org to (pasted / workspace / none),
#              whether a legacy tenant Secret still holds a key, and whether the release asks for
#              the prefixed name. Writes nothing.
#   (default)  wire. For an org whose tenant Secret carries OPENROUTER_API_KEY, that value is read
#              IN THE POD and stored as the credential, then pruned from the Secret — one place per
#              key, which is the invariant this feature had violated. An org with no pasted key is
#              left alone unless MINT=1, which asks the platform to create the org's OpenRouter
#              workspace and mint one scoped key into it.
#
# Preconditions:
#   1) the BFF image is built from this tree (scripts/fixes/rebuild-bff.sh): byok.js must exist in
#      dist/, or every org reports an import error;
#   2) `store_model_in_db: true` in the proxy's general_settings (deploy/litellm/values-base.yaml).
#      Without it a /model/new row lives only in the pod that created it, so the wiring looks green
#      and vanishes on the next restart — deploy/litellm/scripts/byok-probe.py gate A checks this;
#   3) for MINT=1 only: secret/litellm-fleet-admin in ns litellm holds an ORGANIZATION-scoped
#      OPENROUTER_MANAGEMENT_KEY (scripts/setup/s03-litellm.sh creates the empty Secret; the operator
#      fills it). An inference-scoped key is refused by OpenRouter's workspace API.
#
# Rollback is `helm rollback <release> -n <namespace>` — one revision per org this script touches.
# The credential rows are retired by offboarding (unwireOpenRouter) or by re-running with a new key.
# No credential value is read into a shell variable, printed, or placed in argv below: the pasted
# key is read by the pod's own process and handed to the proxy in memory.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
BFF_TARGET=deploy/fleet-bff
MODE=${1:-wire}
MINT=${MINT:-0}

PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }

# ORG_FILTER=<slug-or-uuid> restricts the run to one tenant, the way t26 does.
ORG_FILTER=${ORG_FILTER:-}
# One line per org: identity, catalog restriction, dedicated pool, and its projects
# (id:slug:agent_namespace) — the same triple wireOpenRouter derives release names from.
rows=$(fp "select o.slug||'|'||o.id||'|'||o.dedicated_pool||'|'||coalesce(array_to_string(o.agent_ids,','),'')||'|'||coalesce(string_agg(p.id||':'||p.slug||':'||coalesce(p.agent_namespace,''),';' order by p.created_at),'') from orgs o left join projects p on p.org_id=o.id group by o.id, o.slug, o.dedicated_pool, o.agent_ids;")
[ -n "$rows" ] || { echo "no org rows — nothing to do"; exit 0; }

BYOK_SCRIPT='
  const [orgId, orgSlug, dedicatedPool, agentIds, projects] = process.argv.slice(1);
  const { wireOpenRouter, byokStatus, isOpenRouterWired } = await import("/app/apps/control-plane/dist/onboarding/byok.js");
  const { resolveNaming, orgToken } = await import("/app/apps/control-plane/dist/onboarding/names.js");
  const { secretValue, secretPruneKeys, helmGetValues } = await import("/app/apps/control-plane/dist/clients/k8s.js");
  const projectList = projects.split(";").filter(Boolean).map((entry) => {
    const [projectId, projectSlug, agentNamespace] = entry.split(":");
    return { projectId, projectSlug, agentNamespace: agentNamespace || null };
  });
  const first = projectList[0];
  const names = first
    ? resolveNaming({ orgId, orgSlug, dedicatedPool: dedicatedPool === "t", projectSlug: first.projectSlug, agentNamespace: first.agentNamespace })
    : null;
  // The legacy location: a key the old Credentials tab pasted into the tenant Secret.
  const legacy = names ? await secretValue(names.secret, names.namespace, "OPENROUTER_API_KEY").catch(() => undefined) : undefined;

  if (process.env.BYOK_MODE === "status") {
    const status = await byokStatus({ orgId });
    // The third fact is the release itself: a wired credential whose ModelConfig still asks for the
    // bare alias is a key that exists and is never used — exactly the bug this script is for, and
    // the reason `wired` alone is not a report an operator can act on.
    let dialed = "unknown";
    if (names) {
      const current = await helmGetValues(names.release, names.namespace).catch(() => undefined);
      if (current) {
        const token = `${orgToken(orgId)}/`;
        const rows = Array.isArray(current.models) ? current.models : [];
        dialed = String(rows.filter((m) => String(m?.model ?? "").startsWith(token)).length);
      } else dialed = "no release";
    }
    console.log(JSON.stringify({
      org: orgId, status: status.source, wired: status.wired, mintable: status.mintable,
      legacy_secret_key: Boolean(legacy), detail: status.detail,
      release: names ? `${names.namespace}/${names.release}` : "none", rows_asking_prefix: dialed,
    }));
  } else {
    if (!legacy && process.env.BYOK_MINT !== "1") {
      console.log(JSON.stringify({ org: orgId, outcome: "skipped", detail: "no key in the tenant Secret, and MINT=1 was not set" }));
    } else {
      const outcome = await wireOpenRouter({
        orgId, orgName: orgSlug, orgSlug, dedicatedPool: dedicatedPool === "t",
        agentIds: agentIds.split(",").filter(Boolean),
        projects: projectList,
        pastedKey: legacy ?? "",
      });
      // Only a confirmed wiring justifies deleting the copy: pruning after a partial failure would
      // destroy the owner key while the proxy has nothing usable.
      let pruned = false;
      if (legacy && outcome.outcome === "wired" && (await isOpenRouterWired(orgId))) {
        await secretPruneKeys(names.secret, names.namespace, ["OPENROUTER_API_KEY"]);
        pruned = true;
      }
      console.log(JSON.stringify({ org: orgId, outcome: outcome.outcome, detail: outcome.detail, releases: outcome.releases ?? [], grants: outcome.grants ?? [], pruned_legacy_key: pruned }));
    }
  }
'

wired=0
while IFS='|' read -r slug orgId dedicated agentIds projects; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  echo "== org $slug =="
  # The pod answers with a status and a reason; both are value-free by construction.
  out=$(BYOK_MODE="$([ "$MODE" = --status ] && echo status || echo wire)" BYOK_MINT="$MINT" \
    k -n fleet-system exec -i "$BFF_TARGET" -- env BYOK_MODE BYOK_MINT node --input-type=module -e "$BYOK_SCRIPT" \
    "$orgId" "$slug" "$dedicated" "$agentIds" "$projects" </dev/null)
  outcome=$(jq -r '.status // .outcome // "error"' <<<"$out")
  detail=$(jq -r '.detail // ""' <<<"$out")
  echo "  $outcome${detail:+: $detail}"
  if [ "$MODE" != "--status" ]; then
    echo "  releases: $(jq -r '(.releases // []) | join(",")' <<<"$out")  grants: $(jq -r '(.grants // []) | length' <<<"$out")  legacy key pruned: $(jq -r '.pruned_legacy_key // false' <<<"$out")"
    [ "$outcome" = "wired" ] && wired=$((wired + 1))
  fi
done <<<"$rows"

if [ "$MODE" = "--status" ]; then
  echo "T36 status complete (nothing written)."
else
  echo "T36 ${wired} org(s) wired. A BYO turn that now fails with a 401 is the org's own key being refused by OpenRouter — check it at openrouter.ai/settings/keys."
fi
