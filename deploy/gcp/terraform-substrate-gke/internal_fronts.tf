# ---------------------------------------------------------------------------
# Internal L4 fronts: the addresses a hosted edge dials instead of ClusterIPs
# ---------------------------------------------------------------------------
# WHY THIS FILE EXISTS. `fleet-bff` moves to Cloud Run, and a Cloud Run instance on
# Direct VPC egress is off-node. A ClusterIP is a kube-vip construct that exists only
# inside a node, so every `http://<svc>.<ns>.svc.cluster.local:<port>` in the BFF's
# config becomes undialable the moment the BFF leaves the cluster. The fix is an
# internal L4 front per target: a VIP from the SUBNET'S PRIMARY range, which the VPC
# does route.
#
# WHY THE FRONTS LIVE HERE AND NOT IN THE ROOT THAT OWNS EACH WORKLOAD. A front is
# three things that must be created together: a reserved address from
# `local.front_ip_carve`, a Service naming that address, and a record in the private
# zone. All three of the first and last belong to this root, because this root owns the
# VPC objects (network.tf). Splitting them across roots buys either a remote_state edge
# (the repo bans it) or two repo variables per front (deploy.yml:700-703 says that is
# "harder to debug" than the alternative). So this root reads the workload's Service and
# clones it into a front; it never takes ownership of the workload or its Service.
#
# THE FRONT IS A SECOND SERVICE, NEVER A CONVERSION. The chart's ClusterIP Service stays
# exactly as it is, so in-cluster callers keep working and rollback is `terraform
# destroy` of one object per front. A converted ClusterIP would make every in-cluster
# dial depend on an LB that a kind cluster cannot provision.
#
# THE SELECTOR IS READ, NOT WRITTEN. Every fronted target here is a Helm-released Service
# whose labels come from a chart this repo vendors but does not template (`litellm`,
# `langfuse-web`, `flexprice-api`). Hand-copying a selector is how a front ends up with
# zero endpoints while reading `Programmed=True`: the LB provisions, the backend service
# exists, and nothing answers. So the data source below is the source of truth for the
# selector and the port list, and the clone is `for_each` over what it returns.
# ---------------------------------------------------------------------------

locals {
  internal_fronts_enabled = var.internal_fronts_enabled

  # Two facts per front come from the map and nowhere else. `host` is which address
  # inside the carve the VIP takes, and it is STATED rather than derived: an index that
  # moved changes a live front's address, which is a destructive edit to something other
  # workloads have already cached (the DNS record, and every connection pool pointed at
  # the old IP). An ordering-derived index would do that on every map addition.
  internal_fronts = { for name, f in var.internal_fronts : name => f if local.internal_fronts_enabled }

  internal_front_addresses = {
    for name, f in local.internal_fronts : name => cidrhost(local.front_ip_carve, f.host)
  }
}

# ---------------------------------------------------------------------------
# The reserved VIPs
# ---------------------------------------------------------------------------
# SHARED_LOADBALANCER_VIP because that is what an L4 ILB's forwarding rule requires of a
# reserved internal address: a plain internal address is refused by the rule create. It
# also means the address is a VIP, not an interface, so nothing may bind it — which is the
# point: the only consumer is the Service's `loadBalancerIP`.
resource "google_compute_address" "internal_front" {
  for_each = local.internal_fronts

  name         = "fleet-front-${each.key}"
  project      = var.project_id
  region       = var.region
  subnetwork   = google_compute_subnetwork.subnet.name
  address_type = "INTERNAL"
  purpose      = "SHARED_LOADBALANCER_VIP"
  address      = local.internal_front_addresses[each.key]

  lifecycle {
    precondition {
      # The carve's first usable host is .16: GCP keeps .0-.1, the network, the gateway
      # and the broadcast, and reserves .2-.15 for the internal LB's own machinery.
      condition     = each.value.host >= 16 && each.value.host <= 254
      error_message = "Front '${each.key}' asks for host ${each.value.host} of ${local.front_ip_carve}; internal front VIPs must be allocated from .16 upward."
    }
    precondition {
      # Two fronts on one address is a plan that succeeds and a Service that 400s.
      condition     = length(distinct(values(local.internal_front_addresses))) == length(local.internal_front_addresses)
      error_message = "Two internal fronts share a host in ${local.front_ip_carve}; every `host` in internal_fronts must be unique."
    }
    # No guard against a host outside the carve, because none is reachable: cidrhost FAILS the
    # plan on an out-of-range host ("prefix of 24 does not accommodate a numbered host 300"),
    # which is louder and earlier than any precondition here could be. Verified against the
    # pinned provider rather than assumed — the function is often described as returning an
    # empty string, and a precondition written for that behaviour is dead code that reads as
    # coverage.
  }

  depends_on = [google_compute_subnetwork.subnet]
}

# ---------------------------------------------------------------------------
# Read what is actually deployed
# ---------------------------------------------------------------------------
data "kubernetes_service_v1" "internal_front_source" {
  for_each = local.internal_fronts

  metadata {
    name      = each.value.service
    namespace = each.value.namespace
  }
}

# ---------------------------------------------------------------------------
# The front itself
# ---------------------------------------------------------------------------
resource "kubernetes_service_v1" "internal_front" {
  for_each = local.internal_fronts

  metadata {
    name      = "${each.value.service}-internal"
    namespace = each.value.namespace
    labels = merge(each.value.front_labels, {
      "fleet.dev/managed-by" = "terraform"
      "fleet.dev/front-of"   = each.value.service
    })
    annotations = {
      "cloud.google.com/load-balancer-type"          = "Internal"
      "networking.gke.io/load-balancer-mode"         = "Regional"
      "networking.gke.io/load-balancer-ip-addresses" = google_compute_address.internal_front[each.key].name
      # NAME here, the value on spec.loadBalancerIP below — the asymmetry already pinned for
      # substrate.tf and agentgateway.tf. An IP literal here is rejected by the forwarding-rule
      # create, which leaves Programmed=False/AddressNotAssigned while the address, the Service
      # and the DNS record all individually read healthy.
      #
      # No `networking.gke.io/internal-load-balancer-allow-global-access`, and no explicit
      # `= "false"` for it either: an annotation the controller does not know is silently
      # ignored, which reads as a decision nobody made. Global access would advertise every
      # tenant's LiteLLM admin endpoint and the fleet_control front to any network peered or
      # attached to this VPC, and the only caller that needs these VIPs reaches them from
      # inside it.
    }
  }

  spec {
    type                              = "LoadBalancer"
    external_traffic_policy           = "Cluster"
    load_balancer_ip                  = google_compute_address.internal_front[each.key].address
    allocate_load_balancer_node_ports = true
    internal_traffic_policy           = "Cluster"

    selector = data.kubernetes_service_v1.internal_front_source[each.key].spec[0].selector

    # Cloned, not declared: a front that renames a port or re-picks a targetPort is a
    # front whose endpoints the LB cannot reach. Named target ports carry across as
    # names, which is correct for a nodePort-path LB and is what keeps the two Services
    # answering identically.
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
      # The alias trap, named: `flexprice-postgresql` on kind is an ExternalName Service
      # alias of `flexprice-postgres` created by fleet-local/scripts/setup/s03-litellm.sh.
      # An alias has no selector and no endpoints, so the clone above would inherit an
      # empty selector and silently select every pod in the namespace.
      condition     = try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].type, "") == "ClusterIP"
      error_message = "Front '${each.key}' targets ${each.value.namespace}/${each.value.service}, which is ${try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].type, "absent")}, not a ClusterIP. An ExternalName alias has no selector to clone: point internal_fronts at the real Service."
    }
    precondition {
      # Belt to the same bracket: a headless Service is frontable in principle and
      # useless in practice, because the LB has no nodePort to send traffic to.
      condition     = try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].cluster_ip, "") != "None"
      error_message = "Front '${each.key}' targets a headless Service (${each.value.namespace}/${each.value.service}); there is no nodePort to load-balance."
    }
    precondition {
      condition     = length(try(data.kubernetes_service_v1.internal_front_source[each.key].spec[0].selector, {})) > 0
      error_message = "Front '${each.key}' would copy an empty selector from ${each.value.namespace}/${each.value.service}; an empty selector matches every pod in the namespace, which is a front onto the whole cluster."
    }
  }

  depends_on = [google_compute_address.internal_front]
}

# ---------------------------------------------------------------------------
# The names the edge dials
# ---------------------------------------------------------------------------
# A Cloud Run instance asks the subnetwork resolver (169.254.169.164), which knows this
# zone and nothing about `*.svc.cluster.local`. Without the record the front is an IP
# nobody can name, and every config value stays a literal VIP that outlives its LB.
resource "google_dns_record_set" "internal_front" {
  for_each = local.internal_fronts_enabled && var.internal_dns_enabled ? var.internal_fronts : {}

  project      = var.project_id
  managed_zone = google_dns_managed_zone.fleet_internal[0].name
  # `internal_dns_suffix` carries its trailing dot by validation, so this is a fully
  # qualified name and not a relative one the API would silently append the zone to.
  name    = "${each.key}.${var.internal_dns_suffix}"
  type    = "A"
  ttl     = 300
  rrdatas = [google_compute_address.internal_front[each.key].address]

  depends_on = [google_dns_managed_zone.fleet_internal]
}

# ---------------------------------------------------------------------------
# A plan-time warning is the only check possible here
# ---------------------------------------------------------------------------
# The fronts depend on Services created by Helm releases owned by scripts and by the
# flexprice root. Nothing in this root's dependency graph can order against those, so a
# fresh cluster with fronts enabled fails the data source read with a names-itself
# not-found. That is the intended behaviour: the alternative — `try()` around the read —
# would render a front with no selector.
check "internal_front_dns" {
  assert {
    condition     = !local.internal_fronts_enabled || var.internal_dns_enabled
    error_message = "Internal fronts are enabled but the private zone is not: nothing can resolve ${join(", ", [for k in keys(local.internal_fronts) : "${k}.${var.internal_dns_suffix}"])}, and the edge would have to carry bare VIPs that survive neither a re-carve nor a destroy of the LB."
  }
}
