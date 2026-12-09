# =============================================================================
# Velero cluster backups for the substrate fleet — Terraform
# =============================================================================
# Before this root, the fleet had no backup tooling: `grep -ri velero` returned
# nothing, and the only recovery machinery was the four deploy/gcp/*-cleanup.sh
# runbooks, which write a pg_dump + pools.json + pvc.yaml into
# gs://<project>-<root>-backup/<cluster>/<stamp>/ and then depend on the
# Persistent Disk surviving a node-pool teardown because its PV is `Retain`.
# That is preservation, not a backup: the bytes are never copied anywhere.
#
# Two specific holes this closes, both already admitted in the code:
#
#   1. substrate-cleanup.sh:5-7 names ate-system/data-postgres-0 as "the one
#      object that cannot be rebuilt". docs/SUBSTRATE_INTEGRATION.md:354 records
#      that its StorageClass `dynamic-rwo` is `reclaimPolicy: Delete` — so a PVC
#      deletion destroys the substrate control-plane database, and no root here
#      even manages that class. A compute snapshot is independent of the PV
#      lifecycle, which makes reclaimPolicy irrelevant to recoverability.
#   2. .github/workflows/observability-nodepools.yml:241 says a crash-consistent
#      PD snapshot is "the one backup this plane cannot take today" because
#      roles/compute.storageAdmin was never granted, and :103 adds that the
#      telemetry stores have "no dump format for any of them". This root grants
#      the role to ONE new identity and gives those stores their first copy.
#
# The cleanup scripts are unchanged and are NOT replaced: they own the logical
# dump and the live node-pool config, neither of which Velero captures.
#
# Like terraform-observability, terraform-flexprice and terraform-litellm, this
# root does NOT create the cluster: it reads `substrate-multitenant`
# (../terraform-substrate-gke) through a data source, so destroying the backup
# plane can never take a cluster with it. It deliberately does not live INSIDE
# ../terraform-substrate-gke either: deploy.yml's gke_reconcile job fails the
# whole run if that root's plan contains a delete (:1402-1413), so a stray
# bucket or `count` flip here would block the reconcile that owns the pools the
# substrate control plane runs on. Separate root, separate state prefix.
#
# Initialize with a remote state bucket (never local state — same rule as
# ../terraform/versions.tf), under its own prefix:
#   terraform init \
#     -backend-config="bucket=<YOUR_TF_STATE_BUCKET>" \
#     -backend-config="prefix=substrate/velero"
# =============================================================================

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.30"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.13"
    }
    kubectl = {
      source  = "gavinbunney/kubectl"
      version = ">= 1.19"
    }
  }

  backend "gcs" {}
}
