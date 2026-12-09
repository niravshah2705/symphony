# Observability: local (kind) → GKE — why the two shapes differ, and what keeps each honest

**Framing first.** This is the fourth parity map in the series, after
[`FLEXPRICE_LOCAL_TO_GKE.md`](./FLEXPRICE_LOCAL_TO_GKE.md),
[`LITELLM_LOCAL_TO_GKE.md`](./LITELLM_LOCAL_TO_GKE.md) and
[`LANGFUSE_LOCAL_TO_GKE.md`](./LANGFUSE_LOCAL_TO_GKE.md), and it is the one where
"the same artifacts, a different conveyance" needs the most qualification. The
local stack is **three hand-written Deployments in a namespace called
`otel-system`** plus two ConfigMap snapshots; the cloud stack is **five Helm
releases in a namespace called `telemetry`, on a node pool of its own**. The
*measurements* are identical — same connector, same three `substrate_*` counts,
same `deltatocumulative`, same 15s scrape interval — because every metric name in
this plane was measured on kind first, and `deploy/gcp/observability-infra.test.js`
refuses a name that does not already exist in
[`SUBSTRATE_METRICS.md`](./SUBSTRATE_METRICS.md) or an upstream exporter.

What is *not* carried over is the packaging, the durability, and one exporter:
kind has no trace store behind a UI, no log store at all, no Grafana, no
alerting, and no judge. GKE gets Tempo, Loki, kube-prometheus-stack (Prometheus +
Grafana-as-code + Alertmanager) and an optional agentevals judge — the shapes the
[`kagent instrumentation blog`](https://kagent.dev/blog/instrumenting-agentic-observability)
recommends, with the deviations listed in §4.

The standing constraint from the prior three tasks still applies: fleet-local/kind
remains the development path, byte-identical. **No file under `fleet-local/`
changes for this work.** This root *reads* two local artifacts and nothing else —
the collector image reference out of
`fleet-local/deploy/observability/otel-system.json` and, at test time, the two
contract ConfigMaps under `deploy/flexprice/kind/`.

| | fleet-local (kind) | GKE |
|---|---|---|
| Owner script / root | `fleet-local/scripts/setup/s05-observability.sh` | `deploy/gcp/terraform-observability/` |
| Namespace | `otel-system` | `telemetry` (+ `agentevals`) |
| Collector | `otel/opentelemetry-collector-contrib:0.163.2` (digest-pinned), one Deployment | chart `opentelemetry-collector` 0.184.3, image reference *read from the local manifest* |
| Traces | Jaeger 2.22.0, UI on 16686 | Tempo 1.24.4 on a retained PVC, read through Grafana |
| Metrics | `prom/prometheus:v3.15.1` + one ConfigMap | `fleet-kps` (kube-prometheus-stack 94.5.0) + CRD-defined monitors |
| Logs | `debug` exporter — there is no log store | Loki 7.7.0 on a retained PVC |
| Dashboards | none (Grafana is not installed locally) | four JSON files in `dashboards/`, imported by the sidecar |
| Alerting | none | Alertmanager, dark by default (a named `blackhole` receiver) |
| Evaluation | none | agentevals 0.15.1, opt-in, own namespace |
| Langfuse sink | `otlphttp/langfuse` exporter inside the collector | **absent from the collector** — the agent's OTLP sink, not this plane (§3) |
| Exposure | ClusterIP only; `scripts/port-forwards.sh` | ClusterIP + an optional internal LB front for Cloud Run producers, dark |
| Node placement | the single kind node, no taints | dedicated tainted pool `observability-node-pool` |

## 1. The local stack, as it runs today

`s05-observability.sh` does four things, in order:

1. applies `deploy/flexprice/kind/prometheus-configmap.yaml` and
   `deploy/flexprice/kind/otel-collector-configmap.yaml` — **snapshots captured from
   the live cluster** by `scripts/kind-metrics-install.sh --snapshot`, which is also
   the guard that fails when the cluster and the in-tree copy disagree;
2. applies `fleet-local/deploy/observability/otel-system.json`: three
   digest-pinned Deployments (collector, `jaeger`, `prometheus`) with their Services,
   ClusterIP only, no Ingress by design;
3. mints `otel-system/langfuse-otlp-keys` from `langfuse/langfuse-stores` and restarts
   the collector so `LANGFUSE_OTLP_BASIC` resolves — an env reference, never a literal
   in a ConfigMap, because a ConfigMap is a plain `get`-able object;
4. runs the `kind-metrics-install.sh` guard last, deliberately after the mint.

`OTEL_REPLICAS=0` scales the three Deployments to zero without deleting the
manifests (memory on the single node is the constraint; see
`fleet-local/docs/TROUBLESHOOTING.md` T-12). The consequence recorded in that script
is the one a cloud reader should know: `SUBSTRATE_METRICS.md` has actor-session
billing reading *this* Prometheus, so scaling it to zero takes the local cost
graphs and the reconciliation oracle with it.

The telemetry contract itself is small and load-bearing:

- **receivers**: OTLP gRPC `:4317` and HTTP `:4318`, nothing else;
- **connectors**: a single `count` connector producing `substrate_spans`,
  `substrate_datapoints` and `substrate_actor_state_changes`, keyed on
  `service.name` (with `default_value: unknown`) and, for the log count,
  `ate.actor.state` (with no default, which is what drops workload logs);
- **processors**: `batch` everywhere, `deltatocumulative` (`max_streams: 10000`)
  only on `metrics/count-out`;
- **pipelines**: `traces`, `metrics`, `logs`, the three `*/count` readers, and
  `metrics/count-out`. The `logs` pipeline exports to `debug` only, and the local
  comment states why: a consumer takes the *last* event per actor, so a filtered
  record reports a stale state with no sign anything is missing.

## 2. The GKE conveyance

`deploy/gcp/terraform-observability` installs the same measurement story in five
releases on a dedicated pool, and CI converges it as its own job
(`observability_reconcile` in `.github/workflows/deploy.yml`, after
`litellm_reconcile`, gated on `run_observability` and excluded from
`deploy_all`). See the root's [`README.md`](../deploy/gcp/terraform-observability/README.md)
for what each file owns and [`APPLY.md`](../deploy/gcp/terraform-observability/APPLY.md)
for the runbook.

The four decisions that are *this* root's, not a translation of a local file:

- **A pool of its own.** `.github/workflows/substrate-cluster-power.yml` stops the
  pools it knows by name at 03:00, and a stopped pool under a zonal PersistentDisk is
  a TSDB, a block store and a chunk store whose data directory outlived its node. The
  taint `fleet.dev/dedicated=observability:NoSchedule` is the ownership boundary: a
  telemetry apply can never evict the node a database is on. The pool reserves
  `node_min_count` nodes through `node_count`, not through GKE's per-pool `autoscaling`:
  on a cluster whose autoscaler is off — which is what this fleet's substrate cluster
  is — an `autoscaling` block is accepted, reads back as configured, and leaves the
  instance group at zero, so the plane would install into a pool with no node. Opting a
  cluster in is `var.node_autoscaling_enabled = true`, and `APPLY.md` §4 is the check.
- **Grafana, Prometheus and Alertmanager arrive as one release.** The plan's original
  shape was four separate installs; the blog's kube-prometheus-stack shape collapsed
  them, and it is also where the scrape objects already live — the monitors ship
  *inside* the release that reads them, so a destroy cannot leave orphan monitors
  pointed at a deleted collector.
- **Secrets are names, never values.** `secrets.tf` declares the containers and the
  CI writer grant. The judge's key is its own container; the blog's `kubectl get
  secret … | kubectl create secret` path would put a provider key through a terminal
  and create a second home for a credential this repository already tracks.
- **The producers' endpoint is not a Terraform input.** This root publishes
  `otel_collector_otlp_http_base_url`; whoever runs the substrate/kagent install
  points `OTEL_EXPORTER_OTLP_ENDPOINT` at it, exactly as
  `fleet-local/deploy/charts/kagent-tenant/ci/values-fleet.yaml:91-96` spells the
  local form.

**Enablement state, so a reader knows which side of the table is live.** `var.stack_enabled` stays
`false` in the module, and the plane is turned on by the repository variable
`OBSERVABILITY_STACK_ENABLED` — set to `true` on the reference fleet on 2026-12-08, with the front,
the Direct VPC egress pair and the judge still unset. A deployment that never sets the variable
therefore matches the left column of every row below, byte for byte; the right column describes the
reference fleet. `deploy/gcp/terraform-observability/APPLY.md` §10 is the per-variable list.

## 3. Parity map — every local area versus its GKE counterpart

| Area | fleet-local | GKE | Verdict |
|---|---|---|---|
| OTLP receivers | gRPC 4317 + HTTP 4318, `0.0.0.0` | same two ports; `jaeger`/`zipkin`/`prometheus`/`debug` receivers explicitly `null` | equivalent |
| Volume counts | `count` connector, three metrics, `service.name` + `ate.actor.state` | same connector block, same attribute lists | **identical contract** |
| Delta → cumulative | `deltatocumulative`, `max_streams: 10000` on `metrics/count-out` | same processor, same cap, same placement | identical |
| `metric_expiration` | not set (Prometheus' own default) | 60m on the exporter, explicit | deliberate addition |
| Trace sink | `otlp/jaeger` → `jaeger.otel-system:4317` | `otlp_grpc/tempo` → `tempo.telemetry:4317`, plus `googlecloud` when `cloud_trace_enabled` | equivalent, different store |
| Log sink | `debug` | `otlp_http/loki` → `loki.telemetry:4318` | local has no log store; this is a new capability, not a migration |
| Langfuse sink | `otlphttp/langfuse` with `${env:LANGFUSE_OTLP_BASIC}` | **removed** | deliberate: `deploy/gcp/langfuse-cloud.test.js` forbids a second Langfuse path. The agent's OTLP sink is the SaaS endpoint through the sidecar, and Analytics reads its REST API; a collector-side exporter would be a fifth home for the key pair (`LANGFUSE_LOCAL_TO_GKE.md`) |
| Self telemetry | `telemetry.metrics.readers` bound to `0.0.0.0:8888` | same binding (chart `ports.metrics`), because `otelcol_receiver_accepted_*` is the only series that separates "sent nothing" from "never arrived" | equivalent |
| Scrape definition | one `prometheus-config` ConfigMap, annotation-driven `kubernetes-pods` + `otel-collector-self` | `values/kps/monitors.yaml`: 1 ServiceMonitor + 2 PodMonitors, in the release | equivalent intent, cloud cannot rely on the `prometheus.io/*` annotations because the selector model ignores them |
| Scrape filter | keep `(substrate\|otelcol)_.*` | `(substrate\|otelcol\|gen_ai)_.*` on the collector, `(substrate\|otelcol)_.*` on the actors | cloud adds `gen_ai_*` for the judge path |
| Selection | annotation-based, everything in two namespaces | `serviceMonitorSelector` / `podMonitorSelector` / `ruleSelector` all from `var.monitor_selector_labels`; `*SelectorNilUsesHelmValues` stays `true` | **the blog's `false` is out** — on a multi-tenant plane it ingests every namespace's cardinality into one billable pool |
| Storage | `emptyDir` (a kind restart loses it, and nobody minds) | `fleet-retained` StorageClass PVCs for Prometheus, Tempo and Loki. The class itself is produced by `terraform-litellm`, not here | deliberate deviation |
| Retention | Prometheus' default | 15d metrics, 72h traces, 15d logs (`var.prometheus_retention`, `var.trace_retention`, `var.loki_retention`), plus a Prometheus size ceiling as a byte quantity (`var.prometheus_retention_size` = `40GiB`) — the CRD refuses the `80%` fraction form, and discovers that by uninstalling the release. The log window is `limits_config.retention_period`: the older `max_look_back_period` is not a `limits_config` field in Loki 3.x, and a config carrying it stops the binary at parse | deliberate addition |
| Dashboards | none | `dashboards/*.json`, ConfigMaps labelled `grafana_dashboard = "1"`, sidecar-imported into a `Fleet` folder | new capability |
| Alerting | none (and nothing to alert on without a store) | `alerts/fleet-agentic.yaml` always, `alerts/fleet-evals.yaml` with the judge; Alertmanager routes to `blackhole` until `var.alertmanager_receiver_url` is set — including the chart's inherited Watchdog-silencing child route, which must be re-declared onto a receiver this root names or the operator never builds the Alertmanager at all | new capability, dark by default |
| Evaluation | none | agentevals judge, `storage.backend = "memory"`, own namespace, `rbac.create = false`, `automountServiceAccountToken = false` | new capability, opt-in |
| UI exposure | port-forward | port-forward, plus the judge's own ingress; the kagent UI ingress here fronts `kagent-ui.kagent.svc`, a Service **no root in this repository installs** | deviation recorded in §6 |
| Node placement | single node, no taints | dedicated tainted pool, `nodeSelector` + toleration on all five releases | deliberate deviation |
| Namespace hardening | kind default posture | `pod-security.kubernetes.io/enforce = baseline`, `audit`/`warn = restricted` on both namespaces | deliberate deviation |
| RBAC | the `prometheus` ServiceAccount's own bindings | **none written here**: the chart's `fleet-kps-prometheus` ClusterRole is exactly the required rule list. `nodes/proxy` is refused, in [`rbac.tf`](../deploy/gcp/terraform-observability/rbac.tf) and by the suite | equivalent end state, one owner |
| Network posture | ClusterIP, nothing else | ClusterIP + optional ILB front; the firewall targets the pool's **GCE network tag** and the collector carries a pod-level `NetworkPolicy` | deliberate addition |

## 4. Where the blog reference is followed, and where it is wrong

The blog
([`kagent.dev/blog/instrumenting-agentic-observability`](https://kagent.dev/blog/instrumenting-agentic-observability))
was reviewed component by component. Adopted: kube-prometheus-stack as a single
release, Grafana-as-code with the dashboard sidecar, Tempo + Loki as the stores, the
collector deployed as a Deployment rather than a DaemonSet, the agentevals judge, and
the `fleet-agentic`-style rule set. Rejected or corrected:

- `*SelectorNilUsesHelmValues: false` — cluster-wide cardinality on a shared billable
  pool (§3, Selection).
- `signal_to_metrics` / `delta_to_cumulative` — those are the *old* processor names.
  The current connector and processor are `count` and `deltatocumulative`, which is
  what the local contract already uses and what this root ships.
- Loki `limits_config` at the top level of the values — the chart reads it under
  `loki.limits_config`; a top-level block is silently ignored, so retention would have
  come from the chart default rather than from `var.loki_retention`.
- `limits_config.max_look_back_period` — the pre-3.0 name for the per-tenant retention
  look-back. Loki 3.x removed the field from that block, and a config that still carries it
  fails to parse at start: the pod crash-loops and helm sits in `pending-install`, which
  reads as a slow install rather than a bad key. The 3.x key is
  `limits_config.retention_period`, applied by `compactor.retention_enabled`.
- An `oci://` `repository` that already names the chart — the helm provider composes the
  reference as `${repository}/${chart}`, so `…/opentelemetry-helm-charts/opentelemetry-collector`
  plus `chart = "opentelemetry-collector"` asks GHCR for the name twice. A nonexistent path on
  an anonymous pull is refused at the token endpoint (`403 Forbidden`), so the mistake looks
  like missing registry credentials rather than a URL. `repository` is the container path.
- `retry_on_failure` on the `googlecloud` exporter — the pre-0.90 exporter-helper name. The
  struct at the pinned binary (`exporter/googlecloudexporter/config.go` at v0.163.0) squashes
  `TimeoutSettings` and the operations-go `collector.Config` and declares only
  `sending_queue`, so the field is unknown and the collector exits before binding a port.
  Retrying still happens, inside the Google client libraries; it is simply not a key here.
- `<fullnameOverride>-prometheus` as a **StatefulSet** name — that string is the Prometheus CR
  and its Service, while the operator's object is `prometheus-<cr-name>`, i.e.
  `prometheus-fleet-kps-prometheus` (the same rule that gives `alertmanager-fleet-kps-alertmanager`).
  A verify step that asks for the short name reports `NotFound` on a plane whose every pod is
  Running, which is the worst kind of red: it looks like the release broke.
- A flat label map in `serviceMonitorSelector` / `podMonitorSelector` / `ruleSelector` — those
  fields are a `metav1.LabelSelector`, a structural CRD prunes keys it does not recognise rather
  than refusing them, and the surviving empty selector matches **everything**. The plane then
  scrapes every monitor and evaluates every rule in the namespace while the release reports
  success; `helm get manifest` shows the labels and `kubectl get prometheus` shows `{}`, and that
  gap is the whole bug. The shape is `{ matchLabels = var.monitor_selector_labels }`.
- `commonLabels` as the way to label a subchart's monitors — it never crosses into a subchart, so
  the grafana and kube-state-metrics ServiceMonitors arrive without the selector label and vanish
  from the scrape the moment the selector is honoured. Each subchart needs its own key
  (`grafana.serviceMonitor.labels`, `kube-state-metrics.prometheus.monitor.additionalLabels`).
- The `kubectl get secret … | kubectl create secret` judge-key copy — a provider key
  through a terminal, and a second home for a credential that already has one.
- The blog's node target labels (`prometheus.dev/<pool>` for scraping) — this plane
  targets the pool by **taint + nodeSelector** and the firewall by **network tag**,
  because `google_compute_firewall` in this provider version has no label-based
  targeting at all (`target_service_labels` fails `terraform validate`) and GKE's
  auto tag carries a hash no plan can predict.

## 5. How the parity is kept (anti-drift)

`deploy/gcp/observability-infra.test.js` runs in `npm test` and in the deploy job's
own path filter. It executes no `terraform` and no `helm`, and it pins the classes of
bug a plan cannot catch:

1. **the `@@TOKEN@@` contract in both directions** — every token in every values
   file, dashboard and alert rule has a substitution that mentions it, every token a
   `.tf` substitution chain lists actually appears in the artifact it renders, and no
   rendered artifact still contains one. A leftover token inside a panel or a rule is
   silence, not an error, which is why `dashboards.tf` and `alerts.tf` carry their own
   preconditions on top of this.
2. **one spelling of every address and name** — release names, `fullnameOverride`,
   the datasources, the judge endpoint and the ingress backend all resolve back to the
   same `main.tf` locals, so a renamed Service fails a test rather than a scrape.
3. **scoping decisions that produce no error when lost** — the three selectors,
   the `nilUsesHelmValues` defaults, the five `nodeSelector` injections, the pool's
   taint and network tag, the two-halves Grafana Secret, the Workload Identity pair
   disappearing together, and the absence of `nodes/proxy` and `cluster-admin`
   anywhere in the directory.
4. **the metric vocabulary** — every series name read by a rule or a panel must
   already be measured in `docs/SUBSTRATE_METRICS.md` or be an upstream exporter
   series, and a pushed series must be aggregated by `exported_job` while a connector
   series must be aggregated by `service_name` — never the reverse.
5. **the CI job and the operator's docs** — the `-var` list forwards only declared
   variables and never re-spells a module default, the greenfield step order is
   containers → mirror → operator → plan → apply, no job message concludes "everything
   in the plan is a create" from an empty state alone (the claim now lives in the plan
   step, gated on the create count, because a dark first run plans nothing),
   `deploy_all` cannot tear the plane down, `terraform.tfvars.example` matches
   `variables.tf` key-for-key, README's chart pins equal the variables' pins, README ends
   with `## Layout` and every file exists, and every `APPLY.md §N` a source comment cites
   resolves.
6. **the night scale-down** — `substrate-cluster-power.yml` must never name
   `observability-node-pool` nor park `telemetry`/`agentevals`.

## 6. Known gaps this doc does not close

- **No sampling knob exists anywhere in the chain.** Neither the local collector nor
  this root declares a `probabilistic_sampler` or a tail sampler. All spans a producer
  emits are stored, so trace volume on GKE is a producer-side concern and a
  cost-control gap. Adding one changes what Tempo holds versus what the counts in
  `substrate_spans_total` claim — the connector counts what arrives, and a sampler in
  front of it would make the two disagree.
- **The collector's `NetworkPolicy` is admitted but not enforced** on the substrate
  cluster: `../terraform-substrate-gke/gke.tf:56` sets
  `network_policy_config { disabled = true }`. The policy is written so flipping that
  flag changes nothing about what is allowed; until then the firewall half is the one
  doing work.
- **GKE Managed Prometheus still exists** (`../terraform/observability.tf` plus the
  root stack's node/kubelet series). This plane adds a *second* Prometheus with a
  different job. Nothing reconciles the two, and a panel must know which one it is
  pointed at.
- **No exemplars link metrics to Tempo.** The Prometheus CRs here do not enable
  `exemplarStorage`, so a span cannot be reached from a counter — the jump is manual
  (copy a `trace_id` into the traces dashboard).
- **`otelcol_exporter_*` is not isolated per exporter**, so the sent/refused counters
  are the collector's total; one broken exporter hides inside a healthy sum.
- **The judge is memory-backed** (`storage.backend = "memory"`), so an agentevals pod
  restart loses the in-memory evaluation state; only the `gen_ai.evaluation.result`
  events the collector already exported to Loki survive. There is also no PromQL-visible
  judge rule — the eval alerts read Loki, which means they cannot appear in a
  Prometheus `alert_rule` group.
- **This root fronts a Service it does not create.** The kagent UI ingress points at
  `kagent-ui.kagent.svc`; no root in this repository installs the kagent release.
- **The `ate-system` default-deny caveat**: the blog's stack also ships a
  default-deny NetworkPolicy in the substrate namespace. This root does not touch
  `ate-system`, so an operator who enables network policy enforcement cluster-wide
  will find the actors' *own* egress rules come from the substrate install, not here.
- **`bootstrap.sh` deliberately does not seed the plane's containers.** Pre-creating a
  name this root owns makes the plane's first apply fail with `ALREADY_EXISTS`; the
  root creates them, and `deploy/gcp/deploy.sh` fills them (see APPLY.md §2).
- **The kagent/substrate `OTEL_EXPORTER_OTLP_ENDPOINT` is installer-owned**, as is the
  `egress` grant that lets an Actor reach the collector and the content-capture toggle.
  Applying this root does not make an Actor report anything; APPLY.md §1 is the pairing.
