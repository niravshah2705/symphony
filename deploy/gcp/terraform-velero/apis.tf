# ---------------------------------------------------------------------------
# APIs.
#
# disable_on_destroy = false everywhere: disabling a project-wide API because one
# optional release went away is blast radius larger than the change, and
# storage.googleapis.com in particular is already serving the SPA bucket, the
# attachments bucket and the four cleanup runbooks' backup buckets in
# ../terraform.
#
# The absences, each one a call this root does NOT make:
#   * compute.googleapis.com — already enabled by
#     ../terraform-substrate-gke/network.tf:10. Asserting it again here would be a
#     second owner for one project-wide flag, and `terraform destroy` in this
#     root could then switch the GKE API off under a cluster that needs it. The
#     roles/compute.storageAdmin binding in iam.tf works on the already-enabled
#     API; a role grant does not require the granting root to own the service.
#   * container.googleapis.com — the cluster is READ through a data source
#     (main.tf); this root never creates one, so it must not be what turns the
#     API on either.
#   * cloudkms.googleapis.com — enabled by ../terraform when the secrets vault is
#     on. When it is off AND var.backup_cmek_enabled is true, the keyring read in
#     kms.tf fails the PLAN with "KeyRing not found" rather than silently
#     deploying an unencrypted bucket, so the missing API surfaces as a loud
#     error at the right moment. Enabling it from here would paper over the real
#     prerequisite (roles/cloudkms.admin on the deployer — terraform/kms.tf:15-20).
#   * iamcredentials.googleapis.com — already enabled by
#     ../terraform-substrate-gke/network.tf:14 alongside compute and container, so
#     the CLI signed-URL path this root's GSA can use (see
#     velero_self_token_creator in iam.tf) needs no new service assertion here.
#     Recording it as an absence would be a lie about the project's state.
# ---------------------------------------------------------------------------

resource "google_project_service" "backup_storage" {
  count = var.velero_enabled ? 1 : 0

  project                    = var.project_id
  service                    = "storage.googleapis.com"
  disable_dependent_services = false
  disable_on_destroy         = false
}

resource "google_project_service" "backup_kms" {
  count = var.velero_enabled && var.backup_cmek_enabled ? 1 : 0

  project                    = var.project_id
  service                    = "cloudkms.googleapis.com"
  disable_dependent_services = false
  disable_on_destroy         = false
}
