# ---------------------------------------------------------------------------
# Namespace
#
# Owned here, not by a chart: this root installs no Helm release, so there is
# exactly one owner of the object and no `helm upgrade` that could recreate it
# and silently drop the Pod Security labels or the annotation that says who owns
# it.
#
# `fleet-system` is the name fleet-local's own manifests use
# (fleet-local/deploy/bff/*.yaml), so the kind profile and this root agree and an
# operator reading either one is looking at the same namespace.
# ---------------------------------------------------------------------------

resource "kubernetes_namespace_v1" "fleet_system" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name = var.namespace

    labels = merge(local.common_labels, {
      component = "fleet-bff"
      # `baseline`, not `restricted`. The BFF image sets no pod securityContext
      # (fleet-local/deploy/bff/deployment.yaml), so its container runs as
      # whatever USER the Dockerfile declares and nothing here can assert
      # runAsNonRoot without an image change. Enforcing `restricted` would refuse
      # the pod at admission, and the symptom is a `Pending` whose event names a
      # namespace policy rather than an image — so the posture is honest about
      # what it is: baseline enforced, restricted audited and warned.
      "pod-security.kubernetes.io/enforce"       = "baseline"
      "pod-security.kubernetes.io/audit"         = "restricted"
      "pod-security.kubernetes.io/warn"          = "restricted"
      "pod-security.kubernetes.io/warn-version"  = "latest"
      "pod-security.kubernetes.io/audit-version" = "latest"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-fleet"
    }
  }
}
