# ---------------------------------------------------------------------------
# IAM: one pull grant, and one deliberate absence.
#
# The absence first, because it is the load-bearing one: there is NO Workload
# Identity binding in this root. The local profile's own notes are the reason —
# LiteLLM holds OpenRouter keys in its DB and hands them to providers, and the egress
# proxy sidecar is where a credential belongs, not in an agent container's env
# (CLAUDE.md, "Egress isolation"). If a pod here had a Google identity that could
# read Secret Manager, the LITELLM_SALT_KEY contract in secrets.tf would be
# enforced by nothing but the pod's own good behaviour, and a pod runs
# model-influenced configuration. So CI mirrors the secrets in, and no workload
# reads Secret Manager at runtime. Same conclusion ../terraform-flexprice/iam.tf
# reaches from the other direction.
#
# The grant: the nodes pull the mirrored proxy image. GKE authenticates a node's
# pulls as the pool's service account — the project's default compute account,
# because node_config sets no `service_account` (same as every other pool in this
# cluster, see ../terraform-substrate-gke/substrate.tf). Without this binding the
# pods sit in ErrImagePull with an event that reads like a cluster problem.
# ---------------------------------------------------------------------------

data "google_project" "litellm" {
  project_id = var.project_id
}

resource "google_artifact_registry_repository_iam_member" "litellm_app_node_reader" {
  count = var.litellm_enabled ? 1 : 0

  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.litellm_app[0].name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${data.google_project.litellm.number}-compute@developer.gserviceaccount.com"
}
