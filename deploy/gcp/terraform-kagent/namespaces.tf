# ---------------------------------------------------------------------------
# Namespace.
#
# Owned here, not by the chart: helm.tf runs with `create_namespace = false`, so a
# re-render can never recreate this object and drop the two things that make the
# install work. Same discipline as ../terraform-velero/namespaces.tf:23-30.
#
# `ate.dev/api-access=true` is the first of those. The live `ate-api-server`
# NetworkPolicy in the substrate namespace admits :443 from exactly two sources: the
# four control-plane pods by podSelector, and any pod in a namespace labeled
# `ate.dev/api-access=true` that is not itself a worker-pool pod — re-read on
# 2026-12-09 against this cluster, and the same gate fleet-local's s07-kagent.sh:109-114
# labels for the same reason. Without the label the controller installs clean, runs
# its migrations, and then fails on `substrate: dial ate-api … context deadline
# exceeded`: nothing in a Helm release or a plan expresses this label, which is
# precisely why it is here rather than in the chart.
#
# The second is pod security. `baseline`, not `restricted`, for the velero reason: a
# pod refused by admission does not report a policy error, it reports a rollout that
# timed out, and `atomic` then rolls the release back to a revision nobody asked for.
# It matters more here than in most roots because this chart ships worker pods and a
# tool server whose securityContext the subchart controls, and because the
# k8s-credential-provider and egress machinery that talk to kagent run outside this
# namespace entirely.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "kagent" {
  count = var.kagent_enabled ? 1 : 0

  metadata {
    name = var.namespace

    labels = merge(local.common_labels, {
      component = "kagent"

      "ate.dev/api-access" = "true"

      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-kagent"
    }
  }

  # This root creates no node pool — the pools belong to
  # ../terraform-substrate-gke — so there is no pool object to depend on, exactly as
  # ../terraform-velero/namespaces.tf:51-56 records. The ordering guarantee that
  # terraform-litellm gets from its pool `depends_on` is provided here instead by
  # kagent_reconcile's wait-for-Ready-node step: without a schedulable node on
  # `substrate-system-node-pool` the release sits Pending until `atomic` times out at
  # the release's own 1500s, and reports a Helm timeout rather than a scheduling fact.
  depends_on = [data.google_container_cluster.substrate]
}
