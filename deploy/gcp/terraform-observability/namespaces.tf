# ---------------------------------------------------------------------------
# Namespaces
#
# Owned here, not by a chart: every release below runs with
# `create_namespace = false`, so an upgrade can never recreate this object and
# silently drop the Pod Security labels or the annotation naming its owner.
#
# `telemetry` holds the whole plane (collector, stores, the operator, Grafana,
# Alertmanager) because that is the address shape producers dial —
# otel-collector.telemetry.svc.cluster.local:4317 — and because the scrape
# objects, their selector, and the Workload Identity binding all live in one
# namespace by construction.
#
# `agentevals` is separate for a boring operational reason: the judge is a
# consumer of the plane, not part of it. Restarting or removing the judge must
# never take a trace store with it, and a judge that cannot reach LiteLLM should
# page nobody in the telemetry namespace.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "telemetry" {
  count = var.stack_enabled ? 1 : 0

  metadata {
    name = var.namespace

    # merge() is variadic: the plane's labels, the monitor-selector labels (so a namespace-scoped
    # selector has something to match here), and the pod-security posture, in one map.
    labels = merge(local.common_labels, local.monitor_selector, {
      component = "observability"
      # `baseline`, not `restricted` — the posture terraform-litellm and
      # terraform-flexprice also take, for the same reason: a pod refused by
      # admission does not report a policy error, it reports a rollout that
      # timed out, and `atomic` then rolls the release back to a revision nobody
      # asked for.
      #
      # Worth naming explicitly because it is a real constraint here rather than
      # a default copied around: `baseline` already disallows hostPath volumes,
      # which is one of the two reasons kube-prometheus-stack's node-exporter
      # DaemonSet stays disabled (kps.tf) — the other is that GKE Managed
      # Prometheus already provides node and kubelet series.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-observability"
    }
  }

  depends_on = [google_container_node_pool.observability]
}

# `langfuse` is the third, for the same reason as `agentevals` and one more: the
# judge and the trace store are both CONSUMERS of the plane, so retiring either one
# must not be able to take a trace store or a PVC with it. And unlike those two, this
# namespace holds a credential-bearing Secret (`langfuse-stores`) plus a cluster
# whose pods can read every tenant's prompt payloads, which is a materially different
# blast radius from a Prometheus config reload — hence its own labels, its own owner
# annotation, and the cleanup script's own case.
resource "kubernetes_namespace_v1" "langfuse" {
  count = var.langfuse_enabled ? 1 : 0

  metadata {
    name = var.langfuse_namespace

    labels = merge(local.common_labels, {
      component = "langfuse"
      # `baseline` enforced, `restricted` audited and warned — the same posture as
      # the other two namespaces in this root, and for the same reason: a pod
      # refused by admission reports a rollout that timed out, and `atomic` then
      # rolls the release back to a revision nobody asked for.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-observability"
    }
  }

  # The pool first: the taint is NO_SCHEDULE, so a namespace that admits a pod
  # before the pool exists is a Pending pod and a 900s rollback rather than an
  # ordering error.
  depends_on = [google_container_node_pool.observability]
}

resource "kubernetes_namespace_v1" "agentevals" {
  count = var.agentevals_enabled ? 1 : 0

  metadata {
    name = var.agentevals_namespace

    labels = merge(local.common_labels, {
      component = "agentevals"
      # The judge is an ordinary non-root application container, so the same
      # posture as the plane; the blog installs it with `kubectl create
      # namespace`, which inherits no labels at all and therefore no policy.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-observability"
    }
  }

  depends_on = [
    google_container_node_pool.observability,
    kubernetes_namespace_v1.telemetry,
  ]
}
