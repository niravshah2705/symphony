# The collector: the one component of the local stack that cloud REUSES rather than
# replaces (docs/OBSERVABILITY_LOCAL_TO_GKE.md §5) — same chart, same binary digest, and a
# config whose component names come from reading fleet-local's ConfigMap rather than from
# the blog.
#
# Values arrive as base + generated + up to three conditional files, because Terraform's
# merge() is shallow while helm's successive --values merge is deep (maps merge, lists
# replace). The generated block carries only keys base.yaml does not: image, replicaCount,
# resources.limits (base.yaml carries `requests` alone, so a map merge adds the limit
# without disturbing it), placement, and the workload-identity annotation.
#
# The conditional files must come AFTER base.yaml and their order among themselves is
# load-bearing in exactly one place: values/kps notes the general rule, and here it bites on
# service.pipelines.traces — cloud-trace.yaml restates that pipeline's `exporters` list and
# strip-content.yaml restates its `processors` list. Two files that both restated the same
# key would silently drop one, so each restates a different key and the merge keeps both
# halves. If a future edit makes either file restate the whole pipeline, this order becomes
# a correctness question rather than a reading-comprehension one.
resource "helm_release" "collector" {
  count = var.stack_enabled ? 1 : 0

  name = local.collector_service
  # An OCI chart reference is composed by the helm provider as `${repository}/${chart}`, so
  # `repository` is the CONTAINER path and the chart name appears exactly once. Naming the
  # chart here as well asked GHCR for
  # open-telemetry/opentelemetry-helm-charts/opentelemetry-collector/opentelemetry-collector,
  # and a nonexistent path on an anonymous pull answers 403 at the token endpoint rather than
  # 404 at the manifest — so the failure reads as missing registry credentials. The other four
  # releases in this root follow the container-path form (kps.tf, tempo.tf, loki.tf,
  # agentevals.tf); this one is the same rule.
  repository = "oci://ghcr.io/open-telemetry/opentelemetry-helm-charts"
  chart      = "opentelemetry-collector"
  version    = var.collector_chart_version
  namespace  = var.namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  values = concat(
    [
      replace(replace(
        file("${path.module}/values/otel-collector/base.yaml"),
        # Tempo's OTLP gRPC receiver, as the tempo chart's own Service renders it (4317 on
        # the single `tempo` service). Not 4318: the collector's exporter speaks gRPC here.
        "@@TEMPO_ENDPOINT@@", "${local.tempo_service}.${var.namespace}.svc.cluster.local:4317"
      ), "@@LOKI_OTLP_URL@@", "http://${local.loki_service}.${var.namespace}.svc.cluster.local:3100/otlp")
      # The trailing `/otlp` in that second value is Loki's OTLP ingest prefix, not the
      # exporter's: an otlphttp exporter appends `/v1/logs` to whatever endpoint it is
      # given, so the URL Loki actually serves is <endpoint>/v1/logs = /otlp/v1/logs. An
      # endpoint without `/otlp` posts to /v1/logs, Loki answers 404, and the logs pipeline
      # looks up — `up` is green because the scrape of Loki's own metrics succeeds.
    ],
    [
      yamlencode({
        image        = local.collector_image
        replicaCount = var.collector_replicas
        resources = {
          limits = {
            cpu    = var.collector_cpu_limit
            memory = var.collector_memory_limit
          }
        }
        nodeSelector = local.observability_placement.nodeSelector
        tolerations  = local.observability_placement.tolerations

        # The Workload Identity pair, and only when Cloud Trace is what needs it.
        #
        # Both halves are gated on the same var: the annotation on the k8s ServiceAccount
        # and the workloadIdentityUser binding in iam.tf. An annotation without a binding is
        # a pod that silently falls back to the node's identity, and a binding without the
        # annotation is a grant nobody can use; either way the collector's export succeeds or
        # fails on the NODE service account's roles rather than on this root's least-privilege
        # one, which is the failure mode the binding exists to prevent. With
        # var.cloud_trace_enabled = false the collector holds no Google identity at all —
        # the honest state for a plane that exports only in-cluster.
        serviceAccount = var.cloud_trace_enabled ? {
          annotations = {
            "iam.gke.io/gcp-service-account" = google_service_account.collector[0].email
          }
        } : {}
      })
    ],
    # Redaction first: it rewrites the trace pipeline's processor list, and the two files
    # that follow restate other keys of the same pipeline.
    var.capture_content ? [] : [file("${path.module}/values/otel-collector/strip-content.yaml")],
    var.cloud_trace_enabled ? [file("${path.module}/values/otel-collector/cloud-trace.yaml")] : [],
    var.agentevals_enabled ? [
      replace(
        file("${path.module}/values/otel-collector/agentevals.yaml"),
        "@@AGENTEVALS_ENDPOINT@@", local.agentevals_otlp
      )
    ] : []
  )

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    google_container_node_pool.observability,
    helm_release.tempo,
    helm_release.loki,
  ]

  lifecycle {
    precondition {
      # The judge scores the prompt/completion content inside a trace. With redaction on,
      # every span that reaches it has had gen_ai.input.messages / gen_ai.output.messages
      # deleted in transit, so it evaluates an empty context and returns a confident number
      # for a conversation it never saw — which is worse than no score, because it is
      # rendered in a panel with no "redacted" marker anywhere.
      condition     = !var.agentevals_enabled || var.capture_content
      error_message = "agentevals_enabled requires capture_content = true: the judge scores prompt/completion attributes, and strip-content.yaml deletes them before the judge is reached."
    }

    precondition {
      # base.yaml binds the two metrics listeners to concrete container ports and the
      # ServiceMonitor in values/kps/monitors.yaml scrapes them by NAME. The chart only
      # creates the listener ports when enabled, and a monitor whose `port:` matches no
      # service port is not an error — it is a job that never appears in /targets.
      condition     = !var.stack_enabled || (var.collector_replicas >= 1 && var.collector_memory_limit != "")
      error_message = "collector_replicas must be >= 1 and collector_memory_limit must be set: the release's Service has no ready endpoints without a pod, and the memory limit is what GOMEMLIMIT is derived from (the chart computes it from the limit, so an unset limit is an unbounded collector — fleet-local's T-12)."
    }
  }
}
