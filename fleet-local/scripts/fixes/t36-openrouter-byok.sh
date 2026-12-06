#!/usr/bin/env bash
# T-36: put each live tenant's OWN OpenRouter key on the model call path.
#
# The problem this closes: the Credentials tab writes an org's OpenRouter key into that tenant's
# Secret, and for the whole life of the feature nothing read it. LiteLLM dials OpenRouter with
# the platform key from secret/litellm-fleet-secrets, so a BYOK tenant kept paying on (and
# failing on) the shared credential — the pasted key was write-only.
#
# The reader is an EgressPolicy. apps/control-plane/src/onboarding/tenant-values.ts emits it for
# the BYO rows whose catalog model is a `openrouter/*` LiteLLM alias: the row's ModelConfig baseUrl
# moves to openrouter.ai, the alias prefix is stripped off the model id (it is how the tenant's
# LiteLLM list names its passthrough, not part of what openrouter.ai accepts), the harness env
# keeps the inert `kagent-egress-placeholder`, and the gateway substitutes the org's key on that
# origin. Nothing raw enters an Actor.
#
# So this script creates no rules of its own. It calls the SAME function the Credentials tab's
# POST calls — src/onboarding/rewire.ts, in the BFF pod — and that function reads the installed
# release back with `helm get values`, rewrites only the objects whose endpoint moves, keeps the
# release's own Harness image (t26's canary lesson), adds the openrouter grant, and prunes a
# litellm policy the last flip orphaned. Writing a second merge here is how a sync run comes to
# disagree with onboarding, which is the mistake t26's header records.
#
# Preconditions, in order:
#   1) the BFF image is built from this tree (scripts/fixes/rebuild-bff.sh), because the
#      rewire module has to exist in dist/;
#   2) cm/fleet-bff-config sets OPENROUTER_MODEL_BASE_URL (deploy/bff/configmap.yaml ships it
#      commented out). Unset, every org reports `skipped` and NOTHING changes — that is the
#      off switch, and it is why this script is safe to run before deciding.
#   3) the tenant's Secret holds OPENROUTER_API_KEY. It does not, the org reports `skipped`.
#
# What turns off as a consequence: those calls bypass the LiteLLM callback, so Flexprice records
# no `ai.usage` event and the spend appears on the org's own OpenRouter bill. Actor compute is
# still metered, and the sessions/turns rows still write.
#
# Rollback is `helm rollback <release> -n <namespace>`: one revision per org this script touches.
# No credential is read, printed, or put in argv by anything below.
set -euo pipefail
CTX=${KCTX:-kind-flexprice-local}
k() { kubectl --context "$CTX" "$@"; }
BFF_TARGET=deploy/fleet-bff

PGPW=$(k -n flexprice get secret flexprice-postgresql -o jsonpath='{.data.password}' | base64 -d)
fp() { k -n flexprice exec -i flexprice-postgresql-0 -- env PGPASSWORD="$PGPW" \
  psql -U flexprice -d fleet_control -tAc "$1"; }

SWITCH=$(k -n fleet-system get cm fleet-bff-config -o jsonpath='{.data.OPENROUTER_MODEL_BASE_URL}')
if [ -z "$SWITCH" ]; then
  echo "OPENROUTER_MODEL_BASE_URL is unset in cm/fleet-bff-config: every org will report 'skipped'."
  echo "Set it to https://openrouter.ai/api/v1 (deploy/bff/configmap.yaml) and rollout the BFF to wire anything."
fi
# ORG_FILTER=<slug-or-uuid> restricts the run to one tenant, the way t26 does.
ORG_FILTER=${ORG_FILTER:-}

# One line per org: its identity, its catalog restriction, and its projects (id:slug:namespace).
rows=$(fp "select o.slug||'|'||o.id||'|'||o.dedicated_pool||'|'||coalesce(array_to_string(o.agent_ids,','),'')||'|'||coalesce(string_agg(p.id||':'||p.slug||':'||coalesce(p.agent_namespace,''),';' order by p.created_at),'') from orgs o left join projects p on p.org_id=o.id group by o.id, o.slug, o.dedicated_pool, o.agent_ids;")
[ -n "$rows" ] || { echo "no org rows — nothing to do"; exit 0; }

wired=0
while IFS='|' read -r slug orgId dedicated agentIds projects; do
  [ -n "$slug" ] || continue
  if [ -n "$ORG_FILTER" ] && [ "$slug" != "$ORG_FILTER" ]; then echo "skip org $slug (ORG_FILTER=$ORG_FILTER)"; continue; fi
  echo "== org $slug =="
  # The rewire answers with a status and a reason; both are value-free by construction.
  out=$(k -n fleet-system exec -i "$BFF_TARGET" -- node --input-type=module -e '
    const [orgId, orgSlug, dedicatedPool, agentIds, projects] = process.argv.slice(1);
    const { rewireTenantOpenRouter } = await import("/app/apps/control-plane/dist/onboarding/rewire.js");
    const outcome = await rewireTenantOpenRouter({
      orgId,
      orgSlug,
      dedicatedPool: dedicatedPool === "t",
      agentIds: agentIds.split(",").filter(Boolean),
      projects: projects.split(";").filter(Boolean).map((e) => {
        const [projectId, projectSlug, agentNamespace] = e.split(":");
        return { projectId, projectSlug, agentNamespace: agentNamespace || null };
      }),
    });
    console.log(JSON.stringify(outcome));
  ' "$orgId" "$slug" "$dedicated" "$agentIds" "$projects" </dev/null)
  status=$(jq -r '.status // "error"' <<<"$out")
  reason=$(jq -r '.reason // ""' <<<"$out")
  echo "  $status${reason:+: $reason}"
  if [ "$status" = "wired" ]; then
    # Read the cluster's answer rather than the render's claim: a policy that exists and
    # authenticates the tenant's own key is the whole definition of wired.
    policy=$(k get egresspolicies.api.kagent.dev -A -l "fleet.local/org-id=$orgId" \
      -o jsonpath='{range .items[*]}{.metadata.name}{" "}{end}')
    echo "  policies: ${policy:-none}"
    wired=$((wired + 1))
  fi
done <<<"$rows"

echo "T36 ${wired} org(s) rewired. A BYO turn that now fails with a 401 is the org's own key being refused by OpenRouter — check it at openrouter.ai/settings/keys."
