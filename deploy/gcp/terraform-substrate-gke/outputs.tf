output "cluster_name" {
  description = "The GKE cluster name"
  value       = google_container_cluster.primary.name
}

output "cluster_endpoint" {
  description = "Public endpoint of the GKE control plane"
  value       = google_container_cluster.primary.endpoint
}

output "node_pool_name" {
  description = "Node pool scaled by the start/stop workflow"
  value       = google_container_node_pool.primary_nodes.name
}

output "tenant_namespaces" {
  description = "Atespace -> organization-id, as provisioned by this root"
  value       = local.tenants
}

output "get_credentials_command" {
  description = "Configure kubectl for this cluster"
  value       = "gcloud container clusters get-credentials ${google_container_cluster.primary.name} --zone ${var.zone} --project ${var.project_id}"
}

# ---------------------------------------------------------------------------
# Agent Substrate outputs (empty unless substrate_enabled)
# ---------------------------------------------------------------------------

output "substrate_enabled" {
  description = "Whether the Substrate substrate resources were provisioned"
  value       = var.substrate_enabled
}

output "substrate_worker_pool" {
  description = "Dedicated Substrate worker node pool name"
  value       = var.substrate_enabled ? google_container_node_pool.substrate_nodes[0].name : null
}

output "substrate_credentials_namespace" {
  description = "Namespace the credential-provider Secrets live in"
  value       = var.substrate_enabled ? kubernetes_namespace_v1.substrate_credentials[0].metadata[0].name : null
}

output "substrate_ingress_ip" {
  description = "Address of the Substrate Envoy data plane: the internal VIP from the front carve when substrate_front_internal is true (the default), the reserved EXTERNAL substrate-ip otherwise"
  value       = local.substrate_front_enabled ? local.substrate_front_address_ip : null
}

output "substrate_ingress_dns" {
  description = "What an operator has to do about DNS for substrate_ingress_hostname — this root manages no Cloud DNS record for the front on either branch"
  value = local.substrate_front_enabled ? (
    local.substrate_front_internal_enabled
    ? "Nothing is published for you. ${var.substrate_ingress_hostname} must answer ${local.substrate_front_address_ip} to every client in ${var.vpc_name} (a private zone bound to that network, or your existing resolver), AND ate-system must hold TLS Secret substrate-server-external-tls for that name; substrate_front_dns_tls_ready is the assertion that both are done. Do NOT leave a public A record pointing at the released substrate-ip: that is the answer a stale record silently restores."
    : "A record: ${var.substrate_ingress_hostname} -> ${local.substrate_front_address_ip} (created by hand, as always; only the Certificate for this branch is managed here)"
  ) : null
}

output "substrate_ingress_url" {
  description = "Backend substrateIngressUrl value (atenet-router front). Unchanged by the cutover: the hostname is the same, only where it resolves inside the VPC moved."
  value       = local.substrate_front_enabled ? "https://${var.substrate_ingress_hostname}" : null
}

output "substrate_control_plane_url" {
  description = "Backend substrateUrl value when the ateapi route is published on the same host; null means reach ateapi over VPC egress instead"
  value       = local.substrate_front_enabled && var.substrate_control_plane_public ? "https://${var.substrate_ingress_hostname}" : null
}

output "substrate_snapshot_storage_class" {
  description = "StorageClass bound into the Substrate WorkerPool for actor snapshots"
  value       = var.substrate_enabled ? kubernetes_storage_class_v1.substrate_snapshots[0].metadata[0].name : null
}


# ---------------------------------------------------------------------------
# agentgateway outputs (empty unless agentgateway_enabled)
#
# Two addresses, for two different callers, and the difference is the whole
# point: `agentgateway_url` is what the Cloud Run egress sidecar can put in
# AGENTGATEWAY_PROXY_UPSTREAM (only when a public front exists — a ClusterIP
# origin is unroutable from Cloud Run, so the null here is the reason Stage F
# ships dark), while agentgateway_cluster_origin is for a caller already inside
# the VPC (an actor, a job). Picking the wrong one is a 502 that reads like a
# gateway bug.
# ---------------------------------------------------------------------------

output "agentgateway_enabled" {
  description = "Whether the agentgateway control plane was provisioned"
  value       = var.agentgateway_enabled
}

output "agentgateway_url" {
  description = "Origin for deploy/gcp/terraform's agentgateway_proxy_upstream; null means no public front, so the /agentgw route must stay dark"
  value       = local.agentgateway_front ? "https://${var.agentgateway_ingress_hostname}" : null
}

output "agentgateway_cluster_origin" {
  description = "In-cluster origin of the gateway data plane (Service is named after the Gateway); for VPC-resident callers only"
  value       = var.agentgateway_enabled ? "http://${var.agentgateway_gateway_name}.${var.agentgateway_namespace}.svc.cluster.local:${local.agentgateway_llm_listener.port}" : null
}

output "agentgateway_ingress_ip" {
  description = "Static IP of the agentgateway data plane; the A record target for agentgateway_ingress_hostname"
  value       = local.agentgateway_front ? google_compute_address.agentgateway_ip[0].address : null
}

output "agentgateway_ingress_dns" {
  description = "DNS record to create so the gateway hostname serves its own data plane (the Certificate will not issue until it resolves)"
  value = local.agentgateway_front ? (
    "A record: ${var.agentgateway_ingress_hostname} -> ${google_compute_address.agentgateway_ip[0].address}"
  ) : null
}

output "agentgateway_a2a_status" {
  description = "What the /a2a listener enforces; a reminder that the seam is deliberately closed until there is a second party"
  value = var.agentgateway_enabled ? (
    "deny-all: no backends, no agent cards; a valid org key 403s and a missing key 401s"
  ) : null
}

# ---------------------------------------------------------------------------
# Workflow publishing outputs (empty unless kagent_enabled)
# ---------------------------------------------------------------------------

output "kagent_publisher_user" {
  description = "Kubernetes user the gateway federates as when it applies workflow CRs into a tenant namespace"
  value       = var.kagent_enabled ? local.kagent_publisher_user : ""
}

output "kagent_tenant_roles" {
  description = "Atespace -> name of the Role this root grants for workflow publishing, per tenant namespace"
  value       = { for atespace in keys(kubectl_manifest.kagent_publisher_role) : atespace => var.kagent_publisher_role_name }
}

# ---------------------------------------------------------------------------
# Internal fronts (empty unless internal_fronts_enabled)
# ---------------------------------------------------------------------------
# Consumed by fleet_bff_service.tf (P3) as the env that replaces the
# `*.svc.cluster.local` defaults in the control plane's config. These are the URLs a
# Cloud Run instance on Direct VPC egress can actually dial; the cluster-DNS forms are
# still correct for role=all on kind, which is why the defaults stay there and the
# override arrives here.

output "internal_front_urls" {
  description = "Front label -> http URL for every internal L4 front, on the port the source Service publishes"
  value = {
    for name, s in kubernetes_service_v1.internal_front :
    name => "http://${name}.${var.internal_dns_suffix}:${s.spec[0].port[0].port}"
  }
}

output "internal_front_ips" {
  description = "Front label -> reserved VIP inside the front carve; the DNS records point here"
  value       = { for name, a in google_compute_address.internal_front : name => a.address }
}

output "internal_front_service_names" {
  description = <<-EOT
    Front label -> namespace/Service this root created, for the operator who has to delete
    one front without deleting the rest. The source Service is NOT listed here and was
    never edited: `kubectl -n <ns> delete svc <name>-internal` plus a destroy of the address
    and record is the whole rollback for one target.
  EOT
  value = {
    for name, s in kubernetes_service_v1.internal_front :
    name => "${s.metadata[0].namespace}/${s.metadata[0].name}"
  }
}

output "internal_front_dns_hint" {
  description = "The one obligation this root cannot satisfy for itself: fronts with no zone to publish them in"
  value = (
    var.internal_fronts_enabled && !var.internal_dns_enabled ? join("\n", [
      for name, a in google_compute_address.internal_front : "${name}=${a.address} has no record"
    ]) : null
  )
}
