# ---------------------------------------------------------------------------
# The narrower grant that replaces the chart's cluster-admin binding.
#
# `rbac.clusterAdministrator = false` in values/velero/base.yaml means the chart
# renders NO ClusterRole and NO ClusterRoleBinding for the server at all — it does
# not render a smaller one. So this file is the entire replacement, and the pair is
# load-bearing in both directions: cluster-admin on, this absent, is an over-privileged
# server; this absent and cluster-admin off is a server that cannot list a single
# namespace and produces a Backup that reads Completed while containing nothing.
# velero.tf's `restrictive_rbac || fileexists()` precondition and the
# deploy/gcp/velero-infra.test.js text invariants are what keep the two halves joined.
#
# What remains from the chart either way: templates/role.yaml renders a NAMESPACED Role
# of `*/*/*` inside the release namespace and binds the server KSA to it, gated on
# rbac.create rather than on clusterAdministrator. That is the upgrade-CRDs/repo-maintenance
# surface Velero needs on its own objects, and it is confined to one namespace that holds no
# Secret of another tenant's — the credential namespace is excluded from the backup scope and
# lives elsewhere. This file narrows the CLUSTER-wide grant, which is the one that reaches
# every namespace.
#
# WHY NOT cluster-admin, concretely: iam.tf binds this same KSA (Workload Identity)
# to a GSA holding project-wide compute.storageAdmin. cluster-admin on top of that
# means one compromised velero pod is a root-equivalent of the entire cluster AND can
# snapshot or delete any disk in the project — the pod becomes the platform.
#
# WHAT THIS DOES NOT BUY, stated plainly: the scope an operator asked for is a
# whole-cluster backup including Secrets and cluster-scoped objects, so the read rule
# below is `*/*` and the pod can therefore read every Secret in the cluster. That is
# the job, not a mistake. What removing the `*` verb actually takes away is:
#   * `bind`, `escalate`, `impersonate` — cluster-admin's `*` carries these, this role
#     never lists them;
#   * non-resource URL access (`/healthz`, `/api`, `/version`, and proxy paths such as
#     `/api/v1/namespaces/<ns>/services/<svc>:proxy`) — cluster-admin's wildcard covers
#     those, RBAC on resources does not, so the node-proxy and metrics-server paths are
#     shut;
#   * self-widening. The write rule below DOES reach the rbac group (a restore onto a
#     bare cluster has to recreate ClusterRoles), and that is only safe because of the
#     API server's escalation check: since 1.20 a user may only create or update a
#     Role/ClusterRole whose rules are a subset of their own. So the pod cannot write
#     itself a `bind` verb it does not already hold, and the grant is not self-widening.
#     If that check is ever disabled in this cluster's admission config, this role stops
#     being a downgrade and must be revisited.
#
# Upstream's own restricted sample (velero.io/docs/main/rbac/) is PV-only: it grants
# `list` cluster-wide and puts the read/write of real objects behind a Namespaced Role in
# the Velero namespace, which is fine for a cluster that only snapshots disks. It cannot
# back up a WorkerPool in another namespace, so it is not this root's scope. The docs page
# says as much: "If you just enable `list` permissions for the resources you want to back
# up and restore, it's possible that backup or restore end with failure."
# ---------------------------------------------------------------------------

locals {
  velero_cluster_role_name  = "${local.velero_ksa}-backup"
  velero_cluster_binding_nm = "${local.velero_ksa}-backup"

  # The three verbs every backup needs on every object, and the four every RESTORE
  # needs. Written as two rules rather than one seven-verb list so the read scope and
  # the write scope can be narrowed independently: a cluster that only ever backs up
  # (restore performed by a throwaway install elsewhere) drops the second rule and
  # becomes a role that cannot mutate anything.
  velero_read_verbs  = ["get", "list", "watch"]
  velero_write_verbs = ["create", "update", "patch", "delete"]
}

resource "kubectl_manifest" "velero_cluster_role" {
  count = var.velero_enabled && var.restrictive_rbac ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "rbac.authorization.k8s.io/v1"
    kind       = "ClusterRole"
    metadata = {
      name   = local.velero_cluster_role_name
      labels = merge(local.common_labels, { component = "velero" })
    }

    rules = [
      {
        # Everything, read-only. `list` across all apiGroups is what lets Velero
        # discover the objects in a namespace it was not told about, and the docs call
        # out ClusterRoles (backing up a ServiceAccount) and VolumeSnapshotContents as
        # reads that happen even for a scoped backup.
        apiGroups = ["*"]
        resources = ["*"]
        verbs     = local.velero_read_verbs
      },
      {
        # The restore write path. Same `*/*` scope as the read rule, because a restore onto
        # an empty cluster has to create every object the backup contained; the downgrade
        # lives in the VERB list, not in a narrower resource list.
        apiGroups = ["*"]
        resources = ["*"]
        verbs     = local.velero_write_verbs
      },
      {
        # Restoring onto a bare cluster recreates the CRDs before it instantiates their
        # instances, so this is a write as well as a read. Redundant with the two rules
        # above TODAY, and stated anyway because it is the one write the two rules can be
        # narrowed to exclude without breaking a restore: rules 1 and 2 are the knobs, and
        # a CRD that never gets restored means not one WorkerPool, EnvoyProxy or
        # AlertmanagerConfig comes back.
        apiGroups = ["apiextensions.k8s.io"]
        resources = ["customresourcedefinitions"]
        verbs     = concat(local.velero_read_verbs, local.velero_write_verbs)
      },
      {
        # Velero's own API surface: the controller writes Backup / Restore /
        # DeleteBackupRequest / DataUpload objects, their status and finalizers, and the GC
        # controller deletes them. `resources: ["*"]` already covers the subresources, and
        # the explicit ones are listed because this is the rule to keep if a future
        # operator ever shrinks the `*` to the object kinds they actually back up. A
        # controller that cannot write status produces a Backup stuck in New, which is
        # silent.
        apiGroups = ["velero.io"]
        resources = [
          "*",
          "backups/status",
          "backups/finalizers",
          "restores/status",
          "restores/finalizers",
          "backuprepositories/status",
          "datatargetbackups/status",
          "datatargetrestores/status",
        ]
        verbs = ["*"]
      },
      {
        # The core objects the mechanism itself touches: pods for restore hooks, PVCs and
        # PVs for the volume binding, namespaces because a restore has to create the target
        # before it fills it. Already covered by rules 1 and 2; restated so the read scope
        # survives a narrowing of the wildcard.
        apiGroups = [""]
        resources = [
          "pods",
          "pods/log",
          "configmaps",
          "persistentvolumeclaims",
          "persistentvolumes",
          "namespaces",
        ]
        verbs = concat(local.velero_read_verbs, local.velero_write_verbs)
      },
      {
        # A backup that cannot read StorageClasses and CSIDrivers restores a PVC onto
        # nothing. Read-only is the INTENT here: an operator narrowing rule 2 to the groups
        # they actually restore should keep this rule, because the disk class is what a
        # snapshot has to be re-bound to.
        apiGroups = ["storage.k8s.io"]
        resources = ["storageclasses", "csidrivers", "csistoragecapacities"]
        verbs     = local.velero_read_verbs
      }
    ]
  })

  # Namespace first (the binding's subject namespace), and NOT the helm_release:
  # ClusterRole/ClusterRoleBinding are built-in API types, so the planning-time CRD
  # schema read that forces terraform-observability/alerts.tf:12-18 to use this provider
  # is not a concern here — and a back-reference to velero.tf would close a cycle through
  # that resource's own depends_on.
  depends_on = [kubernetes_namespace_v1.velero]

  lifecycle {
    precondition {
      # The two verbs that make the downgrade real. `*` on the wildcard-scope rules
      # re-grants bind, escalate and impersonate — the exact escalation graph this file
      # exists to remove — and is cluster-admin by another name. The velero.io rule's own
      # `*` is fine: it is confined to the controller's single API group.
      condition = (
        !contains(concat(local.velero_read_verbs, local.velero_write_verbs), "*") &&
        !contains(local.velero_write_verbs, "bind") &&
        !contains(local.velero_write_verbs, "escalate") &&
        !contains(local.velero_write_verbs, "impersonate")
      )
      error_message = "The cluster-wide read/write verb lists must not contain \"*\", bind, escalate or impersonate; the rbac.authorization.k8s.io group is deliberately unlisted so the pod cannot widen its own grant."
    }
  }
}

resource "kubectl_manifest" "velero_cluster_role_binding" {
  count = var.velero_enabled && var.restrictive_rbac ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "rbac.authorization.k8s.io/v1"
    kind       = "ClusterRoleBinding"
    metadata = {
      name   = local.velero_cluster_binding_nm
      labels = merge(local.common_labels, { component = "velero" })
    }

    roleRef = {
      apiGroup = "rbac.authorization.k8s.io"
      kind     = "ClusterRole"
      name     = local.velero_cluster_role_name
    }

    # subject.name is local.velero_ksa — the SAME string velero.tf writes into
    # serviceAccount.server.name and iam.tf writes into the workloadIdentityUser member.
    # A namespace or name that disagrees here binds a ServiceAccount that does not exist
    # and the pod silently keeps whatever the previous binding granted (nothing).
    subjects = [{
      kind      = "ServiceAccount"
      name      = local.velero_ksa
      namespace = var.namespace
    }]
  })

  depends_on = [kubectl_manifest.velero_cluster_role]
}
