# ---------------------------------------------------------------------------
# GCP service APIs
# ---------------------------------------------------------------------------

locals {
  # Cloud DNS arrives with the zone that needs it rather than with the cluster: enabling an
  # API is a project-wide side effect that outlives a destroy of this root. Two zones need it
  # now — the opt-in fleet_internal zone, and the substrate front's pair (the private shadow
  # zone below and the public ACME challenge zone in dns01.tf), which arrive together with
  # substrate_front_internal. The disjunction is load-bearing: gated on internal_dns_enabled
  # alone, a deployment that internalizes the front but never opted into fleet-internal DNS —
  # which is this project's live state — plans a zone create against an API that is not
  # enabled, and the failure names neither variable.
  required_apis = concat([
    "container.googleapis.com",
    "compute.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
  ], (var.internal_dns_enabled || local.substrate_front_internal_enabled) ? ["dns.googleapis.com"] : [])
}

resource "google_project_service" "required_apis" {
  for_each = toset(local.required_apis)

  project            = var.project_id
  service            = each.key
  disable_on_destroy = false
}

# ---------------------------------------------------------------------------
# Subnet with secondary ranges for Pods / Services
# ---------------------------------------------------------------------------

resource "google_compute_subnetwork" "subnet" {
  name                     = var.subnet_name
  project                  = var.project_id
  region                   = var.region
  network                  = var.vpc_name
  ip_cidr_range            = var.subnet_primary_cidr
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = var.pods_cidr
  }

  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = var.services_cidr
  }

  depends_on = [google_project_service.required_apis]
}

# ---------------------------------------------------------------------------
# Reserved addresses for internal load-balancer fronts, and the names that point at them
# ---------------------------------------------------------------------------
# A workload off-node — a Cloud Run service on Direct VPC egress is the one this exists for —
# reaches a cluster Service through an internal LB whose VIP comes from the SUBNET'S PRIMARY
# range. Not from `pods`, not from `services`: those two secondary ranges are never routed
# outside a node, which is why a ClusterIP is undialable from Cloud Run at all.
#
# The first /24 of the primary range is set aside for those VIPs so the reservation happens
# before a node or a pod alias range claims the address. Deriving it from
# var.subnet_primary_cidr rather than hardcoding 10.10.0.0/24 is the point: a literal copied
# from a defaults-only reading stops being inside the range the moment someone moves the
# cluster. With the default /20 that is 10.10.0.0/24, of which GCP itself keeps .0-.1, the
# gateway, and the broadcast address, so front IPs are allocated from .16 upward.
#
# cidrsubnet(…, 4, 0) is NOT the derivation, even though it reads like one: its second argument
# is bits ADDED to the parent prefix, so 4 gives a /24 only while the parent is a /20 and a /26
# at /22 — a carve whose size silently changes when someone resizes the subnet is worse than a
# literal, because it still plans. cidrhost(parent, 0) is the parent's own base address, which
# for any prefix no longer than /24 is /24-aligned, so appending a fixed /24 yields a range
# that is both /24-sized and inside the parent. The check below holds the parent at /22 or
# larger, which is what makes that containment arithmetic rather than a hope.
#
# Nothing reserves an address here yet: the fronts themselves are a later phase, and each
# google_compute_address must be created before the Service that names it.
locals {
  front_ip_carve = "${cidrhost(var.subnet_primary_cidr, 0)}/24"
}

# A check rather than a precondition: this constrains an operator-supplied CIDR, and a warning
# that prints the arithmetic is more useful than a plan that stops. The primary range has to
# carry node IPs, Cloud Run's DVE source IPs (blocks of 16, held 20 minutes after release) and
# the fronts' VIPs at the same time.
check "front_ip_carve" {
  assert {
    condition     = try(tonumber(split("/", var.subnet_primary_cidr)[1]) <= 22, false)
    error_message = "Carving ${local.front_ip_carve} for internal front VIPs leaves little of the ${var.subnet_primary_cidr} primary range for nodes and Direct VPC egress source IPs; a /22 or larger is the floor this was sized against, and it must be no longer than /24 for the carve to sit inside it."
  }
}

# A Cloud Run instance on the VPC asks the subnetwork's DNS server (169.254.169.164), which
# knows nothing about `*.svc.cluster.local` — that name only exists inside kube-dns. So a
# front that a hosted edge dials has to be published here, in a private zone bound to this
# network, or the edge's first cluster call fails with SERVFAIL on a plan that succeeded.
#
# Off by default: kind has no Cloud DNS, and a zone nothing dials is billable name servers
# plus a second answer to keep in sync with the front IPs. The suffix is deliberately not
# `svc.cluster.local.`: claiming that in the VPC would make every in-VPC resolver answer for
# names that belong to whichever cluster it happens to be pointing at.
resource "google_dns_managed_zone" "fleet_internal" {
  count = var.internal_dns_enabled ? 1 : 0

  project     = var.project_id
  name        = "fleet-internal"
  dns_name    = var.internal_dns_suffix
  visibility  = "private"
  description = "Internal front addresses for the fleet control plane (no public records)."
  # The records are added by hand or by the front phase, and a destroy of this root is a
  # teardown of the whole cluster — so the zone goes with them rather than stranding the
  # stack on "zone is not empty".
  force_destroy = true

  private_visibility_config {
    networks {
      # The VPC is pre-existing (this root only creates the subnetwork), so there is no
      # resource to reference — and Cloud DNS wants a full URL, not the bare name
      # var.vpc_name holds. A wrong name fails at apply with "Invalid value for field
      # 'resource.networks[0].networkUrl'", which names itself.
      network_url = "https://www.googleapis.com/compute/v1/projects/${var.project_id}/global/networks/${var.vpc_name}"
    }
  }

  depends_on = [google_project_service.required_apis]
}

# ---------------------------------------------------------------------------
# The substrate front's private shadow of its own hostname
# ---------------------------------------------------------------------------
# The front keeps the hostname it already has — so SUBSTRATE_URL and
# SUBSTRATE_INGRESS_URL do not change — but resolves it to the internal VIP for
# every client inside the VPC. A Cloud Run instance on Direct VPC egress asks the
# subnetwork resolver (169.254.169.164), and a private zone's answer wins over the
# public one for clients in the bound network. Without it the edge dials whatever
# the public record says, which after the cutover is a released IP.
#
# The record at the DNS host is deliberately left alone: this zone shadows it, it
# does not replace it. See docs/SUBSTRATE_INTERNAL_FRONT.md §"The shadow zone must
# be one label wide" for why the public A record going stale is the lesser problem.
#
# ONE LABEL WIDE, never the apex. A private zone is authoritative for its ENTIRE
# suffix inside the bound network, so a zone for archagentix.com. would answer
# NXDOMAIN to every VPC client for app.archagentix.com — the platform origin that
# fleet_bff_allowed_origins expects — and for anything the actor egress path
# resolves. One label, one record, no collateral.
#
# This is NOT a reuse of fleet_internal above: that zone publishes
# var.internal_dns_suffix (fleet.internal.), and pointing the substrate front at it
# would rename every consumer URL for no benefit.
resource "google_dns_managed_zone" "substrate_front_shadow" {
  count = local.substrate_front_internal_enabled ? 1 : 0

  project       = var.project_id
  name          = "substrate-front-shadow"
  dns_name      = "${var.substrate_ingress_hostname}."
  visibility    = "private"
  description   = "Private answer for ${var.substrate_ingress_hostname} -> the internal front VIP. One label wide; an apex zone here would shadow every other name in the suffix for VPC clients."
  force_destroy = true

  private_visibility_config {
    networks {
      # Same pre-existing-VPC reasoning as fleet_internal above.
      network_url = "https://www.googleapis.com/compute/v1/projects/${var.project_id}/global/networks/${var.vpc_name}"
    }
  }

  depends_on = [google_project_service.required_apis]
}

resource "google_dns_record_set" "substrate_front_shadow" {
  count = local.substrate_front_internal_enabled ? 1 : 0

  project      = var.project_id
  managed_zone = google_dns_managed_zone.substrate_front_shadow[0].name
  # The trailing dot makes this the zone's own apex and stops the API appending the
  # zone name to a value that already is it.
  name    = "${var.substrate_ingress_hostname}."
  type    = "A"
  ttl     = 300
  rrdatas = [google_compute_address.substrate_ip_internal[0].address]

  depends_on = [google_dns_managed_zone.substrate_front_shadow]
}
# ---------------------------------------------------------------------------

resource "google_compute_router" "router" {
  name    = "substrate-router"
  project = var.project_id
  region  = var.region
  network = var.vpc_name

  depends_on = [google_project_service.required_apis]
}

resource "google_compute_router_nat" "nat" {
  name                               = "substrate-nat"
  project                            = var.project_id
  router                             = google_compute_router.router.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  depends_on = [google_compute_router.router]
}

# ---------------------------------------------------------------------------
# Firewall: HTTP/HTTPS + NodePorts into the VPC
# ---------------------------------------------------------------------------

resource "google_compute_firewall" "allow_http_https" {
  name    = "substrate-allow-http-https"
  project = var.project_id
  network = var.vpc_name

  direction = "INGRESS"
  priority  = 1000

  allow {
    protocol = "tcp"
    ports    = ["80", "443", "30000-32767"]
  }

  source_ranges = ["0.0.0.0/0"]

  depends_on = [google_project_service.required_apis]
}
