# ---------------------------------------------------------------------------
# Internal L4 fronts for the two Services the fleet control plane dials in here
# ---------------------------------------------------------------------------
# Mirror of ../terraform-substrate-gke/internal_fronts.tf, deliberately duplicated rather
# than shared as a module. WHY IT LIVES IN THIS ROOT: this root owns the `flexprice`
# Namespace (namespaces.tf). A front created by the substrate root into a Namespace this
# root owns is deleted by `terraform destroy` here and then fails to reapply there — the
# address and the DNS record survive while the Service they name does not. The cost of the
# split is that the carve is allocated by two roots, which the disjoint host ranges below
# (16-63 there, 64-79 here) are the whole answer to.
#
# WHY THE TARGETS ARE `flexprice-api` AND `flexprice-postgres`, NOT `flexprice-postgresql`.
# The control plane's FLEET_DATABASE_URL says `flexprice-postgresql`, and on kind that name
# is an ExternalName alias created by fleet-local/scripts/setup/s03-litellm.sh pointing at
# `flexprice-postgres`, beside a decoy StatefulSet of sleep pods also named
# `flexprice-postgresql`. An alias has no selector and no endpoints, so fronting it clones
# nothing; on hosted GKE the alias is not applied at all. The real Service is
# `flexprice-postgres`, which is what extras.tf's own db-init Job already names.
# ---------------------------------------------------------------------------

locals {
  flexprice_internal_fronts_enabled = var.flexprice_enabled && var.internal_fronts_enabled

  flexprice_front_addresses = {
    for name, f in var.internal_fronts : name => cidrhost(var.internal_front_carve, f.host)
  }
}

# The VIPs. Read, never created: the carve belongs to the root that owns the subnetwork, so
# an address allocated here would be a second allocator inside one /24. `google_compute_
# address` lives in the substrate root's state for these names; this file consumes the pair
# the repo already passes between roots — the address NAME for the annotation and the VALUE
# for the field, as two repo variables, per the rule in .github/workflows/deploy.yml.
data "google_compute_address" "internal_front" {
  for_each = local.flexprice_internal_fronts_enabled ? var.internal_fronts : {}

  name    = "fleet-front-${each.key}"
  project = var.project_id
  region  = var.region
}

data "kubernetes_service_v1" "internal_front_source" {
  for_each = local.flexprice_internal_fronts_enabled ? var.internal_fronts : {}

  metadata {
    name      = each.value.service
    namespace = each.value.namespace
  }
}

resource "kubernetes_service_v1" "internal_front" {
  for_each = local.flexprice_internal_fronts_enabled ? var.internal_fronts : {}

  metadata {
    name      = "${each.value.service}-internal"
    namespace = each.value.namespace
    labels = {
      "fleet.dev/managed-by" = "terraform"
      "fleet.dev/front-of"   = each.value.service
    }
    annotations = {
      "cloud.google.com/load-balancer-type"          = "Internal"
      "networking.gke.io/load-balancer-mode"         = "Regional"
      "networking.gke.io/load-balancer-ip-addresses" = data.google_compute_address.internal_front[each.key].name
    }
  }

  spec {
    type                              = "LoadBalancer"
    external_traffic_policy           = "Cluster"
    load_balancer_ip                  = data.google_compute_address.internal_front[each.key].address
    allocate_load_balancer_node_ports = true
    internal_traffic_policy           = "Cluster"

    selector = data.kubernetes_service_v1.internal_front_source[each.key].spec[0].selector

    dynamic "port" {
      for_each = data.kubernetes_service_v1.internal_front_source[each.key].spec[0].port
      content {
        name        = port.value.name
        port        = port.value.port
        protocol    = port.value.protocol
        target_port = port.value.target_port
      }
    }
  }

  lifecycle {
    precondition {
      # flexprice-api's ClusterIP Service publishes `targetPort: http` (a NAMED port, from
      # templates/app/service.yaml). That is fine for a nodePort-path LB and is cloned as
      # a name on purpose; what is NOT fine is a Service with no selector at all, which is
      # the ExternalName case this whole file exists to route around.
      condition     = length(try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].selector, {})) > 0
      error_message = "Front '${each.key}' would copy an empty selector from ${each.value.namespace}/${each.value.service}; an empty selector selects every pod in the Namespace, which is a front onto the whole cluster."
    }
    precondition {
      condition     = try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].cluster_ip, "") != "None"
      error_message = "Front '${each.key}' targets a headless Service (${each.value.namespace}/${each.value.service}); there is no nodePort to load-balance."
    }
  }

  depends_on = [helm_release.flexprice_app, helm_release.flexprice_infra]
}

# The names the edge dials, in the zone the other root owns.
resource "google_dns_record_set" "internal_front" {
  for_each = local.flexprice_internal_fronts_enabled && var.internal_dns_enabled ? var.internal_fronts : {}

  project      = var.project_id
  managed_zone = var.internal_dns_zone
  name         = "${each.key}.${var.internal_dns_suffix}"
  type         = "A"
  ttl          = 300
  rrdatas      = [data.google_compute_address.internal_front[each.key].address]
}

check "flexprice_front_hosts" {
  assert {
    condition     = alltrue([for name, f in var.internal_fronts : f.host >= 64 && f.host <= 79])
    error_message = "Every flexprice internal front must be allocated from host 64-79 of the carve; 16-63 belong to terraform-substrate-gke, and two fronts sharing one VIP is a Service that 400s at apply while both roots read clean."
  }
  assert {
    condition     = length(distinct(values(local.flexprice_front_addresses))) == length(local.flexprice_front_addresses)
    error_message = "Two flexprice internal fronts resolve to the same address in ${var.internal_front_carve}."
  }
}

output "flexprice_internal_front_urls" {
  description = "Front label -> http URL for the internal fronts created in this root"
  value = {
    for name, s in kubernetes_service_v1.internal_front :
    name => "http://${name}.${var.internal_dns_suffix}:${s.spec[0].port[0].port}"
  }
}
