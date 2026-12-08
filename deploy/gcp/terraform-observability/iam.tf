# ---------------------------------------------------------------------------
# Google IAM: one identity, one role, and the absences that matter more than either.
#
# The identity exists for exactly one thing: values/otel-collector/cloud-trace.yaml exports
# traces to Cloud Trace, and an OTel collector in GKE authenticates that call as whatever
# Workload Identity resolves to for its pod. Nothing else in this root talks to a Google API
# from inside the cluster — Prometheus, Tempo, Loki, Grafana and Alertmanager are all
# self-contained, and the stores take PVCs rather than credentials.
#
# THE ABSENCES, in the order an operator is most likely to add them by mistake:
#
#   * NO secretmanager accessor. The egress-proxy contract (CLAUDE.md) says an agent-adjacent
#     workload never holds a credential-resolution path; a telemetry pod that can read Secret
#     Manager can read every org's vault entry, and this pod runs a config graph fed by
#     spans it received from tenants. Terraform declares Secret NAMES (secrets.tf) and CI
#     mirrors values in — no workload in this repo reads Secret Manager at runtime, and this
#     root is not where that starts.
#   * NO logging.logWriter / monitoring.metricWriter / telemetry.writer. The Cloud Trace
#     export is a traces-only pipeline (see cloud-trace.yaml's header), and fleet JS already
#     writes its own logs and metrics through the client libraries with the SERVICE identities
#     in ../terraform. Granting the collector those roles would put a second writer on the
#     same signals with a different resource naming, which is the "second place to look"
#     outcome the plan rejects.
#   * NO artifactregistry.reader. Every image here is public (ghcr.io, quay.io, docker.io),
#     unlike terraform-litellm/iam.tf, which needs the grant because it pulls a mirrored
#     app image. If this root ever mirrors into Artifact Registry, the puller identity is the
#     NODE pool's service account, not this one.
#   * NO grant to the node service account. The tempting wrong fix for an export failure is
#     `roles/cloudtrace.agent` on the default compute SA, which hands Cloud Trace write to
#     every pod on the pool that does NOT have a Workload Identity binding — including any
#     tenant workload later scheduled onto it. GKE_METADATA (node_pool.tf) plus the binding
#     below is the narrow path.
# ---------------------------------------------------------------------------

data "google_project" "observability" {
  project_id = var.project_id
}

resource "google_service_account" "collector" {
  count = var.stack_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "otel-collector-sa"
  display_name = "Software Factory OTel collector (Cloud Trace export)"
}

# The Workload Identity pair: this binding and the ServiceAccount annotation in collector.tf
# are ONE fact in two places by GKE's design, and both are gated on var.cloud_trace_enabled.
# Half a pair fails silently in the direction that is hardest to notice: with the annotation
# but no binding, the pod falls back to the NODE's identity and the export succeeds on a
# broader credential than this root asked for; with the binding and no annotation, the
# collector uses the k8s SA's own (useless) token and logs an auth error that reads like a
# Tempo problem because both are in the same pipeline.
resource "google_service_account_iam_member" "collector_workload_identity" {
  count = var.stack_enabled && var.cloud_trace_enabled ? 1 : 0

  service_account_id = google_service_account.collector[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.namespace}/${local.collector_service}]"

  lifecycle {
    precondition {
      # The member string names the k8s ServiceAccount the CHART creates, whose name is
      # collector.tf's fullnameOverride (`otel-collector`). If a future values edit sets
      # serviceAccount.name to something else, this binding grants an identity to a pod that
      # is not annotated with it — so the pod keeps the node identity while a plan shows a
      # green Workload Identity grant.
      condition     = local.collector_service == "otel-collector"
      error_message = "The Workload Identity member string assumes the collector's k8s ServiceAccount is named after local.collector_service; if the chart's fullname changes, both must change."
    }
  }
}

resource "google_project_iam_member" "collector_cloudtrace" {
  count = var.stack_enabled && var.cloud_trace_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/cloudtrace.agent"
  member  = "serviceAccount:${google_service_account.collector[0].email}"
}
