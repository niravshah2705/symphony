# ---------------------------------------------------------------------------
# RBAC for workflow publishing, one grant per tenant namespace
# ---------------------------------------------------------------------------
# `POST /api/workflows/:id/materialize` and `/runtime/ensure`
# (packages/shared-core/src/workflow/materialize.js) apply Agents, Harnesses and
# ModelConfigs into the organization's own namespace — the atespace — with every
# object name prefixed by a hash of the project id. Nothing in the deploy path
# creates those objects, so a cluster whose root omits this file answers every
# publish with a 403 that reads like a broken CRD rather than a missing grant.
#
# Scope, and why it is this wide:
#   - The object is a namespaced Role, never a ClusterRole. The tenant namespace
#     IS the tenancy boundary — org A's publisher must not be able to apply an
#     Agent into org B's atespace — and one Role per namespace makes the boundary
#     the same thing the namespace isolation already enforces.
#   - The CRD verbs are on the whole collection, not on `resourceNames`. The
#     per-project prefix is `p<sha8>` of a project id that terraform does not
#     know at plan time, so an explicit name list could not be rendered; pinning
#     names here would mean either an empty grant or a grant that widens to
#     everything the moment someone gives up on the list. `resourceNames` is
#     deliberately absent — see substrate.tf:656, where the prefix IS statically
#     known (`ate-client`) and therefore pinned.
#   - `configmaps` is in the core group, not `api.kagent.dev`: `renderAgentCrd`
#     emits a prompt ConfigMap beside the Agent that references it, so a grant
#     without it publishes an Agent stuck on ResolvedRefs.
#
# Nothing here carries a credential. The subject is the identity the control
# plane already federates as (substrate.tf:641) — Terraform writes the permission
# to touch these objects, not the token used to present it.

locals {
  # Empty names the same federated identity the ate-client token is minted for, so
  # an operator who set `power_ci_sa_email` / `substrate_token_creator_user` for the
  # cluster workflow does not have to say it twice. Setting kagent_publisher_user
  # narrows publishing to its own identity, which is the better posture once the
  # deployer is a human-usable one.
  kagent_publisher_user = var.kagent_publisher_user != "" ? var.kagent_publisher_user : local.substrate_token_creator_user

  # Where the grant goes: every namespace this root binds to an organization, PLUS
  # every atespace the deployment declares without this root owning it. The second
  # set is not optional plumbing — `local.tenants` alone covers only tenants
  # provisioned up front from var.tenant_bindings, and a tenant onboarded at login has
  # its namespace created by the provisioner over ateapi. A Role that misses that
  # namespace is invisible in the plan and reads as a broken CRD install on publish.
  # Static bindings are merged last so the organization id they carry wins over the
  # name-only entry from the declared list.
  kagent_declared_spaces = [
    for raw in split(",", replace(var.kagent_publisher_namespaces, " ", "")) : trimspace(raw) if trimspace(raw) != ""
  ]
  kagent_grant_spaces = var.kagent_enabled ? merge(
    { for ns in local.kagent_declared_spaces : ns => "" },
    { for ns, org_id in local.tenants : ns => org_id },
    # The shared tenant is a namespace this root creates and no organisation binds, so it
    # arrives in neither of the sets above. Left out, every shared-mode publish would 403 with
    # a plan that shows a correctly-granted cluster; empty org id, because the namespace is
    # not owned by one org.
    local.shared_grant_space,
  ) : {}
}

resource "kubectl_manifest" "kagent_publisher_role" {
  for_each = local.kagent_grant_spaces

  yaml_body = <<-YAML
    apiVersion: rbac.authorization.k8s.io/v1
    kind: Role
    metadata:
      name: ${var.kagent_publisher_role_name}
      namespace: ${each.key}
      labels:
        tenant: ${each.key}
        %{if each.value != ""}ai-fleet.internal/organization-id: ${each.value}%{endif}
    rules:
      - apiGroups: ["api.kagent.dev"]
        resources: ["agents", "agenttemplates", "harnesses", "modelconfigs", "remotemcpservers", "egresspolicies"]
        verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
      - apiGroups: [""]
        resources: ["configmaps"]
        verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  YAML

  depends_on = [kubernetes_namespace_v1.tenants]
}

# The subject is a `User`, for the reason substrate.tf:641 states: a GCP service
# account reaching GKE through Workload Identity Federation is presented to the
# API with its email as its Kubernetes username. `kind: ServiceAccount` names a
# Kubernetes-native SA in the binding's namespace and would bind nothing, so the
# publish would 403 while the plan shows a RoleBinding nobody can tell is dead.
resource "kubectl_manifest" "kagent_publisher_role_binding" {
  for_each = local.kagent_grant_spaces

  yaml_body = <<-YAML
    apiVersion: rbac.authorization.k8s.io/v1
    kind: RoleBinding
    metadata:
      name: ${var.kagent_publisher_role_name}
      namespace: ${each.key}
      labels:
        tenant: ${each.key}
        %{if each.value != ""}ai-fleet.internal/organization-id: ${each.value}%{endif}
    roleRef:
      apiGroup: rbac.authorization.k8s.io
      kind: Role
      name: ${var.kagent_publisher_role_name}
    subjects:
      - apiGroup: rbac.authorization.k8s.io
        kind: User
        name: ${local.kagent_publisher_user}
  YAML

  depends_on = [kubectl_manifest.kagent_publisher_role]
}
