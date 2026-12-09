# -----------------------------------------------------------------------------
# Admin console API — the admin.archagentix.com backend (services/admin).
#
# The endpoint is PUBLIC (browser reaches it cross-origin) but the app is
# fail-closed: every request needs a Firebase ID token whose email is on
# ADMIN_ALLOWED_EMAILS (src/auth.js refuses everything when the allowlist is
# empty), so `allUsers` invoker opens only the door that the allowlist guards.
# Upstream calls ride the same internal S2S contract as every other Node
# service: x-internal-token + (pubsub mode) OIDC for the IAM-gated
# org/settings/billing run.invoker checks.
# -----------------------------------------------------------------------------

resource "google_service_account" "admin" {
  project      = var.project_id
  account_id   = "admin-sa"
  display_name = "Software Factory Admin Console API"
}

# User roster + disable: the console is the platform's first listUsers surface
# (services/admin/src/users.js). Project-level role on the dedicated SA only —
# no other workload gets it.
resource "google_project_iam_member" "admin_firebase_auth_admin" {
  project = var.project_id
  role    = "roles/firebaseauth.admin"
  member  = "serviceAccount:${google_service_account.admin.email}"

  depends_on = [google_firebase_project.default]
}

resource "google_secret_manager_secret_iam_member" "admin_internal_api_token_accessor" {
  count = length(google_secret_manager_secret.internal_api_token)

  project   = var.project_id
  secret_id = google_secret_manager_secret.internal_api_token[0].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.admin.email}"
}

resource "google_cloud_run_v2_service" "admin" {
  project             = var.project_id
  name                = var.admin_service_name
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  labels              = merge(local.common_labels, { component = "admin" })
  deletion_protection = false

  lifecycle {
    precondition {
      condition     = !var.substrate_vpc_egress_enabled || (var.vpc_network != "" && var.vpc_subnet != "")
      error_message = "vpc_network and vpc_subnet are required when substrate_vpc_egress_enabled is true; the admin console dials the Substrate front's internal VIP for the per-org actor roster, and an empty pair leaves the service with no route while reading as switched on."
    }
  }

  template {
    service_account                  = google_service_account.admin.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    max_instance_request_concurrency = var.container_concurrency

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      name  = "app"
      image = local.admin_image

      ports {
        container_port = 8080
      }

      dynamic "env" {
        for_each = merge(local.common_env, {
          # "PORT" is reserved by Cloud Run (system-injected) — declaring it is a
          # 400 at service creation, so the env name matches the other services.
          ADMIN_SERVICE_PORT   = "8080"
          ADMIN_ALLOWED_EMAILS = var.admin_allowed_emails
          # Only the console's own origins may call this API cross-origin: the
          # Hosting site defaults plus the custom domain once it is attached.
          # Dev origins are appended here, never wildcarded.
          ADMIN_UI_ORIGIN = local.admin_ui_origin
          ORG_URL         = local.org_url
          SETTINGS_URL    = local.settings_url
          BILLING_URL     = local.billing_url
        })
        content {
          name  = env.key
          value = env.value
        }
      }

      # Only the control-plane ADDRESS is a read input here: the actor counter
      # (services/admin/src/actors.js) lists per-org atespaces from the org rows
      # and mints its API token through the settings S2S resolver. The rest of
      # local.substrate_control_env is runtime-creation capability and stays
      # with the orchestrator/provisioner — this workload runs no model code,
      # but a capability switch should still not travel as a URL.
      dynamic "env" {
        for_each = local.substrate_enabled ? { SUBSTRATE_URL = var.substrate_url } : {}
        content {
          name  = env.key
          value = env.value
        }
      }

      # Count-gated exactly as billing does it: no token => no env => every S2S
      # upstream refuses rather than the console showing half a roster.
      dynamic "env" {
        for_each = toset(google_secret_manager_secret.internal_api_token[*].secret_id)
        content {
          name = "INTERNAL_API_TOKEN"
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }

      startup_probe {
        http_get {
          path = "/healthz"
          port = 8080
        }
        period_seconds    = 3
        timeout_seconds   = 1
        failure_threshold = 10
      }

      liveness_probe {
        http_get {
          path = "/healthz"
          port = 8080
        }
        period_seconds    = 30
        timeout_seconds   = 2
        failure_threshold = 3
      }

      resources {
        limits = {
          cpu    = var.cloud_run_service_cpu
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }
    }

    # The console lists each organization's actors, which means it is the third
    # workload to render SUBSTRATE_URL. Once the front is an internal VIP the
    # roster is unreachable without this attachment; the page then loads and every
    # org shows zero actors rather than erroring.
    dynamic "vpc_access" {
      for_each = local.substrate_vpc_access
      content {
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
    google_project_iam_member.admin_firebase_auth_admin,
    google_secret_manager_secret_iam_member.admin_internal_api_token_accessor,
  ]
}

# The browser has no Google credential — the Firebase ID token is checked by
# the app, so the transport layer must let the request through.
resource "google_cloud_run_v2_service_iam_member" "public_reaches_admin" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.admin.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# --- Upstream grants (S2S) ----------------------------------------------------
# Org roster (internal list), settings (managed-key status + rotate), billing
# (view-only recharge). In pubsub mode these services are IAM-gated and the
# admin service mints an OIDC token for each — so the invoker bindings are
# required even though the app also sends the shared internal token.

resource "google_cloud_run_v2_service_iam_member" "admin_invokes_org" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.org.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.admin.email}"
}

resource "google_cloud_run_v2_service_iam_member" "admin_invokes_settings" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.settings.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.admin.email}"
}

resource "google_cloud_run_v2_service_iam_member" "admin_invokes_billing" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.billing.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.admin.email}"
}
