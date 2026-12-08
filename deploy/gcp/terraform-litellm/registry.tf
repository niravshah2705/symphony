# ---------------------------------------------------------------------------
# Artifact Registry — one repository, for the proxy image.
#
# The FlexPrice root needs TWO repos because neither of its artifacts is pullable
# (the app image is a private package and the chart answers 401 to `helm pull`).
# LiteLLM needs neither of those excuses: `oci://ghcr.io/berriai/litellm-helm`
# pulls anonymously, which is how the local install gets it, so the chart is NOT
# mirrored or republished here — helm_release reads it upstream.
#
# The image is mirrored anyway, for one reason: the tag the local stack uses is
# `lts`, which is a moving pointer. With no `image.digest` key in this chart
# (templates/deployment.yaml renders `repository:tag` and nothing else), the only
# way to make a re-apply reproduce the binary that was probed is to point at a
# repository where the tag cannot move. CI therefore resolves `lts` to its digest,
# re-pushes those exact bytes under a content-derived tag, and sets var.image_tag
# to it. The upstream stays the source of truth about what the image IS; the
# mirror is what makes the deployment pinable.
# ---------------------------------------------------------------------------

resource "google_artifact_registry_repository" "litellm_app" {
  count = var.litellm_enabled ? 1 : 0

  project       = var.project_id
  location      = var.region
  repository_id = var.image_repo
  format        = "DOCKER"
  description   = "Mirrored LiteLLM proxy image, republished from the upstream lts digest under a content-derived tag so a pinned deploy cannot drift."
  labels        = merge(local.gcp_labels, { component = "llm-gateway" })

  # No immutability field here on purpose: google provider 6.x exposes neither
  # `docker_immutable_tags` nor a tag-immutability argument on this resource (the
  # same schema finding ../terraform-flexprice/registry.tf records). Tag
  # immutability is an out-of-band repository setting; what binds a deploy to a
  # binary is the content-derived tag CI writes into var.image_tag.
  depends_on = [google_project_service.litellm_apis]
}

# The APIs this root needs. Enabled here rather than assumed from the root stack:
# this state prefix is applied independently, and a fresh project does not
# guarantee secretmanager or artifactregistry are on.
resource "google_project_service" "litellm_apis" {
  for_each = var.litellm_enabled ? toset([
    "artifactregistry.googleapis.com",
    "container.googleapis.com",
    "secretmanager.googleapis.com",
    "compute.googleapis.com",
  ]) : toset([])

  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}
