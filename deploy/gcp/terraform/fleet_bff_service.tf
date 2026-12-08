# -----------------------------------------------------------------------------
# fleet-bff on Cloud Run — the EDGE leg of the split control plane (roles.ts).
#
# The BFF serves the workspace UI's API, verifies the Google ID token itself, and runs the
# onboarding state machine. Everything that mutates the cluster stays in
# fleet-local/deploy/bff/provisioner-deployment.yaml and crosses the `/internal` seam, so this
# workload holds no kube credential: the container that a browser can reach is the one that
# must not be able to re-render a tenant.
#
# WHY IT IS DARK BY DEFAULT. `fleet_bff_enabled` is false, so a stack that has never opted in
# plans to zero diff for every resource in this file. Turning it on is one repo variable.
# -----------------------------------------------------------------------------

locals {
  fleet_bff_on    = var.fleet_bff_enabled
  fleet_bff_tag   = var.fleet_bff_image_tag != "" ? var.fleet_bff_image_tag : var.image_tag
  fleet_bff_image = "${local.image_base}/${var.fleet_bff_service_name}:${local.fleet_bff_tag}"

  # The addresses this workload dials, as overrides only. An unset name is NOT emitted, so
  # fleet-local/apps/control-plane/src/config.ts keeps its in-cluster ClusterDNS default — which
  # is the same value the kind stack runs on, and means a hosted deployment states exactly what
  # differs (the internal front URLs) rather than re-listing seven names it might mistype.
  #
  # Two of the seven are deliberately absent from the front inventory. `KAGENT_CONTROLLER_URL`
  # cannot be fronted: the kagent A2A port is guarded by a podSelector NetworkPolicy, and an L4
  # front forwards from node IPs, which that policy drops — so the edge reaches kagent through
  # the provisioner's `/internal/cluster/a2a` relay instead, and this name only matters for a
  # `role=all` container. `CLAUDE_MEM_URL` is absent because the BFF never dials it (it only
  # mints the guard tokens a harness presents).
  fleet_bff_url_names = toset([
    "LITELLM_URL",
    "FLEXPRICE_API_URL",
    "LANGFUSE_HOST",
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "PROMETHEUS_URL",
    "KAGENT_CONTROLLER_URL",
    "FLEET_PROVISIONER_URL",
  ])

  # `local.common_env` is intentionally NOT merged here. That map is the
  # packages/shared cloud profile (STORE_BACKEND, MESSAGING_MODE, PUBSUB_* topics,
  # AUTH_MODE=firebase, the Firebase web config) — the fleet BFF imports
  # @fleet-local/shared and reads none of them. Merging it would claim this service
  # writes the platform's Firestore store and speaks the platform's queue, which is
  # exactly the kind of env line a reader trusts without checking.
  fleet_bff_plain_env = merge(
    {
      FLEET_ROLE    = "edge"
      PUBLIC_ORIGIN = var.fleet_bff_public_origin
      # An audience string, not a credential: the BFF verifies ID tokens issued to
      # this client id. It arrives as an env rather than a mounted Secret/kube
      # object because Cloud Run has neither — the old `Secret/google-oauth`
      # keyRef had no equivalent here.
      GOOGLE_CLIENT_ID = var.fleet_bff_google_client_id
      # Firebase bridge for the platform workspace page. That page (platform.archagentix.com)
      # carries a Firebase Auth ID token as `Authorization: Bearer`; auth/firebase.ts verifies it
      # against the SAME Google STS JWKS the Google path uses and merges the identity by email, so
      # a person signed into the platform resolves to their existing fleet user. Empty ⇒ Google-only
      # (authPlugin never calls the Firebase verifier), i.e. byte-identical to before this feature.
      # Required on a hosted edge by the precondition below. NOT named FIREBASE_* — see the guard.
      FLEET_AUTH_PROJECT_ID = trimspace(var.fleet_bff_auth_project_id)
      # Cross-origin allowlist for that same page (src/http/cors.ts, comma-joined). The edge runs
      # on its own *.run.app origin, so the browser call is cross-site: this list is what makes the
      # preflight answer and echo the Origin. Empty ⇒ registerCors installs nothing and every
      # platform call fails its preflight — refused below.
      FLEET_ALLOWED_ORIGINS = join(",", [for o in var.fleet_bff_allowed_origins : trimspace(o) if trimspace(o) != ""])
      # The image bakes SPA_ROOT=/app/apps/spa/dist (deploy/bff/Dockerfile:36) and that directory
      # really exists inside the container, so an edge that inherits it serves the bundled SPA at
      # / — including the not-found fallback that answers a mis-typed /api path with index.html and
      # a 200. The hosted SPA lives on Firebase Hosting; this leg is API-only, and "" is what
      # config.ts reads as "do not mount fastifyStatic" (server.ts:55).
      SPA_ROOT = ""
    },
    # non-empty overrides only, so an unset name keeps its config.ts default rather
    # than being pinned to "" (which config.ts reads as "use the default" for URLs —
    # but for a key it reads as empty, and the difference must not be operator-visible).
    { for k, v in var.fleet_bff_urls : k => v if trimspace(v) != "" },
    var.fleet_bff_config,
    # The drop-box project for the Credentials tab (BYOK intake). Emitted even when empty, and
    # empty MEANS off: src/clients/secretShare.ts treats an unset project as source=none, but
    # config.ts falls back to GOOGLE_CLOUD_PROJECT — which Cloud Run always injects. So omitting
    # the name would silently point the tab at this stack's own (empty, ungranted) collection and
    # fail as a permission error on consume, while an explicit "" fails as "not configured".
    # A non-empty value naming ANOTHER project still needs roles/datastore.user granted there.
    { SECRETS_FIRESTORE_PROJECT = trimspace(var.fleet_bff_secrets_firestore_project) },
  )

  # Sweeps: one map entry per Cloud Run Job. Empty (the default) leaves the timers inside the
  # service process, which is correct for a single min-1 instance. Non-empty flips the service
  # to job mode via the env below, and the two cannot both run — a second sweeper double-writes
  # flexprice.bulkEvents, which is a wrong invoice rather than a warning.
  fleet_bff_sweeps     = local.fleet_bff_on ? var.fleet_bff_sweep_schedules : {}
  fleet_bff_sweep_mode = length(local.fleet_bff_sweeps) > 0 ? "job" : "interval"

  # Every name this file owns outright. A key that ALSO appears in fleet_bff_config would be
  # last-write-wins inside the merge, which is silent — so the collision is refused at plan time
  # rather than resolved by HCL precedence.
  fleet_bff_reserved_env = toset(concat(
    keys(local.fleet_bff_plain_env),
    keys(var.fleet_bff_secret_ids),
    ["FLEET_SWEEP_MODE", "FLEET_SESSION_SECRET", "FLEET_PROVISIONER_TOKEN", "PORT"],
  ))
  fleet_bff_env_collisions = setintersection(local.fleet_bff_reserved_env, toset(keys(var.fleet_bff_config)))
}

# --- Service account ----------------------------------------------------------
# The identity the edge runs as. It is NOT the in-cluster `fleet-provisioner` SA and gets no
# cluster role: with the split, kube access is the provisioner's and this SA's grants are all
# GCP-side.
resource "google_service_account" "fleet_bff" {
  count = local.fleet_bff_on ? 1 : 0

  project      = var.project_id
  account_id   = "fleet-bff-sa"
  display_name = "Software Factory Fleet BFF (edge)"
}

# --- Secrets Terraform mints --------------------------------------------------
# Two values have no third-party owner, so Terraform generates them once and keeps them stable
# across applies, exactly as settings does for its JWT secret. The session secret signs the
# `_fleet_sess` cookie (config.ts requires it); the provisioner token is the bearer guarding both
# delegated routes — POST /internal/cluster/exec (kubectl/helm) and POST /internal/cluster/a2a
# (the kagent turn relay). One token, because one identity reaches the cluster: rotating it means
# the in-cluster Secret and this value, and the rollout restarts both legs.
resource "random_password" "fleet_bff_session_secret" {
  count   = local.fleet_bff_on ? 1 : 0
  length  = 48
  special = false
}

resource "google_secret_manager_secret" "fleet_bff_session_secret" {
  count = local.fleet_bff_on ? 1 : 0

  project   = var.project_id
  secret_id = "fleet-session-secret"
  labels    = merge(local.common_labels, { component = "fleet-bff" })

  replication {
    auto {}
  }

  # The random_password above is the only copy of the value, and a rotation destroys the
  # session cookie key every live browser holds: every user is logged out. That is survivable,
  # but destroying the secret outright strands the service (the mount has no version) — so the
  # variable flip that removes this resource must be preceded by a lifecycle change or a
  # state rm, same reasoning as google_one_tap_client_id.
  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.services]
}

resource "google_secret_manager_secret_version" "fleet_bff_session_secret" {
  count       = local.fleet_bff_on ? 1 : 0
  secret      = google_secret_manager_secret.fleet_bff_session_secret[0].id
  secret_data = random_password.fleet_bff_session_secret[0].result
}

resource "random_password" "fleet_bff_provisioner_token" {
  count   = local.fleet_bff_on ? 1 : 0
  length  = 64
  special = false
}

resource "google_secret_manager_secret" "fleet_bff_provisioner_token" {
  count = local.fleet_bff_on ? 1 : 0

  project   = var.project_id
  secret_id = "fleet-provisioner-token"
  labels    = merge(local.common_labels, { component = "fleet-bff" })

  replication {
    auto {}
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.services]
}

resource "google_secret_manager_secret_version" "fleet_bff_provisioner_token" {
  count       = local.fleet_bff_on ? 1 : 0
  secret      = google_secret_manager_secret.fleet_bff_provisioner_token[0].id
  secret_data = random_password.fleet_bff_provisioner_token[0].result
}

# --- Secrets the operator seeds -----------------------------------------------
# The four values Terraform cannot mint: the fleet_control DSN (its password belongs to the
# flexprice root's namespace, so it is seeded out-of-band like identity-hash-pepper), and the
# three upstream keys. Terraform creates the ID and grants access; the CI seed step adds the
# version and refuses to generate a third-party key, because a minted-random LiteLLM master key
# is permanently invalid and reads as a working deployment.
resource "google_secret_manager_secret" "fleet_bff_seeded" {
  for_each = local.fleet_bff_on ? var.fleet_bff_secret_ids : {}

  project   = var.project_id
  secret_id = each.value
  labels    = merge(local.common_labels, { component = "fleet-bff" })

  replication {
    auto {}
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.services]
}

# One accessor grant per secret, so a name in fleet_bff_secret_ids that points at an existing
# platform secret (e.g. a shared flexprice key) also grants read on it. That is the intent of
# making the pair operator-configurable rather than hardcoded: the alternative is five
# booleans for the same decision.
resource "google_secret_manager_secret_iam_member" "fleet_bff_seeded_accessor" {
  for_each = local.fleet_bff_on ? var.fleet_bff_secret_ids : {}

  project   = var.project_id
  secret_id = google_secret_manager_secret.fleet_bff_seeded[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.fleet_bff[0].email}"
}

resource "google_secret_manager_secret_iam_member" "fleet_bff_minted_accessor" {
  for_each = local.fleet_bff_on ? {
    session     = google_secret_manager_secret.fleet_bff_session_secret[0].secret_id
    provisioner = google_secret_manager_secret.fleet_bff_provisioner_token[0].secret_id
  } : {}

  project   = var.project_id
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.fleet_bff[0].email}"
}

locals {
  # env name -> secret id, for the secret_key_ref block below.
  fleet_bff_secret_env = merge(
    { for k, v in var.fleet_bff_secret_ids : k => v },
    {
      FLEET_SESSION_SECRET    = "fleet-session-secret"
      FLEET_PROVISIONER_TOKEN = "fleet-provisioner-token"
    },
  )
}

# --- The service --------------------------------------------------------------
resource "google_cloud_run_v2_service" "fleet_bff" {
  count = local.fleet_bff_on ? 1 : 0

  project  = var.project_id
  name     = var.fleet_bff_service_name
  location = var.region
  # Browser-facing on purpose (correction 4 of the plan): INGRESS_TRAFFIC_INTERNAL_ONLY would
  # refuse the SPA's own cross-origin calls, and the app.fleet.dev / platform.archagentix.com
  # pages must coexist. Access control is the ID token this app verifies, not the transport.
  ingress             = "INGRESS_TRAFFIC_ALL"
  labels              = merge(local.common_labels, { component = "fleet-bff" })
  deletion_protection = false

  lifecycle {
    precondition {
      # An edge with no delegate boots, serves the org list, and fails halfway through the
      # first onboarding — after the namespace and the tenant Secret exist. config.ts refuses
      # the same way at startup; catching it in the plan names the fix (turn the fronts on)
      # instead of surfacing a 500 in a browser.
      condition     = lookup(local.fleet_bff_plain_env, "FLEET_PROVISIONER_URL", "") != ""
      error_message = "fleet_bff_enabled needs fleet_bff_urls[\"FLEET_PROVISIONER_URL\"]: role=edge cannot boot without a delegate, and on a hosted stack that URL is the internal front (http://provisioner.fleet.internal:8080) that terraform-substrate-gke exports."
    }
    precondition {
      # FLEET_DATABASE_URL is required by config.ts and Terraform never mints it (the password
      # lives in the flexprice root's Namespace). A missing version is a Cloud Run revision
      # rejection at apply, which reads as an unrelated failure; refusing here names the secret.
      condition     = contains(keys(var.fleet_bff_secret_ids), "FLEET_DATABASE_URL")
      error_message = "fleet_bff_secret_ids must carry FLEET_DATABASE_URL — the fleet_control DSN is required at boot and is seeded out-of-band (gcloud secrets versions add)."
    }
    precondition {
      condition     = trimspace(var.fleet_bff_public_origin) != "" && trimspace(var.fleet_bff_google_client_id) != ""
      error_message = "fleet_bff_enabled needs fleet_bff_public_origin and fleet_bff_google_client_id: an empty origin falls back to https://app.fleet.dev and an empty client id makes config.ts refuse to boot, so both must be stated for a hosted stack."
    }
    precondition {
      # The hosted edge's whole purpose is the Fleet page on the platform workspace, and that
      # page authenticates with a Firebase ID token. Without the project id the edge verifies
      # only Google tokens, so the page gets a 401 on every call — a live failure that reads as a
      # broken login, not a missing variable, so it is refused in the plan.
      condition     = trimspace(var.fleet_bff_auth_project_id) != ""
      error_message = "fleet_bff_enabled needs fleet_bff_auth_project_id: the platform page sends a Firebase ID token, and with authProjectId unset the edge stays Google-only and rejects it. Set it to the Firebase web project (the value the platform's own config uses)."
    }
    precondition {
      # The edge is reached cross-site from platform.archagentix.com; an empty allowlist means
      # registerCors is a no-op and the browser fails the OPTIONS preflight before any API call.
      condition     = length([for o in var.fleet_bff_allowed_origins : trimspace(o) if trimspace(o) != ""]) > 0
      error_message = "fleet_bff_enabled needs fleet_bff_allowed_origins (the platform site's origin, e.g. https://platform.archagentix.com): with none listed src/http/cors.ts registers no CORS and the cross-origin Fleet page cannot reach the edge."
    }
    precondition {
      # Direct VPC egress is what makes the fronts dialable at all; a service with the default
      # (no vpc_access) renders fine and answers every cluster call with a refused connection.
      condition     = var.vpc_network != "" && var.vpc_subnet != ""
      error_message = "fleet_bff_enabled requires vpc_network and vpc_subnet: without a vpc_access block the edge cannot reach any internal front, and every onboarding step fails with a connection error that does not mention the VPC."
    }
    precondition {
      condition     = try(endswith(local.vpc_egress_subnet.network, "/${var.vpc_network}"), true)
      error_message = "vpc_subnet is not on vpc_network: the fleet BFF would attach to the subnet's own network while the config claims the other one."
    }
    precondition {
      # The collision check the merges above cannot do themselves: last-write-wins in HCL is
      # silent, and a name written twice means one of the two values never ships.
      condition = length(local.fleet_bff_env_collisions) == 0 && length(setintersection(
        toset(keys(var.fleet_bff_urls)), toset(keys(var.fleet_bff_secret_ids)))
      ) == 0
      error_message = "fleet_bff_config or fleet_bff_urls re-declares an env name this file already sets (a plain value and a Secret of the same name, or two plain maps). Remove the duplicate rather than depending on merge order."
    }
  }

  template {
    service_account                  = google_service_account.fleet_bff[0].email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    max_instance_request_concurrency = var.fleet_bff_concurrency

    # The chat page streams A2A SSE through this service: routes/a2a.ts pipes a turn's body
    # straight to the browser, and on the hosted shape that body arrives from the provisioner's
    # /internal/cluster/a2a relay (kagent/relay.ts) — hop by hop, not buffered, and over an L4
    # front rather than an L7 backend, so no proxy along the path applies a shorter limit than the
    # one below. A turn is longer than Cloud Run's 300s default; same ceiling the gateway uses.
    timeout = "3600s"

    scaling {
      min_instance_count = var.fleet_bff_min_instances
      max_instance_count = var.fleet_bff_max_instances
    }

    containers {
      name  = "app"
      image = local.fleet_bff_image

      ports {
        container_port = 8080
      }

      # PORT is never declared: Cloud Run injects it and rejects a service that provides it.
      # config.ts reads it (`opt('PORT','8080')`), so the injected value is what binds :8080.
      dynamic "env" {
        for_each = merge(local.fleet_bff_plain_env, { FLEET_SWEEP_MODE = local.fleet_bff_sweep_mode })
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.fleet_bff_secret_env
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

      # /healthz is registered before any auth route (src/server.ts:30) and answers `{ok:true}`
      # with no credential, so a probe cannot be locked out by the ID-token check that guards
      # everything else. If auth ever moves to a global preHandler, this probe 503s and the
      # symptom reads like a code bug rather than an auth change.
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
          cpu    = var.fleet_bff_cpu
          memory = var.fleet_bff_memory
        }
        # Idle CPU is throttled ONLY when the sweeps run as Jobs. With FLEET_SWEEP_MODE=interval
        # the metering, approval-expiry and token-rotation timers live in this process, and
        # cpu_idle would park them on a quiet instance — a turn settles, nothing bills, and the
        # approval pause expires silently. The cost of the unthrottled case is one always-on
        # instance, which is also why min_instance_count exists here (it keeps the pg pool warm).
        cpu_idle          = length(local.fleet_bff_sweeps) > 0
        startup_cpu_boost = true
      }
    }

    # Same subnet, same names as the gateway: this is the workload that needs it most, because
    # every one of its upstreams is behind an internal front in the subnet's PRIMARY range.
    vpc_access {
      egress = var.vpc_egress_mode

      network_interfaces {
        network    = var.vpc_network
        subnetwork = var.vpc_subnet
      }
    }
  }

  depends_on = [
    google_project_service.services,
    google_secret_manager_secret_iam_member.fleet_bff_minted_accessor,
    google_secret_manager_secret_iam_member.fleet_bff_seeded_accessor,
  ]
}

# The browser carries a Google ID token, not a Google credential that the transport can check,
# so the transport must let the request through — same reasoning as public_reaches_admin.
resource "google_cloud_run_v2_service_iam_member" "public_reaches_fleet_bff" {
  count = local.fleet_bff_on ? 1 : 0

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.fleet_bff[0].name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# The Credentials tab's drop box: the BYOK intake writes AES-GCM ciphertext to a Firestore
# collection and the edge reads + burns it. Grant is project-scoped on this stack's project,
# because google_project_iam_member cannot reach another project — a
# fleet_bff_secrets_firestore_project that names a different one needs the same binding made
# there by hand (the kind stack's adlc-9e72f is exactly that case).
resource "google_project_iam_member" "fleet_bff_firestore_user" {
  count = local.fleet_bff_on && trimspace(var.fleet_bff_secrets_firestore_project) == var.project_id ? 1 : 0

  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.fleet_bff[0].email}"
}

# --- Sweeps as Jobs -----------------------------------------------------------
# Each entry is one Job whose entrypoint runs one sweep once, plus a Scheduler that calls the
# Run API. The Job env is the SERVICE's env minus the routes-only names, and every entrypoint
# self-wraps in a pg advisory lock: a Scheduler overlap, a manual run beside a tick, or a
# rollout that leaves an interval-mode revision running are all cases where two sweepers would
# otherwise double-bill.

resource "google_cloud_run_v2_job" "fleet_bff_sweep" {
  for_each = local.fleet_bff_sweeps

  project             = var.project_id
  name                = "${var.fleet_bff_service_name}-${each.key}"
  location            = var.region
  labels              = merge(local.common_labels, { component = "fleet-bff", fleet_job = each.key })
  deletion_protection = false

  template {
    parallelism = 1
    task_count  = 1

    template {
      service_account       = google_service_account.fleet_bff[0].email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      # An approval sweep that walks every awaiting_input session and a token rotation that
      # touches every tenant Secret are both longer than the 300s default.
      timeout     = "1800s"
      max_retries = 1

      containers {
        name    = "app"
        image   = local.fleet_bff_image
        command = ["node"]
        args    = ["apps/control-plane/dist/jobs/sweep.js", each.key]

        dynamic "env" {
          for_each = merge(local.fleet_bff_plain_env, {
            # The Job is the sweeper while it exists; the service reads the same name and
            # starts no timers. Which sweep this task runs arrives as the argv above, not here.
            FLEET_SWEEP_MODE = "job"
          })
          content {
            name  = env.key
            value = env.value
          }
        }

        dynamic "env" {
          for_each = local.fleet_bff_secret_env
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
    }
  }

  depends_on = [
    google_project_service.services,
    google_secret_manager_secret_iam_member.fleet_bff_seeded_accessor,
    google_secret_manager_secret_iam_member.fleet_bff_minted_accessor,
  ]
}

# A dedicated identity whose only grant is run.invoker on these Jobs (same shape as
# billing-scheduler-sa), so a Scheduler credential cannot invoke the browser-facing service.
resource "google_service_account" "fleet_bff_scheduler" {
  count = length(local.fleet_bff_sweeps) > 0 ? 1 : 0

  project      = var.project_id
  account_id   = "fleet-bff-scheduler-sa"
  display_name = "Software Factory Fleet BFF Job Scheduler"
}

resource "google_cloud_run_v2_job_iam_member" "fleet_bff_scheduler_runs_job" {
  for_each = local.fleet_bff_sweeps

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.fleet_bff_sweep[each.key].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.fleet_bff_scheduler[0].email}"
}

resource "google_cloud_scheduler_job" "fleet_bff_sweep" {
  for_each = local.fleet_bff_sweeps

  project   = var.project_id
  region    = var.region
  name      = "${var.fleet_bff_service_name}-${each.key}-tick"
  schedule  = each.value
  time_zone = var.scheduler_time_zone

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.fleet_bff_sweep[each.key].name}:run"
    headers     = { "Content-Type" = "application/json" }
    body        = base64encode("{}")

    oauth_token {
      service_account_email = google_service_account.fleet_bff_scheduler[0].email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  retry_config {
    retry_count          = 1
    min_backoff_duration = "30s"
  }

  depends_on = [
    google_project_service.services,
    google_cloud_run_v2_job_iam_member.fleet_bff_scheduler_runs_job,
  ]
}

check "fleet_bff_urls" {
  # A typo in a URL key is otherwise invisible: the container gets `LITELM_URL=http://…`, no
  # module reads it, and LiteLLM calls keep going to the in-cluster DNS name — which on a hosted
  # stack is unroutable, so it fails as a connection error three onboarding steps later.
  assert {
    condition     = alltrue([for k in keys(var.fleet_bff_urls) : contains(local.fleet_bff_url_names, k)])
    error_message = "fleet_bff_urls names a variable fleet-local's config.ts does not read: ${join(", ", [for k in keys(var.fleet_bff_urls) : k if !contains(local.fleet_bff_url_names, k)])}. The readable set is ${join(", ", local.fleet_bff_url_names)}."
  }
}

check "fleet_bff_sweep_mode" {
  assert {
    condition     = alltrue([for k in keys(var.fleet_bff_sweep_schedules) : contains(["metering", "approvals", "qoder-tokens"], k)])
    error_message = "fleet_bff_sweep_schedules accepts only metering, approvals and qoder-tokens — the three sweeps src/server.ts starts. A fourth name plans a Job whose entrypoint exits with an unknown-sweep error on every tick, which reads as a flaky scheduler."
  }
  assert {
    condition     = !local.fleet_bff_on || var.fleet_bff_concurrency <= 80
    error_message = "fleet_bff_concurrency above 80 needs a review of the pg pool (db/client.ts max:10) and the in-process SSE fan-out before it is allowed, not after the first saturated instance."
  }
}

check "fleet_bff_env_naming" {
  # The Firebase bridge input is FLEET_AUTH_PROJECT_ID, never FIREBASE_*. Nothing in the edge
  # imports a Firebase SDK: auth/firebase.ts verifies the ID token with jose against the same
  # Google STS JWKS as the Google path. A FIREBASE_-prefixed env name would promise a
  # firebase-admin dependency and a credential path this deployment does not have — the same
  # reason no provider key here is named after its SDK. Holds for the whole emitted env set.
  assert {
    condition = alltrue([
      for k in concat(keys(local.fleet_bff_plain_env), keys(local.fleet_bff_secret_env)) :
      !can(regex("FIREBASE", k))
    ])
    error_message = "No fleet-bff env name may contain FIREBASE: the Firebase ID-token bridge is verified with jose against the Google STS JWKS, so its input is FLEET_AUTH_PROJECT_ID and its origin allowlist is FLEET_ALLOWED_ORIGINS."
  }
}
