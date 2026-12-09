# ---------------------------------------------------------------------------
# GCP service APIs
# ---------------------------------------------------------------------------

locals {
  required_apis = [
    "container.googleapis.com",
    "compute.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
  ]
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
# The internal front VIP carve
# ---------------------------------------------------------------------------
# The Substrate ingress front pins an address out of this range (substrate.tf's
# `substrate_ip_internal`) instead of taking a regional EXTERNAL one, and a reserved internal
# address must be inside the subnetwork's PRIMARY range: that is the only range the VPC routes,
# so it is the only one a Cloud Run instance on Direct VPC egress can dial.
#
# cidrsubnet(…, 4, 0) is NOT the derivation, even though it reads like one: its second argument
# is bits ADDED to the parent prefix, so 4 gives a /24 only while the parent is a /20 and a /26
# at /22 — a carve whose size silently changes when someone resizes the subnet is worse than a
# literal, because it still plans. cidrhost(parent, 0) is the parent's own base address, which
# for any prefix no longer than /24 is /24-aligned, so appending a fixed /24 yields a range that
# is both /24-sized and inside the parent. The check below holds the parent at /22 or larger,
# which is what makes that containment arithmetic rather than a hope.
locals {
  front_ip_carve = "${cidrhost(var.subnet_primary_cidr, 0)}/24"
}

# A check rather than a precondition: this constrains an operator-supplied CIDR, and a warning
# that prints the arithmetic is more useful than a plan that stops. The primary range has to
# carry node IPs, Cloud Run's DVE source IPs (blocks of 16, held 20 minutes after release), the
# front VIPs and the addresses the observability root's ILB allocates from the same subnet.
check "front_ip_carve" {
  assert {
    condition     = try(tonumber(split("/", var.subnet_primary_cidr)[1]) <= 22, false)
    error_message = "Carving ${local.front_ip_carve} for internal front VIPs leaves little of the ${var.subnet_primary_cidr} primary range for nodes and Direct VPC egress source IPs; a /22 or larger is the floor this was sized against, and it must be no longer than /24 for the carve to sit inside it."
  }
}

# ---------------------------------------------------------------------------
# Router and NAT: the cluster's egress path to the internet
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
