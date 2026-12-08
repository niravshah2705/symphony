# fleet-local's Jaeger all-in-one replacement: the durable trace store the collector
# exports to, and the Grafana data source behind the Agent Trace Search panel.
#
# Image pinning: the tempo chart composes its reference as
# `<tempo.registry>/<tempo.repository>:<tempo.tag>`, and tempo.tag is empty in the
# chart, so it falls back to the chart appVersion (Tempo 2.9.0). fleet-local has no
# tempo to inherit a digest from — its spans live in Jaeger
# (jaegertracing/jaeger:2.22.0@sha256:836b967b5abcf1f7758066aa6b348619267a2f1459f72d472840570f9bd88a17,
# read out of fleet-local/deploy/observability/otel-system.json) — so there is no
# measured upstream digest for this image, and `pinLater` keeps that visible in the
# plan output instead of pretending a parity pin exists. The CI verify step reads the
# running tag back out of the pod spec.
resource "helm_release" "tempo" {
  count = var.stack_enabled ? 1 : 0

  name       = "tempo"
  repository = "oci://ghcr.io/grafana/helm-charts"
  chart      = "tempo"
  version    = var.tempo_chart_version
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
      file("${path.module}/values/tempo/base.yaml"),
      "@@PVC_SIZE@@", var.tempo_pvc_size
    ), "@@STORAGE_CLASS@@", var.storage_class), "@@TRACE_RETENTION@@", var.trace_retention),
    yamlencode({
      nodeSelector = local.observability_placement.nodeSelector
      tolerations  = local.observability_placement.tolerations
    }),
  ]

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    google_container_node_pool.observability,
  ]

  lifecycle {
    # A precondition rather than a cross-variable `validation`: that needs Terraform
    # >= 1.9 and versions.tf declares >= 1.5.0 (same choice as terraform-litellm/helm.tf).
    precondition {
      condition     = var.trace_retention != ""
      error_message = "trace_retention must be a Tempo duration (e.g. 72h): with no retention the compactor never deletes, and a 30Gi PVC fills at the first busy week."
    }
  }
}
