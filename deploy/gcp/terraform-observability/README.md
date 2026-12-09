# `terraform-observability` — the fleet telemetry plane on GKE

This root installs the agentic-observability stack on the substrate cluster: an
OpenTelemetry collector, kube-prometheus-stack (Prometheus + Grafana +
Alertmanager), Tempo, Loki, the scrape objects that make the fleet's own series
exist, four dashboards, two alert-rule files, an optional agentevals judge, and an optional
self-hosted Langfuse.

It exists because, until it did, **GKE had nowhere to put a span**. The cloud
story was Cloud Run stdout → Log Router → log-based metrics plus a GCS bucket
([`../terraform/observability.tf`](../terraform/observability.tf)) and GKE Managed
Prometheus for node/kubelet series — no OTLP listener, no trace store, no
Prometheus fed by telemetry, and no place an agent evaluation score could land.
fleet-local (kind) has run a real trio since
`fleet-local/scripts/setup/s05-observability.sh`, so every metric name this plane
publishes was measured locally first.

`docs/OBSERVABILITY_LOCAL_TO_GKE.md` is the parity map — what cloud reuses, what
cloud replaces, what the blog reference gets wrong, and which gaps remain open.
This file is what the root is and what it deliberately does *not* do.

**How it gets turned on.** `var.stack_enabled` defaults to `false` in `variables.tf`, and that default
is the contract with every deployment that has never heard of this root: unset means nothing here is
created. Enablement is therefore a repository variable, not a code change — this fleet runs with
`OBSERVABILITY_STACK_ENABLED=true`, while the front, the Direct VPC egress pair and the agentevals
judge stay unset. [`APPLY.md`](./APPLY.md) §10 lists what the CI job forwards and records the current
state of each.

## What is installed

| Release | Chart (pinned in `variables.tf`) | Role here |
|---|---|---|
| `otel-collector` | `opentelemetry-collector` 0.184.3 | the single OTLP ingress; count-connector series; per-signal pipelines |
| `fleet-kps` | `kube-prometheus-stack` 94.5.0 | Prometheus (the operator reads this root's monitors and rules), Grafana-as-code + dashboard sidecar, Alertmanager |
| `tempo` | `tempo` 1.24.4 | trace store, single-binary, RWO PVC |
| `loki` | `loki` 7.7.0 | log store, single-binary, `replicas: 1`, RWO PVC |
| `agentevals` | `agentevals` 0.15.1 | optional judge, in its own namespace, `storage.backend = memory` |
| `langfuse` | `langfuse` 2.2.0, app image pinned `3.224.1` | optional trace UI, in its own namespace: every sub-chart `deploy: false`, so Postgres/Redis/ClickHouse are the other roots' Services and the blob store is GCS |

Plus, outside Helm: a dedicated node pool (`observability-node-pool`, tainted, sized by
`node_count = var.node_min_count` unless `var.node_autoscaling_enabled` says the cluster runs an
autoscaler — an `autoscaling` block on a cluster whose autoscaler is off reserves nothing, so the
static shape is the default), three namespaces with a PodSecurity posture, the ILB front for Cloud Run
producers, the collector's NetworkPolicy, the Workload Identity pair for Cloud Trace export, and the
Secret Manager containers CI mirrors values into.

## The metric vocabulary — read this before writing a panel

Nothing in this root invents a metric name. Every panel and every alert reads a
series the repository has already measured (`docs/SUBSTRATE_METRICS.md`,
`deploy/flexprice/kind/prometheus-configmap.yaml`) or a kubelet /
kube-state-metrics series the operator provides. Two label facts cause most of
the "panel says no data" reports, and both are in
[`docs/SUBSTRATE_METRICS.md`](../../../docs/SUBSTRATE_METRICS.md) §4:

- **A pushed resource attribute is not a scrape label.** The collector's
  Prometheus exporter renames a pushed `service.name` to `exported_job`, because
  the scrape's own `job` label would otherwise be overwritten by the target. So
  `{job="…"}` finds scrape telemetry and `{exported_job="…"}` finds pushed
  telemetry.
- **The count connector's series carry `service_name`, nothing else does.**
  `substrate_spans_total`, `substrate_datapoints_total` and
  `substrate_actor_state_changes_total` get it as a *datapoint* attribute. So
  `sum by (service_name) (substrate_spans_total)` is right and
  `sum by (exported_job) (…)` on a connector series returns zero rows — as does
  the reverse on a pushed gauge.

The money path is never read from here. Settlement comes from FlexPrice usage
rows and the log-based metrics in `../terraform/observability.tf`; PromQL is the
twin that explains a number, never the oracle that produces one.

## Scrape: monitors inside the release, not beside it

The plan's original shape was a `monitors.tf` of hand-written Service/PodMonitor
objects. It is instead `values/kps/monitors.yaml`, delivered inside the
kube-prometheus-stack release, because that is where the operator's own monitors
already live — one release reconciles the whole set of scrape definitions and a
destroy of the plane cannot leave orphan monitors pointing at a deleted collector.

All three selectors (`serviceMonitorSelector`, `podMonitorSelector`,
`ruleSelector`) are `{ matchLabels = var.monitor_selector_labels }` — the `matchLabels`
wrapper is not ceremony. Those fields are a `metav1.LabelSelector`, a structural CRD
prunes keys it does not know, and an **empty** selector matches everything: a flat label
map applies green and leaves the plane scraping the whole namespace. And every monitor,
pod monitor and rule the plane reads carries those same labels, including the two that
come from subcharts (`grafana.serviceMonitor.labels`,
`kube-state-metrics.prometheus.monitor.additionalLabels`) — `commonLabels` does not
cross into a subchart, so a monitor that looks configured is silently outside the
selector. The blog sets `*SelectorNilUsesHelmValues: false` to scrape the whole cluster;
that is out,
because on a multi-tenant plane it ingests every tenant namespace's cardinality
into one billable pool. The consequence an operator must know: **your own monitor
is created, valid, and ignored unless it carries those labels** — the output
`monitor_selector_labels` prints them.

## The front, the tag, and the policy

Cloud Run services (billing's actor-session sweeper, the orchestrator) cannot
dial a cluster Service IP, so `front.tf` optionally gives them an internal load
balancer in front of the collector. It is dark by default
(`telemetry_front_enabled`, `telemetry_vpc_egress_enabled`), and the two roots
that must change together are noted in [`APPLY.md`](./APPLY.md).

Least privilege on this front is two objects that read the same locals, because no
single mechanism covers both axes:

- `google_compute_firewall.telemetry_otlp` targets **GCE network tags**
  (`local.observability_node_tag`, set on the pool in `node_pool.tf`) and admits
  only `var.cloud_run_egress_cidr`. This provider version has no label-based firewall
  targeting at all — `target_service_labels` fails `terraform validate` — and
  GKE's auto tag (`gke-<cluster>-<pool>-<hash>`) is unpredictable and changes on
  node auto-repair, so the tag here is user-managed and owned by this root.
- `kubernetes_manifest.collector_network_policy` narrows the same ports to pods:
  the plane's own namespace plus the substrate and kagent namespaces, and the
  services CIDR as an `ipBlock`. A NetworkPolicy has no node selector, which is
  why the pair needs both objects rather than one clever one.

`../terraform-substrate-gke/gke.tf:56` currently sets
`network_policy_config { disabled = true }`, so the policy is **admitted but not
enforced** on the substrate cluster today. It is written so that flipping that
flag does not change what is allowed, and the recorded gap is in the parity doc.

## Secrets: names only

`secrets.tf` declares Secret Manager **containers** and the CI writer grant, and
nothing else. Terraform never holds a value: no admin password, no judge key, no
LiteLLM master key. Two consequences that are easy to get wrong and are enforced
by the suite:

- Grafana's `admin.existingSecret` is read by the chart for **two** keys
  (`admin-user`, `admin-password`), so both must be seeded.
- The judge's key is its own container
  (`agentevals-judge-openai-api-key`). The blog's step copies
  `default-model-config`'s `OPENAI_API_KEY` out of the kagent namespace with
  `kubectl` and pipes it into `kubectl create secret` — that path puts a provider
  key through a terminal and creates a second home for a credential this
  repository already tracks. Seeding (`deploy/gcp/deploy.sh`, after this root's apply has
  created the containers — see APPLY.md §2) is the supported route.

## Dashboards and alerts

Four dashboards in `dashboards/` (ConfigMaps labelled `grafana_dashboard = "1"`,
imported by the sidecar into the `Fleet` folder) and two rule files in `alerts/`
(one `PrometheusRule` whose labels come from the same selector the operator
reads). Both keep the `@@NAMESPACE@@` token contract, and both files' tokens are
substituted in the .tf that loads them — an unsubstituted token in a values file
is a render error, but in a panel or a rule it is silence, which is why
`dashboards.tf` and `alerts.tf` each carry a precondition that no `@@…@@`
survives substitution.

## What this root does not do

- **Does not create the cluster.** It reads `substrate-multitenant`, so destroying
  the plane can never take a cluster with it.
- **Does not replace fleet-local.** The kind stack stays the development oracle;
  nothing under `fleet-local/` is written by this root, and the only reads are the
  collector image reference and the two contract ConfigMaps.
- **Does not own kagent.** The kagent UI ingress here points at
  `kagent-ui.kagent.svc`; no root in this repository installs that release (the
  operator comes from the installer, `../terraform-substrate-gke` only grants the
  publish RBAC in `kagent_rbac.tf`, and `../terraform/kagent.tf` declares no
  resources), so this root fronts a service it does not create.
- **Does not configure the producers' OTLP endpoint.** The agent's
  `OTEL_EXPORTER_OTLP_ENDPOINT`, the `egress` grant that lets an Actor reach the
  collector, and the content-capture toggle are all in the substrate/kagent install's
  own values, which this root must not own. It publishes
  `otel_collector_otlp_http_base_url` for that install to read, and no sampling
  processor exists on either side — see [`APPLY.md`](./APPLY.md) §1 and
  `../terraform-substrate-gke/README.md`.
- **Does not persist Grafana.** `persistence.enabled = false` with an explicit
  `emptyDir.sizeLimit`, because the dashboards are files in this repository and a
  1-PVC Grafana on a plane whose stores already own the pool's disk is a second
  stateful thing to back up.
- **Does not ask for `nodes/proxy`** or a cluster-admin anywhere. See
  [`rbac.tf`](./rbac.tf) for why the chart's own ClusterRole is the whole grant.

## Layout

| File | Owns |
|---|---|
| `versions.tf` | provider constraints, GCS backend (`prefix = substrate/observability`) |
| `main.tf` | cluster data source, four providers, labels, the node **tag**, placement, OTLP ports, the collector image read from fleet-local, every service address |
| `variables.tf` | every input, each with the consequence of changing it |
| `apis.tf` | the Cloud Trace API, and why nothing else is enabled here |
| `node_pool.tf` | the dedicated pool, its taint, and the tag the firewall targets |
| `namespaces.tf` | `telemetry` + `agentevals` + `langfuse`, PodSecurity posture, the owner annotation |
| `kps.tf` | the kube-prometheus-stack release: base values, monitor values, selectors, storage, the dark Alertmanager route |
| `values/kps/base.yaml` | operator + Prometheus + Grafana + Alertmanager config, the sidecar label contract |
| `values/kps/monitors.yaml` | the ServiceMonitors and PodMonitors, in the release that reads them |
| `collector.tf` | the collector release: base + image/placement + up to three conditional value files |
| `values/otel-collector/base.yaml` | receivers, processors, exporters, the count connector, the memory limiter, `metric_expiration` |
| `values/otel-collector/{strip-content,cloud-trace,agentevals}.yaml` | the three gated config overlays |
| `tempo.tf` / `loki.tf` | the two trace/log stores, both single-binary on retained PVCs |
| `agentevals.tf` | the judge release, its ingress, and the kagent UI ingress |
| `langfuse.tf` | the Langfuse release: bucket + GSA pair, the two db-init Jobs, the reused-store values chain |
| `values/langfuse/base.yaml` | every store external, every credential a `secretKeyRef`, no ingress |
| `front.tf` | the ILB address + Service, the firewall rule, the collector NetworkPolicy |
| `rbac.tf` | the argument for why this root writes no RBAC of its own |
| `iam.tf` | the collector GSA, the Workload Identity pair, the Cloud Trace role |
| `secrets.tf` | the Secret Manager containers and CI grants — names only |
| `dashboards.tf` / `dashboards/*.json` | the four Grafana dashboards and their `@@NAMESPACE@@` substitution |
| `alerts.tf` / `alerts/*.yaml` | one PrometheusRule assembled from the gated rule files |
| `outputs.tf` | the addresses another root or an operator pastes in |
| `terraform.tfvars.example` | the defaults an operator copies, pinned against `variables.tf` by `deploy/gcp/observability-infra.test.js` |

Commands, from this directory:

```bash
terraform init -backend-config="bucket=<state-bucket>" -backend-config="prefix=substrate/observability"
terraform plan  -var="project_id=<project>" -var="stack_enabled=true"
terraform validate && terraform fmt -check -recursive
node --test ../../observability-infra.test.js      # from deploy/gcp/
```

Step-by-step, including the seed list, the apply ordering with the other roots,
and the verify queries: [`APPLY.md`](./APPLY.md).
