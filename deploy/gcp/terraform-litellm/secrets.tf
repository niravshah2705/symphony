# -----------------------------------------------------------------------------
# Secret Manager — four containers, zero values, zero versions.
#
# Same rule as ../terraform-flexprice/secrets.tf and
# ../terraform-substrate-gke/agentgateway.tf: Terraform renders Secret *names*
# only. Whatever has `container.admin` can read state, and state that contains a
# database password is a leak with a plan-approval workflow attached to it. CI
# writes the versions and mirrors them into the Kubernetes Secrets; nothing in
# this stack reads Secret Manager at runtime, so there is no workload identity to
# hand out and these grants are a CI-to-SM path and nothing else.
#
# Why the names are grouped this way — the CLAUDE.md invariant that a credential
# may have exactly one home:
#
#   * fleet-postgres-password is SHARED with the flexprice root on purpose. The
#     flexprice stack no longer has its own `flexprice-postgres-password`
#     container: one database with two password containers is two rotation paths
#     and one audit gap. CI's flexprice job reads THIS container when it fills the
#     `postgres-password` key of the `flexprice-secrets` Kubernetes Secret, which
#     is the name the chart's templates reference. So the container is shared, the
#     Kubernetes Secret names stay per-root, and rotation is one edit.
#   * LITELLM_SALT_KEY lives in litellm-fleet-secrets and nowhere else. It is the
#     key LiteLLM encrypts per-tenant BYOK credentials with; without it they seal
#     under PROXY_MASTER_KEY, which makes a master-key rotation silently orphan
#     every tenant credential (the local profile generates it once and keeps it on
#     re-runs — fleet-local/scripts/setup/s03-litellm.sh). It must NOT also be
#     mounted on the egress proxy or written into `substrate-credentials`: three
#     copies of a sealing key means three things that can be rotated wrong.
#   * The OpenRouter MANAGEMENT key is absent by design. Locally it sits in
#     `litellm-fleet-admin`, which s03 creates empty and the control plane reads
#     through the API rather than the pod env, because the runtime provisioner
#     clones every container and a key that can mint inference keys must not land
#     next to model-generated code. There is no cloud container for it: if a cloud
#     deploy ever needs it, it goes to the control plane's own Secret, never into
#     an envVars list on the proxy.
# -----------------------------------------------------------------------------

locals {
  # The three single-value Secrets mirror into a Kubernetes Secret key of the same
  # name; the two blob Secrets mirror into a Secret whose JSON object becomes the
  # key set (CI parses it, so the JSON shape is a contract with the workflow, not a
  # convenience — deploy/gcp/litellm-infra.test.js asserts the key list).
  litellm_secret_ids = {
    fleet-postgres-password = "fleet-postgres-password"
    litellm-masterkey       = "litellm-masterkey"
    litellm-fleet-secrets   = "litellm-fleet-secrets"
    litellm-langfuse-keys   = "litellm-langfuse-keys"
  }

  # What the deployment actually reads out of each blob, as the CI job's mirror
  # step and a rotation both need it spelled the same way.
  litellm_fleet_secret_keys = [
    "OPENROUTER_API_KEY",
    "FLEXPRICE_API_KEY",
    "FLEXPRICE_API_URL",
    "FLEXPRICE_ENVIRONMENT_ID",
    "LITELLM_SALT_KEY",
  ]

  litellm_langfuse_secret_keys = [
    "LANGFUSE_PUBLIC_KEY",
    "LANGFUSE_SECRET_KEY",
    "LANGFUSE_HOST",
  ]
}

resource "google_secret_manager_secret" "litellm" {
  for_each = var.litellm_enabled ? local.litellm_secret_ids : {}

  project   = var.project_id
  secret_id = each.value
  labels    = merge(local.gcp_labels, { component = "llm-gateway" })

  replication {
    auto {}
  }
}

# Writer: the CI identity that seeds and rotates values. `secretVersionAdd` is not
# bindable at secret scope (the fine-grained version roles only attach to a version,
# which does not exist yet), so secretVersionManager is the smallest role Secret
# Manager accepts. It also grants versions.access, which the mirror step needs.
#
# One binding covers both jobs because both jobs run as the same service account:
# the flexprice reconcile reads fleet-postgres-password to fill flexprice-secrets,
# and a second, separate grant for the same identity on the same secret is how a
# rotation ends up authorised on one path and refused on the other.
resource "google_secret_manager_secret_iam_member" "litellm_ci_writer" {
  for_each = var.litellm_enabled ? google_secret_manager_secret.litellm : {}

  project   = var.project_id
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretVersionManager"
  # Spelled from project_id rather than read through a data source: gh-deployer is
  # created by deploy/gcp/bootstrap.sh, outside this state.
  member = "serviceAccount:gh-deployer@${var.project_id}.iam.gserviceaccount.com"
}
