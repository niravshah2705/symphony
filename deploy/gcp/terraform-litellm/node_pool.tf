# ---------------------------------------------------------------------------
# Dedicated node pool
#
# Separate from `substrate-nodes` / the system pool for the reason the flexprice
# root records: the power workflow stops the pools it knows by name at 03:00, and
# a stopped pool under a single-replica zonal PersistentDisk is not a paused
# workload — it is a Postgres whose data directory outlives its node. Now that the
# metadata database is shared with FlexPrice, parking it would also strand the
# flexprice migration Job and the billing service, so this pool's name must never
# appear in that workflow's inputs; deploy/gcp/litellm-infra.test.js pins it.
#
# The honest cost: this is an additional always-on node alongside
# `flexprice-pool` (min 1 each). The two pools are separate because the taint is
# the ownership boundary — a FlexPrice apply can then never drain the node the
# shared database is on. If the cluster's power budget rejects a fifth node, the
# merge is to run both stacks on one pool with one taint, which means changing
# `fleet.dev/dedicated` in BOTH roots at once, not adding a second tolerate.
# ---------------------------------------------------------------------------

resource "google_container_node_pool" "litellm" {
  count = var.litellm_enabled ? 1 : 0

  name     = var.node_pool_name
  project  = var.project_id
  location = var.zone
  cluster  = var.cluster_name

  autoscaling {
    min_node_count  = var.node_min_count
    max_node_count  = var.node_max_count
    location_policy = "BALANCED"
  }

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
    # Explicit, because an absent disk_type makes GKE boot pd-balanced — an SSD
    # tier that counts against the regional SSD_TOTAL_GB quota (limit 500 in asia-south1,
    # with ~498 of it spent on running nodes and retained PVs). A SURGE label
    # change needs one spare boot disk for the whole swap, and at 498 that
    # surge is unschedulable: `gke_reconcile` fails with
    # Quota 'SSD_TOTAL_GB' exceeded. pd-standard boots are counted by
    # DISKS_TOTAL_GB (4096), which is nowhere near spent, and nothing here is
    # latency-bound on the boot disk — the data is on pd-balanced PVCs, and the
    # sibling substrate root has taken the same position
    # (terraform-substrate-gke/variables.tf: `variable "disk_type"` defaults to
    # pd-standard). Observed 2026-12-11, CI run 48606183508: the litellm-pool
    # label change could not schedule its surge node and skipped kagent_reconcile
    # downstream.
    disk_type = var.node_disk_type
    # COS for the same reason the substrate and flexprice pools use it: it is the
    # image GKE's node auto-repair and container-optimised tooling assume.
    image_type = "COS_CONTAINERD"

    # GCE instance labels reject the dotted fleet.dev/* keys, so this pool takes
    # the underscore form (see main.tf: same facts, GCP-legal shape).
    labels = local.gcp_labels

    oauth_scopes = [
      "https://www.googleapis.com/auth/cloud-platform",
    ]

    metadata = {
      disable-legacy-endpoints = "true"
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }

    shielded_instance_config {
      enable_integrity_monitoring = true
      enable_secure_boot          = false
    }

    # The taint is what makes the pool dedicated rather than merely named. The
    # proxy gets the matching toleration through the chart's `tolerations` value
    # and the database renders it in stores.tf; forgetting one leaves that pod
    # Pending with a taint-and-toleration event instead of quietly sharing a node
    # with an actor plane.
    taint {
      key    = "fleet.dev/dedicated"
      value  = "litellm"
      effect = "NO_SCHEDULE"
    }
  }

  # The cluster is read, so nothing here waits on cluster creation — but the pool
  # must exist before anything can schedule into it, which is why every resource
  # below depends_on it.
  depends_on = [data.google_container_cluster.substrate]
}
