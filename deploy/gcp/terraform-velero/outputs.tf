# ---------------------------------------------------------------------------
# Outputs.
#
# Every value here is a string an operator needs at 03:00 during an outage, printed
# by `terraform output` instead of reconstructed from `kubectl get` — which is the
# reason these exist. The names are the composed Kubernetes names, not the Terraform
# addresses, so a copy-paste from this output into a `kubectl -n` command is correct.
# ---------------------------------------------------------------------------

output "namespace" {
  description = "Namespace the Velero server runs in, and the namespace every `kubectl -n` below needs."
  value       = var.velero_enabled ? var.namespace : null
}

output "schedule_name" {
  description = "The composed Schedule name. The chart prefixes the release, so this is velero-weekly-full and NOT weekly-full; `velero schedule get weekly-full` prints nothing and reads as an unconfigured namespace."
  value       = var.velero_enabled ? local.schedule_name : null
}

output "backup_bucket" {
  description = "The GCS bucket holding the backup tarballs (gs:// form, ready for `gcloud storage ls`)."
  value       = var.velero_enabled ? "gs://${local.velero_bucket}" : null
}

output "service_account_email" {
  description = "The GSA the pod assumes through Workload Identity. Use this when checking the IAM policy, because it is the identity the snapshot calls are billed and audited under."
  value       = var.velero_enabled ? local.velero_gsa_email : null
}

output "kubernetes_service_account" {
  description = "The KSA the ClusterRoleBinding names and the Workload Identity annotation points at. One string shared by three places, so it is printed here once."
  value       = var.velero_enabled ? local.velero_ksa : null
}

output "backup_storage_location" {
  description = "BSL object name — the value the Schedule's storageLocation field and any `velero backup create --storage-location` flag must use."
  value       = var.velero_enabled ? local.bsl_name : null
}

output "volume_snapshot_location" {
  description = "VSL object name, for the same reason: it is referenced by name in the Schedule template and in any ad-hoc backup."
  value       = var.velero_enabled ? local.vsl_name : null
}

output "backup_ttl" {
  description = "The single ttl both the Schedule and defaultBackupTTL are set from. Quote this when reconciling against the bucket lifecycle rule: the object expiry must stay strictly greater."
  value       = var.velero_enabled ? local.backup_ttl : null
}

output "next_run_window" {
  description = "The cron the Schedule carries, in the server pod's timezone (UTC). velero-infra.test.js pins the precondition that keeps it inside the hours when the cluster has a node."
  value       = var.velero_enabled ? var.backup_cron : null
}

output "cmek_enabled" {
  description = "Whether the bucket is CMEK-encrypted. False is the shipped default; the key still encrypts nothing until APPLY.md §0's cloudkms.admin prerequisite is met."
  value       = var.velero_enabled ? var.backup_cmek_enabled : null
}

output "excluded_namespaces" {
  description = "The effective exclusion list. Printed because the reason a restore is missing something is almost always a namespace in here, and the list is assembled from three variables plus one local."
  value       = var.velero_enabled ? local.excluded_namespaces : null
}

output "verify_commands" {
  description = "Copy-paste post-apply checks. The third is the one that matters: the pod goes Ready on /metrics whether or not it can reach GCS or the Compute API, so a green Deployment is not evidence the plane works."
  value = var.velero_enabled ? join("\n", [
    "kubectl -n ${var.namespace} get pods -l app.kubernetes.io/name=velero -o wide   # Ready, and on which node",
    "kubectl -n ${var.namespace} get bsl vsl                                                                                    # both must read Available",
    "kubectl -n ${var.namespace} get schedule ${local.schedule_name}                                                              # exists, not paused",
    "kubectl -n ${var.namespace} exec deploy/${local.release_name} -- velero backup create preflight --storage-location ${local.bsl_name} --snapshot-volumes --include-cluster-resources",
    "kubectl -n ${var.namespace} exec deploy/${local.release_name} -- velero backup describe preflight | grep -i snapshots   # volumeSnapshotsAttempted must be >= 1"
  ]) : null
}
