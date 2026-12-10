# =============================================================================
# kagent (the agent platform the fleet's `backend: 'kagent'` profiles publish to)
# on the substrate GKE cluster — Terraform
# =============================================================================
# Before this root, kagent existed on GKE only as a SEAM: nothing installed it.
#   - ../terraform-substrate-gke/kagent_rbac.tf grants the app's identity
#     get/list/create/update/patch/delete on `*.api.kagent.dev` in a `kagent`
#     namespace that no root in this repository creates (README.md of that root,
#     "Observability: this root forwards nothing").
#   - ../terraform-observability/variables.tf:336-340 states it outright: "No root
#     in this repository installs kagent", and reads `kagent-ui` as a guest.
#   - docs/GCP_DEPLOY.md:453-533 wires six `KAGENT_*` inputs and says an unset
#     pair answers `503 kagent_not_configured` — "which is precisely why this
#     needs writing down".
# The consequence, live on 2026-12-09 against
# `gke_adlc-9e72f_asia-south1-a_substrate-multitenant`: no `kagent` Namespace, no
# `kagent`/`kagent-crds` Helm release, so `KAGENT_ENABLED=true` would be a switch
# with nothing behind it. fleet-local kind has the whole thing (its s07 step and
# `deploy/kagent/values-base.yaml`); the cloud had the RBAC and none of the
# runtime. That is the gap this root closes.
#
# Why a Terraform root is safe here, when ../terraform-substrate-gke/README.md:203-210
# refuses one for the substrate releases ("A Terraform owner for those releases
# would fight `helm upgrade` on every reconcile"):
#
#   1. There is no competing owner to fight. On this cluster the substrate control
#      plane is not even a Helm release (`helm list -A` returns nothing in
#      `ate-system`; `ate-setup` applies static manifests), and kagent has never
#      been installed at all. The objection is about a root racing an installer
#      that re-renders the same objects; here the installer for kagent IS this
#      root. The one object that genuinely has a re-applying owner upstream — the
#      chart's own `RemoteMCPServer kagent-api`, which needs a label the 1.0.0
#      template has no hook for — is deliberately left out of HCL and re-asserted
#      by CI. APPLY.md §6 is that list.
#   2. The database choice removes the second collision. fleet-local shares the
#      substrate control-plane Postgres (`atepg`), which costs three patches to
#      installer-owned objects: a `pg_hba.conf` line in `postgres-config`, a
#      `--postgres-client` arg on `podcertificate-controller`, and an additive
#      NetworkPolicy. fleet-local's own s07 comments admit the first two are
#      reverted by a rerun of step 6 and must be re-asserted on every install.
#      This root instead uses `shared-stores/fleet-postgres` — the one database
#      ../terraform-litellm already owns and declares as an output, and which
#      ../terraform-flexprice already consumes across that seam. Nothing here
#      edits anything the substrate installer renders.
#
# Like terraform-velero, terraform-litellm and terraform-observability, this root
# does NOT create the cluster: it reads `substrate-multitenant`
# (../terraform-substrate-gke) through a data source, so destroying kagent can
# never take the substrate control plane with it. It also does not live INSIDE
# ../terraform-substrate-gke: that root's `gke_reconcile` job fails the whole run
# if its plan contains a delete (deploy.yml:1594-1607), so a `count` flip here
# would block the reconcile that owns the pools the actors run on.
#
# Initialize with a remote state bucket (never local state — same rule as
# ../terraform/versions.tf), under its own prefix:
#   terraform init \
#     -backend-config="bucket=<YOUR_TF_STATE_BUCKET>" \
#     -backend-config="prefix=substrate/kagent"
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
