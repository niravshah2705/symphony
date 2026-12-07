# ---------------------------------------------------------------------------
# Namespaces
#
# Owned here, not by the chart: the helm_release below runs with
# `create_namespace = false`, so an upgrade can never recreate this object and
# silently drop the Pod Security label or the annotation that says who owns it.
#
# Two namespaces, because the shared Postgres is not a LiteLLM-owned object even
# though this root declares it. `var.namespace` holds the proxy; the database and
# its volume live in `var.shared_stores_namespace` so that neither `terraform
# destroy` of this root nor a re-install of the FlexPrice stack can take a
# metadata store down as collateral. That separation is the whole reason the
# database is hand-rolled here instead of coming from either chart.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "litellm" {
  count = var.litellm_enabled ? 1 : 0

  metadata {
    name = var.namespace

    labels = merge(local.common_labels, {
      component = "llm-gateway"
      # `baseline`, not `restricted`. The LiteLLM proxy container would pass
      # restricted (the chart's podSecurityContext sets runAsNonRoot and
      # seccomp RuntimeDefault), but the pod it shares a namespace with here does
      # not: the callback initContainer copies files with an image that runs at
      # uid 0, and the Postgres in the sibling namespace does the same at 999.
      # Enforce restricted and admission refuses the pod, and the symptom is a
      # CrashLoop-free `Pending` whose event names a namespace policy rather than
      # an image.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
    }
  }

  depends_on = [google_container_node_pool.litellm]
}

resource "kubernetes_namespace_v1" "shared_stores" {
  count = var.litellm_enabled ? 1 : 0

  metadata {
    name = var.shared_stores_namespace

    labels = merge(local.common_labels, {
      component = "shared-stores"
      # Same posture as above, and for the concrete reason the flexprice root
      # records: the upstream postgres image's entrypoint needs SETGID/CHOWN on
      # its volume, so `restricted` refuses the database outright.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
    }
  }

  depends_on = [google_container_node_pool.litellm]
}
