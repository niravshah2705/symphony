# ---------------------------------------------------------------------------
# Google IAM: one identity, two grants, and the absences that matter more than
# either.
#
# The identity exists for exactly one thing: the Credentials tab's BYOK drop box.
# The BFF reads one AES-GCM ciphertext from a Firestore collection and burns it
# (config.ts:286-292), which is the only Google API this process calls — Langfuse
# is a hosted HTTPS service authenticated with its own key pair, OTLP and
# Postgres are in-cluster, and the image pull belongs to the NODE, not the pod.
#
# THE ABSENCES, in the order an operator is most likely to add them by mistake:
#
#   * NO secretmanager.accessor. The repo-wide rule is that Terraform declares
#     Secret NAMES and CI mirrors values into Kubernetes Secrets; no workload
#     reads Secret Manager at runtime. Granting it here would hand a process that
#     already holds cluster-admin the ability to read every org's vault entry —
#     the same boundary ../terraform-litellm/iam.tf refuses to cross from the
#     other direction, for the same reason.
#   * NO datastore.user when the drop box lives in another project.
#     google_project_iam_member cannot reach across projects, so a
#     secrets_firestore_project that names a different one needs the same binding
#     made THERE by hand (the kind stack's adlc-9e72f is exactly that case).
#     Cross-project grants are out of reach for this root by construction, not by
#     an omission it could route around.
#   * NO logging.logWriter / monitoring.metricWriter / telemetry.writer. The BFF
#     pushes its own OTLP to the in-cluster collector, which is where the
#     observability root's identity does the Cloud Trace export. A second writer
#     on the same signals with a different resource naming is the "second place
#     to look" outcome the observability root's iam.tf already rejects.
#   * NO grant on the node service account other than the image pull below.
# ---------------------------------------------------------------------------

data "google_project" "fleet" {
  project_id = var.project_id
}

resource "google_service_account" "fleet_bff" {
  count = var.fleet_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "fleet-bff-sa"
  display_name = "Software Factory fleet BFF (BYOK drop box)"
}

# The Workload Identity pair: this binding and the ServiceAccount annotation in
# workload.tf are ONE fact in two places by GKE's design. Half a pair fails
# silently in the direction that is hardest to notice: with the annotation but no
# binding, the pod falls back to the NODE's identity and the Firestore read
# succeeds on a far broader credential than this root asked for; with the binding
# and no annotation, the pod presents the k8s SA's own (useless) token and logs an
# auth error that reads like a Firestore problem.
#
# The member string names the k8s ServiceAccount this root creates, so the two
# cannot drift the way a chart-owned SA name can.
resource "google_service_account_iam_member" "fleet_bff_workload_identity" {
  count = var.fleet_enabled ? 1 : 0

  service_account_id = google_service_account.fleet_bff[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.namespace}/${kubernetes_service_account_v1.fleet_bff[0].metadata[0].name}]"
}

# Only when the drop box is in THIS project — see the absence above. An empty
# secrets_firestore_project is a real state (the Credentials tab reports "not
# configured"), and this grant would be a permission for a collection that does
# not exist.
resource "google_project_iam_member" "fleet_bff_firestore_user" {
  count = var.fleet_enabled && trimspace(var.secrets_firestore_project) == var.project_id ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.fleet_bff[0].email}"
}

# The nodes pull the fleet-bff image. GKE authenticates a node's pulls as the
# pool's service account — the project's default compute account, because
# node_config sets no `service_account` (same as every other pool in this
# cluster, see ../terraform-substrate-gke/gke.tf). Without this binding the pod
# sits in ErrImagePull with an event that reads like a cluster problem.
#
# This is the same grant ../terraform-litellm/iam.tf:26-34 makes for its own
# mirrored image, and for the same reason: `ai-fleet` is a private Artifact
# Registry repository, not a public one. It is deliberately NOT granted to
# fleet-bff-sa — the pod never pulls an image, and a pod identity that can read
# the registry is a pod identity that can read every other service's image.
resource "google_artifact_registry_repository_iam_member" "fleet_bff_node_reader" {
  count = var.fleet_enabled ? 1 : 0

  project    = var.project_id
  location   = var.region
  repository = var.artifact_repo
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${data.google_project.fleet.number}-compute@developer.gserviceaccount.com"
}
