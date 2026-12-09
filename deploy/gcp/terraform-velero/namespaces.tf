# ---------------------------------------------------------------------------
# Namespace.
#
# Owned here, not by the chart: velero.tf runs with `create_namespace = false`, so
# an upgrade can never recreate this object and silently drop the pod-security
# labels or the annotation naming its owner. Same discipline as
# terraform-observability/namespaces.tf:21-51.
#
# `velero` rather than kube-system or telemetry, for a reason specific to a backup
# controller: the namespace it runs in must not be one it backs up. A Velero
# install inside a backed-up namespace restores its own BackupStorageLocation and
# Schedule objects on top of the live ones mid-restore, and the resulting
# double-GC deletes backups the operator still wants. That guarantee is a RULE, not
# a construction: `local.excluded_namespaces` (main.tf) names this namespace, because
# a Backup with no includedNamespaces takes everything else. APPLY.md §2 read the live
# Schedule and found the entry missing — the first weekly copy would have backed the
# plane up against itself — and `velero-infra.test.js` now fails if it is dropped.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "velero" {
  count = var.velero_enabled ? 1 : 0

  metadata {
    name = var.namespace

    labels = merge(local.common_labels, {
      component = "velero"

      # `baseline`, not `restricted` — the posture terraform-observability,
      # terraform-litellm and terraform-flexprice all take, for the same reason:
      # a pod refused by admission does not report a policy error, it reports a
      # rollout that timed out, and `atomic` then rolls the release back to a
      # revision nobody asked for. It matters more here than in the telemetry
      # plane because the chart ships no pod securityContext at all
      # (values.yaml:142, :147 are both `{}`), so `restricted` would refuse the
      # server pod outright on its first install.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-velero"
    }
  }

  # This root creates no node pool — the pools belong to
  # ../terraform-substrate-gke — so there is no pool object to depend on. The
  # ordering guarantee that terraform-observability gets from a pool `depends_on`
  # is provided here instead by velero_reconcile's wait-for-Ready-node step
  # (deploy.yml's observability job is the model): without a schedulable node the
  # release sits Pending until `atomic` times out at 900s.
  depends_on = [google_project_service.backup_storage]
}
