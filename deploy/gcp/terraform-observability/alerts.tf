# ---------------------------------------------------------------------------
# Alert rules, as one PrometheusRule
#
# One object, several files: fleet-agentic.yaml is the plane's own rules and
# fleet-evals.yaml is a group appended only when the judge is installed. They share an
# object because the operator's `ruleSelector` (local.monitor_selector, filled into
# kps.tf) is a label match, not a name list: one correctly-labelled rule is one fewer
# place an operator can forget to add the label, and the Prometheus operator validates
# every rule on reload — a group that fails is visible in
# FleetTelemetryRulesNotLoaded rather than silently absent.
#
# Why `kubectl_manifest` and not `kubernetes_manifest` (which front.tf uses for the
# NetworkPolicy): PrometheusRule is a CRD that helm_release.kps installs. The
# hashicorp/kubernetes provider reads the CRD's OpenAPI schema while PLANNING, so on a
# first install — where nothing in the namespace exists yet — a kubernetes_manifest
# rule blocks the apply that would install the very CRD it needs. The kubectl provider
# defers that lookup, which is why gavinbunney/kubectl is in required_providers at all:
# nothing else in this root needs it, since the NetworkPolicy is a built-in API type.
#
# The @@TOKEN@@ contract is the values files' contract, and the precondition below is
# what enforces it: an alert whose selector still reads "@@NAMESPACE@@" matches no
# series, and silence in an alerting rule is indistinguishable from health — which is
# the one thing this file exists to prevent.
# ---------------------------------------------------------------------------

locals {
  alert_rule_files = concat(
    ["alerts/fleet-agentic.yaml"],
    var.agentevals_enabled ? ["alerts/fleet-evals.yaml"] : []
  )

  alert_groups = flatten([
    for file in local.alert_rule_files :
    yamldecode(replace(replace(
      file("${path.module}/${file}"),
      "@@NAMESPACE@@", var.namespace
    ), "@@AGENTEVALS_NAMESPACE@@", var.agentevals_namespace)).spec.groups
  ])
}

resource "kubectl_manifest" "alerts" {
  count = var.stack_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "monitoring.coreos.com/v1"
    kind       = "PrometheusRule"

    metadata = {
      name      = "fleet-agentic"
      namespace = var.namespace

      # local.monitor_selector is what makes the operator read this object at all:
      # it is the same map kps.tf writes into prometheusSpec.ruleSelector.
      labels = merge(local.common_labels, local.monitor_selector, {
        # The operator stamps `role: alert-rules` on the rules it ships; carrying
        # it here keeps this rule in the same list an operator sees when they
        # `kubectl get prometheusrules -n <ns>`, instead of an anonymous extra.
        "role" = "alert-rules"
      })
    }

    spec = {
      groups = local.alert_groups
    }
  })

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    helm_release.kps,
  ]

  lifecycle {
    precondition {
      condition     = length(regexall("@@[A-Z_]+@@", jsonencode(local.alert_groups))) == 0
      error_message = "An alert rule still contains an @@TOKEN@@ after substitution, so its selector matches nothing and it can never fire. Add the token to alerts.tf's replace() chain (the same list the dashboards and values files keep)."
    }
    precondition {
      # A rule with no `alert` name or no `expr` is accepted by the operator and
      # rejected by Prometheus at reload time — which shows up as
      # FleetTelemetryRulesNotLoaded firing 15m later for a typo that plan could have
      # caught. Cheap to check, and it is the reload that is silent.
      condition = alltrue([
        for group in local.alert_groups : alltrue([
          for rule in group.rules : can(rule.alert) && can(rule.expr) && rule.expr != ""
        ])
      ])
      error_message = "Every rule in alerts/*.yaml needs an `alert` name and a non-empty `expr` before it reaches the operator."
    }
  }
}
