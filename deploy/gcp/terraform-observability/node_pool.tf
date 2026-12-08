# ---------------------------------------------------------------------------
# Dedicated node pool
#
# Separate from `substrate-nodes`, `flexprice-pool` and the litellm pool for the
# reason those roots record: .github/workflows/substrate-cluster-power.yml stops
# the pools it knows by name at 03:00, and a stopped pool under a zonal
# PersistentDisk is not a paused workload — it is a Prometheus TSDB, a Tempo block
# store and a Loki chunk store whose data directory outlived its node. This pool's
# name must therefore never appear in that workflow's inputs;
# deploy/gcp/observability-infra.test.js pins both halves (the pool list and the
# namespace list it parks).
#
# The honest cost: this is another always-on node next to `flexprice-pool` and the
# litellm pool. The taint is the ownership boundary that buys the separation — a
# telemetry apply can then never evict the node a database is on, and an operator
# who decides the plane does not need its own machine changes ONE taint value in
# this root rather than untangling two releases.
# ---------------------------------------------------------------------------

resource "google_container_node_pool" "observability" {
  count = var.stack_enabled ? 1 : 0

  name     = var.node_pool_name
  project  = var.project_id
  location = var.zone
  cluster  = var.cluster_name

  # Two sizing shapes, and a pool is one or the other (GKE's own model: a node pool is
  # either autoscaled or statically sized). Picking the wrong one produces no error: an
  # autoscaling block on a cluster whose autoscaler is DISABLED is accepted, read back as
  # configured, and never raises the instance group. The pool then sits at zero nodes, the
  # five releases go Pending against a taint that matches perfectly, and `atomic` rolls each
  # one back ~15 minutes later. This fleet's substrate cluster is in that state
  # (`clusters describe --format='value(autoscaling.enabled)'` prints nothing), which is
  # why the default is the static form: reserve var.node_min_count and let an operator who
  # runs a cluster autoscaler opt in. Each half updates in place (the provider calls
  # SetNodePoolSize or SetNodePoolAutoscaling), so flipping the flag resizes the pool
  # rather than replacing it.
  dynamic "autoscaling" {
    for_each = var.node_autoscaling_enabled ? [1] : []
    content {
      min_node_count  = var.node_min_count
      max_node_count  = var.node_max_count
      location_policy = "BALANCED"
    }
  }

  node_count = var.node_autoscaling_enabled ? null : var.node_min_count

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  upgrade_settings {
    strategy        = "SURGE"
    max_surge       = 1
    max_unavailable = 0
  }

  node_config {
    machine_type = var.node_machine_type
    disk_size_gb = var.node_disk_gb
    # COS, as every pool in this repo uses: it is the image GKE's node auto-repair
    # and container-optimised tooling assume.
    image_type = "COS_CONTAINERD"

    # GCE instance labels reject the dotted fleet.dev/* keys, so this pool takes
    # the underscore form (see main.tf: same facts, GCP-legal shape).
    labels = local.gcp_labels

    # The network tag front.tf's firewall targets. It is SET here rather than relying on GKE's
    # auto tag (`gke-<cluster>-<pool>-<hash>`, whose hash no plan can predict and which changes on
    # pool recreation) because a firewall whose target stops matching is not an error for a metrics
    # path — it is a series that quietly stops. If GKE's readback ever folds its auto tags into this
    # field, the fix is `ignore_changes = [node_config[0].tags]` on the pool, not dropping the
    # grant: the rule and the tag are one fact and both halves live in this root.
    tags = [local.observability_node_tag]

    oauth_scopes = [
      "https://www.googleapis.com/auth/cloud-platform",
    ]

    metadata = {
      disable-legacy-endpoints = "true"
    }

    # GKE_METADATA is what makes the collector's Workload Identity binding real:
    # the googleclientauth extension and the Telemetry API client in the exporter
    # read the pod's identity from this metadata mode rather than from a key file,
    # so no credential ever lands in a manifest.
    workload_metadata_config {
      mode = "GKE_METADATA"
    }

    shielded_instance_config {
      enable_integrity_monitoring = true
      enable_secure_boot          = false
    }

    # The taint is what makes the pool dedicated rather than merely named: the
    # releases render the matching toleration from local.observability_placement,
    # and a release that misses it sits Pending until `atomic` rolls it back.
    taint {
      key    = "fleet.dev/dedicated"
      value  = "observability"
      effect = "NO_SCHEDULE"
    }
  }

  lifecycle {
    precondition {
      condition     = var.node_min_count >= 1
      error_message = "node_min_count must be at least 1: three stateful stores with zonal PVCs cannot be scheduled onto a node that does not exist yet, and with var.node_autoscaling_enabled = false this pool's own reservation is the only thing that ever makes one."
    }
    precondition {
      # var.region and var.zone BOTH default to us-central1 (this root's own defaults),
      # while the fleet's cluster lives wherever SUBSTRATE_CLUSTER_ZONE says. A caller that
      # passes only one of the two gets a pool in one region and
      # google_compute_address.telemetry_ilb — plus the provider's default region — in
      # another: the address allocates, the Service binds, the firewall opens, and nothing
      # in-cluster can route to it. Deriving the region from the zone is what a caller that
      # forgot the flag meant, so refuse the mismatch instead of provisioning it.
      condition     = substr(var.zone, 0, length(var.region)) == var.region
      error_message = "var.zone must lie inside var.region: the node pool is zonal (var.zone) and the front's ILB address is regional (var.region), so a mismatch provisions a plane whose producers cannot reach its collector."
    }
  }

  # The cluster is read, so nothing here waits on cluster creation — but the pool
  # must exist before anything can schedule into it, which is why every resource
  # in the other files depends_on it.
  depends_on = [data.google_container_cluster.substrate]
}
