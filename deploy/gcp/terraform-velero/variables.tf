# -----------------------------------------------------------------------------
# Inputs.
#
# Everything defaults to a shape that changes NOTHING on an existing deployment:
# `velero_enabled` is false, so no bucket, service account, KMS key, role,
# namespace, release or Schedule is created until an operator asks for the
# backup plane. That is deliberate for a root whose happy path is "copy every
# persistent disk in the cluster into a bucket", and it mirrors
# terraform-observability/variables.tf's own master switch.
#
# Variables that only make sense together (the CMEK key and the keyring that
# holds it, the bucket and its expiry rule) are cross-checked by
# `lifecycle { precondition }` in the file that owns the resource rather than by
# cross-variable validation, which needs Terraform >= 1.9 while versions.tf
# declares >= 1.5.0.
# -----------------------------------------------------------------------------

variable "project_id" {
  description = "Project that hosts the cluster, receives the backup bucket, and holds the disks that get snapshotted."
  type        = string
}

variable "region" {
  description = "Region for the backup bucket and the KMS key. Must contain the cluster's zone: a zonal PD in asia-south1-a cannot be restored from a snapshot stored in another region."
  type        = string
  default     = "asia-south1"
}

variable "zone" {
  description = "Zone of the substrate cluster. Used only to read the cluster through the data source, so it must equal the cluster's actual location."
  type        = string
  default     = "asia-south1-a"
}

variable "cluster_name" {
  description = "The substrate cluster this root schedules into. Read through a data source, never managed."
  type        = string
  default     = "substrate-multitenant"
}

variable "velero_enabled" {
  description = "Master switch. false creates nothing at all, which keeps an opt-out deployment byte-identical to the one before this root existed."
  type        = bool
  default     = false
}

# --- in-cluster shape --------------------------------------------------------

variable "namespace" {
  description = "Namespace Velero runs in. Independent of the tenants and of the telemetry plane: a backup controller must not live in a namespace it is itself backing up."
  type        = string
  default     = "velero"
}

variable "node_pool_name" {
  description = "Pool the Velero server pod pins to. Must be an UNTAINTED pool: this root declares no tolerations, so pointing at flexprice-pool / litellm-pool / observability-node-pool (each fleet.dev/dedicated:NoSchedule) yields a Pending pod that `atomic` rolls back at 900s without saying why."
  type        = string
  default     = "substrate-system-node-pool"
}

variable "velero_ksa_name" {
  description = "Kubernetes ServiceAccount the server runs as, and the name the Workload Identity binding in iam.tf points at. The chart would otherwise default to <release>-server, so this is one string shared by the binding, the annotation and the ClusterRoleBinding subject."
  type        = string
  default     = "substrate-velero"
}

variable "velero_gsa_name" {
  description = "Google service account that owns the backup permissions. GCP account_id caps at 30 characters."
  type        = string
  default     = "substrate-velero-sa"

  validation {
    condition     = length(var.velero_gsa_name) <= 30 && can(regex("^[a-z][-a-z0-9]{3,28}[a-z0-9]$", var.velero_gsa_name))
    error_message = "account_id must be 4-30 chars, lowercase letters/digits/hyphens, starting with a letter and ending with a letter or digit."
  }
}

variable "restrictive_rbac" {
  description = "false binds the server KSA to cluster-admin (the chart default). true installs the narrower ClusterRole in rbac.tf instead. Keep this true: the same identity holds project-wide compute.storageAdmin, so a cluster-admin pod is the whole platform."
  type        = bool
  default     = true
}

# --- chart / image pins ------------------------------------------------------
#
# Pinned in the module default AND passed as a CI input, deliberately, copying
# terraform-observability's rule: the CI job is what proves a bump reconciles,
# and the module default is what makes a bare `terraform apply` reproduce the
# measured shape. deploy/gcp/velero-infra.test.js asserts the two agree.

variable "velero_chart_version" {
  description = "Velero Helm chart version. 12.2.5's appVersion is 1.18.2, so the chart pin and the image pin below are ONE pairing, not two independent choices."
  type        = string
  default     = "12.2.5"
}

variable "velero_image_tag" {
  description = "Velero server image tag. EMPTY means \"use whatever this chart version ships\" (Chart.yaml appVersion), which is the tested pairing. Setting it to a tag the chart was not released against is the documented upgrade path, not the install default."
  type        = string
  default     = ""
}

variable "velero_image_repository" {
  description = "Velero server image repository."
  type        = string
  default     = "docker.io/velero/velero"
}

variable "gcp_plugin_image" {
  description = "Volume snapshotter + object store plugin. The chart has no plugins list in 12.x: it is installed as an initContainer that copies into the shared `plugins` emptyDir, so this image and its mount are one unit."
  type        = string
  default     = "docker.io/velero/velero-plugin-for-gcp:v1.14.5"
}

variable "deploy_node_agent" {
  description = "true installs Velero's node-agent DaemonSet for filesystem data movement. This root supports native PD snapshots only, so it must stay false: the DaemonSet would land on tenant nodes, and substrate-cluster-power.yml parks every pool to zero nodes nightly, which interrupts a streaming copy mid-backup."
  type        = bool
  default     = false
}

# --- schedule --------------------------------------------------------------

variable "backup_cron" {
  description = "The weekly schedule, in the Velero server pod's local time (UTC by default). Constrained by the fleet's own power cycle: substrate-cluster-power.yml parks every pool at 18:30 UTC nightly and restores 03:00 UTC Mon-Fri, so the cluster has no node at all from Saturday 18:30 UTC to Monday 03:00 UTC. Velero does NOT backfill a missed window, so a weekend cron is a backup that silently never happens. Default is Friday 10:00 UTC: 7h after the morning start, 8.5h before the drain."
  type        = string
  default     = "0 10 * * 5"
}

variable "backup_schedule_paused" {
  description = "true keeps the Schedule object but stops it firing. Preferred over the chart's `disabled` key, which omits the object entirely and so deletes the cluster's record of the schedule."
  type        = bool
  default     = false
}

variable "backup_skip_immediately" {
  description = "true means creating the Schedule does NOT run a backup at once; the first one waits for the cron or a manual `velero backup create`. Chosen as the default because the first run snapshots every in-scope PD in the cluster and that is spend plus a load event an operator should schedule, not inherit from a merge. Set false to prove the plane on apply."
  type        = bool
  default     = true
}

variable "backup_retention_days" {
  description = "How long a weekly backup lives. Velero has NO count-based retention — `ttl` on the BackupSpec is the only knob, and the GC controller turns an expired Backup into a DeleteBackupRequest that also calls DeleteSnapshot per provider snapshot. 60 days at weekly cadence is roughly 8 copies."
  type        = number
  default     = 60

  validation {
    condition     = var.backup_retention_days >= 14 && var.backup_retention_days <= 365
    error_message = "14-365 days: below 14 a single missed weekly run is total data loss; above 365 the ttl outlives any sane snapshot spend review."
  }
}

variable "backup_object_expiry_days" {
  description = "Age at which the bucket's lifecycle rule deletes objects. This is a RUNAWAY GUARD, not the retention mechanism. It must stay strictly greater than backup_retention_days: a bucket rule that fires before Velero's GC deletes backups whose Backup object still reads Completed, and the restore that looks available fails on missing objects."
  type        = number
  default     = 75
}

variable "backup_item_operation_timeout" {
  description = "Per-volume snapshot cap. Velero's server default is 4h; the weekly window is bounded by the nightly node drain, so a hung data operation must release rather than run into it."
  type        = string
  default     = "2h"

  validation {
    condition     = can(regex("^[0-9]+(m|h)$", var.backup_item_operation_timeout))
    error_message = "A Go duration of the form 45m or 2h — metav1.Duration will not parse \"120 minutes\"."
  }
}

# --- what is in scope -------------------------------------------------------

variable "exclude_credentials_namespace" {
  description = "Exclude the raw-provider-key namespace from every backup. AGENTS.md forbids writing \"a fifth place for a key\", and substrate-cleanup.sh:16-19 refuses in writing to copy these values into a bucket. Set false to back them up too, accepting that the CMEK bucket then holds a second copy of every org credential with its own rotation path; APPLY.md §2 is the reconciliation you must complete first."
  type        = bool
  default     = true
}

variable "credentials_namespace" {
  description = "Namespace holding per-org provider Secrets. Its spelling must match terraform-substrate-gke's variable of the same name; deploy/gcp/velero-infra.test.js pins the two."
  type        = string
  default     = "substrate-credentials"
}

variable "actor_snapshot_namespace" {
  description = "Namespace holding the gVisor actor suspend/resume disks. Excluded because substrate-cleanup.sh:20 already declines to copy them (\"the workers' own state ... are left alone\"), they are rebuildable by re-dispatching the agent, and they are the only set large enough to make the weekly snapshot bill the reason this feature gets turned off."
  type        = string
  default     = "substrate-snapshots"
}

variable "extra_excluded_namespaces" {
  description = "Any additional namespaces to leave out of the weekly backup. The whole-cluster scope is the default; this is the only narrowing knob."
  type        = list(string)
  default     = []
}

variable "include_cluster_scoped" {
  description = "Back up cluster-scoped objects too (CRDs, ClusterRoles, StorageClasses, ValidatingWebhookConfigurations). true is the stated scope: a restore onto a bare cluster without the CRDs cannot instantiate a single WorkerPool, AlertmanagerConfig or EnvoyProxy."
  type        = bool
  default     = true
}

# --- object store -----------------------------------------------------------

variable "backup_bucket_name" {
  description = "GCS bucket holding the Velero backups. EMPTY derives \"<project_id>-substrate-velero\". Never point this at an existing gs://<project>-substrate-backup bucket: those four are gcloud-created by the cleanup scripts, hold their pg_dump/pools.json output under <cluster>/<stamp>, and have no retention owner — a bucket-wide age rule would delete a runbook's only snapshot."
  type        = string
  default     = ""
}

variable "backup_bucket_storage_class" {
  description = "STANDARD, not CLOSE_LINE or ARCHIVE: a restore of the control-plane database has to read these objects now, and a tier with a minimum-storage-duration or a retrieval delay turns an outage into a billing argument."
  type        = string
  default     = "STANDARD"
}

variable "snapshot_type" {
  description = "GCP disk snapshot tier. STANDARD has no minimum storage duration; ARCHIVE is cheaper per GiB but bills for 90 days minimum per snapshot, which is the wrong shape for a 60-day rolling window."
  type        = string
  default     = "STANDARD"

  validation {
    condition     = contains(["STANDARD", "ARCHIVE", "MULTI_REGIONAL", "REGIONAL"], var.snapshot_type)
    error_message = "One of STANDARD, ARCHIVE, MULTI_REGIONAL, REGIONAL."
  }
}

# --- CMEK -------------------------------------------------------------------

variable "debug_access_group" {
  description = "Google group granted read-only bucket listing (roles/storage.legacyBucketReader) for troubleshooting, so debugging a failed backup never widens the WRITER's roles. Empty — the default — means no human read grant at all: the Velero server is the only identity with bucket access, and an operator reads backup state through `kubectl -n velero get backups`. Set only for a group already permitted to see cluster Secrets, because that is what these objects contain."
  type        = string
  default     = ""
}

variable "backup_cmek_enabled" {
  description = "Encrypt the backup bucket with a customer-managed KMS key. Ships false because of a constraint the repo already documents (terraform/kms.tf:15-20): creating or reading a keyring needs roles/cloudkms.admin, which the CD service account does not hold out of the box. The CMEK path is fully implemented and gated on this flag; APPLY.md §0 is the one-time prerequisite that lets you flip it. With it false, bucket objects are Google-managed-encrypted and the Secret objects inside them are protected by project-level IAM only."
  type        = bool
  default     = false
}

variable "kms_keyring" {
  description = "Existing keyring to place the backup key in. Default is ../terraform's secrets-vault keyring (terraform/kms.tf:25), which is itself gated on secret_vault_kms_enabled and may not exist — the plan then fails with \"KeyRing not found\", which is the loud direction. A second keyring owned elsewhere is the escape hatch."
  type        = string
  default     = "aifleet-secrets"
}

variable "backup_kms_key_name" {
  description = "Name of the backup-bucket encryption key. Separate from `org-secrets` on purpose: the vault key's rotation policy is about provider credentials, and a key whose rotation silently does nothing to the eight tarballs already written is a fact worth owning in its own resource."
  type        = string
  default     = "substrate-velero-backups"
}

variable "backup_cli_signed_urls_enabled" {
  description = "Self-bind roles/iam.serviceAccountTokenCreator on the Velero GSA. object_store.go:312 signs a blob through iamcredentials when there is no credentials file — i.e. exactly the Workload Identity path the `velero backup describe|logs|download` commands take during a restore drill. Without it those commands fail while backups themselves work fine."
  type        = bool
  default     = true
}

# --- pod shape --------------------------------------------------------------

variable "velero_cpu_limit" {
  description = "CPU limit for the server container."
  type        = string
  default     = "1"
}

variable "velero_memory_limit" {
  description = "Memory limit for the server container. A whole-cluster backup builds one ItemWorkspace tarball per namespace in memory before upload, so an unbounded pod on a node shared with cert-manager and Envoy is the wrong economy."
  type        = string
  default     = "1Gi"
}

variable "metrics_scrape_enabled" {
  description = "Leave true. The chart renders the liveness and readiness probes INSIDE the `metrics.enabled` guard, so false produces a pod nothing can probe; it also drops /metrics, which is the only place velero_backup_last_successful_timestamp exists."
  type        = bool
  default     = true
}
