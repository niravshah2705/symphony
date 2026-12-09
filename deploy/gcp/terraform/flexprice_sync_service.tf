# -----------------------------------------------------------------------------
# Flexprice -> LiteLLM block sync — a Cloud Run Job driven by Cloud Scheduler.
# -----------------------------------------------------------------------------
# One pass per schedule: read which orgs are out of money in Flexprice, read which LiteLLM
# teams this service blocked, and reconcile /team/block + /team/unblock per project team. The
# image's own CMD is the long-running `serve` form; this Job overrides the arg to `tick` so a
# pass runs as a task and exits non-zero when it failed (the same shape as billing_job.tf).
#
# WHY A JOB AND NOT ALSO A CLOUD RUN SERVICE. services/flexprice-litellm-sync's `serve` half
# exists for the in-cluster Deployment (fleet-local/deploy/flexprice-litellm-sync/deployment.yaml),
# where /admin/tick and /admin/state are reached by port-forward. Putting the same container on
# Cloud Run would add a second workload holding LITELLM_MASTER_KEY behind an HTTP edge for three
# operator routes, and the scheduler already supplies the only call the enforcement path needs.
# Consequence: FLSYNC_ADMIN_TOKEN is deliberately NOT mounted here. No token, no route, nothing
# to leak — an admin token with no listener is a secret with no purpose.
#
# REACHABILITY IS THE REAL PREREQUISITE, not the secrets. Both LiteLLM and the fleet_control
# database are in-cluster objects (the substrate root's internal fronts, the flexprice root's
# shared-stores Postgres). A Cloud Run task with no vpc_access renders fine and then fails every
# call — and this service's failure mode is designed to be INERT: an unreachable Flexprice or
# LiteLLM writes nothing and logs `skipped_unknown` / `litellm_unreachable`. So a mis-wired
# deployment does not block anyone; it quietly stops blocking everyone, which is why the boot
# line and the preconditions below are the signal to trust, not a green Job history.
#
# ONE HOME PER CREDENTIAL. flexprice_sync_secret_ids defaults to the SAME Secret Manager entries
# the fleet BFF already mounts. This file creates no containers and mints no key: it attaches
# accessor grants for a second reader, so rotating litellm's master key stays one edit in one
# place (AGENTS.md: never write a fifth place for a key).

locals {
  flexprice_sync_on = var.flexprice_sync_enabled

  flexprice_sync_image = "${local.image_base}/${var.flexprice_sync_image_name}:${var.flexprice_sync_image_tag != "" ? var.flexprice_sync_image_tag : var.image_tag}"

  flexprice_sync_plain_env = {
    # Same reasoning as the fleet-local ConfigMap: the mode that writes is an operator decision,
    # and the default here is the one that only logs. A typo resolves to `off` in code
    # (src/config.js), never to enforce.
    FLSYNC_MODE   = var.flexprice_sync_mode
    FLSYNC_DETECT = var.flexprice_sync_detect
    # No FLSYNC_TICK_SECONDS: a Job pass is bounded by the scheduler, and emitting the interval
    # would suggest a knob that nothing reads in this shape.
    FLSYNC_MAX_ORGS          = tostring(var.flexprice_sync_max_orgs)
    FLSYNC_TIMEOUT_MS        = tostring(var.flexprice_sync_timeout_ms)
    FLSYNC_WALLET_CURRENCY   = var.flexprice_sync_currency
    LITELLM_URL              = trimspace(var.flexprice_sync_litellm_url)
    FLEXPRICE_API_URL        = trimspace(var.flexprice_base_url)
    FLEXPRICE_ENVIRONMENT_ID = trimspace(var.flexprice_environment_id)
    NODE_ENV                 = "production"
    # Not cosmetic. The decision stream IS this service's audit record (it persists nothing), and
    # Cloud Logging only builds jsonPayload from a parseable line — every log-based metric and
    # alert filter over `event`/`mode`/`blocked` is permanently zero on a text-formatted Job.
    LOG_FORMAT = "json"
  }

  # env name -> existing secret id. Values are seeded out-of-band; the deploy workflow's
  # secret-staging check is what refuses to roll a Job onto an empty container.
  flexprice_sync_secret_env = var.flexprice_sync_secret_ids
}

resource "google_service_account" "flexprice_sync" {
  count        = local.flexprice_sync_on ? 1 : 0
  project      = var.project_id
  account_id   = var.flexprice_sync_service_account
  display_name = "Software Factory Flexprice-LiteLLM Block Sync"
}

# Accessor on entries this root does NOT own. That is the point: the same bytes, a second reader,
# one rotation path. Nothing here grants the sync SA a billing/org role — it speaks to Flexprice
# and LiteLLM over HTTP and reads fleet_control with SELECTs.
resource "google_secret_manager_secret_iam_member" "flexprice_sync_accessor" {
  for_each = local.flexprice_sync_on ? var.flexprice_sync_secret_ids : {}

  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.flexprice_sync[0].email}"
}

resource "google_cloud_run_v2_job" "flexprice_sync" {
  count = local.flexprice_sync_on ? 1 : 0

  project             = var.project_id
  name                = var.flexprice_sync_job_name
  location            = var.region
  labels              = merge(local.common_labels, { component = "flexprice-litellm-sync" })
  deletion_protection = false

  lifecycle {
    precondition {
      # An unreachable LiteLLM is the one failure this service cannot show as a crash: every pass
      # reports `litellm_unreachable` and blocks nothing, forever, at zero cost. Refuse the plan.
      condition     = trimspace(var.flexprice_sync_litellm_url) != ""
      error_message = "flexprice_sync_enabled needs flexprice_sync_litellm_url: on a hosted stack that is an internal front (terraform-substrate-gke's litellm front), not litellm.litellm.svc.cluster.local — and an empty value fails closed into a Job that silently never blocks."
    }
    precondition {
      condition     = trimspace(var.flexprice_base_url) != "" && trimspace(var.flexprice_environment_id) != ""
      error_message = "flexprice_sync_enabled needs flexprice_base_url and flexprice_environment_id (the same values billing uses): without them every wallet read is `unknown`, which the reconcile turns into skipped_unknown — an org stays live on empty credit while the Job reports success."
    }
    precondition {
      # The three names src/config.js reads. A fourth key is refused by the variable's own
      # validation, so the pair of checks means the rendered env is exactly what the code reads.
      condition = alltrue([
        for name in ["FLEET_DATABASE_URL", "LITELLM_MASTER_KEY", "FLEXPRICE_API_KEY"] :
        contains(keys(var.flexprice_sync_secret_ids), name)
      ])
      error_message = "flexprice_sync_secret_ids must carry FLEET_DATABASE_URL, LITELLM_MASTER_KEY and FLEXPRICE_API_KEY — point them at the containers the app root already seeds rather than minting copies."
    }
    precondition {
      # Both the DB and LiteLLM are in-cluster addresses; without the VPC the pass reads nothing
      # and (by design) writes nothing. The destination is why this Job is VPC-connected when the
      # rest of its arguments could be read from anywhere.
      condition     = var.vpc_network != "" && var.vpc_subnet != ""
      error_message = "flexprice_sync_enabled requires vpc_network and vpc_subnet: a task with no vpc_access cannot reach the internal fronts or the shared-stores Postgres, and its failure looks like a healthy pass that found nothing to do."
    }
    precondition {
      # GATE C. /team/unblock restoring a blocked key has never been measured against a deployed
      # proxy (services/flexprice-litellm-sync/probe.js). A block that cannot be lifted is an
      # outage this service causes and cannot undo, so escalating past shadow is an explicit,
      # evidenced operator act — not a value someone can type into a plan.
      condition     = var.flexprice_sync_mode != "enforce" || var.flexprice_sync_probe_verified
      error_message = "flexprice_sync_mode = enforce requires flexprice_sync_probe_verified = true, which means probe.js gate C passed against THIS deployment (block -> key refused -> unblock -> key restored). See services/flexprice-litellm-sync/probe.js; do not set the flag from the unit tests."
    }
  }

  template {
    parallelism = 1
    task_count  = 1

    template {
      service_account       = google_service_account.flexprice_sync[0].email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      # One pass at FLSYNC_TIMEOUT_MS per upstream call and FLSYNC_MAX_ORGS orgs; the ceiling is
      # generous because a pass that overruns is a pass whose writes are unknown, and Cloud Run
      # kills it mid-request rather than reporting which.
      timeout = var.flexprice_sync_task_timeout

      containers {
        name    = "app"
        image   = local.flexprice_sync_image
        command = ["node"]
        args    = ["services/flexprice-litellm-sync/src/index.js", "tick"]

        dynamic "env" {
          for_each = local.flexprice_sync_plain_env
          content {
            name  = env.key
            value = env.value
          }
        }

        dynamic "env" {
          for_each = local.flexprice_sync_secret_env
          content {
            name = env.key
            value_source {
              secret_key_ref {
                secret  = env.value
                version = "latest"
              }
            }
          }
        }

        resources {
          limits = {
            cpu    = "1"
            memory = "512Mi"
          }
        }
      }

      vpc_access {
        egress = var.vpc_egress_mode

        network_interfaces {
          network    = var.vpc_network
          subnetwork = var.vpc_subnet
        }
      }
    }
  }

  depends_on = [
    google_project_service.services,
    google_secret_manager_secret_iam_member.flexprice_sync_accessor,
  ]
}

# --- Scheduler ------------------------------------------------------------------------------------
# A dedicated identity whose only grant is run.invoker on this Job, exactly like
# billing_scheduler: a shared scheduler SA would make every scheduled job invokable by whatever
# else runs on a timer.

resource "google_service_account" "flexprice_sync_scheduler" {
  count        = local.flexprice_sync_on ? 1 : 0
  project      = var.project_id
  account_id   = "${var.flexprice_sync_service_account}-scheduler"
  display_name = "Software Factory Flexprice-LiteLLM Sync Scheduler"
}

resource "google_cloud_run_v2_job_iam_member" "flexprice_sync_scheduler_runs_job" {
  count = local.flexprice_sync_on ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.flexprice_sync[0].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.flexprice_sync_scheduler[0].email}"
}

resource "google_cloud_scheduler_job" "flexprice_sync_tick" {
  count = local.flexprice_sync_on ? 1 : 0

  project   = var.project_id
  region    = var.region
  name      = "${var.flexprice_sync_job_name}-tick"
  schedule  = var.flexprice_sync_schedule
  time_zone = var.scheduler_time_zone

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.flexprice_sync[0].name}:run"
    headers     = { "Content-Type" = "application/json" }
    body        = base64encode("{}")

    oauth_token {
      service_account_email = google_service_account.flexprice_sync_scheduler[0].email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  retry_config {
    retry_count          = 1
    min_backoff_duration = "30s"
  }

  depends_on = [
    google_project_service.services,
    google_cloud_run_v2_job_iam_member.flexprice_sync_scheduler_runs_job,
  ]
}
