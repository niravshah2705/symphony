# ---------------------------------------------------------------------------
# Outputs. Every value here is an input to a HUMAN step or to ANOTHER root — an
# operator pastes them into ../terraform-flexprice or into ../terraform, so each
# carries the name in the shape the consumer spells it, not a shortened one.
# ---------------------------------------------------------------------------

# The address every consumer of the gateway uses. This is the literal that
# deploy/gcp/kagent-litellm-tenant.test.js pins and that
# ../terraform-substrate-gke/agentgateway.tf defaults `agentgateway_llm_upstream_host`
# to, so it is printed rather than left to be assembled by hand. The port is the
# chart's `service.port` default (4000), spelled here rather than read back out of
# the release metadata: helm_release exposes no attribute for a rendered Service, so
# a `try()` around one is a default that never gets exercised.
output "litellm_internal_url" {
  description = "In-cluster base URL of the proxy, in the shape agentgateway and the kagent ModelConfigs expect."
  value       = var.litellm_enabled ? "http://${local.litellm_service_fqdn}:4000" : ""
}

locals {
  # The rendered Service name is the chart's fullname, and `nameOverride: "litellm"`
  # in the chart's own values makes that independent of the release name. Spelling it
  # as a separate local is what keeps the FQDN honest: `${var.namespace}.${var.namespace}`
  # happens to produce the right string today only because both are literally
  # "litellm", and it would silently lie the moment one of them is overridden.
  litellm_service_name = "litellm"
  litellm_service_fqdn = "${local.litellm_service_name}.${var.namespace}.svc.cluster.local"
}

output "litellm_service_fqdn" {
  description = "Host-only form of the proxy address, for agentgateway_llm_upstream_host."
  value       = var.litellm_enabled ? local.litellm_service_fqdn : ""
}

# The cross-root contract. terraform-flexprice's var.postgres_host defaults to
# exactly this string, and deploy/gcp/litellm-infra.test.js asserts the two agree
# from the source rather than from a plan — a plan of one root cannot see the other.
output "shared_postgres_host" {
  description = "FQDN of the shared Postgres. terraform-flexprice must be applied with var.postgres_host equal to this value."
  value       = var.litellm_enabled ? local.postgres_full_name : ""
}

output "shared_postgres_secret_id" {
  description = "Secret Manager container holding the shared Postgres password. The flexprice CI job reads it to fill the `postgres-password` key of flexprice-secrets; do not mint a second container for the same credential."
  value       = var.litellm_enabled ? var.postgres_password_secret_name : ""
}

output "litellm_secret_names" {
  description = "Kubernetes Secret names the release expects, all created by CI's mirror step and none by Terraform."
  value = var.litellm_enabled ? {
    postgres  = "litellm-postgres"
    masterkey = var.masterkey_secret_name
    fleet     = var.fleet_secrets_secret_name
    langfuse  = var.langfuse_enabled ? var.langfuse_keys_secret_name : "not mounted (langfuse_enabled = false)"
  } : {}
}

# Owned vs read-only, because CI mirrors the two differently: `litellm_secret_ids`
# containers are created and IAM-granted here, while the langfuse pair is filled from
# containers ../terraform owns. Printing them merged would let a reader conclude this
# root can rotate the Langfuse keys — it cannot, and it is not supposed to.
output "litellm_secret_ids" {
  description = "Secret Manager containers this root owns (creates, and grants CI write on)."
  value       = var.litellm_enabled ? local.litellm_secret_ids : {}
}

output "litellm_shared_secret_ids" {
  description = "Secret Manager containers this root only READS, as Kubernetes Secret key -> container id. They are owned by ../terraform; do not mint a second container for the same pair."
  value       = var.litellm_enabled ? local.litellm_shared_secret_ids : {}
}

output "litellm_required_secret_keys" {
  description = "Key inventory CI must satisfy, so a missing OPENROUTER_API_KEY fails the mirror step with a name rather than the proxy with a stack trace."
  value = var.litellm_enabled ? {
    "${var.fleet_secrets_secret_name}" = local.litellm_fleet_secret_keys
    # Keys with their source container, so the langfuse row states where CI reads
    # them from: LANGFUSE_HOST is absent because it is a plain envVars value (helm.tf),
    # not a credential.
    "${var.langfuse_keys_secret_name}"     = var.langfuse_enabled ? keys(local.litellm_shared_secret_ids) : []
    "${var.postgres_password_secret_name}" = [var.postgres_password_secret_key]
  } : {}
}

output "litellm_callbacks_sha256" {
  description = "Digest of the callback files this root shipped into ConfigMap/litellm-callback. Diff it against the annotation on the live ConfigMap to see whether the cluster is running an import nobody sourced."
  value       = var.litellm_enabled ? local.litellm_callbacks_sha256 : ""
}

output "litellm_node_pool" {
  description = "The dedicated pool name. It must never be added to .github/workflows/substrate-cluster-power.yml — the power workflow parks pools by name, and a parked pool strands the shared database."
  value       = var.litellm_enabled ? var.node_pool_name : ""
}
