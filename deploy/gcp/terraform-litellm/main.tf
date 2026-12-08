provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

# The cluster belongs to ../terraform-substrate-gke. Read, never managed — the
# same rule terraform-flexprice runs under: a second owner would fight the first
# over node pools, and `terraform destroy` here must be incapable of taking the
# substrate control plane down.
data "google_container_cluster" "substrate" {
  count    = var.litellm_enabled ? 1 : 0
  project  = var.project_id
  location = var.zone
  name     = var.cluster_name
}

locals {
  cluster_host  = var.litellm_enabled ? "https://${data.google_container_cluster.substrate[0].endpoint}" : ""
  cluster_ca    = var.litellm_enabled ? base64decode(data.google_container_cluster.substrate[0].master_auth[0].cluster_ca_certificate) : ""
  cluster_token = data.google_client_config.default.access_token

  common_labels = {
    "fleet.dev/managed-by" = "terraform"
    "fleet.dev/component"  = "llm-gateway"
    "fleet.dev/root"       = "terraform-litellm"
  }

  # The same facts in the shape GCP labels accept: a GCP label key may not
  # contain '.', so feeding common_labels to a repository, secret or node pool
  # is a 400 at apply time. (terraform-flexprice/main.tf records it once; both
  # roots repeat it deliberately rather than sharing a module.)
  gcp_labels = {
    fleet_dev_managed_by = "terraform"
    fleet_dev_component  = "llm-gateway"
    fleet_dev_root       = "terraform-litellm"
  }

  # Placement. The pool is tainted NO_SCHEDULE, so a pod that does not both select
  # and tolerate it is unschedulable. Held in ONE local because three different
  # objects need it — the hand-rolled StatefulSet and Job (stores.tf) and the
  # chart's global `nodeSelector`/`tolerations` values (helm.tf). A pod that misses
  # it does not fail: it sits Pending until `atomic` rolls the release back at 900s.
  litellm_placement = {
    nodeSelector = { "cloud.google.com/gke-nodepool" = var.node_pool_name }
    tolerations = [{
      key      = "fleet.dev/dedicated"
      operator = "Equal"
      value    = "litellm"
      effect   = "NoSchedule"
    }]
  }

  # The proxy image reference. litellm-helm renders `image: <repository>:<tag>` and
  # has NO digest key (verified against templates/deployment.yaml at 1.109.1 — the
  # template's fallback is `.Chart.AppVersion`, so an empty tag would silently mean
  # "the build 1.109.1 was cut from" rather than the `lts` channel fleet-local runs).
  # var.image_tag therefore defaults to `lts` so a plan reads like the local stack,
  # and pinning an immutable build happens on the ARTIFACT instead: CI resolves the
  # upstream tag to its digest and re-publishes those exact bytes into Artifact
  # Registry under a content-derived tag, which is the only way this chart can name
  # bytes it will never reinterpret. Until that mirror step has run, the rendered
  # reference names an AR path that does not exist yet — APPLY.md §3.
  litellm_image = {
    repository = var.image_repository != "" ? var.image_repository : "${var.region}-docker.pkg.dev/${var.project_id}/${var.image_repo}/litellm"
    tag        = var.image_tag
    pullPolicy = "IfNotPresent"
  }
}

provider "kubernetes" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
}

provider "helm" {
  kubernetes {
    host                   = local.cluster_host
    token                  = local.cluster_token
    cluster_ca_certificate = local.cluster_ca
  }
}

provider "kubectl" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
  load_config_file       = false
}
