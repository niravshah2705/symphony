# ---------------------------------------------------------------------------
# The backup bucket.
#
# A NEW bucket, derived name, one owner. It is deliberately NOT one of the four
# gs://<project>-{substrate,flexprice,litellm,observability}-backup buckets:
# those are created ad hoc by `gcloud storage buckets create` inside the cleanup
# scripts (flexprice-cleanup.sh:263-266), hold their pg_dump / pools.json output
# under <cluster>/<utc-stamp>, and carry NO lifecycle rule or retention owner at
# all. Putting a bucket-wide age rule on top of that data would delete a
# runbook's only snapshot — the opposite of what this root is for.
#
# Two GCS features this bucket must NOT have, both load-bearing:
#
#   * NO retention_policy / immutable storage class. Velero rewrites object
#     metadata as a Backup moves New -> InProgress -> Completed, and GCS only
#     offers bucket-level uniform locking, which therefore blocks the rewrite.
#     Velero's own docs state there is no way to make immutability work on GCP.
#     An operator asking for ransomware-proof backups here gets a locked bucket
#     and a permanently-stuck Backup, so this absence is documented, not omitted.
#   * NO versioning. The object keys are content-addressed per backup name; old
#     generations would accumulate outside Velero's ttl and outside the lifecycle
#     rule's age calculation in ways nobody would audit.
#
# force_destroy = false: `terraform destroy` in this root must be incapable of
# emptying the backup set as a side effect of removing the controller. The
# destroy fails while objects exist, and a human decides — which is the correct
# shape for the one bucket whose contents are the reason the root exists.
# ---------------------------------------------------------------------------

resource "google_storage_bucket" "velero_backups" {
  count = var.velero_enabled ? 1 : 0

  project                     = var.project_id
  name                        = local.velero_bucket
  location                    = var.region
  storage_class               = var.backup_bucket_storage_class
  force_destroy               = false
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  labels = merge(local.gcp_labels, { component = "velero" })

  # The CMEK half of var.backup_cmek_enabled, and the ONLY place the key is wired:
  # a bucket default applies to every object GCS writes without Velero knowing, so it
  # survives a plugin upgrade and does not pin a rotation-defeating key version per
  # object (see main.tf's bsl_config comment for why not via the BSL).
  # google_kms_crypto_key has no `self_link`; `.id` is already the
  # projects/…/keyRings/…/cryptoKeys/… form this field wants.
  dynamic "encryption" {
    for_each = var.backup_cmek_enabled ? [1] : []
    content {
      default_kms_key_name = google_kms_crypto_key.backup[0].id
    }
  }

  # A runaway guard, NOT the retention mechanism — that is the Schedule's ttl
  # (see main.tf's backup_ttl comment). Its age MUST stay strictly greater than
  # the ttl: if the bucket deletes objects before Velero's GC expires the Backup,
  # the Backup object still reads Completed, `velero restore create` accepts it,
  # and the restore dies partway on missing blobs. That is the silent direction of
  # this failure, so the inequality is asserted below AND by
  # deploy/gcp/velero-infra.test.js rather than trusted to a comment.
  lifecycle_rule {
    condition {
      age = var.backup_object_expiry_days
    }
    action {
      type = "Delete"
    }
  }

  depends_on = [google_project_service.backup_storage]

  lifecycle {
    precondition {
      condition     = var.backup_object_expiry_days * 24 > local.backup_ttl_hours
      error_message = "backup_object_expiry_days (${var.backup_object_expiry_days}d = ${var.backup_object_expiry_days * 24}h) must exceed the backup ttl (${local.backup_ttl_hours}); a bucket rule that fires first deletes backups whose Backup object still reads Completed."
    }
    precondition {
      # The bucket holds Secret objects, so an unguarded name colliding with
      # another project's bucket is a credential-reading opportunity, not a
      # cosmetic clash. Derived names make the collision impossible by
      # construction, which is why var.backup_bucket_name is an override and not
      # the default (main.tf's velero_bucket local).
      condition     = !var.velero_enabled || var.backup_bucket_name == "" || length(var.backup_bucket_name) >= 12
      error_message = "If you override backup_bucket_name, use a project-scoped name (e.g. <project>-substrate-velero). The derived default cannot collide."
    }
  }
}

# Viewer access for the identity that will DEBUG a backup, which is not the
# identity that writes one. Without it `gcloud storage ls gs://<bucket>` from a
# workstation returns 403 and the first instinct is to widen the WRITER's roles —
# the escalation this root's header refuses. var.debug_access_group defaults to
# empty, meaning no human read grant at all: an operator reads backup state
# through `kubectl -n velero get backups` instead.
resource "google_storage_bucket_iam_member" "backup_bucket_viewer" {
  count = var.velero_enabled && var.debug_access_group != "" ? 1 : 0

  bucket = google_storage_bucket.velero_backups[0].name
  role   = "roles/storage.legacyBucketReader"
  member = "group:${var.debug_access_group}"
}
