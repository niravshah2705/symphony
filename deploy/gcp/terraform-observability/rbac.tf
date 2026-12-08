# ---------------------------------------------------------------------------
# RBAC: the plane's scrape permissions are the chart's, and this root adds none.
#
# There is deliberately no hand-written ClusterRole in this file. The plan's original shape
# was a `rbac.tf` declaring the scrape role (nodes, nodes/metrics, services, endpoints, pods)
# itself; reading the chart instead of writing that manifest is what changed it:
# kube-prometheus-stack already renders `fleet-kps-prometheus` (templates/prometheus/
# clusterrole.yaml, verified in the rendered output of this root's values) with EXACTLY that
# rule list —
#
#   core:      nodes, nodes/metrics, services, endpoints, pods      get/list/watch
#   discovery: endpointslices                                        get/list/watch
#   networking:ingresses                                             get/list/watch
#   nonResourceURLs: /metrics
#
# plus the matching ClusterRoleBinding and ServiceAccount. A second ClusterRole bound to the
# same ServiceAccount would be a duplicate grant with two owners: the chart's copy is
# reconciled on every upgrade, the hand-written one is not, and the day they differ the
# effective permission is the union of whichever reviewer last remembered both exist.
#
# WHAT THAT BUYS, and why the two PodMonitors in values/kps/monitors.yaml need nothing more:
# Prometheus reaches a pod's metrics endpoint by talking to the POD IP directly (the PodMonitor
# renders into a `pod:` role target), so scraping `ate-system` pods on :9090/:15020/:9191
# requires the pod READ permission the ClusterRole already grants, not a per-namespace Role.
# Same for the kubelet series: nodes/metrics + the nonResourceURL is the whole requirement.
#
# THE ONE GRANT THIS ROOT REFUSES, recorded here because it is the fix someone reaches for
# first when a cadvisor-adjacent panel looks empty: `nodes/proxy`. docs/SUBSTRATE_METRICS.md:205-211
# explains it from the substrate side — it turns Prometheus into a proxy that can execute
# arbitrary HTTP against every pod on every node through the kubelet, which on a multi-tenant
# cluster is a cluster-wide pod-access credential handed to whatever can register a ServiceMonitor.
# The chart does not ask for it either. Nothing in this root, values or manifests, mentions it;
# deploy/gcp/observability-infra.test.js asserts that across the whole directory, because a
# comment promising an absence is worth less than a check for it.
#
# The other two RBAC decisions live in the values files they belong to, both in the same
# direction (a chart default that is a cluster-wide credential read):
#   * grafana.rbac.namespaced = true   — values/kps/base.yaml, the subchart default binds a
#     ClusterRole granting get/watch/list on configmaps and secrets in EVERY namespace.
#   * loki.rbac.namespaced = true      — values/loki/base.yaml, same rule list, same reason,
#     plus sidecar.rules.enabled: false so role.yaml renders no rule at all.
# ---------------------------------------------------------------------------
