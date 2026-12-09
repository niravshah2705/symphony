# ---------------------------------------------------------------------------
# The bucket-encryption key, for an operator who opted into var.backup_cmek_enabled.
#
# The keyring is ../terraform's object (terraform/kms.tf:25, `aifleet-secrets`) and
# is READ here, never created: same rule main.tf states for the cluster. Two
# consequences worth writing down, because both decide how a failure presents.
#
#   * The keyring is gated there on var.secret_vault_kms_enabled, which defaults
#     to false. So with CMEK on and the vault off, this data source fails the PLAN
#     with "KeyRing not found". That is the intended direction: the alternative is
#     creating a keyring from this root, which needs roles/cloudkms.admin on the
#     deployer — the exact prerequisite terraform/kms.tf:15-20 documents as the
#     reason the secrets vault ships dark. A backup root must not quietly acquire a
#     KMS-admin grant the secrets root deliberately declined.
#   * var.kms_keyring is the escape hatch: an operator with a different keyring
#     points at it rather than duplicating the owner.
#
# WHY A SEPARATE KEY AT ALL, when org-secrets exists in the same ring: its
# rotation policy is about provider credentials. A backup bucket holds eight weeks
# of every Kubernetes Secret in the cluster, and rotating the vault key "only
# re-wraps data keys" (terraform/kms.tf:36-38) — which does nothing about the
# already-written tarballs. Two objects with two lifecycles, so two keys.
# ---------------------------------------------------------------------------

data "google_kms_key_ring" "backup" {
  count    = var.velero_enabled && var.backup_cmek_enabled ? 1 : 0
  project  = var.project_id
  name     = var.kms_keyring
  location = var.region
}

resource "google_kms_crypto_key" "backup" {
  count = var.velero_enabled && var.backup_cmek_enabled ? 1 : 0

  name     = var.backup_kms_key_name
  key_ring = data.google_kms_key_ring.backup[0].id
  purpose  = "ENCRYPT_DECRYPT"

  # 90-day rotation of the primary version, matching terraform/kms.tf:39. It
  # protects NEWLY written objects only: an existing tarball keeps the key version
  # it was written with, and Terraform cannot rewrite the eight objects already in
  # the bucket. Say this out loud in the PR rather than letting `rotation_period`
  # imply a coverage it does not have.
  rotation_period = "7776000s"

  labels = merge(local.gcp_labels, { component = "velero" })

  lifecycle {
    # Losing this key makes every backed-up Secret unrecoverable, which is the
    # same posture terraform/kms.tf:43-45 takes for org-secrets. prevent_destroy
    # also means `terraform destroy` in this root cannot silently orphan the
    # bucket's encryption; the destroy fails and an human decides.
    prevent_destroy = true
  }

  depends_on = [google_project_service.backup_kms]
}

# The Velero GSA is the only principal that needs encrypt/decrypt here: bucket
# default_encryption makes the API do the work on upload, and the plugin's own
# kmsKeyName config path needs the same grant to wrap.
resource "google_kms_crypto_key_iam_member" "backup_velero" {
  count = var.velero_enabled && var.backup_cmek_enabled ? 1 : 0

  crypto_key_id = google_kms_crypto_key.backup[0].id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = "serviceAccount:${google_service_account.velero[0].email}"
}
