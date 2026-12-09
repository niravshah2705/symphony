# ---------------------------------------------------------------------------
# Outputs. Every one is gated on `var.kagent_enabled`, so a plan of the dark module
# emits nothing rather than an address for a service that does not exist — the
# ../terraform-velero/outputs.tf:10-74 pattern, including the `verify_commands` list
# that exists so a runbook and the CI job read the same names instead of each
# re-spelling them.
#
# How a consumer gets these: there is no `data "terraform_remote_state"` anywhere in
# this repository, and that is the convention rather than an omission — the sibling
# roots are wired by reading `terraform output -raw <name>` and setting a GitHub
# repository variable (../terraform-litellm/outputs.tf:34-40 states the rule, and
# .github/workflows/deploy.yml:2723-2724 states it for CI). APPLY.md §7 names the two
# values that hop that way for kagent.
# ---------------------------------------------------------------------------

output "kagent_namespace" {
  description = "The namespace everything landed in. Three other places spell it: `var.kagent_namespace` in ../terraform-observability (default kagent, which reads kagent-ui as a guest), `var.kagent_namespace` in the Cloud Run app root (deploy/gcp/terraform/kagent.tf -> KAGENT_NAMESPACE), and — for the publish RBAC — as one ENTRY of the comma list in ../terraform-substrate-gke's `var.kagent_publisher_namespaces`, whose default is empty."
  value       = var.kagent_enabled ? var.namespace : null
}

output "controller_authority" {
  description = "In-cluster host:port of the kagent controller API. Note the shape: it is HTTP on 8083 with no front, while docs/GCP_DEPLOY.md:533 expects an https host in KAGENT_API_URL — APPLY.md §7 records the decision that has to be made before the env pair is turned on."
  value       = var.kagent_enabled ? local.controller_authority : null
}

output "ui_authority" {
  description = "In-cluster address of the kagent UI. ClusterIP-only by construction, and `ui.externalUrl` stays empty because this root creates no front: ../terraform-observability reads this same Service as a guest (its `var.kagent_namespace`, variables.tf:336-340); nothing fronts either workload, and README (Exposure) records why an address in front of an unauthenticated controller would be a widened impersonation boundary rather than a transport."
  value       = var.kagent_enabled ? local.ui_authority : null
}

output "worker_pool" {
  description = "The WorkerPool the chart created, and where its workers land. Read it with `kubectl -n $NS get workerpool` after an apply: a pool that exists with RESOLVED=False is a SandboxConfig mismatch, not a failed install."
  value = var.kagent_enabled ? {
    name         = local.worker_pool_name
    replicas     = var.worker_replicas
    sandboxClass = var.sandbox_class
    nodePool     = var.worker_node_pool_name
    workerImage  = var.worker_image
  } : null
}

output "credential_containers" {
  description = "Secret Manager container names this root declared, with the keys CI mirrors out of each. Names, never values: no `secret_version` data source exists in this root, and the release must render no Secret of its own."
  value = var.kagent_enabled ? {
    source = var.credentials_secret_id
    keys   = local.credentials_keys
    as = {
      (var.owner_secret_name)     = "ownerConnectionString"
      (var.readwrite_secret_name) = "readWriteConnectionString"
    }
    alsoRead = {
      # Referenced, not declared: the container belongs to ../terraform-litellm.
      shared-postgres-credentials = "postgres-password"
    }
  } : null
}

output "database" {
  description = "Where kagent's schema landed, and the Job that put it there. The Job name is content-hashed, so it changes exactly when the bootstrap SQL changes."
  value = var.kagent_enabled ? {
    host     = var.postgres_host
    port     = var.postgres_port
    database = var.kagent_database
    schema   = var.kagent_schema
    initJob  = local.db_init_job_name
    initLogs = "kubectl -n ${var.namespace} logs job/${local.db_init_job_name}"
  } : null
}

output "not_declarative" {
  description = <<-EOT
    The objects this root cannot own, and that kagent_reconcile re-asserts after every
    apply. They are listed rather than hidden because the reason each one is here is
    different: the RemoteMCPServer label is re-applied by the chart on every upgrade with
    no values hook for it upstream (fleet-local's s07-kagent.sh:129-137 is the same
    re-assert), and the two DSN Secrets are written from Secret Manager by CI because a
    value in Terraform state is the rule every root in this fleet keeps.
  EOT
  value = var.kagent_enabled ? [
    "kubectl -n ${var.namespace} label remotemcpserver ${local.remote_mcp_resource} kagent.dev/discovery=disabled --overwrite",
    "mirror ${var.credentials_secret_id} -> kubernetes secrets ${var.owner_secret_name}, ${var.readwrite_secret_name} in ${var.namespace}",
    "mirror shared-postgres-credentials -> kubernetes secret of the same name in ${var.namespace} (the bootstrap Job's admin login)",
  ] : null
}

output "verify_commands" {
  description = "The post-apply checks, in the order that distinguishes a failed install from a healthy one with no callers."
  value = var.kagent_enabled ? [
    "helm --kube-context $CTX list -n ${var.namespace}",
    "kubectl -n ${var.namespace} get deploy ${local.controller_service} ${local.ui_service} -o wide",
    "kubectl -n ${var.namespace} get pods -l app.kubernetes.io/part-of=kagent -o wide",
    "kubectl -n ${var.namespace} get workerpool ${local.worker_pool_name} -o jsonpath='{.status}'",
    "kubectl -n ${var.namespace} get cm ${local.controller_service} -o jsonpath='{.data}' | grep -o '\"mode\":\"[a-z-]*\"'",
    "kubectl --context $CTX get ns ${var.namespace} -o jsonpath='{.metadata.labels.ate\\.dev/api-access}'",
  ] : null
}

output "operator_actions" {
  description = "What is still the operator's job after a green apply — the half that turns an installed platform into a used one."
  value = var.kagent_enabled ? [
    "Set `kagent_enabled = true` in ../terraform-substrate-gke: that is what makes kagent_rbac.tf's publisher Roles exist at all. They bind per tenant atespace (`local.tenants`, plus `var.kagent_publisher_namespaces` — which `gke_reconcile` composes from the values of SUBSTRATE_ATESPACE_BY_ORG and the repository variable KAGENT_PUBLISHER_NAMESPACES at .github/workflows/deploy.yml:1475-1478). ADD `kagent` to that repository variable if the app publishes into this namespace too, and never by a hand apply in that root: the next untargeted merge plans a delete of those Roles and fails its destroy gate (docs/GCP_DEPLOY.md:544-547).",
    "Decide and record the KAGENT_API_URL transport (APPLY.md §7): this root intentionally fronts nothing.",
    "If real controller authentication is wanted, change var.auth_mode together with the chart's Kubernetes TokenReview opt-in, not by adding a front.",
    "Consider var.watch_namespaces: with the default the controller holds cluster-wide get/list/watch on Secrets (README.md, Auth posture and residual risk).",
  ] : null
}
