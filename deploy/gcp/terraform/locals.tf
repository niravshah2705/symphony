# -----------------------------------------------------------------------------
# Derived values
# -----------------------------------------------------------------------------

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  # Project number backs both the Pub/Sub service agent identity and Cloud Run's
  # deterministic URL format.
  project_number = data.google_project.this.number

  # Labels merged onto every labelable resource. Each resource additionally sets
  # a `component` label (e.g. gateway/planner/spa) so billing can be broken down
  # per component in the console's cost-by-label view / BigQuery billing export.
  common_labels = merge(var.labels, { environment = var.environment, tenancy = "shared" })

  # Skills registry (skills.tf). Terraform CREATES the bucket; the name defaults to
  # a stable derived value so the operator no longer pre-creates it. An empty
  # var.skills_bucket_name (the default) → derived "<project_id>-aifleet-skills";
  # a non-empty value is an explicit override. The same name is used by the CI
  # publish workflow (derived the same way) — no repo-var dependency for the name.
  skills_bucket_name = var.skills_bucket_name != "" ? var.skills_bucket_name : "${var.project_id}-aifleet-skills"

  # Chat attachments bucket (gcs_attachments.tf) — same derived-default-with-
  # override convention as the skills bucket above.
  attachments_bucket_name = var.attachments_bucket_name != "" ? var.attachments_bucket_name : "${var.project_id}-aifleet-attachments"

  # Laya checkpoint registry (laya_models.tf) — same derived-default-with-override
  # convention. The bucket outlived the laya-inference service, so the name has to
  # stay derivable: re-asserting a different name would plan a create-plus-delete of
  # a bucket full of model weights.
  laya_models_bucket_name = var.laya_models_bucket_name != "" ? var.laya_models_bucket_name : "${var.project_id}-aifleet-laya-models"

  # Agent memory Cloud SQL instance (memory.tf) — same derived-default-with-
  # override convention. Instance names must be lowercase alphanumeric/hyphen
  # and unique within the project.
  memory_db_instance_name = var.memory_db_instance_name != "" ? var.memory_db_instance_name : "${var.project_id}-aifleet-memory"

  # Artifact Registry image references. Each service resolves its own tag,
  # falling back to var.image_tag when no per-service override is set — this is
  # what lets the CD pipeline roll ONE service (its tag = new SHA) while every
  # other service keeps its currently-deployed tag, making apply a no-op for them.
  image_base       = "${var.region}-docker.pkg.dev/${var.project_id}/${var.artifact_repo}"
  gateway_tag      = var.gateway_image_tag != "" ? var.gateway_image_tag : var.image_tag
  orchestrator_tag = var.orchestrator_image_tag != "" ? var.orchestrator_image_tag : var.image_tag
  org_tag          = var.org_image_tag != "" ? var.org_image_tag : var.image_tag
  settings_tag     = var.settings_image_tag != "" ? var.settings_image_tag : var.image_tag
  email_tag        = var.email_image_tag != "" ? var.email_image_tag : var.image_tag
  identity_tag     = var.identity_image_tag != "" ? var.identity_image_tag : var.image_tag
  billing_tag      = var.billing_image_tag != "" ? var.billing_image_tag : var.image_tag
  admin_tag        = var.admin_image_tag != "" ? var.admin_image_tag : var.image_tag
  proxy_tag        = var.proxy_image_tag != "" ? var.proxy_image_tag : var.image_tag

  gateway_image      = "${local.image_base}/${var.gateway_service_name}:${local.gateway_tag}"
  orchestrator_image = "${local.image_base}/${var.orchestrator_service_name}:${local.orchestrator_tag}"
  org_image          = "${local.image_base}/${var.org_service_name}:${local.org_tag}"
  settings_image     = "${local.image_base}/${var.settings_service_name}:${local.settings_tag}"
  email_image        = "${local.image_base}/${var.email_service_name}:${local.email_tag}"
  identity_image     = "${local.image_base}/${var.identity_service_name}:${local.identity_tag}"
  billing_image      = "${local.image_base}/${var.billing_service_name}:${local.billing_tag}"
  admin_image        = "${local.image_base}/${var.admin_service_name}:${local.admin_tag}"
  proxy_image        = "${local.image_base}/${var.proxy_service_name}:${local.proxy_tag}"

  # Cloud Run's deterministic per-project URL:
  #   https://<service>-<project_number>.<region>.run.app
  # Using this (instead of each service's own .uri) lets a service reference its
  # OWN url in its OWN env — e.g. PUBSUB_PUSH_AUDIENCE = the service's URL —
  # without a Terraform self-reference cycle, and keeps the push-subscription and
  # scheduler OIDC audiences identical to what the service expects.
  # If your project still gets legacy hash-style run.app URLs, set the relevant
  # override variable (api_base_url) and adjust as needed.
  run_url_suffix   = "${local.project_number}.${var.region}.run.app"
  gateway_url      = var.api_base_url != "" ? var.api_base_url : "https://${var.gateway_service_name}-${local.run_url_suffix}"
  orchestrator_url = "https://${var.orchestrator_service_name}-${local.run_url_suffix}"
  org_url          = "https://${var.org_service_name}-${local.run_url_suffix}"
  settings_url     = "https://${var.settings_service_name}-${local.run_url_suffix}"
  email_url        = "https://${var.email_service_name}-${local.run_url_suffix}"
  identity_url     = "https://${var.identity_service_name}-${local.run_url_suffix}"
  billing_url      = "https://${var.billing_service_name}-${local.run_url_suffix}"

  # Pub/Sub's Google-managed service agent — needs publisher on the dead-letter
  # topic, subscriber on the source subscriptions, and token-creator on the push
  # service account so it can mint OIDC push tokens.
  pubsub_agent = "serviceAccount:service-${local.project_number}@gcp-sa-pubsub.iam.gserviceaccount.com"

  # Env shared by every service/job (packages/shared/src/config.js cloud profile).
  common_env = merge({
    NODE_ENV                      = "production"
    STORE_BACKEND                 = "firestore"
    MESSAGING_MODE                = "pubsub"
    EVENTS_BACKEND                = "firestore"
    GCP_PROJECT_ID                = var.project_id
    GCP_REGION                    = var.region
    PUBSUB_PLANNER_TOPIC          = var.planner_topic
    PUBSUB_PIPELINE_PLAN_TOPIC    = var.pipeline_plan_topic
    PUBSUB_PIPELINE_CODE_TOPIC    = var.pipeline_code_topic
    PUBSUB_PIPELINE_TEST_TOPIC    = var.pipeline_test_topic
    PIPELINE_ORCHESTRATOR_ENABLED = tostring(var.pipeline_orchestrator_enabled)
    SOFTWARE_FACTORY_DATA_DIR     = "/tmp"
    # One JSON object per stdout line (packages/shared-core/src/logger.js). This is
    # NOT cosmetic and not optional: Cloud Logging only builds `jsonPayload` from a
    # line it can parse as JSON, so every log-based metric filter in
    # observability.tf — and therefore every egress / cost / balance alert — is
    # permanently, silently zero on a text-formatted deployment. Local dev keeps
    # the human-readable default by leaving the variable unset.
    LOG_FORMAT = "json"
    # The shared config (packages/shared/src/config.js) requires AUTH_MODE=firebase
    # when NODE_ENV=production and validates the Firebase web config at load. Only
    # the gateway actually enforces app-auth, but the orchestrator imports the
    # same config, so it must satisfy the guard too. The Firebase web config is
    # PUBLIC (not a secret); internal services build it but never use it.
    AUTH_MODE           = "firebase"
    FIREBASE_PROJECT_ID = var.project_id
    FIREBASE_API_KEY    = data.google_firebase_web_app_config.default.api_key
    # Langfuse Cloud tracing (packages/shared/src/agent/langfuse.js). All three values
    # are PUBLIC config — the ingest key pair is resolved by the egress sidecar, so
    # no agent container receives it. `environment` partitions dev/staging/prod
    # traffic inside the one managed project; `service_name` is the OTel resource
    # attribute that groups traces (one value, so planner/coder/worker share a
    # directory); the base URL only changes data region (or a self-hosted instance)
    # and stays at the code default when unset.
    LANGFUSE_ENVIRONMENT  = var.langfuse_environment
    LANGFUSE_SERVICE_NAME = var.langfuse_service_name
    },
    # Optional data-region / self-hosted override, set only when configured so the
    # code default (https://cloud.langfuse.com) applies otherwise.
    trimspace(var.langfuse_base_url) != "" ? { LANGFUSE_BASE_URL = trimspace(var.langfuse_base_url) } : {},
    # Same rule: unset means Analytics resolves the project through
    # GET /api/public/projects, which is right for a single-project key pair.
    trimspace(var.langfuse_project_id) != "" ? { LANGFUSE_PROJECT_ID = trimspace(var.langfuse_project_id) } : {},
  )

  # Normalized custom domains: bare hostnames (e.g. "platform.archagentix.com") without scheme or trailing slash.
  # This guarantees compatibility with Firebase Hosting custom domain IDs and Identity Platform authorized domains.
  custom_domains = distinct([
    for d in var.custom_domain :
    trimsuffix(trimprefix(trimprefix(trimspace(d), "https://"), "http://"), "/")
    if length(trimsuffix(trimprefix(trimprefix(trimspace(d), "https://"), "http://"), "/")) > 0
  ])

  # Marketing site (www.archagentix.com) — a SEPARATE Firebase Hosting site in
  # this project, published by .github/workflows/deploy-www.yml via the hosting
  # target "www" (firebase.json target -> .firebaserc binds it to this site_id).
  # "-marketing" not "-www": the Hosting API rejects site ids ending in "-www"
  # ("invalid name"), and firebase.json may not carry both site and target.
  # The domain attaches here, not to the app site, so it never enters
  # local.custom_domains (that list binds domains to the DEFAULT/app site).
  marketing_site_id = "${var.project_id}-marketing"
  marketing_domains = var.marketing_custom_domain == "" ? [] : [var.marketing_custom_domain]

  # Secret Share site (secrets.archagentix.com) — a third Hosting site in this
  # project, published by .github/workflows/deploy-secrets.yml via the hosting
  # target "secrets" (firebase.json target -> .firebaserc binds the site id).
  # Static zero-knowledge share pages; its domain joins the gateway CORS
  # allowlist and Identity Platform authorized domains so the optional
  # "Sign in with ArchAgentix" flow works on that origin.
  secrets_site_id = "${var.project_id}-secrets"
  secrets_domains = var.secrets_custom_domain == "" ? [] : [var.secrets_custom_domain]

  # Admin console site (admin.archagentix.com) — a fourth Hosting site in this
  # project, published by .github/workflows/deploy-admin.yml via the hosting
  # target "admin". Its API is the standalone admin-service (admin_service.tf);
  # the domain joins Identity Platform authorized domains so the sign-in popup
  # runs on the console origin.
  admin_site_id = "${var.project_id}-admin"
  admin_domains = var.admin_custom_domain == "" ? [] : [var.admin_custom_domain]
  # The Hosting site's own domains, present whether or not a custom domain is
  # attached. They are ONE set read by two gates: the admin service's CORS
  # allowlist below and Identity Platform's authorized_domains (firebase.tf).
  # Dropping a host from the first kills boot at the API call; dropping it from
  # the second lets the page load and then refuses sign-in.
  admin_site_hosts = ["${local.admin_site_id}.web.app", "${local.admin_site_id}.firebaseapp.com"]
  # The console is served from these origins as well as the custom domain, and
  # the admin service reflects only an origin listed here.
  admin_ui_origins = concat(
    [for h in local.admin_site_hosts : "https://${h}"],
    [for d in local.admin_domains : "https://${d}"]
  )
  admin_ui_origin = join(",", local.admin_ui_origins)

  # --- Telemetry plane egress (deploy/gcp/terraform-observability) -----------
  #
  # 0/1-element list, exactly like local.gateway_vpc_access two hundred lines away:
  # an empty `vpc_access { }` block is not "no VPC config", it is a rendered request
  # for one, and Cloud Run then expects a connector or a network it was not given.
  telemetry_vpc_access = var.telemetry_vpc_egress_enabled ? [1] : []

  # Conditional EMISSION rather than an empty value, the rule pinned at
  # deploy/gcp/langfuse-cloud.test.js:135-138. `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=""`
  # is not inert to the producer: packages/shared-core/src/otel/actor-metrics.js reads
  # it as "configured but unreachable" on some paths and "unconfigured" on others, and
  # the difference decides whether the sweeper logs actor_metrics_export_unconfigured
  # once or retries forever. Absent means unconfigured, which is the honest state of a
  # deployment with no plane.
  telemetry_otlp_env = var.telemetry_vpc_egress_enabled ? {
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = var.telemetry_otlp_metrics_endpoint
  } : {}

  # --- Substrate front reachability ------------------------------------------
  #
  # Same 0/1-element idiom, for the same reason: an empty `vpc_access { }` is a
  # rendered REQUEST for a VPC, not the absence of one.
  #
  # Three services need it once the front is an internal VIP, because three render
  # SUBSTRATE_URL: the orchestrator (both planes), the provisioner (its atespace step)
  # and admin (the per-org actor roster). They share one list — the destination is one
  # address and the reason for joining is one sentence, so a second and third local
  # would only let the three drift apart.
  substrate_vpc_access = var.substrate_vpc_egress_enabled ? [1] : []

  # The orchestrator joins the VPC for EITHER reason, so it gets its own merged list
  # rather than either flag borrowing the other's. telemetry_vpc_access stays exactly
  # what it is above: billing pushes OTLP and must not end up on the VPC because the
  # substrate front moved.
  orchestrator_vpc_access = (var.telemetry_vpc_egress_enabled || var.substrate_vpc_egress_enabled) ? [1] : []
}
