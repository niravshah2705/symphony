# =============================================================================
# Self-hosted LiteLLM — Terraform
# =============================================================================
# The model gateway, installed the way it is designed to be installed: the
# upstream Helm chart (oci://ghcr.io/berriai/litellm-helm, the exact chart
# version scripts/setup/s03-litellm.sh pins locally), plus the one shared
# PostgreSQL both LiteLLM and FlexPrice run their metadata on. Before this root
# GKE did not install LiteLLM at all — agentgateway.tf merely assumed an
# out-of-band `litellm.litellm.svc.cluster.local:4000`. The local dev stack is
# unchanged and stays the measured shape; the parity map is
# docs/LITELLM_LOCAL_TO_GKE.md.
#
# Like the flexprice root, this one does NOT create the cluster: it reads
# `substrate-multitenant` (../terraform-substrate-gke) through a data source, so
# destroying this stack can never take a cluster with it. Ordering: the cluster
# must exist, and `apply` of terraform-flexprice after THIS root's stores exist
# is what the shared database requires — APPLY.md states the ordering.
#
# Initialize with a remote state bucket (never local state — same rule as
# ../terraform/versions.tf), under its own prefix:
#   terraform init \
#     -backend-config="bucket=<YOUR_TF_STATE_BUCKET>" \
#     -backend-config="prefix=substrate/litellm"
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
