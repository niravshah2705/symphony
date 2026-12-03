#!/usr/bin/env bash
# Bash mirror of apps/control-plane/src/onboarding/names.ts — the three tenant
# naming modes, for the scripts that repair live tenants from the outside.
#
# Keep the two in step. When a name changes there, it changes here; a script that
# re-derives a name by hand is exactly how the old t26/t32 drifted from the control
# plane and read a Secret that does not exist.
#
# Usage:
#   source "$(dirname "$0")/_naming.sh"
#   resolve_tenant_names "$orgId" "$slug" "$dedicated_pool" "$project_slug" "$agent_namespace"
#   k -n "$TENANT_NS" get secret "$TENANT_SECRET"
#
# Nothing here touches a credential: it only computes names.
#
# FLEET_SHARED_NAMESPACE overrides the shared-mode namespace (same variable the
# control plane reads); it must match what scripts/setup/s07b-shared-tenant.sh made.

require_env() {
  local missing=()
  for name in "$@"; do
    [ -n "${!name:-}" ] || missing+=("$name")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "missing required value(s): ${missing[*]}" >&2
    return 1
  fi
}

# resolve_tenant_names <orgId> <slug> <dedicated_pool> [project_slug] [agent_namespace]
#
# dedicated_pool is the orgs.dedicated_pool column as psql prints it (t/true/1).
# agent_namespace is projects.agent_namespace, used only to recognise a legacy org.
# Sets: TENANT_MODE TOKEN TENANT_NS TENANT_POOL TENANT_SA TENANT_RELEASE
#       TENANT_SECRET TENANT_ID NAME_PREFIX NAME_SUFFIX
resolve_tenant_names() {
  local org_id=$1 slug=$2 dedicated=${3:-} project_slug=${4:-default} agent_ns=${5:-}

  if [ -z "$org_id" ] || [ -z "$slug" ]; then
    echo "resolve_tenant_names needs <orgId> <slug>" >&2
    return 1
  fi

  # Mode is detected, never stored: an org whose slug still differs from its id
  # predates uuid slugs, and a project still pointing at an org-* namespace is a
  # legacy tenant whatever its row says.
  case "$agent_ns" in
    org-*) TENANT_MODE=legacy ;;
    *)
      if [ "$slug" != "$org_id" ]; then
        TENANT_MODE=legacy
      elif [ "$dedicated" = "t" ] || [ "$dedicated" = "true" ] || [ "$dedicated" = "1" ]; then
        TENANT_MODE=dedicated
      else
        TENANT_MODE=shared
      fi
      ;;
  esac

  # Only shared mode needs a per-org token: its objects live in a namespace that
  # every shared-mode org shares, and the name is the ownership boundary.
  TOKEN=""
  case "$TENANT_MODE" in
    legacy)
      TENANT_NS="org-${slug}"
      TENANT_RELEASE="${slug}-kagent-tenant"
      TENANT_SECRET="litellm-${slug}-${project_slug}"
      TENANT_POOL="org-${slug}"
      TENANT_SA="org-${slug}-pool"
      TENANT_ID="$slug"
      NAME_PREFIX="${slug}-"
      NAME_SUFFIX=""
      ;;
    shared)
      TOKEN="${org_id//-/}"
      TOKEN="${TOKEN:0:8}"
      TENANT_NS="${FLEET_SHARED_NAMESPACE:-tenant-common}"
      TENANT_RELEASE="kagent-${TOKEN}"
      TENANT_SECRET="secrets-litellm-${TOKEN}"
      TENANT_POOL="pool-common"
      TENANT_SA="sa-common"
      TENANT_ID="$org_id"
      NAME_PREFIX=""
      NAME_SUFFIX="-${TOKEN}"
      ;;
    dedicated)
      TENANT_NS="tenant-${org_id}"
      TENANT_RELEASE="kagent"
      TENANT_SECRET="secrets-litellm"
      TENANT_POOL="pool-${org_id}"
      TENANT_SA="sa-${org_id}"
      TENANT_ID="$org_id"
      NAME_PREFIX=""
      NAME_SUFFIX=""
      ;;
  esac
  export TENANT_MODE TOKEN TENANT_NS TENANT_RELEASE TENANT_SECRET TENANT_POOL TENANT_SA
  export TENANT_ID NAME_PREFIX NAME_SUFFIX
}

# The chart composes every object name as <prefix><kind>-<name><suffix>
# (_helpers.tpl "kagent-tenant.objectName"), so a script must never hardcode one.
tenant_obj() { printf '%s%s-%s%s' "$NAME_PREFIX" "$1" "$2" "$NAME_SUFFIX"; }
tenant_agent() { tenant_obj agent "${1}-worker"; }
tenant_model() { tenant_obj model "$1"; }
tenant_template() { tenant_obj template "${1}-coding"; }
tenant_harness() { tenant_obj harness "$1"; }
tenant_egress() { tenant_obj egress "$1"; }
tenant_mcp() { tenant_obj mcp "$1"; }
# The Actor restores from here, so the segment is the tenant id: the slug for a legacy
# org (whose actors already have snapshots under it), the uuid for a new one.
tenant_snapshot_root() { printf '%s/%s' "${1%/}" "$TENANT_ID"; }
