# -----------------------------------------------------------------------------
# Secret Manager — two containers of its own, one value, and a read-only view of
# three more.
#
# Same rule as ../terraform-litellm/secrets.tf, ../terraform-flexprice/secrets.tf
# and ../terraform-observability/secrets.tf: Terraform renders Secret *names*
# only. Whatever has `container.admin` can read state, and state that contains a
# database password is a leak with a plan-approval workflow attached to it. CI
# writes the versions and mirrors them into the Kubernetes Secret; nothing in
# this stack reads Secret Manager at runtime, so there is no workload identity to
# hand out and these grants are a CI-to-SM path and nothing else.
#
# WHY TWO AND NOT SIX. config.ts req()s six values at boot
# (FLEET_DATABASE_URL, GOOGLE_CLIENT_ID, FLEET_SESSION_SECRET, LITELLM_MASTER_KEY,
# FLEXPRICE_API_KEY, LANGFUSE_SECRET_KEY) and this root owns a container for only
# two of them:
#
#   * FLEET_SESSION_SECRET is ownerless — nothing outside this stack has to agree
#     with its value — so Terraform may mint it. The other four are third-party
#     values that MUST be seeded: a Terraform-minted random LiteLLM master key is
#     permanently invalid and reads as a working deployment.
#   * FLEET_DATABASE_URL is the whole DSN, seeded out-of-band rather than composed
#     here, because composing it would put another root's database password into
#     this root's state.
#   * LITELLM_MASTER_KEY, FLEXPRICE_API_KEY and LANGFUSE_SECRET_KEY already have
#     containers owned by ../terraform-litellm (litellm-masterkey,
#     litellm-fleet-secrets) and ../terraform (langfuse-secret-key, via
#     var.extra_secret_ids). Creating a second container for any of them would be
#     one credential on two rotation paths with one audit gap — the exact
#     invariant the litellm root's header states. So var.shared_secret_ids is a
#     READ map, and this root declares no resource for it.
#   * GOOGLE_CLIENT_ID is not a secret at all. It is a public OAuth audience
#     string that ships in the browser, which is why it is plain ConfigMap data
#     (main.tf) rather than a Secret key.
#
# The Kubernetes Secret `fleet-system/fleet-bff-env` is NOT created here. Every
# root in this repo references such a Secret by name and lets CI mirror it
# (../terraform-litellm/stores.tf:242 is the same shape), because a Terraform
# resource that writes values into a cluster Secret puts them in state twice.
# outputs.tf prints the exact key set the mirror step must produce.
# -----------------------------------------------------------------------------

locals {
  # The two containers this root owns, as `<k8s Secret key> = <Secret Manager id>`.
  fleet_owned_secret_ids = {
    FLEET_DATABASE_URL   = var.fleet_database_url_secret_id
    FLEET_SESSION_SECRET = var.fleet_session_secret_id
  }

  # The complete key set of fleet-system/fleet-bff-env, which is what CI's mirror
  # step writes and what config.ts reads. One local so APPLY.md, outputs.tf and
  # the precondition below cannot disagree about it.
  fleet_env_secret_keys = concat(keys(local.fleet_owned_secret_ids), keys(var.shared_secret_ids))
}

resource "google_secret_manager_secret" "fleet_owned" {
  for_each = var.fleet_enabled ? local.fleet_owned_secret_ids : {}

  project   = var.project_id
  secret_id = each.value
  labels    = merge(local.gcp_labels, { component = "fleet-bff" })

  replication {
    auto {}
  }

  # Both are prevent_destroy. The DSN is the only path to fleet_control, and the
  # session key signs the cookies a logged-in operator already holds — destroying
  # either on a `terraform destroy` strands the service rather than resetting it.
  # The same posture the Cloud Run edge held for its two minted values.
  lifecycle {
    prevent_destroy = true
  }
}

# The one ownerless value. `random_password` keeps it out of a human's shell
# history and out of a committed tfvars, and the version resource is what makes
# the container non-empty on a first apply — without it the mirror step reads
# nothing and the pod refuses to boot on FLEET_SESSION_SECRET.
resource "random_password" "fleet_session_secret" {
  count = var.fleet_enabled ? 1 : 0

  length  = 64
  special = false
}

resource "google_secret_manager_secret_version" "fleet_session_secret" {
  count = var.fleet_enabled ? 1 : 0

  secret      = google_secret_manager_secret.fleet_owned["FLEET_SESSION_SECRET"].id
  secret_data = random_password.fleet_session_secret[0].result
}

# Writer: the CI identity that seeds and rotates values. `secretVersionAdd` is
# not bindable at secret scope (the fine-grained version roles only attach to a
# version, which does not exist yet), so secretVersionManager is the smallest role
# Secret Manager accepts. It also grants versions.access, which the mirror step
# needs.
#
# No reader binding is created for any workload: the BFF reads the mirrored
# Kubernetes Secret, never Secret Manager. Granting the BFF's Workload Identity
# secretmanager.accessor would hand a cluster-admin process the ability to read
# every org's vault entry, which is the boundary ../terraform-litellm/iam.tf
# refuses to cross from the other direction.
resource "google_secret_manager_secret_iam_member" "fleet_ci_writer" {
  for_each = var.fleet_enabled ? google_secret_manager_secret.fleet_owned : {}

  project   = var.project_id
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretVersionManager"
  # Spelled from project_id rather than read through a data source: gh-deployer is
  # created by deploy/gcp/bootstrap.sh, outside this state.
  member = "serviceAccount:gh-deployer@${var.project_id}.iam.gserviceaccount.com"
}
