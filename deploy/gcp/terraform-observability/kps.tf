# kube-prometheus-stack: the metrics plane this root exists to add — the operator,
# Prometheus, Grafana and Alertmanager, none of which fleet-local has an equivalent of
# (kind's prometheus-deep is a bare Prometheus with one ConfigMap-scrape job: no Grafana,
# no alerts, no operator).
#
# Values arrive as three files plus a conditional fourth, and the split is a Terraform
# constraint rather than tidiness: merge() is shallow, so a single yamlencode of the whole
# shape would silently drop everything base.yaml declares that the override does not repeat.
# Helm deep-merges successive --values files (maps merge, lists replace), so:
#
#   1. values/kps/base.yaml   — the shape, with @@TOKEN@@ scalars replaced by text.
#   2. values/kps/monitors.yaml — the scrape contract, same treatment (see that file for
#      why the monitors live INSIDE this release rather than as their own manifests).
#   3. a generated block for the things that are maps of operator input: placement and the
#      three selector pairs. Selectors are here rather than token-filled in base.yaml so the
#      ONE value of var.monitor_selector_labels reaches all six fields at once.
#   4. only when var.alertmanager_receiver_url is set: the receiver block. `receivers` is a
#      list, so the merge replaces base.yaml's blackhole rather than appending to it.
#
# Each of the five sub-blocks needs placement individually: this chart has no top-level
# nodeSelector/tolerations (a `nodeSelector:` at values TOP level is not a key the chart
# reads, so such a file is a no-op that looks like it worked), and the workload it places is
# five separate pod templates — prometheus.prometheusSpec, alertmanager.alertmanagerSpec,
# prometheusOperator, grafana, kube-state-metrics. Missing one is a Pending pod, and with the
# pool tainted NO_SCHEDULE the failure surfaces as a 900s timeout plus a rollback.
locals {
  # @@TOKEN@@ substitution, written as an explicit nested replace() chain.
  #
  # Why not a fold: Terraform's NATIVE syntax has no lambda expressions — `reduce(list, init,
  # (acc, pair) => ...)` is a parse error ("Unbalanced parentheses"), verified against 1.17 — so a
  # reduce over a pair list is not available in .tf files, only in JSON syntax. And why not
  # templatefile: it would need these values files rewritten to `${token}`, and a `${...}` inside a
  # Helm values document reads to the next reviewer as Helm templating that never renders. The
  # doubled-at form is visually unambiguous, and the chain below is one line per token.
  #
  # tostring() wraps the numeric vars because replace() rejects a number argument, and the YAML side
  # needs the bare scalar.
  kps_base_values = replace(
    replace(
      replace(
        replace(
          replace(
            replace(
              replace(
                replace(
                  file("${path.module}/values/kps/base.yaml"),
                  "@@KPS_FULLNAME@@", local.kps_release_name
                ),
                "@@GRAFANA_ADMIN_SECRET@@", var.grafana_admin_secret_name
              ),
              # Both datasource URLs are locals (main.tf) rather than strings assembled here: outputs.tf
              # prints the same addresses for an operator's port-forward, and a second spelling of a
              # service URL is the drift that shows up as a datasource health check failing in the UI
              # rather than as a plan error. The ports themselves (Tempo 3200, Loki 3100) are the ones
              # each chart's own rendered Service serves, verified against the rendered manifest.
              "@@TEMPO_URL@@", local.tempo_url
            ),
            "@@LOKI_URL@@", local.loki_url
          ),
          "@@NAMESPACE@@", var.namespace
        ),
        "@@SCRAPE_INTERVAL@@", var.scrape_interval
      ),
      # Both retention limits are operator input, and both must be substituted: an unsubstituted
      # @@TOKEN@@ in `retention` is not a render error — Helm accepts any string, the operator
      # parses it as a Prometheus duration, and the Prometheus pod fails to start with a message
      # about the duration flag rather than about this values file.
      "@@PROMETHEUS_RETENTION@@", var.prometheus_retention
    ),
    "@@PROMETHEUS_RETENTION_SIZE@@", var.prometheus_retention_size
  )

  kps_monitor_values = replace(
    replace(
      replace(
        replace(
          replace(
            replace(
              replace(
                replace(
                  replace(
                    file("${path.module}/values/kps/monitors.yaml"),
                    "@@NAMESPACE@@", var.namespace
                  ),
                  "@@SCRAPE_INTERVAL@@", var.scrape_interval
                ),
                "@@GATEWAY_PATH@@", var.gateway_metrics_path
              ),
              "@@SUBSTRATE_NAMESPACE@@", var.substrate_namespace
            ),
            # The port numbers are numeric vars, hence tostring(): replace() takes strings, and the
            # YAML side wants a bare scalar (a quoted port is a port the operator rejects).
            "@@SUBSTRATE_METRICS_PORT@@", tostring(var.substrate_metrics_port)
          ),
          "@@GATEWAY_PORT_ROUTER@@", tostring(var.gateway_router_port)
        ),
        "@@GATEWAY_PORT_STATS@@", tostring(var.gateway_stats_port)
      ),
      # The app lists become inline YAML flow sequences: jsonencode of a list of strings is valid
      # YAML in a scalar position, which keeps the values file free of an indentation problem where
      # a list has to be spliced into the middle of a nested mapping.
      "@@SUBSTRATE_APPS@@", jsonencode(var.substrate_scrape_apps)
    ),
    "@@GATEWAY_APPS@@", jsonencode(var.gateway_scrape_apps)
  )
}

resource "helm_release" "kps" {
  count = var.stack_enabled ? 1 : 0

  name       = local.kps_release_name
  repository = "oci://ghcr.io/prometheus-community/charts"
  chart      = "kube-prometheus-stack"
  version    = var.kps_chart_version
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
    [local.kps_base_values, local.kps_monitor_values],
    [
      yamlencode({
        prometheus = {
          prometheusSpec = {
            nodeSelector = local.observability_placement.nodeSelector
            tolerations  = local.observability_placement.tolerations
            # matchLabels, not the bare label map: these three fields are a
            # metav1.LabelSelector, whose only keys are matchLabels/matchExpressions. The chart
            # emits whatever the value holds verbatim (`{{ tpl (toYaml …) }}`), so a flat
            # `{fleet.dev/telemetry = "enabled"}` renders as
            # `serviceMonitorSelector: {fleet.dev/telemetry: enabled}` — and a structural CRD
            # PRUNES unknown fields instead of refusing them. The release applies, the CR reads
            # back `serviceMonitorSelector: {}`, and an empty selector MATCHES EVERYTHING. So the
            # bound this file exists to impose silently becomes the opposite of a bound: every
            # monitor and every PrometheusRule in the namespace is scraped and evaluated, which
            # on a shared plane is a cardinality bill and another team's alerts firing here.
            serviceMonitorSelector = { matchLabels = local.monitor_selector }
            podMonitorSelector     = { matchLabels = local.monitor_selector }
            ruleSelector           = { matchLabels = local.monitor_selector }
            # The PVC size lives here rather than in base.yaml because it is operator input;
            # accessModes stay from base.yaml (a map merge does not disturb a list it does not
            # carry). Without storageClassName the volume lands on the cluster default, which
            # node_pool.tf documents as not the retained topology.
            storageSpec = {
              volumeClaimTemplate = {
                spec = {
                  storageClassName = var.storage_class
                  resources = {
                    requests = { storage = var.prometheus_pvc_size }
                  }
                }
              }
            }
          }
        }
        alertmanager = {
          alertmanagerSpec = {
            nodeSelector = local.observability_placement.nodeSelector
            tolerations  = local.observability_placement.tolerations
            storage = {
              volumeClaimTemplate = {
                spec = {
                  storageClassName = var.storage_class
                  resources = {
                    requests = { storage = var.alertmanager_pvc_size }
                  }
                }
              }
            }
          }
        }
        prometheusOperator = {
          nodeSelector = local.observability_placement.nodeSelector
          tolerations  = local.observability_placement.tolerations
        }
        grafana = {
          nodeSelector = local.observability_placement.nodeSelector
          tolerations  = local.observability_placement.tolerations
          # The selector above only reads monitors that CARRY the label, and a subchart does not
          # inherit the parent's commonLabels. Grafana's own ServiceMonitor therefore arrives
          # without it, and narrowing the selector would drop the one object that meters Grafana
          # itself — a silently missing job, not an error. This is the label onto that monitor only
          # (grafana/templates/servicemonitor.yaml omits `release` from this map), which is why it
          # is serviceMonitor.labels rather than extraLabels: the latter would also relabel the
          # Deployment's pod template for no reason.
          serviceMonitor = {
            labels = local.monitor_selector
          }
        }
        # Quoted: an unquoted key with a hyphen is not a valid HCL identifier.
        "kube-state-metrics" = {
          nodeSelector = local.observability_placement.nodeSelector
          tolerations  = local.observability_placement.tolerations
          # Same subchart gap: kube-state-metrics builds its monitor from
          # prometheus.monitor.additionalLabels, and without it the ksm job — the source of every
          # kube_* series the node panels use — would fall out of the narrowed selector.
          prometheus = {
            monitor = {
              additionalLabels = local.monitor_selector
            }
          }
        }
        # Quoted for the same reason. This release creates no node-exporter ServiceMonitor at all
        # (its `prometheus.monitor.enabled` stays false, so node series come from the kubelet and
        # kube-state-metrics), and this block does not enable it — it exists so that turning the
        # monitor on is a scrape that works rather than an object the narrowed selector ignores.
        "prometheus-node-exporter" = {
          prometheus = {
            monitor = {
              additionalLabels = local.monitor_selector
            }
          }
        }
      })
    ],
    var.alertmanager_receiver_url != "" ? [
      yamlencode({
        alertmanager = {
          config = {
            route = {
              receiver = "fleet-webhook"
            }
            # TWO receivers, not one: a list in a Helm values merge replaces rather than appends,
            # so this list is the whole receiver set once a URL is set — and base.yaml's Watchdog
            # child route still names blackhole. Dropping it here would reproduce, in the wired
            # shape, the dangling-name failure the dark shape hit on the cluster.
            receivers = [{
              name = "fleet-webhook"
              webhook_configs = [{
                url           = var.alertmanager_receiver_url
                send_resolved = true
              }]
              }, {
              name = "blackhole"
            }]
          }
        }
      })
    ] : []
  )

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    google_container_node_pool.observability,
  ]

  lifecycle {
    precondition {
      # The release name is not free: the grafana subchart builds its object names from
      # .Release.Name and the rest of the chart builds from fullnameOverride (main.tf), and
      # kube-prometheus-stack.fullname TRUNCATES at 26 characters (templates/_helpers.tpl).
      # A longer release name would therefore produce Prometheus/Grafana service names that
      # differ from the local.*/output values this root hands out — a datasource pointing at
      # a service that does not exist, which reads as "no data" rather than an error.
      condition     = length(local.kps_release_name) <= 26
      error_message = "kps_release_name must be at most 26 characters: the chart truncates fullname, so a longer name splits the service addresses into two families."
    }

    precondition {
      condition     = !var.stack_enabled || var.scrape_interval != ""
      error_message = "scrape_interval must be a Prometheus duration (e.g. 15s); it is substituted into the global and into every monitor endpoint, and an empty value is an invalid Prometheus CR."
    }

    precondition {
      # The CRD's own pattern, quoted in variables.tf. A percentage (the older operator's
      # "fraction of the volume" spelling) parses fine in YAML and is refused only when the API
      # server validates the Prometheus object — by which time helm has rendered everything, so
      # `atomic = true` uninstalls the whole release and the plan step never runs. Fail here.
      condition     = !var.stack_enabled || can(regex("^((0)|([0-9]*[.])?[0-9]+((K|M|G|T|E|P)i?)?B)$", var.prometheus_retention_size))
      error_message = "prometheus_retention_size must be a byte quantity with a trailing B (e.g. 40GiB, 2TB, 0) — the Prometheus CRD refuses a percentage like 80% and the Kubernetes form 40Gi alike, and with atomic=true that refusal uninstalls the fleet-kps release rather than leaving it partially applied."
    }
  }
}
