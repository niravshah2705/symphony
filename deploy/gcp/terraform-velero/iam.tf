# ---------------------------------------------------------------------------
# Google IAM: one identity, three grants, and the absences that matter more.
#
# The identity exists for exactly two things: write backup tarballs and their
# metadata into ONE GCS bucket, and create/delete compute snapshots of the
# cluster's persistent disks. Nothing else in this root calls a Google API.
#
# THE ABSENCES, in the order an operator is most likely to add them by mistake:
#
#   * NO google_service_account_key. This repo has ZERO of them, and Velero's own
#     GCP setup offers a JSON key as "Option 1", so it is the most likely first
#     wrong move here. credentials.useSecret = false in velero.tf is the
#     corresponding half: leaving it at the chart default renders a Secret and
#     mounts /credentials/cloud, which is a credential sitting in cluster state.
#     Workload Identity is the only supported path.
#   * NO roles/storage.admin, project-wide or on the bucket. The plugin only ever
#     calls Bucket(name).Object(key).Attrs and the object verbs
#     (velero-plugin-for-gcp/object_store.go:65-66), so it needs no
#     storage.buckets.get and therefore no legacy roles at all. objectAdmin on
#     THIS bucket is the whole GCS requirement.
#   * NO roles/compute.admin or roles/storageAdmin beyond the one role needed.
#     roles/compute.storageAdmin is not a narrow role (165 permissions, including
#     compute.disks.create and compute.snapshots.delete), and it is the smallest
#     predefined role containing compute.snapshots.create — a custom role is the
#     alternative and is documented as a follow-up, not the default, because a
#     custom role silently breaks the day the plugin needs one more permission and
#     the failure looks like a Velero bug.
#   * NO roles/iam.serviceAccountUser on the GSA. That would let a compromised
#     velero pod mint tokens for OTHER identities, which combined with the
#     snapshot role below is the whole-project escalation.
#   * NO grant to the node service account. The tempting wrong fix for a failed
#     snapshot is `roles/compute.storageAdmin` on the default compute SA, which
#     hands snapshot write to every pod on the pool that lacks a Workload Identity
#     binding — including tenant actor pods. GKE_METADATA plus the binding below
#     is the narrow path.
#   * NO grant to the GitHub deployer SA. This is the point an operator reading
#     the four *-nodepools.yml headers will ask about: those files say
#     roles/compute.storageAdmin "this project has never granted", and that stays
#     TRUE. The runner never calls the Compute snapshot API — the cleanup scripts'
#     --with-disk-snapshot flag was the only thing that would have, and this root
#     makes it redundant rather than granting the runner what it needs. velero-
#     reconcile in deploy.yml creates a bucket, a GSA, a key and Helm releases, all
#     of which the deployer's existing roles already cover.
# ---------------------------------------------------------------------------

resource "google_service_account" "velero" {
  count = var.velero_enabled ? 1 : 0

  project      = var.project_id
  account_id   = var.velero_gsa_name
  display_name = "Substrate Velero (GCS backup store + PD snapshots)"
}

# The Workload Identity pair: this binding and the serviceAccount.server.annotations
# entry in velero.tf are ONE fact held in two places by GKE's design, and both are
# gated on var.velero_enabled. Half a pair fails in the direction that is hardest to
# notice: with the annotation but no binding, the pod silently falls back to the NODE
# service account — which on this cluster carries the full cloud-platform scope
# (../terraform-substrate-gke/gke.tf:149, :215) — so backups may even succeed while
# running on a far broader credential than this root asked for.
resource "google_service_account_iam_member" "velero_workload_identity" {
  count = var.velero_enabled ? 1 : 0

  service_account_id = google_service_account.velero[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.namespace}/${local.velero_ksa}]"

  lifecycle {
    precondition {
      # The member string names the k8s ServiceAccount the CHART creates. Without
      # serviceAccount.server.name the chart renders <fullname>-server
      # (charts/velero/templates/_helpers.tpl), so this binding would grant an
      # identity to a ServiceAccount that does not exist while the plan shows a
      # green Workload Identity grant. var.velero_ksa_name and the value in
      # velero.tf are the same string precisely so this stays one fact.
      condition     = local.velero_ksa != "" && local.velero_ksa != "velero-server"
      error_message = "The Workload Identity member must name the ServiceAccount the chart creates. velero.tf sets serviceAccount.server.name = local.velero_ksa; if either changes, both this string and the annotation change with it."
    }
    precondition {
      # A binding in one namespace for a release installed in another grants
      # nothing to any pod and produces no error at apply time.
      condition     = !var.velero_enabled || var.namespace == kubernetes_namespace_v1.velero[0].metadata[0].name
      error_message = "The WI member is built from var.namespace; the release must install into that same namespace."
    }
  }
}

# THE REASON THIS ROOT EXISTS, from the GCP side.
#
# Verified against the live role definition: roles/compute.storageAdmin contains
# compute.snapshots.create (what the plugin calls), compute.snapshots.setLabels
# (Velero stamps the Backup name/namespace onto each snapshot), and
# compute.projects.get — the last one is easy to miss and is not in the plugin
# README's custom-role list: volume_snapshotter.go:285 calls Projects.Get() as a
# SNAPSHOTS-quota preflight before every CreateSnapshot, so a hand-rolled custom
# role without it fails at backup time with a 403 that reads like a quota problem.
resource "google_project_iam_member" "velero_snapshots" {
  count = var.velero_enabled ? 1 : 0

  project = var.project_id
  role    = "roles/compute.storageAdmin"
  member  = "serviceAccount:${google_service_account.velero[0].email}"
}

# Bucket-scoped, not project-scoped, and not roles/storage.admin: see the
# absence note in this file's header. objectAdmin (not objectUser) because Velero
# rewrites object metadata as a Backup moves New -> InProgress -> Completed, and
# the GC path deletes objects when a ttl expires.
resource "google_storage_bucket_iam_member" "velero_backup_objects" {
  count = var.velero_enabled ? 1 : 0

  bucket = google_storage_bucket.velero_backups[0].name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.velero[0].email}"

  depends_on = [google_project_service.backup_storage]
}

# Self-binding, so the GSA can mint a signed-URL token for ITSELF and no other
# identity. object_store.go:312 reaches for iamcredentials ...SignBlob when there
# is no credentials file — which is exactly the Workload Identity configuration
# this root uses. Without this role, `velero backup describe`, `logs` and
# `download` fail during a restore drill while backups themselves keep working,
# which is the worst possible time to discover it.
resource "google_service_account_iam_member" "velero_self_token_creator" {
  count = var.velero_enabled && var.backup_cli_signed_urls_enabled ? 1 : 0

  service_account_id = google_service_account.velero[0].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.velero[0].email}"
}
