# =============================================================================
# The fleet control plane (fleet BFF) on GKE — Terraform
# =============================================================================
# fleet-local runs the control plane as a single in-cluster Deployment
# (fleet-local/deploy/bff/deployment.yaml) that serves the browser API, holds
# cluster access, and runs the three sweeps in one process — `FLEET_ROLE=all`,
# the default. This root installs that same shape on the substrate cluster,
# fronted by the Envoy Gateway and cert-manager the cluster already runs.
#
# It replaces the Cloud Run `edge` + in-cluster `provisioner` split: the split
# existed because putting authentication in front of an in-cluster BFF looked
# hard, and the BFF has since learned to verify Google and Firebase ID tokens
# itself (src/auth/plugin.ts tries Firebase then Google, both against the Google
# STS JWKS). So there is no longer a reason to keep the browser-facing half away
# from the cluster, and no `/internal` hop for helm/kubectl to travel.
#
# Like the litellm, flexprice and observability roots, this one does NOT create
# the cluster: it reads `substrate-multitenant` (../terraform-substrate-gke)
# through a data source, so destroying this stack can never take the substrate
# control plane down. It also owns no Helm release — the BFF is a hand-written
# Deployment, and the helm/kubectl it shells (src/clients/k8s.ts execLocal) are
# binaries inside its own image, not a chart this root installs.
#
# Initialize with a remote state bucket (never local state — same rule as
# ../terraform/versions.tf), under its own prefix:
#   terraform init \
#     -backend-config="bucket=<YOUR_TF_STATE_BUCKET>" \
#     -backend-config="prefix=substrate/fleet"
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
    kubectl = {
      source  = "gavinbunney/kubectl"
      version = ">= 1.19"
    }
    # Only for random_password.fleet_session_secret — the one ownerless value
    # this root mints (secrets.tf). Nothing else here is generated.
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  backend "gcs" {}
}
