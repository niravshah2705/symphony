# ---------------------------------------------------------------------------
# APIs.
#
# google_project_service, gated on the same flag as the export it makes possible, with
# disable_on_destroy = false: disabling an API on `terraform destroy` would take Cloud Trace
# writes away from every OTHER workload in the project that already ships traces (the fleet's
# own JS uses the Cloud Trace client, and ../terraform's services run on GKE where the trace
# export is configured out of band). A root disabling a project-wide API because one of its
# optional releases went away is the definition of blast radius larger than the change.
#
# The API this root needs is cloudtrace.googleapis.com, and the distinction is worth writing
# down because it is easy to get wrong from the exporter's NAME: the contrib `googlecloud`
# exporter sends spans to the Cloud Trace v2 API (BatchWriteSpans on cloudtrace.googleapis.com).
# telemetry.googleapis.com is the unified Telemetry API that the logging and metric writers and
# GKE Managed Prometheus use — it is not the trace path, so enabling it here would be a
# permission for a call that never happens, and an operator debugging a missing trace would
# check the wrong quota. (Same version-fact discipline as values/otel-collector/base.yaml: this
# is what the `googlecloud` exporter does at contrib 0.163.2, the digest fleet-local pins, not
# a general claim about the component's history.)
#
# Absences, each one a signal this plane does NOT write to Google:
#   * logging.googleapis.com / monitoring.googleapis.com — the collector's logs go to Loki and
#     its metrics to the in-cluster Prometheus (values/otel-collector/base.yaml pipelines).
#     Fleet JS writes its own logs/metrics with the SERVICE identities in ../terraform.
#   * container.googleapis.com — the cluster is READ through a data source (main.tf); this root
#     never creates one, so it must not be the thing that switches the API on.
#   * storage.googleapis.com — the stores are PVCs, not GCS buckets. Recorded as a §6 deviation:
#     fleet-local's own object-storage-free choice is what makes this a parity decision rather
#     than a cloud-hygiene oversight.
# ---------------------------------------------------------------------------

resource "google_project_service" "cloud_trace" {
  count = var.stack_enabled && var.cloud_trace_enabled ? 1 : 0

  project                    = var.project_id
  service                    = "cloudtrace.googleapis.com"
  disable_dependent_services = false
  disable_on_destroy         = false
}
