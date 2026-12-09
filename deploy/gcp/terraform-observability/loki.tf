# Loki: the log store, which fleet-local has no equivalent of at all — kind's sidecar JSON
# request logs are grepped out of `docker exec` stdout (fleet-local/docs/TROUBLESHOOTING.md
# T-12), so this release is NEW on cloud rather than a port, and it is the store the Agent
# Evaluations panel reads judge scores back from.
#
# The values file is chart-verified rather than blog-shaped, and the reason it is worth
# naming here: the blog's Loki file puts `limits_config:` at chart-values TOP level, where
# this chart has no such key (its path is `loki.limits_config`). A top-level block there is
# silently ignored by helm — so the blog's own trace-correlation step runs without
# `allow_structured_metadata` and never notices. values/loki/base.yaml records that and the
# two other near-misses (`loki.storageConfig` is a dead key; `replicas`, not the older
# loki-distributed chart's `replicaCount`).
resource "helm_release" "loki" {
  count = var.stack_enabled ? 1 : 0

  name       = local.loki_service
  repository = "oci://ghcr.io/grafana/helm-charts"
  chart      = "loki"
  version    = var.loki_chart_version
  namespace  = var.namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  values = [
    replace(replace(replace(
      file("${path.module}/values/loki/base.yaml"),
      "@@LOKI_RETENTION@@", var.loki_retention
    ), "@@PVC_SIZE@@", var.loki_pvc_size), "@@STORAGE_CLASS@@", var.storage_class),
    yamlencode({
      # Placement lives under singleBinary, not at values top level: `deploymentMode:
      # SingleBinary` means that is the component that renders a pod, and the chart has no
      # top-level nodeSelector key to place (same trap as kube-prometheus-stack — see
      # kps.tf's header, and the reason local.observability_placement is spread per workload
      # rather than passed once).
      singleBinary = {
        nodeSelector = local.observability_placement.nodeSelector
        tolerations  = local.observability_placement.tolerations
      }
    }),
  ]

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    google_container_node_pool.observability,
  ]

  lifecycle {
    precondition {
      # The chart's own templates/validate.yaml refuses more than one singleBinary replica
      # when storage is `filesystem`, and values/loki/base.yaml sets replicas: 1 there. What
      # Terraform can check is the pairing an operator CAN get wrong: a retention window
      # longer than nothing. An empty retention_period means the compactor never deletes
      # and the PVC in var.loki_pvc_size fills at the first busy week.
      condition     = var.loki_retention != ""
      error_message = "loki_retention must be a duration (e.g. 15d): it is the single source for limits_config.retention_period, which compactor.retention_enabled acts on, and an empty value is a log store that never deletes."
    }
  }
}
