provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

# The cluster belongs to ../terraform-substrate-gke. Read, never managed — the
# rule terraform-observability/main.tf:8-11 states, and the reason is the same:
# a second owner would fight the first over node pools, and `terraform destroy`
# here must be incapable of taking the substrate control plane down.
data "google_container_cluster" "substrate" {
  count    = var.velero_enabled ? 1 : 0
  project  = var.project_id
  location = var.zone
  name     = var.cluster_name
}

locals {
  cluster_host  = var.velero_enabled ? "https://${data.google_container_cluster.substrate[0].endpoint}" : ""
  cluster_ca    = var.velero_enabled ? base64decode(data.google_container_cluster.substrate[0].master_auth[0].cluster_ca_certificate) : ""
  cluster_token = data.google_client_config.default.access_token

  common_labels = {
    "fleet.dev/managed-by" = "terraform"
    "fleet.dev/component"  = "velero"
    "fleet.dev/root"       = "terraform-velero"
  }

  # The same facts in the shape GCP labels accept: a GCP label key may not
  # contain '.', so feeding common_labels to a bucket or a crypto key is a 400
  # at apply time. (terraform-observability/main.tf:30-38 records it once; every
  # root repeats it deliberately rather than sharing a module.)
  gcp_labels = {
    fleet_dev_managed_by = "terraform"
    fleet_dev_component  = "velero"
    fleet_dev_root       = "terraform-velero"
  }

  # --- the five names everything else derives from -------------------------
  #
  # Each is ONE local because it is consumed by two resources that must agree or
  # fail silently. A wrong KSA is a Workload Identity grant pointing at a
  # ServiceAccount that does not exist (the pod keeps the node identity and no
  # plan error appears); a wrong bucket is a BackupStorageLocation that never
  # reaches Available; a wrong Schedule name is a `velero describe` in a runbook
  # that finds nothing.
  velero_ksa    = var.velero_ksa_name
  velero_bucket = var.backup_bucket_name != "" ? var.backup_bucket_name : "${var.project_id}-substrate-velero"

  # The chart composes each Schedule's object name as `<release>-<key>`
  # (templates/schedule.yaml:7, `include "velero.weekly-full" $`), so with the
  # release named `velero` and the key `weekly-full` the real object is
  # `velero-weekly-full`. APPLY.md and CI must use the COMPOSED name, so it lives
  # here as a local rather than being re-derived in prose.
  schedule_key  = "weekly-full"
  schedule_name = "velero-${local.schedule_key}"
  bsl_name      = "gcp-default"
  vsl_name      = "gcp-default"
  release_name  = "velero"

  # Retention, expressed once. `ttl` is Velero's only retention knob: the GC
  # controller (pkg/controller/gc_controller.go) turns an expired Backup into a
  # DeleteBackupRequest, and the deletion controller removes the object-store
  # data AND calls DeleteSnapshot per provider snapshot ID. So the Schedule's
  # ttl and the server's defaultBackupTTL must be the same number, and both must
  # stay strictly below the bucket's lifecycle age.
  backup_ttl_hours = var.backup_retention_days * 24
  backup_ttl       = "${local.backup_ttl_hours}h"

  # Placement. Unlike terraform-observability, this is a nodeSelector and
  # NOTHING else: substrate-system-node-pool is UNTAINTED
  # (../terraform-substrate-gke/gke.tf:178-238 declares no taint block), so a
  # fleet.dev/dedicated toleration here would be a rule for a taint that does not
  # exist on the pool — and deploy/gcp/velero-infra.test.js asserts the absence
  # rather than trusting this comment.
  #
  # GKE's own `cloud.google.com/gke-nodepool` label, not a pool `labels` entry:
  # gke.tf:106-110 records that a pool's custom-label propagation is not
  # something the scheduling here should bet on.
  velero_placement = {
    nodeSelector = { "cloud.google.com/gke-nodepool" = var.node_pool_name }
  }

  # The backup scope, as one list. Whole cluster by default (no
  # includedNamespaces at all means "everything"), so this list IS the scope.
  #
  # `kube-node-lease` first: it holds only heartbeat Leases, which are worthless
  # to restore and churn enough to bloat every tarball.
  #
  # Then `var.namespace` itself. There is no "by construction" way to keep the
  # controller out of its own backup: a Backup with no includedNamespaces takes
  # every namespace except the ones named here, `velero` included. Left in, a
  # weekly tarball carries the live BSL/VSL/Schedule objects and this release's own
  # Secret material (`sh.helm.release.v1.*` holds the rendered values, and the
  # backup-repository controller adds `velero-repo-credentials`), and restoring it
  # puts a second copy of the schedule over the one driving the restore. The
  # namespace it runs in must not be one it backs up, and the only thing that can
  # make that true is this entry.
  #
  # The actor-snapshot namespace is excluded on the reasoning recorded in
  # substrate-cleanup.sh:20 — those disks are the workers' own state, already
  # deliberately left uncopied by every teardown runbook, and they are
  # rebuildable by re-dispatching the agent.
  #
  # The credentials namespace is excluded by default per AGENTS.md's "never a
  # fifth place for a key"; var.exclude_credentials_namespace is the documented
  # way to opt in, and APPLY.md §2 is the prerequisite for doing that honestly.
  excluded_namespaces = concat(
    ["kube-node-lease", var.namespace, var.actor_snapshot_namespace],
    var.exclude_credentials_namespace ? [var.credentials_namespace] : [],
    var.extra_excluded_namespaces,
  )

  # The BSL's per-location config, filtered rather than blank-filled: the chart
  # `| quote`s every value in this map, so an empty `kmsKeyName: ""` is handed to
  # the plugin as an empty encryption-key name rather than as absence, and an
  # unknown key fails Init and puts the BSL into InvalidConfiguration — which
  # presents as EVERY Backup reading ValidationFailed while the release stays
  # deployed. Absence is the correct dark shape.
  #
  # CMEK is applied at the BUCKET (bucket.tf's encryption block) and deliberately NOT
  # through this config map. The plugin forwards `kmsKeyName` verbatim to the GCS JSON
  # API, which requires a full CryptoKeyVersion name
  # (.../cryptoKeys/<k>/cryptoKeyVersions/<n>) rather than the key name a human would
  # write, and pins each object to that version — so a bare key id fails per-object
  # while the install reads healthy, and a pinned version defeats the rotation policy in
  # kms.tf. The bucket default covers every new object with neither problem.
  bsl_config = {
    serviceAccount = local.velero_gsa_email
  }

  # Guarded so a plan with velero_enabled = false — where every resource below is
  # count 0 — still evaluates these to "" instead of indexing an empty list.
  velero_gsa_email = var.velero_enabled ? google_service_account.velero[0].email : ""
  backup_kms_key   = var.velero_enabled && var.backup_cmek_enabled ? google_kms_crypto_key.backup[0].id : ""

  # Only these five keys survive the GCP plugin's
  # ValidateObjectStoreConfigKeys (object_store.go:39-42): kmsKeyName,
  # serviceAccount, credentialsFile, storeEndpoint, universeDomain. There is no
  # `region` key, whatever the chart README's generic example shows.
  #
  # The VolumeSnapshotLocation allowlist is different and equally closed
  # (volume_snapshotter.go:71-79): snapshotLocation, snapshotType, project,
  # credentialsFile, volumeProject. Notably it carries NO encryption key, which
  # is why var.backup_cmek_enabled encrypts the bucket only and why snapshot
  # CMEK is listed as an open gap rather than implemented half-way.
  vsl_config = {
    project          = var.project_id
    volumeProject    = var.project_id
    snapshotLocation = var.region
    snapshotType     = var.snapshot_type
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
