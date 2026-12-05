# -----------------------------------------------------------------------------
# Laya checkpoint registry (GCS bucket — publish/backup target).
# -----------------------------------------------------------------------------
# The laya-inference Cloud Run service was removed (#405): LAYA_INFERENCE_URL was
# never set in any container env, so the skill router always failed open to
# passthrough and the service had zero inbound traffic. The checkpoints it served
# shipped inside its image, not in this bucket.
#
# The BUCKET is deliberately retained. It holds the versioned checkpoint bundles
# published by the old publish-laya-models workflow (`<version>/models--…` prefixes
# + laya-models-manifest.json) — the only out-of-image record of which checkpoint
# revisions shipped per bundle. Nothing reads it at runtime; it is kept as an audit
# and restore artifact.
#
# Terraform CREATES and OWNS this bucket — it is NOT assumed to pre-exist. The name
# defaults to a stable derived value (local.laya_models_bucket_name =
# "<project_id>-aifleet-laya-models"; override with var.laya_models_bucket_name).
# Retaining it here is also the non-destructive path: laya_models.tf was deleted in
# #405 while the state still carried the bucket, so the next `terraform apply`
# planned a delete of a bucket full of multi-GB model weights, and GCS refuses to
# destroy a non-empty bucket with force_destroy = false. That single error fails the
# whole infra apply. var.laya_models_enabled=false remains the way to release it,
# and it requires laya_models_bucket_force_destroy=true (or an out-of-band emptying
# of the bucket) until the contents are no longer wanted.

resource "google_storage_bucket" "laya_models" {
  count    = var.laya_models_enabled ? 1 : 0
  project  = var.project_id
  name     = local.laya_models_bucket_name
  location = var.region
  labels   = merge(local.common_labels, { component = "laya-models" })

  # Uniform bucket-level access — no per-object ACLs (infra checklist).
  uniform_bucket_level_access = true

  # Internal registry: read by whoever needs to restore a bundle, written by the
  # CI deployer. Enforce no-public-access so an accidental allUsers grant can
  # never expose model weights.
  public_access_prevention = "enforced"

  force_destroy = var.laya_models_bucket_force_destroy

  # Object versioning is a safety net against in-place overwrites; the primary
  # "coexist" story is separate `<version>/` prefixes.
  versioning {
    enabled = true
  }

  depends_on = [google_project_service.services]
}

# --- Optional publisher (CI) --------------------------------------------------
# If the publish workflow is ever reintroduced, it authenticates as the WIF
# deployer SA and needs write access to push new versioned bundles. That SA is a
# repo-level secret (GCP_DEPLOYER_SA), not a Terraform-managed resource, so grant
# it here ONLY when its member string is provided. objectAdmin (not admin) — write
# objects, never change bucket IAM/config.
resource "google_storage_bucket_iam_member" "laya_models_publisher" {
  count  = var.laya_models_enabled && var.laya_models_publisher_member != "" ? 1 : 0
  bucket = google_storage_bucket.laya_models[0].name
  role   = "roles/storage.objectAdmin"
  member = var.laya_models_publisher_member
}
