output "fleet_bff_ingress_ip" {
  # The A record for var.ingress_hostname points here, and it must be created
  # AFTER the Gateway reports Programmed — an A record created first resolves to
  # an address the Envoy Service has not bound yet, and HTTP-01 then fails with
  # nothing in the Gateway's status to explain it.
  description = "Address of the front's Envoy Service. Create the A record for var.ingress_hostname at this address."
  value       = local.fleet_front_enabled ? google_compute_address.fleet_ip[0].address : ""
}

output "fleet_bff_origin" {
  # The value Phase 2 sets FLEET_BFF_URL to, so public/config.js carries
  # window.__FLEET_BFF__ = this. It is also PUBLIC_ORIGIN in the ConfigMap, which
  # is why the two must be read from the same variable rather than typed twice.
  description = "Origin the platform SPA should dial. Pass this to the SPA publish step as FLEET_BFF_URL."
  value       = local.fleet_front_enabled ? "https://${var.ingress_hostname}" : ""
}

output "fleet_bff_env_secret_keys" {
  # The contract with CI's mirror step. Terraform deliberately does not create
  # fleet-system/fleet-bff-env (secrets.tf), so this is the list the mirror has to
  # produce and a key missing from it is a pod that refuses to boot on a req().
  description = "Keys the fleet-system/fleet-bff-env Secret must carry."
  value       = local.fleet_env_secret_keys
}

output "fleet_bff_secret_sources" {
  # `<k8s Secret key> = <Secret Manager id>`, so the mirror step does not have to
  # re-derive which container fills which key. FLEET_SESSION_SECRET and
  # FLEET_DATABASE_URL are this root's own containers; the rest are read from
  # containers other roots own and seed.
  description = "Secret Manager container behind each fleet-bff-env key."
  value       = merge(local.fleet_owned_secret_ids, var.shared_secret_ids)
}

output "fleet_bff_database_dsn_shape" {
  # The DSN the operator seeds into var.fleet_database_url_secret_id. Printed as
  # a shape rather than a value: the password lives in another root's Secret
  # Manager container and must not be composed into this root's state.
  description = "Host, port, database and role the seeded FLEET_DATABASE_URL must name."
  value = {
    host     = local.postgres_full_name
    port     = 5432
    database = var.fleet_database_name
    user     = var.postgres_user
  }
}

output "fleet_bff_service_account_email" {
  # The identity to grant roles/datastore.user on the BYOK drop box's project when
  # that project is NOT this one — google_project_iam_member cannot cross
  # projects, so this is the member string for a grant made by hand.
  description = "GSA the fleet-bff pod runs as via Workload Identity."
  value       = var.fleet_enabled ? google_service_account.fleet_bff[0].email : ""
}

output "fleet_bff_namespace" {
  description = "Namespace the BFF, its ServiceAccount and its certificate live in."
  value       = var.fleet_enabled ? kubernetes_namespace_v1.fleet_system[0].metadata[0].name : ""
}
