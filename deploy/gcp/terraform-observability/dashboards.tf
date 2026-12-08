# ---------------------------------------------------------------------------
# Grafana dashboards, as ConfigMaps the KPS sidecar imports
#
# Why the sidecar and not the Grafana provider: the dashboards are JSON files in
# this repository (dashboards/*.json), reviewable and diffable, and the grafana
# provider would require re-encoding every panel field into HCL — at which point
# the file stops being the source of truth and a UI edit becomes invisible to
# plan. The sidecar's contract is three things, all of them in values/kps/base.yaml:
#
#   sidecar.dashboards.enabled   -> the watcher exists
#   sidecar.dashboards.label     -> which label marks a ConfigMap as a dashboard
#   sidecar.dashboards.labelValue-> the VALUE it must have (base.yaml sets "1";
#                                   `true` here would match nothing and log one line
#                                   nobody reads — deploy/gcp/observability-infra.test.js
#                                   pins the two spellings against each other)
#
# Every ConfigMap goes into var.namespace even when it describes the judge, whose own
# namespace is separate: base.yaml sets searchNamespace to @@NAMESPACE@@, so a
# dashboard created in the agentevals namespace is invisible to the sidecar. The
# dashboard is a Grafana object; only the judge's runtime lives elsewhere.
#
# @@NAMESPACE@@ substitution is the same contract as the values files and the alert
# rules: an un-substituted token in a Prometheus datasource query is not a render
# error, it is a panel that returns "no data" — indistinguishable from a plane with no
# traffic, which is the failure this whole root exists to make visible.
# ---------------------------------------------------------------------------

locals {
  # name -> attributes. The map key is BOTH the ConfigMap name suffix and the
  # expected dashboard uid, so a new file without a matching entry here is not
  # installed (an operator sees the absence) rather than half-installed.
  dashboard_specs = {
    "fleet-telemetry-plane" = {
      file = "dashboards/fleet-telemetry-plane.json"
      # Every panel here reads the plane's own telemetry, so it is useful only if
      # the plane exists.
      enabled = var.stack_enabled
    }
    "fleet-actor-sessions" = {
      file    = "dashboards/fleet-actor-sessions.json"
      enabled = var.stack_enabled
    }
    "fleet-agent-traces" = {
      file    = "dashboards/fleet-agent-traces.json"
      enabled = var.stack_enabled
    }
    "fleet-agent-evaluations" = {
      file = "dashboards/fleet-agent-evaluations.json"
      # Gated on the judge, per the plan: with agentevals not installed the Loki
      # stream has no gen_ai.evaluation.result lines and panel 3 would show a
      # pipeline that does not exist. The dashboard appearing at all is the signal.
      enabled = var.stack_enabled && var.agentevals_enabled
    }
  }

  dashboards = {
    for name, spec in local.dashboard_specs :
    name => spec if spec.enabled
  }
}

resource "kubernetes_config_map_v1" "dashboard" {
  for_each = local.dashboards

  metadata {
    name      = "grafana-dashboard-${each.key}"
    namespace = var.namespace

    labels = merge(local.common_labels, {
      # "1", matching base.yaml's sidecar.dashboards.labelValue exactly.
      grafana_dashboard = "1"
    })

    annotations = {
      # The sidecar's folder comes from base.yaml's provider.folder ("Fleet"), not
      # from here: folderAnnotation is unset, so a per-dashboard folder would need
      # the values file changed too. Recorded because it is the obvious next knob.
      "ai-fleet.internal/source" = "deploy/gcp/terraform-observability/${each.value.file}"
    }
  }

  data = {
    # The sidecar keys on the file extension; the JSON body is verbatim except for
    # the namespace token. replace() replaces EVERY occurrence, which matters: a
    # panel with three @@NAMESPACE@@ selectors and one substitution pass over the
    # first is a panel that lies.
    "${each.key}.json" = replace(file("${path.module}/${each.value.file}"), "@@NAMESPACE@@", var.namespace)
  }

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    # The sidecar watches for ConfigMaps; creating them before Grafana exists is
    # fine, but binding them to the release means a destroy of the plane also
    # removes its dashboards rather than leaving labelled orphans for the next
    # install to import.
    helm_release.kps,
  ]

  lifecycle {
    precondition {
      condition     = length(regexall("@@[A-Z_]+@@", replace(file("${path.module}/${each.value.file}"), "@@NAMESPACE@@", var.namespace))) == 0
      error_message = "Dashboard \"${each.key}\" still contains an @@TOKEN@@ after substitution. In a values file an unsubstituted token is a render error; in a Grafana panel it is a query that returns \"no data\", which reads as an idle plane. Add the token to dashboards.tf's replace() or remove it from the JSON."
    }
    precondition {
      condition     = jsondecode(replace(file("${path.module}/${each.value.file}"), "@@NAMESPACE@@", var.namespace)).uid == each.key
      error_message = "Dashboard file for \"${each.key}\" declares a different uid — a uid that differs from the map key means Grafana holds two dashboards after a rename, and the sidecar cannot delete the old one."
    }
  }
}
