# ---------------------------------------------------------------------------
# Outputs. Every value here is an input to a HUMAN step or to ANOTHER root: an operator
# pastes the front addresses into ../terraform's two telemetry variables (APPLY.md §5), the
# in-cluster addresses into the substrate/kagent installer's Helm values (§1), and the
# service URLs into a `kubectl port-forward`. Each carries the name in the shape the
# CONSUMER spells it, not a shortened one.
#
# The empty string is the disabled shape throughout: an output that is null when a flag
# is off forces every consumer into a try(), and a try() around a producer's endpoint
# silently produces an empty OTEL_EXPORTER_OTLP_ENDPOINT — a collector that never
# receives, which is the exact failure mode docs/SUBSTRATE_METRICS.md §5 exists to make
# visible. "" is a value a precondition can refuse.
# ---------------------------------------------------------------------------

# --- where producers point ---------------------------------------------------

output "otel_collector_otlp_grpc_endpoint" {
  description = "In-cluster OTLP/gRPC address of the collector, for a producer that speaks gRPC (an OTel SDK configured for grpc). The fleet's Actors do not: the kagent/substrate agent env points OTEL_EXPORTER_OTLP_ENDPOINT at the HTTP base URL below, on 4318."
  value       = var.stack_enabled ? local.collector_otlp_grpc : ""
}

output "otel_collector_otlp_http_base_url" {
  description = "In-cluster OTLP/HTTP base URL of the collector — the address a kagent Actor's OTEL_EXPORTER_OTLP_ENDPOINT names (fleet-local/deploy/charts/kagent-tenant/ci/values-fleet.yaml:91-96 spells the local form). Append the signal path (/v1/traces, /v1/metrics, /v1/logs) for the OTEL_EXPORTER_OTLP_*_ENDPOINT form, or use it bare for OTEL_EXPORTER_OTLP_ENDPOINT."
  value       = var.stack_enabled ? local.collector_otlp_http : ""
}

# The cross-root contract for D4, split the way the two transports are split. An in-cluster
# producer (a substrate pod, a kagent Actor) uses the HTTP base URL above — the fleet's agent env
# names 4318, and the collector's gRPC port exists for producers that speak gRPC. A Cloud Run
# service (billing, orchestrator) can only reach the plane through the ILB front, so
# ../terraform's vpc_access + OTEL_EXPORTER_OTLP_*_ENDPOINT work must be applied from THIS
# address. The two have to be applied together because the address is a provisioned resource
# (google_compute_address.telemetry_ilb) unless the operator pinned var.telemetry_ilb_ip, so it
# cannot be guessed by the consumer root — and an endpoint that resolves nowhere is not an error
# in the producer: emit() returns false, the session is re-queued, and the gap shows up as a
# missing series (alerts/fleet-agentic.yaml, FleetActorSessionPushGap).
output "otel_otlp_front_ip" {
  description = "The bound internal LB address of the OTLP front, or \"\" while telemetry_front_enabled is off. Read this back with `kubectl -n <ns> get svc otel-collector-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}'` before wiring a producer: an address the Service never bound is APPLY.md's verify step."
  value       = local.telemetry_front_ip
}

output "otel_otlp_front_metrics_endpoint" {
  description = "The literal to set as OTEL_EXPORTER_OTLP_METRICS_ENDPOINT on billing (packages/shared-core/src/otel/actor-metrics.js appends nothing more). Empty when the front is dark."
  value       = local.telemetry_front_enabled ? "http://${local.telemetry_front_ip}:4318/v1/metrics" : ""
}

output "otel_otlp_front_traces_endpoint" {
  description = "The /v1/traces form of the same front address, for a Cloud Run or GKE workload outside the cluster's own service mesh."
  value       = local.telemetry_front_enabled ? "http://${local.telemetry_front_ip}:4318/v1/traces" : ""
}

output "otel_otlp_front_grpc_endpoint" {
  description = "host:port for OTLP/gRPC through the front. Note the scheme difference from the HTTP outputs: a gRPC exporter wants no http:// prefix."
  value       = local.telemetry_front_enabled ? "${local.telemetry_front_ip}:4317" : ""
}

# --- what an operator reads -------------------------------------------------

output "prometheus_url" {
  description = "In-cluster URL of the plane's Prometheus (the KPS release's own Service). Port-forward the Service name, not this URL, from outside the cluster."
  value       = var.stack_enabled ? local.prometheus_url : ""
}

output "grafana_url" {
  description = "In-cluster URL of Grafana, with the four Fleet dashboards imported by the sidecar. No ingress exists in this root (values/kps/base.yaml grafana.ingress.enabled = false): reach it with `kubectl -n <ns> port-forward svc/<grafana service> 3000:80`, using the value of `grafana_url`'s host as the service name."
  value       = var.stack_enabled ? local.grafana_url : ""
}

output "alertmanager_url" {
  description = "In-cluster URL of Alertmanager. With var.alertmanager_receiver_url empty it runs the dark shape: routes terminate in a named `blackhole` receiver, so rules fire and page nobody."
  value       = var.stack_enabled ? local.alertmanager_url : ""
}

output "tempo_url" {
  description = "Query API of the trace store, the same string Grafana's Tempo datasource is provisioned with (kps.tf reads this local, so the panel and the output cannot disagree)."
  value       = var.stack_enabled ? local.tempo_url : ""
}

output "loki_url" {
  description = "HTTP API of the log store, the same string as Grafana's Loki datasource."
  value       = var.stack_enabled ? local.loki_url : ""
}

output "agentevals_otlp_endpoint" {
  description = "The judge's OTLP HTTP receiver as the collector's exporter addresses it (values/otel-collector/agentevals.yaml @@AGENTEVALS_ENDPOINT@@). Empty when the judge is not installed."
  value       = var.agentevals_enabled ? local.agentevals_otlp : ""
}

# --- the Langfuse install ---------------------------------------------------

# The address is in-cluster and ClusterIP-only on purpose (docs/LANGFUSE_LOCAL_TO_GKE.md §5):
# there is no ingress in this root, so this string is what a `kubectl port-forward` targets and
# what ../terraform's langfuse_base_url input mirrors — NOT something a browser is sent. A public
# front would put a second auth surface in front of an app whose own login is NextAuth.
output "langfuse_url" {
  description = "In-cluster URL of the Langfuse web service. Reach the UI with `kubectl -n <langfuse_namespace> port-forward svc/langfuse-web 3000:3000`. Empty when langfuse_enabled is off."
  value       = var.langfuse_enabled ? local.langfuse_url : ""
}

output "langfuse_namespace" {
  description = "The namespace the release lives in, separate from `telemetry` so retiring the trace store cannot take the plane with it (namespaces.tf)."
  value       = var.langfuse_enabled ? var.langfuse_namespace : ""
}

# The OTLP sink and the Analytics REST reads are two consumers of the SAME host (CLAUDE.md:
# conflating them is how an operator hunts a missing trace in the wrong place). Both are emitted
# because they are spelled differently: one is a base URL for the proxied /langfuse route, the
# other the bare host the Basic-auth client dials.
output "langfuse_public_base_url" {
  description = "The IN-CLUSTER web address — correct for `var.langfuse_host` in ../terraform-litellm, which runs as a GKE Deployment and resolves it, and NOT dialable by a Cloud Run container, which is why ../terraform's langfuse_base_url wants `langfuse_front_base_url` instead. Empty when the install is dark (the consumer root then falls back to its own hosted default)."
  value       = var.langfuse_enabled ? local.langfuse_url : ""
}

# The front's two shapes, emitted separately for the same reason the collector's are: an operator
# reads one to confirm what bound and pastes the other into tfvars, and a name that resolves to an
# address nobody can dial is a sink that fails quietly.
output "langfuse_front_ip" {
  description = "The bound internal LB address of the Langfuse front, or \"\" while langfuse_front_enabled is off. Read the Service's own status back before trusting it — `kubectl -n <langfuse_namespace> get svc langfuse-web-ilb -o jsonpath='{.status.loadBalancer.ingress[0].ip}'` — because an address the Service never bound is APPLY.md's verify step, not this output."
  value       = local.langfuse_front_ip
}

output "langfuse_front_base_url" {
  description = "The literal for ../terraform's `langfuse_base_url` when the install is self-hosted and a Cloud Run service is a writer or a reader: the front address on the API port, path-free, no credentials. It carries the orchestrator's OTLP export (packages/shared/src/agent/langfuse.js) and its Analytics reads (services/orchestrator/src/routes/observability.js). The fleet BFF's reads run in-cluster and keep `langfuse_public_base_url` instead. Empty when any gating flag is off, in which case the consumer root keeps its hosted default."
  value       = local.langfuse_front_enabled ? "http://${local.langfuse_front_ip}:${local.langfuse_web_port}" : ""
}

output "langfuse_gcs_bucket" {
  description = "The bucket the chart's native `storageProvider: gcs` writes events and media exports to. Not a sixth RustFS (docs/LANGFUSE_LOCAL_TO_GKE.md §5); the blob credential is Workload Identity, so there is no key to read off this plan."
  value       = var.langfuse_enabled ? google_storage_bucket.langfuse[0].name : ""
}

output "langfuse_service_account_email" {
  description = "The GSA the Langfuse pods assume, and the only identity holding roles/storage.objectUser on the bucket. Grant extra roles here, not on the node."
  value       = var.langfuse_enabled ? google_service_account.langfuse[0].email : ""
}

# --- the identities and labels another step consumes ------------------------

output "collector_service_account_email" {
  description = "The GSA the collector's pods assume through Workload Identity. ../terraform-substrate-gke does not need it; the operator grants extra roles here when Cloud Trace export is widened."
  value       = var.stack_enabled ? google_service_account.collector[0].email : ""
}

# The contract the firewall and the node pool share, printed because it is the one value in this
# root that an operator CANNOT read off a plan output they already have: `target_tags` is a GCE
# network tag (not a label, and google_compute_firewall has no label targeting — target_service_labels
# is not a block this provider version has), and GKE's own auto tag is unpredictable per node.
output "observability_node_tag" {
  description = "The GCE network tag the plane's pool carries and the OTLP firewall rule targets. Verify with `gcloud compute instances list --filter=tags.items=<this>`."
  value       = local.observability_node_tag
}

output "monitor_selector_labels" {
  description = "The labels an operator's OWN ServiceMonitor/PodMonitor/PrometheusRule must carry to be read by this plane's Prometheus. kps.tf writes this same map into all three selectors, so a monitor without them is created, valid, and ignored."
  value       = local.monitor_selector
}

# The Secret containers this root owns, and the k8s Secret/key each one fills. Emitted as a map
# rather than as names sprinkled across outputs because deploy/gcp/deploy.sh's seed step and the CI
# mirror step both need the k8s-Secret-key -> Secret-Manager-id pairing, and one printed map is the
# shape a script can read without hard-coding ids. Terraform declares NAMES only; no value ever
# appears in state, an output, or a plan (../terraform/versions.tf records why that is a rule and
# not a preference).
output "observability_secret_ids" {
  description = "Map of \"<kubernetes Secret name>.<key>\" to the Secret Manager id holding that key's value."
  value       = local.observability_secret_ids
}

# The `langfuse-stores` mirror set, owned and shared together — a DIFFERENT map from
# `observability_secret_ids`, which only lists the containers this root creates. Four of these
# eight keys live in containers owned by other roots (../terraform-litellm, ../terraform-flexprice,
# and the root stack's project key pair), and the CI mirror step needs all eight to render one Secret. Values are never emitted: an output is
# readable by anyone with state access, same as a password.
output "langfuse_stores_secret_keys" {
  description = "Map of Kubernetes Secret key to the Secret Manager id the mirror step reads for that key, across `var.langfuse_stores_secret_name`. Empty when langfuse_enabled is off."
  value       = var.langfuse_enabled ? { for key, sm_id in local.langfuse_k8s_secret_ids : key => sm_id } : {}
}

