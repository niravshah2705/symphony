# -----------------------------------------------------------------------------
# Inputs.
#
# Everything here defaults to a shape that changes NOTHING on an existing
# deployment: `stack_enabled` is false, so no namespace, pool, release, role or
# firewall rule is created until an operator asks for the plane. The variables
# that only make sense together (the internal front and the two network names,
# the judge and its endpoint) are gated by `lifecycle { precondition }` blocks in
# the file that owns the resource rather than by cross-variable `validation`,
# because that needs Terraform >= 1.9 and versions.tf declares >= 1.5.0.
# -----------------------------------------------------------------------------

variable "project_id" {
  description = "Project that hosts the cluster and receives every resource in this root."
  type        = string
}

variable "region" {
  description = "Region for the node pool, the static ILB address, and the regional APIs."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "Zone of the substrate cluster. The pool is zonal on purpose: a regional pool would spread the stateful stores across zones and break the PD topology that Prometheus, Tempo and Loki PVCs assume."
  type        = string
  default     = "us-central1-c"
}

variable "cluster_name" {
  description = "The substrate cluster this root schedules into. Read through a data source, never managed."
  type        = string
  default     = "substrate-multitenant"
}

variable "stack_enabled" {
  description = "Master switch. false creates nothing at all, which is what keeps an opt-out deployment byte-identical to the one before this root existed."
  type        = bool
  default     = false
}

variable "namespace" {
  description = "Namespace for the plane. The blog's address shape is otel-collector.telemetry.svc.cluster.local:4317, and producers dial exactly that, so changing it is a producer-side change too."
  type        = string
  default     = "telemetry"
}

variable "agentevals_namespace" {
  description = "Namespace the agentevals judge runs in, kept separate from the stores so a judge restart is not a telemetry-plane event."
  type        = string
  default     = "agentevals"
}

# --- chart pins -------------------------------------------------------------
#
# Pinned in the module default AND passed as a CI input, deliberately: the CI job
# is what proves a bump reconciles, and the module default is what makes a bare
# `terraform apply` reproduce fleet-local's measured shape. Both must move
# together; deploy/gcp/observability-infra.test.js asserts the CI input equals
# the default rather than merely existing.

variable "kps_chart_version" {
  description = "kube-prometheus-stack chart version."
  type        = string
  default     = "94.5.0"
}

variable "collector_chart_version" {
  description = "opentelemetry-collector chart version (appVersion is the collector binary version it defaults to, which this root overrides to fleet-local's pinned image)."
  type        = string
  default     = "0.184.3"
}

variable "tempo_chart_version" {
  description = "Grafana tempo chart version."
  type        = string
  default     = "1.24.4"
}

variable "loki_chart_version" {
  description = "Grafana loki chart version (appVersion 3.6.20)."
  type        = string
  default     = "7.7.0"
}

variable "agentevals_chart_version" {
  description = "agentevals chart version, taken from the kagent blog. Not independently resolved upstream: APPLY.md's verify step fails loud if the OCI reference does not exist at this version."
  type        = string
  default     = "0.15.1"
}

variable "collector_image_repository" {
  description = "Override for the collector image repository. Empty means fleet-local's, read out of fleet-local/deploy/observability/otel-system.json at plan time."
  type        = string
  default     = ""
}

variable "collector_image_tag" {
  description = "Override for the collector image tag. Empty means fleet-local's."
  type        = string
  default     = ""
}

variable "collector_image_digest" {
  description = "Override for the collector image digest (sha256:...). Empty means fleet-local's, so cloud and kind run the same binary the substrate_* contract was measured against."
  type        = string
  default     = ""
}

# --- placement --------------------------------------------------------------

variable "node_pool_name" {
  description = "Dedicated pool for the plane. It must never appear in .github/workflows/substrate-cluster-power.yml: that workflow parks pools by name, and a parked pool under a zonal PD is a store that lost its disk."
  type        = string
  default     = "observability-node-pool"
}

variable "node_machine_type" {
  description = "Machine type. e2-standard-4 is the smallest shape that fits the steady-state requests of Prometheus + Grafana + Alertmanager + Tempo + Loki + collector on one node with room to roll."
  type        = string
  default     = "e2-standard-4"
}

variable "node_disk_gb" {
  description = "Boot disk per node. Telemetry is written to separate PVCs, so this only has to hold images and kubelet scratch."
  type        = number
  default     = 100
}

variable "node_min_count" {
  description = "Minimum nodes. Zero means the first pod after an idle period is unschedulable until the autoscaler catches up, which for a stateful store is a Pending PVC bound to a node that does not exist yet."
  type        = number
  default     = 1
}

variable "node_max_count" {
  description = "Maximum nodes. The plane is a reader of existing telemetry, not a pipeline that scales with tenant count; three is headroom for a rollout plus a store compaction."
  type        = number
  default     = 3
}

variable "node_autoscaling_enabled" {
  description = <<-EOT
    Size the pool through GKE's autoscaler instead of reserving nodes. Set it to true ONLY on a
    cluster whose autoscaler actually runs: check with
    `gcloud container clusters describe <cluster> --location <zone> --format='value(autoscaling.enabled)'`,
    which prints `True` or nothing. An `autoscaling` block on a cluster that prints nothing is
    accepted, reported back as configured, and inert — the instance group sits at zero, every pod in
    the plane goes Pending, and the only symptom is three rollout timeouts several minutes later. So
    the default is false: the pool reserves `node_min_count` nodes whether or not anything is
    watching. `node_max_count` is read only when this is true.
  EOT
  type        = bool
  default     = false
}

# --- retention and storage --------------------------------------------------

variable "storage_class" {
  description = "StorageClass for every PVC in this root, taken from the pool the substrate root documents as the retained one. A default StorageClass on a fresh cluster is pd-balanced, which does not survive a node pool deletion."
  type        = string
  default     = "fleet-retained"
}

variable "prometheus_retention" {
  description = "Prometheus TSDB retention. Matches the local stack's intent (a month of the substrate_* series) rather than the chart's 10d default, and is the number a backfill has to fit inside."
  type        = string
  default     = "15d"
}

variable "prometheus_retention_size" {
  description = <<-EOT
    Secondary Prometheus limit: retention stops once the TSDB holds this many bytes even if the
    time window is longer. Without it a cardinality spike fills the volume and Prometheus
    restart-loops instead of truncating history. A SIZE, not a percentage of the volume: the
    Prometheus CRD validates this field against
    `^0|([0-9]*[.])?[0-9]+((K|M|G|T|E|P)i?)?B$`, so a `80%` is refused by the API server and
    `atomic = true` rolls the whole release back — a plan-time error is the only legible form of
    that mistake. Note the trailing B: the Kubernetes spelling of the same quantity (`50Gi`) is
    refused by this pattern too, so this field has its own grammar. The default is 80% of
    var.prometheus_pvc_size (50Gi) written as 40GiB, so the two move together: raising the volume
    while leaving this at 40GiB silently makes truncation happen earlier than the retention window.
  EOT
  type        = string
  default     = "40GiB"
}

variable "prometheus_pvc_size" {
  description = "Prometheus TSDB volume size."
  type        = string
  default     = "50Gi"
}

variable "trace_retention" {
  description = "Tempo block retention. Local runs Jaeger with no retention argument at all (its spans live in an emptyDir that dies with the pod), so this is the durable-store half of decision 7."
  type        = string
  default     = "72h"
}

variable "tempo_pvc_size" {
  description = "Tempo volume size."
  type        = string
  default     = "30Gi"
}

variable "loki_retention" {
  description = "Loki log retention, applied as both the per-tenant limit_config and the compactor/table-manager delete window. A single number in one place, because two retention values that disagree produce a store that indexes logs it can no longer read."
  type        = string
  default     = "15d"
}

variable "alertmanager_pvc_size" {
  description = "Alertmanager volume size. It holds silence state and the notification log, not telemetry, so this is small on purpose — but it is a PVC and not an emptyDir: a plane that forgets its silences on every restart mutes nothing, and an operator who mutes an alert mid-incident then loses it gets a second page for the same fire."
  type        = string
  default     = "2Gi"
}

variable "loki_pvc_size" {
  description = "Loki volume size."
  type        = string
  default     = "30Gi"
}

# --- scrape -----------------------------------------------------------------

variable "scrape_interval" {
  description = "Prometheus scrape interval. 15s is the local contract's value (deploy/flexprice/kind/prometheus-configmap.yaml) and the blog's; a slower interval makes the actor-accrual panels step visibly at the same resolution the local dashboards were read at."
  type        = string
  default     = "15s"
}

variable "monitor_selector_labels" {
  description = "matchLabels every ServiceMonitor/PodMonitor in this root carries, and the only selector the operator's Prometheus honours. Deliberately narrow: the blog sets *SelectorNilUsesHelmValues: false to scrape the whole cluster, which on a multi-tenant plane ingests every tenant namespace's metrics into one billable cardinality pool."
  type        = map(string)
  default     = { "fleet.dev/telemetry" = "enabled" }
}

variable "substrate_namespace" {
  description = "Namespace the substrate gateway pods live in — the target namespace of both PodMonitors in values/kps/monitors.yaml and of the kagent/atenet workload series."
  type        = string
  default     = "ate-system"
}

variable "gateway_scrape_apps" {
  description = "app label values scraped inside substrate_namespace: the atenet router and egress gateway. Local reaches the same two through the prometheus.io/scrape annotation; on cloud the PodMonitor names them explicitly because the annotation path is ignored on the router (deploy/flexprice/kind/README.md)."
  type        = list(string)
  default     = ["atenet-router", "atenet-egress"]
}

variable "substrate_scrape_apps" {
  description = "app label values of the substrate control-plane pods whose own :9090 listener carries the cost-model reconciliation series (ate_actor_stats_*, ate_workerpool_workers). Fleet-local reaches them through the prometheus.io/scrape annotation (deploy/flexprice/kind/prometheus-configmap.yaml), which a monitor-based Prometheus never reads — so without this list the reconciliation panels have no data on cloud."
  type        = list(string)
  default     = ["atelet", "ate-api-server", "atenet-router"]
}

variable "substrate_metrics_port" {
  description = "Container port of the substrate control-plane metrics listener, per docs/SUBSTRATE_METRICS.md:140-166."
  type        = number
  default     = 9090
}

variable "gateway_router_port" {
  description = "Container port of the atenet router's gateway metrics listener, per docs/SUBSTRATE_METRICS.md."
  type        = number
  default     = 15020
}

variable "gateway_stats_port" {
  description = "Container port of the envoy stats sidecar the egress gateway exposes."
  type        = number
  default     = 9191
}

variable "gateway_metrics_path" {
  description = "Metrics path on both gateway pods. One value because both listeners serve /metrics; the local annotation job reaches them the same way."
  type        = string
  default     = "/metrics"
}

# --- collector --------------------------------------------------------------

variable "collector_replicas" {
  description = "Collector replicas. One is a deliberate single point of failure: two would double-drop nothing (each replica keeps its own delta-to-cumulative stream state) and the local stack runs one for the same reason. Raising it needs a stateful exporter or the cumulative series go non-monotonic across replicas."
  type        = number
  default     = 1
}

variable "collector_memory_limit" {
  description = "Container memory limit for the collector. The chart derives GOMEMLIMIT from it when useGOMEMLIMIT is true; fleet-local's T-12 note records an unbounded collector OOMKilling the kind node, which is the failure this guards."
  type        = string
  default     = "1Gi"
}

variable "collector_cpu_limit" {
  description = "Container CPU limit for the collector."
  type        = string
  default     = "1000m"
}

variable "capture_content" {
  description = "Whether gen_ai prompt/completion attributes are allowed past the collector into the durable trace store. Defaults OFF, against the blog's true: on a multi-tenant plane that writes customer prompts and completions into a store with a different retention (var.trace_retention) and a different access list from the one the tenant agreed to. This is redaction in TRANSIT, not capture control — the producer's own config.runtimeDefaults.telemetry.captureContent still decides whether the attributes are emitted; when they are, strip-content stops them at Tempo and Cloud Trace. The two files are one contract: see the precondition in collector.tf, which refuses capture_content=false together with agentevals_enabled, because a judge that scores redacted spans reports a confident wrong number."
  type        = bool
  default     = false
}

variable "cloud_trace_enabled" {
  description = "Also export traces from the collector to Cloud Trace through the Telemetry API, using the collector's own workload identity. This is what makes the logging.googleapis.com/trace link in logger.js resolve for in-cluster spans; producers never receive a Google credential."
  type        = bool
  default     = true
}

variable "agentevals_enabled" {
  description = "Install the agentevals judge and fan the collector's agent-runtime traces and logs to it. Off by default: the judge is a consumer of the plane, not part of it, and it needs a model credential (var.agentevals_judge_secret_name, name only) plus the full span set, which var.capture_content=false removes."
  type        = bool
  default     = false
}

variable "agentevals_otlp_port" {
  description = "Service port the agentevals judge serves its OTLP HTTP receiver on, so the collector exporter in values/otel-collector/agentevals.yaml and the Service in agentevals.tf read ONE number. The chart's own default (values.yaml:150) is the same 4318 the collector listens on, which is only confusing because they are in different namespaces; it is a variable rather than a local so an operator who moves the port edits one place."
  type        = number
  default     = 4318
}

variable "agentevals_judge_secret_name" {
  description = "Kubernetes Secret the judge reads its model credential from (CI mirrors it; Terraform declares the NAME only). Not the blog's literal copy step: the blog pipes kagent's default-model-config OPENAI_API_KEY into the agentevals namespace, which puts a raw provider key in a second namespace with a second rotation path. Here the key is the org's LiteLLM virtual key from the vault, and the only in-cluster Secret is the single name the Deployment references. This root creates the Secret Manager container; deploy/gcp/deploy.sh seeds its value (AGENTEVALS_JUDGE_API_KEY) once the apply has happened."
  type        = string
  default     = "agentevals-judge"
}

variable "agentevals_model_base_url" {
  description = "OPENAI_BASE_URL handed to the judge — the LiteLLM endpoint it calls to score a turn (fleet-local's own per-tenant value is http://litellm.litellm.svc.cluster.local:4000/v1, and on GKE the producer is ../terraform-litellm). Deliberately an env entry and NOT a Secret key: an endpoint is configuration, and the pair of a base URL plus a virtual key is what makes a judge score against the org's own model budget. Empty leaves the image default (api.openai.com) — fine for a dev install, wrong for a plane whose provider keys are supposed to stay behind the gateway."
  type        = string
  default     = ""
}

variable "kagent_namespace" {
  description = "Namespace holding the kagent-ui Service. Since deploy/gcp/terraform-kagent this plane has a Terraform owner (dark by default; docs/KAGENT_LOCAL_TO_GKE.md is the parity record), but nothing here depends on that root: the release is not in this state, so an uninstalled kagent makes this a scrape of a Service that is not there rather than a failed plan. It stays read-only apart from the one Ingress in agentevals.tf — which must sit in this namespace because an Ingress cannot reference a Service across namespaces."
  type        = string
  default     = "kagent"
}

variable "kagent_ui_port" {
  description = "Port of the kagent UI Service, from the repository's own local stack (fleet-local/deploy/oauth2-proxy/kagent.yaml:35 proxies kagent-ui.kagent.svc.cluster.local:8080). A variable because this root is READING another root's Service, and an operator whose kagent release exposes a different port must be able to fix the backend without editing a template."
  type        = number
  default     = 8080
}

variable "kagent_ingress_host" {
  description = "Hostname the kagent UI is reached at from outside, and therefore the host the ingress in agentevals.tf routes. Empty creates no ingress. Default is fleet-local's own host (fleet-local/deploy/ingress/kagent.yaml:1) rather than the blog's, so the local and cloud walkthroughs use the same URL; DNS for it is the operator's to point at the LB the ingress class creates."
  type        = string
  default     = "kagent.fleet.dev"
}

# --- grafana / alertmanager -------------------------------------------------

variable "grafana_admin_secret_name" {
  description = "Kubernetes Secret holding the Grafana admin credential, mirrored by CI from Secret Manager. Terraform never sees a value: the same rule that keeps Secret values out of state."
  type        = string
  default     = "grafana-admin-password"
}

variable "alertmanager_receiver_url" {
  description = "Webhook URL Alertmanager routes fleet alerts to. Empty means the route terminates in a named blackhole receiver, so silence is an explicit configuration rather than an accidentally empty ingest route."
  type        = string
  default     = ""
}

# --- producers --------------------------------------------------------------
#
# This root declares no OTLP endpoint INPUT. The address a producer needs is an OUTPUT of
# this root (otel_collector_otlp_grpc_endpoint, otel_otlp_front_*), and the consumer sets it
# in its own root: ../terraform-substrate-gke's var.otel_export_endpoint and ../terraform's
# vpc_access pairing read the printed value. A variable here that nothing in this root reads
# is the shape CLAUDE.md names for a mis-wired deployment switch — invisible in a plan, and a
# second place the same address can be spelled.

# --- cloud run transport ----------------------------------------------------

variable "telemetry_vpc_egress_enabled" {
  description = "Grant Direct VPC egress to the billing and orchestrator Cloud Run services so their OTLP metric pushes can reach the collector over the internal front. Dark by default: the same flag has to be true in BOTH this root (which creates the front) and ../terraform (which adds vpc_access), and an operator who sets only one gets a permanently failing exporter rather than a plan error — APPLY.md states the pairing."
  type        = bool
  default     = false
}

variable "vpc_network" {
  description = "VPC network name for the internal front and for the services' Direct VPC egress. Required when telemetry_vpc_egress_enabled is true; empty otherwise."
  type        = string
  default     = ""
}

variable "vpc_subnet" {
  description = "Subnet the front's ILB is allocated inside and that the Cloud Run services' Direct VPC egress attaches to. Must be in var.region, and it is the subnet whose PRIMARY range var.cloud_run_egress_cidr names."
  type        = string
  default     = ""
}

variable "cloud_run_egress_cidr" {
  description = "The CIDR the billing/orchestrator instances source their OTLP push IPs FROM, so it is the firewall's source range and the NetworkPolicy's ipBlock. With Direct VPC egress — the shape ../terraform uses, no paid Serverless connector — those addresses come from the SUBNET's PRIMARY range (`substrate-subnet`, 10.10.0.0/20 in terraform-substrate-gke/network.tf; ../terraform/variables.tf:350-353 states the primary-range rule). It is NOT the `serverless`/PRIVATE_NATIVE_INGRESS secondary range, which only Serverless VPC connectors allocate from, and it is not the GKE `services` range either. One value, read by both halves of the front; front.tf refuses anything that is not a CIDR."
  type        = string
  default     = ""
}

variable "telemetry_front_enabled" {
  description = "Create the internal load balancer front (static address, Service, firewall rule) that Cloud Run reaches. Separate from telemetry_vpc_egress_enabled because the front is harmless while the egress grant is a network-adjacency change to two money-path services."
  type        = bool
  default     = false
}

variable "telemetry_ilb_ip" {
  description = "Existing internal address to front the collector with, instead of allocating one. Empty means this root creates `observability-otlp-ilb`."
  type        = string
  default     = ""
}

# -----------------------------------------------------------------------------
# Self-hosted Langfuse (langfuse.tf).
#
# Gated on its own switch rather than on stack_enabled, because the plane and the
# trace store retire independently: an operator who removes the collector should not
# lose the store holding the traces they still want to read, and the reverse. Both
# halves still share one pool, one placement local, and one storage class.
#
# The store-address defaults are the values the OWNING roots render today
# (../terraform-litellm's shared Postgres, ../terraform-flexprice's ClickHouse and
# Redis). This repo bans a remote_state edge between roots, so those names are
# passed here as inputs rather than read — and that makes this the file that has to
# agree when a Service over there is renamed. APPLY.md's verify step is what catches
# the drift, by dialing each address from inside the namespace.
# -----------------------------------------------------------------------------

variable "langfuse_enabled" {
  description = "Install self-hosted Langfuse into the `langfuse` namespace on the observability pool. false creates nothing, so an existing deployment is byte-identical without it."
  type        = bool
  default     = false
}

variable "langfuse_front_enabled" {
  description = <<-EOT
    Give the self-hosted install its own internal front: address + Service + firewall rule, in
    front.tf, next to the collector's. Requires langfuse_enabled (a front for a release this root
    did not create binds an address with no healthy backends, which reads as a network fault on
    the consumer rather than a missing install) and stack_enabled (there is no cluster to point at
    otherwise).

    It is NOT folded into langfuse_enabled because installing a trace store is not a request to
    publish it to the VPC: fleet-local self-hosts Langfuse with no front at all, and a GKE operator
    may want the same posture with only in-cluster producers. Set it when ../terraform's
    `langfuse_base_url` has to carry a literal address instead of a Service name — which is the
    case the moment the orchestrator or billing is a writer or a reader, since a Cloud Run
    container cannot resolve `langfuse-web.langfuse.svc.cluster.local` and the failure is silent
    (langfuse_logger swallows the export, so health checks pass and no trace arrives).

    Only the API/ingest port is fronted. The console stays a port-forward: no Ingress, no
    Gateway, no HTTPRoute, no Certificate, and nothing in the `langfuse` namespace denies
    in-cluster traffic today, which is why this front ships without a pod-level NetworkPolicy half
    (front.tf's header states the reasoning).
  EOT
  type        = bool
  default     = false
}

variable "langfuse_ilb_ip" {
  description = "Existing internal address to front Langfuse with, instead of allocating `observability-langfuse-ilb`. Set it only when an address is already reserved that this root cannot own; the Service's annotation then has no name to point at, which front.tf records on the collector's identical branch."
  type        = string
  default     = ""
}

variable "langfuse_namespace" {
  description = "Namespace for the instance. Separate from `telemetry` on the same argument as `agentevals`: a consumer of the plane, not part of it."
  type        = string
  default     = "langfuse"
}

variable "langfuse_chart_version" {
  description = "langfuse-k8s chart version. Pinned to fleet-local's (fleet-local/scripts/20-langfuse.sh:59) so kind and GKE render the same templates; the chart 2.x line also carries the native `gcs` blob provider this install uses."
  type        = string
  default     = "2.2.0"
}

variable "langfuse_image_tag" {
  description = "Langfuse image tag for BOTH web and worker (the chart falls back to langfuse.image.tag). v3, not the chart's appVersion: v4 requires ClickHouse >= 25.12 and the shared server is 24.9. Same wall and same pin as fleet-local/deploy/langfuse/values.yaml:2."
  type        = string
  default     = "3.224.1"
}

variable "langfuse_stores_secret_name" {
  description = "Kubernetes Secret the instance reads every credential from, in var.langfuse_namespace. NOT a Terraform resource: CI mirrors it from Secret Manager (secrets.tf), the same way the grafana and agentevals Secrets in this root are filled."
  type        = string
  default     = "langfuse-stores"
}

variable "langfuse_public_key_secret_id" {
  description = "Name of the existing Secret Manager container holding the project public key, created by ../terraform's extra_secret_ids. This root never creates or seeds it, and never reads its VALUE: the name is the source of the `langfuse-public-key` key that CI mirrors into the stores Secret (secrets.tf), so a differently-named container is an input rather than an edit. The sidecar, LiteLLM and the fleet BFF already read the same container."
  type        = string
  default     = "langfuse-public-key"
}

# --- headless provisioning --------------------------------------------------

variable "langfuse_init_org_id" {
  description = "LANGFUSE_INIT_ORG_ID. One org for the whole platform: per docs/LANGFUSE_LOCAL_TO_GKE.md §3, multi-tenancy on this stack is trace metadata, not separate Langfuse projects."
  type        = string
  default     = "fleet"
}

variable "langfuse_init_org_name" {
  description = "LANGFUSE_INIT_ORG_NAME, the display name in the console."
  type        = string
  default     = "AI Fleet"
}

variable "langfuse_init_project_id" {
  description = "LANGFUSE_INIT_PROJECT_ID. The id every trace lands in, so the value the SPA links against (`traceUrlFor()`) names."
  type        = string
  default     = "fleet"
}

variable "langfuse_init_project_name" {
  description = "LANGFUSE_INIT_PROJECT_NAME, the display name in the console."
  type        = string
  default     = "AI Fleet"
}

variable "langfuse_admin_email" {
  description = "LANGFUSE_INIT_USER_EMAIL — the only account the headless provisioning creates, with the password at langfuse-stores/langfuse-admin-password. Required when enabled: an empty value installs a console nobody can log into."
  type        = string
  default     = ""
}

variable "langfuse_admin_name" {
  description = "LANGFUSE_INIT_USER_NAME, the display name for that account."
  type        = string
  default     = "Fleet Admin"
}

variable "langfuse_console_url" {
  description = "NEXTAUTH_URL. The console is ClusterIP-only and reached by port-forward (docs/LANGFUSE_LOCAL_TO_GKE.md §5: no Ingress/Gateway/HTTPRoute naming langfuse), so this is the origin a browser actually uses — `http://localhost:3000` for `kubectl port-forward svc/langfuse-web 3000:3000`. It must be the canonical URL, not the Service FQDN: NextAuth puts it in every redirect and email link, and an in-cluster name is unresolvable from a laptop."
  type        = string
  default     = "http://localhost:3000"
}

# --- the blob store ---------------------------------------------------------

variable "langfuse_gcs_bucket" {
  description = "Bucket for Langfuse's event/media/batch-export objects. Empty means `<project>-langfuse`, which langfuse.tf creates. Nothing may point this at a RustFS/SeaweedFS instance: §5 records GCS rather than a sixth object store, and `s3.deploy` stays false in values/langfuse/base.yaml."
  type        = string
  default     = ""
}

variable "langfuse_gcs_location" {
  description = "Bucket location. Empty means var.region, which keeps the trace payloads in the same region as the pool writing them; a cross-region pair works but every upload pays the hop."
  type        = string
  default     = ""
}

variable "langfuse_blob_max_age_days" {
  description = "Backstop lifecycle age on the bucket, independent of Langfuse's own project retention. It exists for the case where the deployment is retired and the bucket is not: without it, tenant prompt/response payloads sit forever in a bucket nobody is watching."
  type        = number
  default     = 90
}

# --- the reused stores ------------------------------------------------------

variable "langfuse_postgres_host" {
  description = "Postgres Service the `langfuse` database lives on. Default is ../terraform-litellm's shared instance (the same server as fleet_control, litellm and flexprice); §5 forbids adding a third Postgres, which is why `flexprice-postgres-password` was retired."
  type        = string
  default     = "fleet-postgres.shared-stores.svc.cluster.local"
}

variable "langfuse_postgres_port" {
  description = "Postgres port on that Service."
  type        = number
  default     = 5432
}

variable "langfuse_postgres_user" {
  description = "Role Langfuse connects as — the initdb superuser, as terraform-fleet's DSN does. A dedicated role would be a second password and a second rotation path on a server whose password already has exactly one home."
  type        = string
  default     = "flexprice"
}

variable "langfuse_postgres_database" {
  description = "Database name, created by kubectl_manifest.langfuse_pg_init (prisma migrates a database; it does not create one)."
  type        = string
  default     = "langfuse"
}

variable "langfuse_redis_host" {
  description = "Redis Service — the flexprice release's, with no ACL, as on kind. The chart's default `auth.username: \"default\"` would send an ACL user this server does not know, so values/langfuse/base.yaml nulls both halves."
  type        = string
  default     = "flexprice-redis.flexprice.svc.cluster.local"
}

variable "langfuse_redis_port" {
  description = "Redis port."
  type        = number
  default     = 6379
}

variable "langfuse_redis_database" {
  description = "Redis logical database index, to keep two consumers off one key space on a shared server. Must not be 0 (flexprice's) — langfuse.tf refuses it. kind uses 2 (fleet-local/deploy/langfuse/values.yaml:95)."
  type        = number
  default     = 2
}

variable "langfuse_clickhouse_host" {
  description = "ClickHouse Service — the flexprice release's, the same server that gates this install at v3 (24.9-alpine)."
  type        = string
  default     = "flexprice-clickhouse.flexprice.svc.cluster.local"
}

variable "langfuse_clickhouse_http_port" {
  description = "ClickHouse HTTP port: CLICKHOUSE_URL and the migrations."
  type        = number
  default     = 8123
}

variable "langfuse_clickhouse_native_port" {
  description = "ClickHouse native TCP port: the migration URL and the db-init Job."
  type        = number
  default     = 9000
}

variable "langfuse_clickhouse_user" {
  description = "ClickHouse user — `flexprice`, the name ../terraform-flexprice/values/base.yaml gives its `clickhouse.username`, because that is the ONLY real user on the shared server: `SHOW GRANTS FOR flexprice` is ALL ON *.* WITH GRANT OPTION, so it can create and migrate this install's database, and `flexprice-clickhouse-password` is its password (the same 48-char value in Secret Manager, `flexprice-secrets`, and `langfuse-stores`). NOT `default`: that user exists implicitly with no password, and ClickHouse answers a password sent for it as `default: Authentication failed: password is incorrect, or there is no user with such name` — an auth error for a credential that is correct, which is why the name has to track the other root's value rather than the server's folklore. A dedicated `langfuse` user, which kind creates (20-langfuse.sh:47-50), would be a second password and a second rotation path on a server whose password already has exactly one home."
  type        = string
  default     = "flexprice"
}

variable "langfuse_clickhouse_database" {
  description = "ClickHouse database name, created by kubectl_manifest.langfuse_ch_init."
  type        = string
  default     = "langfuse"
}

variable "langfuse_postgres_init_image" {
  description = "Image for the Postgres db-init Job. Same version the shared instance runs, so `createdb` cannot be a newer client than the server."
  type        = string
  default     = "postgres:15.3"
}

variable "langfuse_clickhouse_init_image" {
  description = "Image for the ClickHouse db-init Job (it carries clickhouse-client). Must stay on the server's 24.9 line — langfuse.tf refuses a mismatch, because a newer client against 24.9 fails the Job on a protocol error that reads as a database outage."
  type        = string
  default     = "clickhouse/clickhouse-server:24.9-alpine"
}
