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
# The second is pod security, and it has to be `privileged` here rather than the
# `baseline` the neighbouring roots take, because of WHAT this namespace hosts: the
# WorkerPool's gVisor ate-worker pods. Their chart-rendered template asks for
# privileged-class things by name — a `hostPath` volume (`ate-base`),
# `NET_ADMIN`/`NET_RAW`/`SYS_ADMIN` capabilities, unconfined AppArmor and seccomp —
# and `baseline` refuses every one of them. Observed on `substrate-multitenant` on
# 2026-12-10: `replicaset/kagent-default-…  Error creating: pods "…" is forbidden:
# violates PodSecurity "baseline:latest"` — forever, with nothing in the Helm release
# reporting it, because the WorkerPool CR is not a helm-waitable object. This is the
# velero reasoning ("a pod refused by admission reports a rollout that timed out, not
# a policy error") landing on the OPPOSITE side: here the refusal is silent and
# permanent, and the install would present as a platform with no workers.
# `warn`/`audit = restricted` stay, so a privileged pod is still logged as a finding.
# And this is NOT a loosening relative to fleet-local: kind's `kagent` namespace
# carries no `pod-security.kubernetes.io/*` labels at all (read 2026-12-10 from
# `kind-flexprice-local`), and an unlabelled namespace is exactly `privileged` —
# that is why the same WorkerPool runs there.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "kagent" {
  count = var.kagent_enabled ? 1 : 0

  metadata {
    name = var.namespace

    labels = merge(local.common_labels, {
      component = "kagent"

      "ate.dev/api-access" = "true"

      "pod-security.kubernetes.io/enforce"       = "privileged"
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
