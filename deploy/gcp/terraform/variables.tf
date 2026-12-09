# -----------------------------------------------------------------------------
# Input variables
# -----------------------------------------------------------------------------

variable "project_id" {
  type        = string
  description = "Target GCP project ID."
}

variable "region" {
  type        = string
  description = "Region for Cloud Run, Artifact Registry, Pub/Sub-adjacent resources, and Scheduler. Default is asia-south1 (Mumbai, India)."
  default     = "asia-south1"
}

variable "firestore_location" {
  type        = string
  description = "Firestore location. May be a region (e.g. asia-south1) or a multi-region (nam5, eur3). IMMUTABLE — cannot be changed after the database is created; relocating it needs a data migration (see docs/GCP_REGION_MIGRATION.md). Pass the location the existing database actually lives in; the nam5 default is a placeholder, and prevent_destroy on the database blocks a plan that would move it."
  default     = "nam5"
}

# --- Artifact Registry --------------------------------------------------------

variable "artifact_repo" {
  type        = string
  description = "Artifact Registry Docker repository name for all Software Factory service images."
  default     = "ai-fleet"
}

variable "artifact_retention_count" {
  type        = number
  description = "Number of most recent versions to retain for each image package in the Artifact Registry repository. The proxy package backs both agent sidecars and the stream-token broker, so the default preserves a multi-revision rollback window across their coordinated rollout. Older tagged and untagged versions are deleted by the cleanup policy."
  default     = 5

  validation {
    condition     = var.artifact_retention_count >= 1 && floor(var.artifact_retention_count) == var.artifact_retention_count
    error_message = "artifact_retention_count must be a positive integer."
  }
}

variable "image_tag" {
  type        = string
  description = "Fallback image tag for ALL services (e.g. the commit SHA). deploy.sh / a full manual apply sets this. Combined with the Artifact Registry path in locals.tf to form each container.image. Per-service overrides below take precedence when set."
  default     = "latest"
}

# --- Per-service image tag overrides -----------------------------------------
# The CD pipeline rebuilds only the service(s) whose code changed and passes that
# service's new tag here, while passing each UNCHANGED service its currently-
# deployed tag — so `terraform apply` rolls one service without disturbing the
# others. Empty ("") falls back to var.image_tag (see locals.tf).

variable "gateway_image_tag" {
  type    = string
  default = ""
}

variable "orchestrator_image_tag" {
  type        = string
  description = "Per-service image tag for the orchestrator (agent surface + durable pipeline)."
  default     = ""
}

variable "org_image_tag" {
  type        = string
  description = "Per-service image tag override for the org service (FastAPI/Firestore)."
  default     = ""
}

variable "settings_image_tag" {
  type        = string
  description = "Per-service image tag override for the settings-policy service (FastAPI/Firestore)."
  default     = ""
}

variable "email_image_tag" {
  type        = string
  description = "Per-service image tag override for the shared transactional email service."
  default     = ""
}

variable "identity_image_tag" {
  type        = string
  description = "Per-service image tag override for the identity verification service."
  default     = ""
}

# --- Cloud Run service / job names -------------------------------------------

variable "gateway_service_name" {
  type    = string
  default = "gateway"
}

variable "orchestrator_service_name" {
  type    = string
  default = "pipeline-orchestrator"
}

variable "org_service_name" {
  type    = string
  default = "org-service"
}

variable "settings_service_name" {
  type    = string
  default = "settings-service"
}

variable "email_service_name" {
  type    = string
  default = "email-service"
}

variable "identity_service_name" {
  type        = string
  description = "Cloud Run service name for DigiLocker / APAAR identity verification."
  default     = "identity-verification"
}

variable "identity_hash_pepper_secret_id" {
  type        = string
  description = "Secret Manager secret id containing the HMAC pepper for PAN / APAAR claim hashes. The secret value is seeded out of band by bootstrap/deploy scripts."
  default     = "identity-hash-pepper"
}

variable "billing_image_tag" {
  type        = string
  description = "Per-service image tag override for the billing service."
  default     = ""
}

variable "billing_service_name" {
  type        = string
  description = "Cloud Run service name for billing and Cashfree payments."
  default     = "billing"
}

variable "admin_image_tag" {
  type        = string
  description = "Per-service image tag override for the admin console API service."
  default     = ""
}

variable "admin_service_name" {
  type        = string
  description = "Cloud Run service name for the platform admin console API (admin.archagentix.com backend)."
  default     = "admin-service"
}

variable "admin_allowed_emails" {
  type        = string
  description = <<-EOT
    Comma-separated email allowlist for the admin console. The service fails
    closed: an empty value refuses every admin request (services/admin/src/auth.js).
  EOT
  default     = "niravshah2705@gmail.com"
}

variable "admin_custom_domain" {
  type        = string
  description = "Custom domain attached to the Admin Console Hosting site (<project>-admin), served from .github/workflows/deploy-admin.yml. Empty = domain not attached."
  default     = "admin.archagentix.com"
}

variable "cashfree_app_id_secret_id" {
  type        = string
  description = "Secret Manager secret id containing the Cashfree App ID."
  default     = "cashfree-app-id"
}

variable "cashfree_secret_key_secret_id" {
  type        = string
  description = "Secret Manager secret id containing the Cashfree Secret Key."
  default     = "cashfree-secret-key"
}

variable "cashfree_env" {
  type        = string
  description = "Cashfree environment: sandbox or production."
  default     = "sandbox"
}

variable "cashfree_base_url" {
  type        = string
  description = "Cashfree base API URL (e.g. https://sandbox.cashfree.com or https://api.cashfree.com)."
  default     = "https://sandbox.cashfree.com"
}

# --- Mandatory egress proxy + stream-token broker ----------------------------

variable "secret_vault_kms_enabled" {
  type        = bool
  description = "Provision the Cloud KMS keyring/key for per-org secret envelope encryption and wire KMS_KEY_NAME into the settings service. OFF keeps the settings service on its in-memory KMS fake (the encrypted vault is dev-only). Turning it ON requires the deployer service account to hold roles/cloudkms.admin (cloudkms.keyRings.create)."
  default     = false
}

variable "secure_token_collection_enabled" {
  type        = bool
  description = <<-EOT
  Grant settings-sa the narrow project role that lets it CREATE a per-tenant Secret
  Manager secret and append versions (secrets.archagentix.com secure-token flow:
  qoderAccessToken / openrouterApiKey are stored per org in SM, not the KMS vault).
  The create grant is project-level because org secrets are named at run time
  (`archagentix--{provider}--{org}`), so they cannot be pre-created and scoped
  per-secret — flag the breadth. OFF keeps the routes returning SM write failures,
  so an environment that has not seeded the two common-tenant secrets never hands out
  the create/add grant. The common-tenant fallback secrets
  (`archagentix--common--qoder-token`, `archagentix--common--openrouter-key`) are
  always created and always accessor-granted to settings-sa (read works whether or
  not collection is on); their VALUES are seeded out-of-band, never through Terraform.
  EOT
  default     = false
}

variable "proxy_service_name" {
  type    = string
  default = "proxy"
}

variable "stream_token_service_name" {
  type        = string
  description = "Private Cloud Run service that owns the stream-token signing secret and exposes only the IAM-gated mint/verify RPCs."
  default     = "stream-token-broker"
}

variable "stream_token_min_instances" {
  type        = number
  description = "Minimum warm stream-token broker instances. Default 0 keeps idle cost at zero but can cause transient stream-token failures on a cold start; set to 1 to keep an instance warm and avoid Cloud Run cold starts exceeding the gateway's strict broker RPC deadline."
  default     = 0

  validation {
    condition     = var.stream_token_min_instances >= 0 && floor(var.stream_token_min_instances) == var.stream_token_min_instances
    error_message = "stream_token_min_instances must be a non-negative integer."
  }
}

variable "stream_token_legacy_gateway_secret_access" {
  type        = bool
  description = "TEMPORARY migration gate. Keep true while any existing tenant gateway revision still runs the legacy stream-token sidecar; set false only after every tenant has been reconciled to the shared broker. The completed state grants the signing secret only to stream-token-broker-sa."
  default     = true
}

variable "proxy_image_tag" {
  type        = string
  description = "Image tag override for the proxy package used by agent egress sidecars and the standalone stream-token broker. Keeping one immutable tag makes both capability-specific entrypoints come from the same reviewed artifact."
  default     = ""
}

variable "agentgateway_proxy_upstream" {
  type        = string
  description = "Trusted operator-configured agentgateway origin used only by egress proxy containers (the in-cluster L7 front for LLM, MCP and A2A; for example http://agentgateway-gateway.substrate.svc.cluster.local:9900). Browser/request settings can never select this target. Empty leaves the /agentgw route dark — it fails closed rather than defaulting onto a gateway key."
  default     = ""

  validation {
    condition     = trimspace(var.agentgateway_proxy_upstream) == "" || can(regex("^https?://[^/?#@[:space:]]+(?::[0-9]{1,5})?/?$", trimspace(var.agentgateway_proxy_upstream)))
    error_message = "agentgateway_proxy_upstream must be empty or a path-free HTTP(S) origin without credentials, query, or fragment."
  }
}

variable "managed_provider_secrets" {
  type        = map(string)
  description = "Platform-managed provider keys mounted on the SETTINGS service as ENV_NAME => Secret Manager secret id. The settings service resolves these for a 'managed' selection and returns them over the internal S2S so the egress proxy has ONE resolution path (managed + customer). Hosted LLMs require the matching GEMINI_API_KEY, HUGGINGFACE_API_KEY, ANTHROPIC_API_KEY, or OPENAI_API_KEY entry. Agent traces go to Langfuse Cloud, which requires LANGFUSE_PUBLIC_KEY => langfuse-public-key and LANGFUSE_SECRET_KEY => langfuse-secret-key; the egress proxy reassembles the Basic pair from these, so no agent container ever holds them. Each id MUST have an enabled version before it is mounted (else the settings revision fails to start)."
  default     = { GITHUB_TOKEN = "github-token" }
}

# --- Per-tenant provisioning (Phase 1, gated OFF by default) ------------------

variable "provisioning_enabled" {
  type        = bool
  description = "Grant the provisioner the per-tenant-stack roles (run.admin / pubsub.admin / cloudscheduler.admin / act-as on the runtime SAs) and create its service + topic/subscription/IAM. OFF keeps every org on the shared stack (no per-tenant infra)."
  default     = false
}

variable "provisioner_enabled" {
  type        = bool
  description = "Create the provisioner service, its topic and its push subscription WITHOUT the project-wide tenant-stack roles. This is the receiver for `substrate-atespace` requests on a deployment that runs actors but never stands up a per-tenant Cloud Run stack. provisioning_enabled implies it; it never implies provisioning_enabled."
  default     = false
}

variable "provisioner_service_name" {
  type    = string
  default = "provisioner"
}

variable "provisioner_image_tag" {
  type        = string
  description = "Per-service image tag override for the provisioner (Node)."
  default     = ""
}

variable "provisioning_topic" {
  type        = string
  description = "Pub/Sub topic the org service publishes tenant-provision requests to."
  default     = "tenant-provision-requests"
}

variable "internal_api_token" {
  type        = string
  description = "Shared secret guarding the org service's S2S deployment write-back (X-Internal-Token). Provisioner + org service must share it."
  default     = ""
  sensitive   = true
}

# --- Ingress / scaling --------------------------------------------------------

variable "internal_ingress" {
  type        = string
  description = <<-EOT
    Ingress for the non-public services (orchestrator, provisioner).
    Default is
    INGRESS_TRAFFIC_ALL, but they remain IAM-gated (no allUsers invoker) — every
    caller MUST present an OIDC token for gateway-sa or pubsub-push-sa. This lets
    the gateway reverse-proxy its read endpoints over the run.app hostname with an
    OIDC ID token (see services/gateway/src/proxy.js) without a VPC.
    For network-layer isolation instead, set INGRESS_TRAFFIC_INTERNAL_ONLY and add
    Direct VPC egress to the gateway (var.gateway_vpc_egress_enabled +
    var.vpc_network + var.vpc_subnet) — no paid connector on Cloud Run gen2, but it
    needs a VPC subnet.
  EOT
  default     = "INGRESS_TRAFFIC_ALL"
}

# --- Direct VPC egress -------------------------------------------------------
# The connector-less way for a gen2 service to reach what `var.internal_ingress`'s
# alternative locks it out of: the service takes source IPs from the named
# subnetwork's PRIMARY range and puts private traffic on the VPC. Off by default
# because turning it on changes the SOURCE IP of everything the service sends into
# that range — the cluster's firewall rules have to know the range, and a plan
# that succeeds is not evidence that a packet is answered.

variable "vpc_network" {
  type        = string
  description = <<-EOT
    VPC that Direct VPC egress puts private traffic on — the network the
    substrate cluster lives on (`var.vpc_name` in
    deploy/gcp/terraform-substrate-gke, `default` on the shared deployment).
    A bare name or a full self-link both work. Empty is inert while
    gateway_vpc_egress_enabled is false; with it true the plan refuses, because
    an empty network here would leave the service exactly where it was while
    reading as switched on.
  EOT
  default     = ""
}

variable "vpc_subnet" {
  type        = string
  description = <<-EOT
    Regional subnetwork that supplies the Cloud Run instances' source IPs, so it
    MUST be in var.region (`substrate-subnet`, 10.10.0.0/20, which is also what
    the substrate nodes and their pods/services ranges hang off). It needs free
    primary-range addresses: egress IPs come from the PRIMARY range, not from the
    `pods`/`services` secondary ranges.
  EOT
  default     = ""
}

variable "vpc_egress_mode" {
  type        = string
  description = <<-EOT
    How much traffic goes to the VPC. PRIVATE_RANGES_ONLY (default) routes RFC1918
    and VPC ranges into the network and leaves public destinations (GitHub, Linear,
    LLM hosts, the egress proxy) on Cloud Run's normal path — the safe setting for
    a service that already works. ALL_TRAFFIC sends everything through the VPC, so
    it additionally depends on the project's Cloud NAT for third-party calls.
  EOT
  default     = "PRIVATE_RANGES_ONLY"

  validation {
    condition     = contains(["PRIVATE_RANGES_ONLY", "ALL_TRAFFIC"], var.vpc_egress_mode)
    error_message = "vpc_egress_mode must be PRIVATE_RANGES_ONLY or ALL_TRAFFIC."
  }
}

variable "gateway_vpc_egress_enabled" {
  type        = bool
  description = <<-EOT
    Attach Direct VPC egress to the public gateway service. This is plumbing, not
    a feature: it gives the gateway a route INTO the VPC. It does not create a
    VPC-reachable endpoint for the ateapi control plane — `Service api` in
    ate-system is headless, so a ClusterIP cannot be dialled from outside the
    cluster, and nothing in this repo provisions an internal load balancer for
    THAT Service. (The Envoy front in front of it is now an internal VIP —
    substrate_front_internal — which is a different hop; it does not make the
    headless ClusterIP dialable.) See docs/SUBSTRATE_STATUS.md pending 2 (cause 9).
  EOT
  default     = false
}

variable "telemetry_vpc_egress_enabled" {
  type        = bool
  description = <<-EOT
    Attach Direct VPC egress to the BILLING and ORCHESTRATOR services so their OTLP
    actor-session pushes reach the telemetry plane's internal front
    (deploy/gcp/terraform-observability/front.tf, output otel_otlp_front_ip). The
    gateway's flag above is a separate switch with a separate destination — it is
    needed for the ateapi/substrate control plane, this one only for the telemetry
    path — and the gateway is NOT in this list: billing and orchestrator are the only
    services that push actor-session metrics.

    This is a network-adjacency change to two money-path services, so it is dark by
    default, and it must be applied TOGETHER with telemetry_otlp_metrics_endpoint:
    the endpoint alone is a push that goes out the public path and is refused, and
    the egress alone is a service with a route and nothing to send. The failure of
    either half is a missing series, not an error (packages/shared-core/src/otel/
    actor-metrics.js returns false when the push does not land).
  EOT
  default     = false
}

variable "telemetry_otlp_metrics_endpoint" {
  type        = string
  description = <<-EOT
    The literal placed as OTEL_EXPORTER_OTLP_METRICS_ENDPOINT on billing and the
    orchestrator: the full /v1/metrics URL of the observability plane's front, which
    is `terraform -chdir=terraform-observability output -raw
    otel_otlp_front_metrics_endpoint`. Empty with the egress flag off is the default
    and changes nothing about the rendered services; empty WITH the flag on is refused
    at plan, because the alternative is a deployment that reads as switched on and
    meters nothing.
  EOT
  default     = ""
}

variable "substrate_vpc_egress_enabled" {
  type        = bool
  description = <<-EOT
    Attach Direct VPC egress to the ORCHESTRATOR, PROVISIONER and ADMIN services so
    they can dial the Substrate front once it is an internal LoadBalancer VIP
    (deploy/gcp/terraform-substrate-gke, whose substrate_front_internal defaults true).
    All three render SUBSTRATE_URL and therefore dial it: the orchestrator both planes
    (pipeline.tf), the provisioner its atespace step (provisioner.tf) and admin the
    per-org actor roster (admin_service.tf). One of the three without a route is a
    handler that fails closed and reads as an application bug.

    This is deliberately NOT the telemetry switch. Enabling
    telemetry_vpc_egress_enabled must not silently repoint the substrate path, and
    enabling this must not drag billing onto the VPC or demand
    telemetry_otlp_metrics_endpoint. The orchestrator joins for EITHER reason, so it
    gets its own merged list (local.orchestrator_vpc_access); billing's stays keyed on
    telemetry alone.

    It reuses vpc_network / vpc_subnet / vpc_egress_mode rather than introducing
    substrate-specific names: the front's VIP is an ILB on that subnet, so an egress
    path onto any other network is a route the firewall does not admit.

    Dark by default, unlike the GKE root's substrate_front_internal, so a stack that
    has never joined the VPC still plans without Compute reconfiguration. The pairing
    is an operator obligation, stated in docs/GCP_DEPLOY.md: leaving this false while
    the front is internal is a deployment that resolves a name to an address it cannot
    reach.
  EOT
  default     = false
}

variable "settings_ingress" {
  type        = string
  description = "Ingress for the IAM-gated settings service. ALL permits the direct operator CLI over run.app; the service still has no allUsers invoker binding."
  default     = "INGRESS_TRAFFIC_ALL"

  validation {
    condition     = contains(["INGRESS_TRAFFIC_ALL", "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER", "INGRESS_TRAFFIC_INTERNAL_ONLY"], var.settings_ingress)
    error_message = "settings_ingress must be a valid Cloud Run v2 ingress value."
  }
}

variable "settings_operator_invoker" {
  type        = string
  description = "Legacy optional IAM member allowed to invoke the settings service directly for operator-only CLI calls (for example user:admin@example.com or group:platform@example.com). Kept for backward compatibility; new callers should prefer settings_operator_invokers. Empty grants nobody through this input."
  default     = ""

  validation {
    condition = (
      trimspace(var.settings_operator_invoker) == "" ||
      can(regex("^(user|group|serviceAccount):[^[:space:]]+$", trimspace(var.settings_operator_invoker)))
    )
    error_message = "settings_operator_invoker must be empty or a user:, group:, or serviceAccount: IAM member."
  }
}

variable "settings_operator_invokers" {
  type        = set(string)
  description = "Additional IAM members allowed to invoke the settings service directly for operator-only CLI calls. These are additive to settings_operator_invoker; duplicates are removed."
  default     = []

  validation {
    condition = alltrue([
      for member in var.settings_operator_invokers :
      can(regex("^(user|group|serviceAccount):[^[:space:]]+$", trimspace(member)))
    ])
    error_message = "settings_operator_invokers entries must be user:, group:, or serviceAccount: IAM members."
  }
}

variable "e2e_approver_service_account" {
  type        = string
  description = "Optional bare service-account email used by the protected live E2E workflow to invoke the IAM-gated settings operator surface. Terraform adds the serviceAccount: prefix. Empty grants no E2E identity."
  default     = ""

  validation {
    condition = (
      trimspace(var.e2e_approver_service_account) == "" ||
      can(regex("^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9.-]*\\.iam\\.gserviceaccount\\.com$", trimspace(var.e2e_approver_service_account)))
    )
    error_message = "e2e_approver_service_account must be empty or a bare *.iam.gserviceaccount.com email address."
  }
}

variable "min_instances" {
  type        = number
  description = "Minimum Cloud Run instances per service. Keep at 0 for scale-to-zero / no idle cost."
  default     = 0

  validation {
    condition     = var.min_instances >= 0 && floor(var.min_instances) == var.min_instances
    error_message = "min_instances must be a non-negative integer."
  }
}

variable "max_instances" {
  type        = number
  description = "Maximum Cloud Run instances per service."
  default     = 1

  validation {
    condition     = var.max_instances >= 1 && floor(var.max_instances) == var.max_instances
    error_message = "max_instances must be a positive integer."
  }
}

variable "container_concurrency" {
  type        = number
  description = "Maximum concurrent requests per Cloud Run service instance. Values above 1 require service containers with at least 1 vCPU."
  default     = 1000

  validation {
    condition     = var.container_concurrency >= 1 && var.container_concurrency <= 1000 && floor(var.container_concurrency) == var.container_concurrency
    error_message = "container_concurrency must be an integer from 1 through 1000."
  }
}

variable "cloud_run_service_cpu" {
  type        = string
  description = "vCPU limit for gen2 Cloud Run service app containers. Supported values are 1 or 2 because some services have fixed 512Mi memory limits; the 1-vCPU default supports container_concurrency > 1."
  default     = "1"

  validation {
    condition     = contains(["1", "2"], var.cloud_run_service_cpu)
    error_message = "cloud_run_service_cpu must be 1 or 2 vCPU because these gen2 Cloud Run services include fixed 512Mi containers."
  }
}

variable "cloud_run_proxy_cpu" {
  type        = string
  description = "vCPU limit for egress-proxy sidecars and the standalone stream-token broker on gen2 Cloud Run. Supported values are 1 or 2."
  default     = "1"

  validation {
    condition     = contains(["1", "2"], var.cloud_run_proxy_cpu)
    error_message = "cloud_run_proxy_cpu must be 1 or 2 vCPU because these gen2 Cloud Run sidecars use fixed 512Mi memory limits."
  }
}

# --- Pub/Sub topics -----------------------------------------------------------

variable "planner_topic" {
  type        = string
  description = "Legacy planner-queue topic — the gateway publishes, the orchestrator's /pubsub/planner push consumes."
  default     = "planner-requests"
}

# Durable pipeline command/result topics are deliberately distinct from the
# legacy planner request topic. Reusing it would fan a typed StageCommand into
# the autonomous-label handlers.
variable "pipeline_plan_topic" {
  type    = string
  default = "pipeline-plan-commands"
}

variable "pipeline_code_topic" {
  type    = string
  default = "pipeline-code-commands"
}

variable "pipeline_test_topic" {
  type    = string
  default = "pipeline-test-commands"
}

variable "pipeline_plan_results_topic" {
  type    = string
  default = "pipeline-plan-results"
}

variable "pipeline_code_results_topic" {
  type    = string
  default = "pipeline-code-results"
}

variable "pipeline_test_results_topic" {
  type    = string
  default = "pipeline-test-results"
}

variable "pipeline_orchestrator_enabled" {
  type        = bool
  description = "Create and enable the durable fixed-stage pipeline topology. False preserves the legacy autonomous label flow and creates no pipeline Cloud Run/Pub/Sub resources."
  default     = false
}

variable "email_topic" {
  type        = string
  description = "Shared Pub/Sub topic carrying allow-listed transactional email jobs."
  default     = "email-delivery"
}

variable "dead_letter_topic" {
  type    = string
  default = "agent-requests-deadletter"
}

variable "max_delivery_attempts" {
  type        = number
  description = "Push deliveries before a message is routed to the dead-letter topic."
  default     = 5
}

# --- Shared transactional email ----------------------------------------------

variable "email_smtp_host" {
  type        = string
  description = "SMTP server hostname. Empty leaves the email service deployed but not ready."
  default     = ""
}

variable "email_smtp_port" {
  type        = number
  description = "SMTP server port. Use 465 with email_smtp_secure=true or normally 587 with STARTTLS."
  default     = 587
  validation {
    condition     = var.email_smtp_port >= 1 && var.email_smtp_port <= 65535
    error_message = "email_smtp_port must be between 1 and 65535."
  }
}

variable "email_smtp_secure" {
  type        = bool
  description = "Use implicit TLS for the SMTP connection (normally port 465)."
  default     = false
}

variable "email_smtp_require_tls" {
  type        = bool
  description = "Require STARTTLS when implicit TLS is disabled."
  default     = true
}

variable "email_smtp_auth_enabled" {
  type        = bool
  description = "Mount the latest email-smtp-user and email-smtp-password versions. Enable only after both secrets have an enabled version; values remain outside Terraform state."
  default     = false
}

variable "email_from" {
  type        = string
  description = "Fixed From address used by every allow-listed email template. Empty makes readiness fail closed."
  default     = ""
}

variable "email_public_app_url" {
  type        = string
  description = "HTTPS base URL of the SPA actually published by this deployment, used to construct invitation links. Entry points must set it explicitly."
  default     = ""

  validation {
    condition = (
      trimspace(var.email_public_app_url) == "" ||
      can(regex("^https://[^/?#]+(/[^?#]*)?$", trimspace(var.email_public_app_url)))
    )
    error_message = "email_public_app_url must be empty during a targeted bootstrap or an absolute HTTPS URL without a query string or fragment."
  }
}

variable "ack_deadline_seconds" {
  type        = number
  description = "Push ack deadline for short control-plane handlers. Synchronous pipeline command subscriptions use the Pub/Sub maximum (600s) separately."
  default     = 30
}

# --- Cloud Scheduler cadences (cron) -----------------------------------------

variable "planner_schedule" {
  type        = string
  description = "Planner-queue cadence tick — POSTs to the orchestrator's /pubsub/planner-tick."
  default     = "*/5 * * * *"
}

variable "billing_schedule" {
  type        = string
  description = "Billing tick — POSTs to /pubsub/billing-tick: usage sweep, actor-session sweep, then the FlexPrice outbox drain. Money and reconciliation run as Jobs."
  default     = "*/5 * * * *"
}

variable "billing_recharge_schedule" {
  type        = string
  description = "Cron for the auto-recharge Job; Cloud Scheduler calls jobs/<name>:run directly. Hourly to match CONFIG.BILLING.rechargeIntervalMin (60)."
  default     = "0 * * * *"
}

variable "billing_platform_charge_schedule" {
  type        = string
  description = "Cron for the monthly platform-charge Job (platform-charge-job.js)."
  default     = "0 2 1 * *"
}

variable "billing_credit_expiry_schedule" {
  type        = string
  description = "Cron for the hourly credit-expiry assertion Job (credit-expiry-job.js)."
  default     = "15 * * * *"
}

variable "billing_reconcile_schedule" {
  type        = string
  description = "Cron for the daily gateway-spend reconciliation Job (reconcile-gateway-spend.js)."
  default     = "30 3 * * *"
}

variable "billing_usage_debit_schedule" {
  # Every 30 minutes, not every tick: each window is a meter SUM read plus at most one
  # debit per org, and the cadence is what a customer's balance lags their spend by.
  type        = string
  description = "Cron for the LLM usage debit Job (usage-debit-job.js)."
  default     = "*/30 * * * *"
}

variable "scheduler_time_zone" {
  type    = string
  default = "Etc/UTC"
}

# --- Billing Job knobs -----------------------------------------------------------

variable "billing_job_name" {
  type        = string
  description = "Name of the auto-recharge Cloud Run Job (kept stable so the existing Job is not replaced)."
  default     = "billing-auto-recharge"
}

variable "billing_job_name_prefix" {
  type        = string
  description = "Prefix for the platform-charge, credit-expiry and reconcile Job names."
  default     = "billing"
}

variable "billing_job_task_timeout" {
  type        = string
  description = "Max wall-clock for one billing Job task. Cloud Run Job task timeout maxes at 24h."
  default     = "600s"
}

variable "usage_debit_enabled" {
  # Deliberately its own switch, and NOT derived from flexprice_billing_cutover_enabled.
  # Enabling this debit and retiring the ₹83 `LLM Passthrough Cost (INR)` price are one
  # cutover decision: while the passthrough line is published, a live credit debit bills the
  # same tokens twice. False means the Job runs in shadow mode and logs the debit it would
  # have made, which is the evidence the flip is taken from.
  type        = bool
  description = "Debit wallets from the ai-llm-token-credits meter. False = shadow: compute and log, never move money."
  default     = false
}

variable "usage_debit_lag_ms" {
  type        = number
  description = "How far behind now a usage window ends, so batched gateway event ingestion is not lost."
  default     = 300000
}

variable "usage_debit_max_window_ms" {
  type        = number
  description = "Largest single usage window the debit Job will read. Longer backlogs are walked in bounded steps."
  default     = 604800000
}

# --- FlexPrice (external HTTPS endpoint; keys live in Secret Manager) ------------

variable "flexprice_enabled" {
  type        = bool
  description = "Enable FlexPrice-backed billing on the billing service and Jobs."
  default     = true
}

variable "flexprice_billing_cutover_enabled" {
  # Two gates, deliberately separate. `flexprice_enabled` is the code-path switch
  # the billing service reads; this one is the operator's permission to move a
  # tenant's money. docs/FLEXPRICE_AGPL_MEMO.md is NOT CLEARED for production, so
  # the self-hosted FlexPrice stack can be built, probed and even reachable while
  # every deployment still bills the way it always did — and an apply that merely
  # forgets to pass three endpoint variables can never be the thing that opts a
  # tenant in. Flipping this true is a decision with a review behind it, not a
  # missing `vars.` entry.
  type        = bool
  description = "Admit the FlexPrice cutover: only with this true does FLEXPRICE_ENABLED reach the billing service. Stays false until counsel clears the AGPL memo."
  default     = false
}

# The three values below are optional by design: an unset repo variable arrives as
# "" and must not abort the apply. They are format-validated only when supplied,
# because a typo in a value you meant to use is worth failing on, while an absent
# value on a gated-off deployment is not. `flexprice-config.js` refuses to boot
# with any of them missing WHILE ENABLED, so the fail-closed half lives in the app
# and the empty string here is honest rather than dangerous.
variable "flexprice_base_url" {
  type        = string
  description = "FlexPrice API base URL. Empty until the cutover gate is open; must be https:// when set."
  default     = ""
  validation {
    condition     = var.flexprice_base_url == "" || can(regex("^https://[^\\s/]+", var.flexprice_base_url))
    error_message = "flexprice_base_url must be empty or an https:// URL."
  }
}

variable "flexprice_environment_id" {
  type        = string
  description = "FlexPrice environment id (UUID). Empty until the cutover gate is open."
  default     = ""
  validation {
    condition     = var.flexprice_environment_id == "" || can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.flexprice_environment_id))
    error_message = "flexprice_environment_id must be empty or a UUID."
  }
}

variable "flexprice_supplier_state_code" {
  type        = string
  description = "Supplier GST state code, two digits 01-37. Empty until the cutover gate is open."
  default     = ""
  validation {
    condition     = var.flexprice_supplier_state_code == "" || can(regex("^(0[1-9]|[12][0-9]|3[0-7])$", var.flexprice_supplier_state_code))
    error_message = "flexprice_supplier_state_code must be empty or a two-digit GST state code 01-37."
  }
}

variable "flexprice_supplier_gstin" {
  type        = string
  description = <<-EOT
    The supplier GSTIN the recharge invoice states, e.g. 27ABGCA7851D1ZN. Its first two
    digits ARE flexprice_supplier_state_code, so the two must agree; the billing service
    refuses to boot with a mismatch rather than issuing an invoice whose place of supply
    contradicts the GSTIN printed under it. Public data, not a secret.
  EOT
  default     = ""
  validation {
    condition     = var.flexprice_supplier_gstin == "" || can(regex("^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$", var.flexprice_supplier_gstin))
    error_message = "flexprice_supplier_gstin must be empty or a 15-character GSTIN (uppercase)."
  }
}

variable "flexprice_supplier_name" {
  type        = string
  description = "Registered supplier name printed on the recharge invoice, e.g. \"Archagentix Private Limited\". Empty is allowed; the invoice then names only the GSTIN."
  default     = ""
}

variable "billing_job_dry_run" {
  type        = bool
  description = "Run the auto-recharge Job's selection and validation but charge nothing. The pre-flight switch for a first deploy; flip to false once the summary looks right."
  default     = false
}

# --- Flexprice -> LiteLLM block sync (flexprice_sync_service.tf) -------------
# The enforcement layer that writes a broke org's state onto LiteLLM itself: /team/block per
# project, keyed to the live Flexprice wallet. Off by default, and shadow when on — see the
# mode/probe pair below, which is the reason this is not simply derived from flexprice_enabled.

variable "flexprice_sync_enabled" {
  type        = bool
  description = "Create the block-sync Job and its scheduler entry. False means the mechanism does not exist: a wallet at zero keeps only the per-request guardrail in front of it, which is today's behaviour. Independent of flexprice_billing_cutover_enabled because blocking is a separate decision from which number is authoritative."
  default     = false
}

variable "flexprice_sync_mode" {
  type        = string
  description = "FLSYNC_MODE for the Job: off | shadow | enforce. shadow reads everything, writes nothing, and logs would_block/would_unblock — run it until those lines match what you expect. enforce is refused by a precondition unless flexprice_sync_probe_verified says gate C was measured."
  default     = "shadow"

  validation {
    condition     = contains(["off", "shadow", "enforce"], var.flexprice_sync_mode)
    error_message = "flexprice_sync_mode must be off, shadow or enforce."
  }
}

variable "flexprice_sync_probe_verified" {
  type        = bool
  description = "Declares that services/flexprice-litellm-sync/probe.js ran against THIS deployment and gate C passed (/team/block refused a key and /team/unblock restored it). Only meaningful as a human statement: an un-liftable block is a customer outage, so the plan refuses enforce without it. Re-run the probe after any LiteLLM `lts` bump — the chart renders no digest, so a re-apply can silently run different bytes than the ones that were probed."
  default     = false
}

variable "flexprice_sync_detect" {
  type        = string
  description = "FLSYNC_DETECT: alerts narrows candidates with Flexprice's wallet-balance alerts (one call); scan reads every active org's wallet (O(orgs)). Both are implemented because probe gate I — whether crossing zero writes an in_alarm row on this Flexprice build — has never been measured. The recovery half is identical either way, since it is driven by LiteLLM's own marked teams. Use scan if gate H or I fails."
  default     = "alerts"

  validation {
    condition     = contains(["alerts", "scan"], var.flexprice_sync_detect)
    error_message = "flexprice_sync_detect must be alerts or scan."
  }
}

variable "flexprice_sync_litellm_url" {
  type        = string
  description = "Base URL of the LiteLLM proxy this Job enforces against. On a hosted stack this is an internal front (terraform-substrate-gke exports the litellm front), NOT litellm.litellm.svc.cluster.local — a Job cannot resolve cluster DNS. Empty is refused by a precondition, because the service's designed failure mode is inert: an unreachable proxy blocks nobody and reports a successful-looking skip."
  default     = ""

  validation {
    condition     = trimspace(var.flexprice_sync_litellm_url) == "" || can(regex("^https?://[^[:space:]]+$", trimspace(var.flexprice_sync_litellm_url)))
    error_message = "flexprice_sync_litellm_url must be empty or a full HTTP(S) URL."
  }
}

variable "flexprice_sync_job_name" {
  type        = string
  description = "Cloud Run Job name. One task, one pass, exit code from the pass."
  default     = "flexprice-litellm-sync"
}

variable "flexprice_sync_service_account" {
  type        = string
  description = "SA holding ONLY the three credential reads this Job needs (LiteLLM master key, Flexprice API key, fleet_control DSN). It gets no billing, org, or datastore role: the service writes to LiteLLM over HTTP and reads fleet_control with SELECTs."
  default     = "flexprice-sync-sa"
}

variable "flexprice_sync_image_name" {
  type        = string
  description = "Artifact Registry image name built from deploy/gcp/Dockerfile.flexprice-litellm-sync."
  default     = "flexprice-litellm-sync"
}

variable "flexprice_sync_image_tag" {
  type        = string
  description = "Per-service image tag override; empty falls back to var.image_tag. Set by the deploy workflow when the service's paths changed."
  default     = ""
}

variable "flexprice_sync_schedule" {
  type        = string
  description = "Cron for the tick, in var.scheduler_time_zone. This IS the enforcement lag while Flexprice has no reachable webhook destination (the alert worker terminates at LogAlert; svix is off), so halving it halves how long an org can spend on an empty wallet. FLSYNC_TICK_SECONDS is an env the Job form never reads."
  default     = "*/5 * * * *"
}

variable "flexprice_sync_task_timeout" {
  type        = string
  description = "Cloud Run task timeout for one pass. A pass is O(candidates) sequential upstream reads plus at most that many writes, so an overrun is a large-org signal, not a tuning knob."
  default     = "600s"
}

variable "flexprice_sync_max_orgs" {
  type        = number
  description = "Caps the candidate list per pass (FLSYNC_MAX_ORGS). It bounds the scan only; a wallet verdict is never cached, so an org that misses one tick is re-read on the next."
  default     = 200

  validation {
    condition     = var.flexprice_sync_max_orgs >= 1 && var.flexprice_sync_max_orgs <= 1000
    error_message = "flexprice_sync_max_orgs must be between 1 and 1000."
  }
}

variable "flexprice_sync_timeout_ms" {
  type        = number
  description = "Per-upstream-call deadline (FLSYNC_TIMEOUT_MS). Keep it well under flexprice_sync_task_timeout / flexprice_sync_max_orgs or a hung read consumes the pass budget and the remaining orgs are simply never examined."
  default     = 10000
}

variable "flexprice_sync_currency" {
  type        = string
  description = "Which wallet counts as an org's credit (FLSYNC_WALLET_CURRENCY). Onboarding creates INR/PRE_PAID only, so this normally selects the single wallet; the filter exists so a future second currency cannot be read as the org's balance."
  default     = "INR"
}

variable "flexprice_sync_secret_ids" {
  type        = map(string)
  description = <<-EOT
  ENV name -> EXISTING Secret Manager id for the three credentials the Job reads. Defaults to the
  entries the fleet BFF already mounts, so this workload is a second reader of one secret rather
  than a second copy of it: rotation stays a single edit and the audit trail stays single. This root
  creates no containers and mints no values (flexprice_sync_service.tf attaches accessor grants
  only); the versions are seeded out-of-band, and FLSYNC_ADMIN_TOKEN is absent on purpose — the Job
  runs no listener.
  EOT
  default = {
    FLEET_DATABASE_URL = "fleet-database-url"
    LITELLM_MASTER_KEY = "fleet-litellm-master-key"
    FLEXPRICE_API_KEY  = "fleet-flexprice-api-key"
  }

  validation {
    condition = alltrue([
      for k, v in var.flexprice_sync_secret_ids :
      contains(["FLEET_DATABASE_URL", "LITELLM_MASTER_KEY", "FLEXPRICE_API_KEY"], k) && can(regex("^[a-z0-9_-]{3,128}$", v))
    ])
    error_message = "flexprice_sync_secret_ids keys must be one of FLEET_DATABASE_URL, LITELLM_MASTER_KEY, FLEXPRICE_API_KEY (any other name is an env this service never reads), and values valid Secret Manager ids."
  }
}

# --- Secrets ------------------------------------------------------------------

variable "langfuse_environment" {
  type        = string
  description = "Langfuse `environment` partition for traces written by this deployment (dev/staging/prod). Non-secret; org and project are trace tags, so one managed project holds every tenant."
  default     = "prod"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9._-]{0,39}$", var.langfuse_environment))
    error_message = "langfuse_environment must be a lowercase slug of at most 40 characters ([a-z0-9._-])."
  }
}

variable "langfuse_base_url" {
  type        = string
  description = "Optional Langfuse origin override for data residency or a self-hosted instance (e.g. https://us.cloud.langfuse.com). Empty keeps the https://cloud.langfuse.com default. Not a secret — the key pair never appears here."
  default     = ""

  validation {
    condition     = trimspace(var.langfuse_base_url) == "" || can(regex("^https://[^/?#@[:space:]]+$", trimspace(var.langfuse_base_url)))
    error_message = "langfuse_base_url must be empty or a path-free HTTPS origin without credentials, query, or fragment."
  }
}

variable "langfuse_service_name" {
  type        = string
  description = "OTel `service.name` on every trace this deployment exports (packages/shared/src/agent/langfuse.js sets it as the resource attribute). One value means planner, coder and worker spans all land in the same trace directory; set it per stack (e.g. ai-fleet-agent-staging) to separate environments rather than roles — no per-role marker exists in the agent runtime yet. Empty keeps the code default, ai-fleet-agent."
  default     = "ai-fleet-agent"

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", var.langfuse_service_name))
    error_message = "langfuse_service_name must be a single OTel service token: alphanumerics plus . _ -, at most 64 characters."
  }
}

variable "langfuse_project_id" {
  type        = string
  description = "Optional Langfuse project id to scope reads to. Empty leaves Analytics resolving the project through GET /api/public/projects (services/Analytics/lib/langfuse-server.js), which is correct for a single-project key pair and only needs setting when one key reaches several projects."
  default     = ""
}

variable "extra_secret_ids" {
  type        = list(string)
  description = "Additional Secret Manager secret IDs to create (provider OAuth, Langfuse tracing keys, GitHub token, managed LLM keys, etc.). Versions are added out-of-band and mounted only on the settings service through managed_provider_secrets; agent identities receive no accessor role."
  default     = ["github-token", "langsmith-api-key", "langfuse-public-key", "langfuse-secret-key", "gemini-api-key", "huggingface-api-key", "anthropic-api-key", "openai-api-key"]
}

# --- SPA (GCS bucket) ---------------------------------------------------------

variable "spa_bucket_name" {
  type        = string
  description = "Globally-unique GCS bucket name that hosts the SPA (public read)."
}

variable "spa_bucket_force_destroy" {
  type        = bool
  description = "Allow `terraform destroy` to delete the bucket even if it still holds objects."
  default     = true
}

variable "spa_origin" {
  type        = string
  description = "Browser origin the SPA is served from, used as the gateway CORS allowlist (SPA_ORIGIN). For direct GCS hosting the browser Origin is the scheme+host only. Override for a custom domain / CDN in front of the bucket."
  default     = "https://storage.googleapis.com"
}

# --- Skills registry (GCS bucket, gcsfuse mount) -----------------------------
# See skills.tf. Terraform CREATES and OWNS the bucket. skills_enabled toggles the
# whole feature (bucket + mounts + SKILLS_ROOT env); when off, the orchestrator
# falls back to the vendored skills baked into the image. The bucket name defaults to a
# stable derived value ("<project_id>-aifleet-skills") — skills_bucket_name is an
# OPTIONAL override, no longer a pre-existing bucket the operator must supply.

variable "skills_enabled" {
  type        = bool
  description = "Create the Terraform-managed skills registry GCS bucket (+ IAM). true creates and owns the bucket; false disables the feature entirely. The read-only gcsfuse MOUNT is a separate toggle (skills_mount_enabled)."
  default     = true
}

variable "skills_mount_enabled" {
  type        = bool
  description = "Mount the skills bucket read-only via gcsfuse (+ SKILLS_ROOT/SKILLS_VERSION env) on the orchestrator. Default OFF: the fuse mount under the gen2 execution environment previously failed the heavy dual-role startup probe and needs validation (and an initially-populated bucket + a resolveSkillsSrc empty-mount fallback) before enabling. Requires skills_enabled. Off → the service uses the vendored skills baked into the image."
  default     = false
}

variable "skills_bucket_name" {
  type        = string
  description = "OPTIONAL override for the skills bucket name. Empty ('') derives a stable default of '<project_id>-aifleet-skills' (see locals.tf). Terraform CREATES this bucket — it is NOT assumed to pre-exist. Set only to pin a custom globally-unique name. Ignored when skills_enabled = false."
  default     = ""
}

variable "skills_bucket_force_destroy" {
  type        = bool
  description = "Allow `terraform destroy` to delete the skills bucket even if it still holds objects."
  default     = false
}

# --- Chat attachments (GCS bucket, gcs_attachments.tf) -----------------------
# Unlike skills, there is no vendored fallback for this feature — it's always
# created, no enabled toggle.

variable "attachments_bucket_name" {
  type        = string
  description = "OPTIONAL override for the attachments bucket name. Empty ('') derives a stable default of '<project_id>-aifleet-attachments' (see locals.tf). Terraform CREATES this bucket. Set only to pin a custom globally-unique name."
  default     = ""
}

variable "attachments_bucket_force_destroy" {
  type        = bool
  description = "Allow `terraform destroy` to delete the attachments bucket even if it still holds objects. Default false: this bucket holds real tenant file content, unlike the skills/SPA buckets."
  default     = false
}

variable "skills_version" {
  type        = string
  description = "Skills bundle version the runtime PINS (SKILLS_VERSION). The orchestrator reads /skills/<skills_version>/<skill>/SKILL.md, so bumping the published bundle to a new version does NOT affect a deployment until this is bumped — older pinned versions keep working. Must match a published `<version>/` prefix in the bucket."
  default     = "v1"
}

variable "skills_publisher_member" {
  type        = string
  description = "Optional IAM member (e.g. serviceAccount:gh-deployer@PROJECT.iam.gserviceaccount.com) granted objectAdmin on the skills bucket so the CI publish workflow can push new bundles. Empty = no grant (manage the deployer SA's write access out-of-band)."
  default     = ""
}

# --- Laya checkpoint registry (GCS bucket, retained after the service removal) --
# See laya_models.tf. Mirrors the skills registry: Terraform CREATES and OWNS the
# bucket and the name defaults to the derived "<project_id>-aifleet-laya-models".
# Nothing reads it at runtime — it is the published-bundle archive.

variable "laya_models_enabled" {
  type        = bool
  description = "Keep the Terraform-managed Laya checkpoint bucket (+ optional IAM). The laya-inference service is gone; the bucket is retained because it holds the versioned checkpoint bundles and destroying a non-empty GCS bucket is not reversible. Set false (with laya_models_bucket_force_destroy=true, or after emptying it) to release it."
  default     = true
}

variable "laya_models_bucket_name" {
  type        = string
  description = "OPTIONAL override for the Laya models bucket name. Empty ('') derives a stable default of '<project_id>-aifleet-laya-models' (see locals.tf). Terraform CREATES this bucket. Set only to pin a custom globally-unique name. Ignored when laya_models_enabled = false."
  default     = ""
}

variable "laya_models_bucket_force_destroy" {
  type        = bool
  description = "Allow `terraform destroy` to delete the Laya models bucket even if it still holds objects (multi-GB weight snapshots; re-publish via the CI workflow)."
  default     = false
}

variable "laya_models_publisher_member" {
  type        = string
  description = "Optional IAM member (e.g. serviceAccount:gh-deployer@PROJECT.iam.gserviceaccount.com) granted objectAdmin on the Laya models bucket so a publish workflow can push new bundles. Empty = no grant (manage the deployer SA's write access out-of-band)."
  default     = ""
}

# --- Agent memory store (Cloud SQL Postgres, memory.tf) ----------------------
# The MemoryMiddleware persists AI-compressed agent memories here and injects
# them into future runs. Agents WRITE at runtime over the Cloud Run /cloudsql
# unix socket (Cloud SQL Auth Proxy; no VPC connector). Opt-in, off by default —
# Cloud SQL does not scale to zero, so enabling it adds a fixed monthly cost.

variable "memory_enabled" {
  type        = bool
  description = "Create the Terraform-managed Cloud SQL for PostgreSQL memory instance (+ database/user/URL secret) and wire the connection-string secret file + the /cloudsql socket into the orchestrator. false disables the feature entirely and keeps the stack at $0."
  default     = false
}

variable "memory_db_version" {
  type        = string
  description = "Cloud SQL Postgres engine version (POSTGRES_16 / POSTGRES_17)."
  default     = "POSTGRES_16"
}

variable "memory_db_tier" {
  type        = string
  description = "Cloud SQL machine tier. db-f1-micro is the cheapest usable tier; raise it for higher traffic/concurrency. See https://cloud.google.com/sql/pricing."
  default     = "db-f1-micro"
}

variable "memory_db_disk_size_gb" {
  type        = number
  description = "Initial SSD size for the memory instance. Autoresize is on, so this is a floor, not a cap."
  default     = 10
}

variable "memory_db_backups_enabled" {
  type        = bool
  description = "Enable automated daily backups of the memory database."
  default     = true
}

variable "memory_db_deletion_protection" {
  type        = bool
  description = "Block `terraform destroy` of the memory instance. Default true: it holds real compressed agent memories. Set false only for a deliberate teardown."
  default     = true
}

variable "memory_db_instance_name" {
  type        = string
  description = "OPTIONAL override for the Cloud SQL instance name. Empty ('') derives '<project_id>-aifleet-memory' (see locals.tf). Lowercase letters, digits, hyphens only."
  default     = ""
}

variable "memory_db_name" {
  type        = string
  description = "Database name inside the memory instance."
  default     = "aifleet_memory"
}

variable "memory_db_user" {
  type        = string
  description = "Database user the runtime connects as (password is generated into Secret Manager)."
  default     = "aifleet_memory"
}

# --- Harness registry bucket (see registry.tf) -------------------------------
# The weekly sync-harness-registry workflow publishes versioned, harness-native
# rootfs artifacts plus their v2 descriptors and inert non-ECC resources here.
# Terraform CREATES and OWNS the bucket; registry_bucket_name is an optional
# override for a custom globally-unique name.

variable "registry_enabled" {
  type        = bool
  description = "Create the Terraform-managed harness-registry GCS bucket (+ IAM). true creates and owns the bucket; false disables the feature entirely."
  default     = true
}

variable "registry_bucket_name" {
  type        = string
  description = "Fixed name of the harness-registry GCS bucket (NOT derived from project_id). Terraform CREATES this bucket — it is NOT assumed to pre-exist. GCS bucket names are GLOBALLY unique, so override this if the default is already taken. The sync-harness-registry CI workflow uses this same fixed name (REGISTRY_BUCKET repo-var override). Ignored when registry_enabled = false."
  default     = "aifleet-registry"
}

variable "registry_bucket_force_destroy" {
  type        = bool
  description = "Allow `terraform destroy` to delete the registry bucket even if it still holds objects."
  default     = false
}

variable "registry_publisher_member" {
  type        = string
  description = "Optional IAM member (e.g. serviceAccount:gh-deployer@PROJECT.iam.gserviceaccount.com) granted objectAdmin on the registry bucket so the sync-harness-registry CI workflow can push new bundles. Empty = no grant (manage the deployer SA's write access out-of-band)."
  default     = ""
}

# --- Gateway public URL / Firebase auth --------------------------------------

variable "api_base_url" {
  type        = string
  description = "Override the gateway's public base URL (API_BASE_URL). Leave empty to derive Cloud Run's deterministic per-project URL (see locals.tf). Set this if your project uses the legacy hash-style run.app URLs."
  default     = ""
}

# NOTE: the Firebase Web API key is no longer a variable — Terraform reads it
# straight from the managed web app via data.google_firebase_web_app_config (see
# firebase.tf), so no FIREBASE_API_KEY repo var / manual copy is needed.

variable "firebase_auth_domain" {
  type        = string
  description = "Firebase auth domain. Empty = the gateway defaults to <project_id>.firebaseapp.com."
  default     = ""
}

variable "auth_admin_emails" {
  type        = string
  description = "Comma-separated emails granted the ADMIN role at sign-in (bootstrap). Other roles are assigned as Firebase custom claims via services/gateway/scripts/set-user-role.js. Set on the gateway only."
  default     = ""
}

variable "auth_default_role" {
  type        = string
  description = "Role a signed-in user gets before any role claim is assigned: admin | operator | viewer (least-privilege default)."
  default     = "viewer"
}

variable "custom_domain" {
  type        = list(string)
  description = "Custom domain(s) for Firebase Hosting."
  default     = []
}

variable "marketing_custom_domain" {
  type        = string
  description = "Custom domain attached to the marketing Hosting site (<project>-marketing), served from .github/workflows/deploy-www.yml. Empty = domain not attached (DNS still points elsewhere, e.g. the legacy Hostinger FTP host)."
  default     = "www.archagentix.com"
}

variable "secrets_custom_domain" {
  type        = string
  description = "Custom domain attached to the Secret Share Hosting site (<project>-secrets), served from .github/workflows/deploy-secrets.yml. Empty = domain not attached."
  default     = "secrets.archagentix.com"
}
variable "firebase_allowed_domain" {
  type        = string
  description = "Optional: restrict app login to this email domain; empty = any verified user (Google OR Microsoft)."
  default     = ""
}

variable "auth_microsoft_enabled" {
  type        = bool
  description = "Show the 'Continue with Microsoft' button (signInWithPopup, microsoft.com provider). Requires enabling the Microsoft provider in the Firebase console with an Azure app id + secret (console-managed, not in Terraform — the secret cannot be read back). Google stays enabled unless disabled separately."
  default     = false
}

variable "microsoft_tenant" {
  type        = string
  description = "Optional Azure AD tenant for the Microsoft provider: 'common' (any account, the SDK default when empty), 'organizations' (work/school only), or a specific tenant id. A tenant id is PUBLIC (served via /api/auth/config), not a secret."
  default     = ""
}

variable "google_one_tap_client_id" {
  type        = string
  description = "Google OAuth Web client id for the One Tap sign-in prompt (…apps.googleusercontent.com). Create the Web client in the console (Terraform cannot mint it); its value is stored in Secret Manager (google-one-tap-client-id) and injected into the gateway. Empty = the SPA uses the Firebase Google popup only."
  default     = ""
}

variable "labels" {
  type        = map(string)
  description = "Base labels merged onto every labelable resource (for billing cost attribution). Each resource also gets a per-resource `component` label; see locals.common_labels."
  default = {
    app        = "ai-fleet"
    managed-by = "terraform"
  }
}

variable "environment" {
  type        = string
  description = "Deployment environment label (e.g. prod, staging) — added to every resource for billing breakdown by environment."
  default     = "prod"
}

# --- LiteLLM spend reconciliation (billing) ----------------------------------
# The fleet Cloud Run LiteLLM gateway was removed (2026-12). The only surviving
# LiteLLM wiring is the GKE in-cluster deployment (kagent / substrate root): this
# URL lets the billing reconcile Job join that gateway's spend logs to our
# records. Empty disables the litellm leg of the reconciliation.

variable "litellm_url" {
  type        = string
  description = "Optional base URL of the GKE/in-cluster LiteLLM used by billing spend reconciliation; empty disables the litellm leg."
  default     = ""

  validation {
    condition     = trimspace(var.litellm_url) == "" || can(regex("^https?://[^[:space:]]+$", trimspace(var.litellm_url)))
    error_message = "litellm_url must be empty or a full HTTP(S) URL."
  }
}

# -----------------------------------------------------------------------------
# Observability (observability.tf) — off by default; every resource is gated.
# -----------------------------------------------------------------------------

variable "observability_enabled" {
  type        = bool
  description = "Create the log bucket, per-service sinks, log-based metrics and alerting policies. OFF means nothing in observability.tf exists and the Logging/Monitoring APIs stay disabled; ON costs money (user-defined log-based metrics bill as Monitoring custom metrics, the GCS sink bills storage plus writes)."
  default     = false
}

variable "observability_log_services" {
  type        = list(string)
  description = "Cloud Run service names whose revision logs are exported to the log bucket. Empty (the default) uses the *_service_name variables, so a renamed service follows its sink without a second edit; a non-empty list is an explicit override — which then DOES have to be edited when a service is renamed."
  default     = []
}

variable "observability_log_retention_days" {
  type        = number
  description = "Days a log object lives in the export bucket before the lifecycle rule deletes it. This is the durable copy of the money events, so shortening it below a billing cycle makes a disputed debit unanswerable; lengthening it is pure storage cost."
  default     = 400

  validation {
    condition     = var.observability_log_retention_days >= 30 && var.observability_log_retention_days <= 3650
    error_message = "observability_log_retention_days must be between 30 and 3650 days."
  }
}

variable "observability_notification_channels" {
  type        = list(string)
  description = "Cloud Monitoring notification channel resource names (projects/<p>/notificationChannels/<id>) the alert policies address. The provider cannot create channels — email/SMS channels are deprecated upstream, so make a Pub/Sub topic channel by hand and let a subscriber fan out. Empty creates NO alert policy at all, because a policy with no channel reports success while promising nothing."
  default     = []
}

variable "observability_no_route_alert_count" {
  type        = number
  description = "How many unmatched-prefix egress requests in the alert window constitute probing worth waking someone for. One 404 is a mis-set base URL; a burst is somebody testing whether the sidecar forwards anywhere. Route prefixes are never logged verbatim, so the count is all this signal can carry."
  default     = 25

  validation {
    condition     = var.observability_no_route_alert_count >= 1
    error_message = "observability_no_route_alert_count must be at least 1."
  }
}

# -----------------------------------------------------------------------------
# Substrate agent pattern — where the actor control plane is, and who may use it
# -----------------------------------------------------------------------------
# The control plane itself is a different root (deploy/gcp/terraform-substrate-gke).
# This root's whole job for the pattern is to tell its services which address to
# dial and which namespaces they
# are allowed to touch. substrate.tf emits NONE of these as env while
# substrate_url is blank, which is the state the code already calls "not
# configured" (DEFAULT_SUBSTRATE_URL = '' in
# packages/shared-core/src/agent/substrate.js): the pattern stays inert rather
# than half-wired, and a request that asks for it fails up front instead of
# mid-run. An empty by default is also what keeps a shared-stack deployment from
# accidentally naming a namespace it does not own.

variable "substrate_url" {
  type        = string
  description = "gRPC address of the substrate control plane (CreateActor / AssignActor / ListActors). Empty leaves the substrate agent pattern unconfigured."
  default     = ""
}

variable "substrate_ingress_url" {
  type        = string
  description = "Public front door an actor session is reached through (the substrate ingress host). Empty means the deployment derives it from substrate_url; the two differ because the control plane is cluster-internal while actors are addressed from outside."
  default     = ""
}

variable "substrate_atespace" {
  type        = string
  description = "The atespace this deployment pins. A per-tenant stack sets its own; a shared stack normally leaves this empty and uses substrate_atespace_by_org instead, because one deployment that defaults every org into one space is a tenant sharing another tenant's namespace."
  default     = ""

  validation {
    condition     = var.substrate_atespace == "" || can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.substrate_atespace))
    error_message = "substrate_atespace must be a lowercase DNS-label-like name (letters, digits, interior hyphens)."
  }
}

variable "substrate_allowed_atespaces" {
  type        = list(string)
  description = "Atespaces a caller may SELECT. Deliberately empty by default: resolveSubstrateAtespace honors a request-supplied name only when it appears here, so the fail-open behaviour (any name a request guesses) is the thing being switched on, not off."
  default     = []

  validation {
    condition     = alltrue([for name in var.substrate_allowed_atespaces : can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name))])
    error_message = "Every substrate_allowed_atespaces entry must be a lowercase DNS-label-like name."
  }
}

variable "substrate_atespace_by_org" {
  type        = map(string)
  description = "The org→atespace binding table for a deployment fronting several tenants, rendered as `org=space,...`. Keys are organization ids as the product stores them; the init run (org.atespace.bind, then the provisioner) owns writing the real thing, so this is the shared-stack bootstrap, not the source of truth."
  default     = {}

  validation {
    condition = alltrue([
      for org, space in var.substrate_atespace_by_org :
      length(trim(org, " ")) > 0 && can(regex("^[^,=]+$", org)) && can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", space))
    ])
    error_message = "substrate_atespace_by_org needs a non-empty org key with no comma or equals sign, and a lowercase DNS-label-like atespace per entry. The binding reaches the container as one `org=space,...` string, so a separator inside a key splits the pair; parseOrgAtespaces drops anything malformed instead of failing, and a dropped binding is a run that refuses at runtime with no trace of the typo."
  }
}

variable "substrate_worker_pool" {
  type        = string
  description = "Name of the WorkerPool an actor run is scheduled onto, sent as workerSelector {ate.dev/worker-pool = this}. It matches the WorkerPool CR's name (ate-controller labels the pool's pods with it), NOT any node label — and the substrate GKE root creates no WorkerPool: the install workflow does (docs/SUBSTRATE_INTEGRATION.md §5.3), so this must agree with SUBSTRATE_WORKER_POOL there or every actor sits Pending."
  default     = "planner-pool"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.substrate_worker_pool))
    error_message = "substrate_worker_pool must be a lowercase DNS-label-like name; resolveSubstrateWorkerPool rewrites anything else into a guess."
  }
}

variable "substrate_planner_image" {
  type        = string
  description = "Container image an actor workspace is created from (built from deploy/gcp/Dockerfile.substrate-actor). Empty falls back to the per-run image a caller names, which the orchestrator takes from org settings. It is NOT the orchestrator's Cloud Run image: an actor needs the agent toolchain in the image, while the Cloud Run service only serves HTTP."
  default     = ""
}

variable "substrate_timeout_ms" {
  type        = number
  description = "Deadline for one substrate control-plane call, in milliseconds. A worker start is the slow path: it can pull an image."
  default     = 60000

  validation {
    condition     = var.substrate_timeout_ms >= 1000 && var.substrate_timeout_ms <= 900000
    error_message = "substrate_timeout_ms must be between 1000 and 900000 (15 minutes)."
  }
}

variable "substrate_actor_ttl_ms" {
  type        = number
  description = "How long an idle actor is kept warm before it is considered gone, in milliseconds. Raising it costs idle gVisor sandboxes; lowering it makes a slow run look like a dead one."
  default     = 120000

  validation {
    condition     = var.substrate_actor_ttl_ms >= 1000
    error_message = "substrate_actor_ttl_ms must be at least 1000."
  }
}

variable "substrate_jwks_url" {
  type        = string
  description = "JWKS the orchestrator uses to verify a substrate actor's own JWT at POST /internal/plan/run. Empty disables that endpoint (it stays closed unless BOTH substrate_actor_mode and this are set) — which is the safe half-state, since the endpoint accepts a prompt on behalf of an org."
  default     = ""
}

variable "substrate_actor_mode" {
  type        = bool
  description = "Accept actor-originated dispatches on the orchestrator. Paired with substrate_jwks_url: the endpoint refuses to open for a deployment that cannot verify the token it would be trusting."
  default     = false
}

variable "substrate_actor_member" {
  type        = string
  description = "The IAM member a substrate actor invokes the orchestrator as — a Google service account email, or the Workload Identity Federation principal of the cluster identity the actors run under (the same identity SUBSTRATE_TRUST_DOMAIN describes). It is the receiving half of substrate_actor_mode: empty creates no invoker binding, so the router is mounted but nobody can reach it. You cannot open /internal/plan/run without naming WHO may call it."
  default     = ""
}

variable "substrate_actor_jwt_audience" {
  type        = string
  description = "audience a substrate actor JWT must carry to be accepted by the orchestrator's /internal/plan/run. It is whatever the control plane stamps, not a value invented here. One name serves both halves: packages/shared-core/src/agent/substrate-runner.js mints the data-plane token for this audience and packages/shared/src/agent/substrate-actor.js verifies against it, so changing it is a coordinated redeploy, not a per-service edit. Actor mode does not start without it - there is no longer a code-side default to fall back on."
  default     = "substrate-router"
}

variable "substrate_trust_domain" {
  type        = string
  description = "SPIFFE trust domain an actor identity is issued under (the prefix of its JWT sub). The substrate root names it; a mismatch fails verification closed."
  default     = "cluster.local"
}

variable "kagent_enabled" {
  type        = bool
  description = "Admit the kagent backend: without it the gateway answers /api/workflows/kagent/capabilities with enabled:false and every kagent publish returns 503 kagent_not_configured, whatever kagent_api_url says. Two switches rather than one because kagent.js gates on the flag first and on the address second — and because an operator may want the address plumbed into the deployment without the platform writing CRDs to that cluster yet."
  default     = false
}

variable "kagent_api_url" {
  type        = string
  description = "Base URL of the Kubernetes API server hosting the api.kagent.dev CRDs (https://kubernetes.default.svc in-cluster). Empty leaves the backend inert even when kagent_enabled is true; kagent.tf emits both names or neither."
  default     = ""
}

variable "kagent_namespace" {
  type        = string
  description = "Namespace holding the kagent control plane and the agents this platform applies (the upstream install default is 'kagent'). It is a scope, not a per-tenant partition: the adapter's Role must reach only this namespace, or one tenant's publish writes into another's agents."
  default     = "kagent"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.kagent_namespace))
    error_message = "kagent_namespace must be a lowercase DNS-label-like name (letters, digits, interior hyphens)."
  }
}

variable "kagent_token_file" {
  type        = string
  description = "Path to the Kubernetes service-account TOKEN, read from the file the cluster or a mounted Secret version puts there. A path only: the token itself never enters this root's plaintext env maps, a plan, or an agent container's environment. Leave empty inside a cluster, where kagent.js uses its own in-cluster mount."
  default     = ""
}

variable "kagent_ca_file" {
  type        = string
  description = "Path to the PEM that verifies the API server's certificate. Out-of-cluster endpoints need it; an in-cluster deployment gets the same from the mounted SA ca.crt. A path, never the certificate body."
  default     = ""
}

variable "kagent_timeout_ms" {
  type        = number
  description = "Per-request budget for a kagent API call. CRD applies are not slow, so a larger value is a hung cluster discovered late, and a smaller one turns a slow apiserver into a failed publish."
  default     = 15000
}

# --- A2A + Sessions plane (running a workflow lane) --------------------------
# A second endpoint on the same controller: the CRD API above is the Kubernetes
# API server over TLS, this is kagent's own HTTP listener (8083 in-cluster). The
# two are configured separately on purpose — publishing an Agent CR and dialling
# that Agent are different abilities, and a cluster can legitimately have one.

variable "kagent_a2a_url" {
  type        = string
  description = "Base URL of kagent's A2A listener, e.g. http://kagent-controller.kagent.svc.cluster.local:8083. Empty leaves lane execution inert: POST /api/workflows/:id/runs answers 503 kagent_a2a_not_configured and writes no row. A ClusterIP is not reachable from Cloud Run on private nodes, so on a hosted gateway this needs an internal load balancer front or an in-cluster executor — see docs/GCP_DEPLOY.md."
  default     = ""
}

variable "kagent_a2a_mode" {
  type        = string
  description = "How the gateway authenticates to the A2A listener: oidc (the gateway's own Google identity; kagent sees the platform, attribution rides on x-fleet-*), service-account (the mounted Kubernetes token named by kagent_token_file), asserted (mint an UNSIGNED JWT carrying the caller's email — only valid behind a NetworkPolicy that admits the gateway, because kagent's trusted-proxy auth parses this claim WITHOUT verifying its signature), or none (NetworkPolicy is the entire access control). Deliberately has no default: an unset mode must fail closed rather than fall through to unauthenticated calls against a controller that does not check tokens."
  default     = ""

  validation {
    condition     = contains(["", "oidc", "service-account", "asserted", "none"], var.kagent_a2a_mode)
    error_message = "kagent_a2a_mode must be one of oidc, service-account, asserted, none, or empty to leave lane execution inert."
  }
}

variable "kagent_a2a_audience" {
  type        = string
  description = "Audience claim for the oidc mode's Google ID token. A name, not a credential, so it is safe in a plaintext env map; ignored by the other modes."
  default     = ""
}

variable "kagent_a2a_timeout_ms" {
  type        = number
  description = "Per-call budget for an A2A SendMessage. One call is the whole agent turn, so this is minutes — and a timeout is INCONCLUSIVE rather than a failure: the executor observes the task instead of re-sending, which is why an over-large value only delays discovery while a too-small one strands work that is genuinely running upstream."
  default     = 180000
}

variable "environment_init_enabled" {
  type        = bool
  description = "Sign-in opens a durable environment-init run for the caller's org and walks its steps in the background (bind the org's atespace, ask the cluster for it, ensure the dedicated stack). OFF keeps a login free of infrastructure side effects. It is a separate switch from provisioning_enabled because the atespace step is useful on a substrate deployment that is not standing up a whole per-tenant stack — see substrate.tf for why the topic + provisioner must then exist anyway."
  default     = false
}

# --- fleet-bff on Cloud Run (fleet_bff_service.tf) ---------------------------
# The edge leg of the split fleet control plane. Every variable here is inert while
# fleet_bff_enabled is false, which is the default: the fleet BFF runs in the cluster today and
# turning this on is a deliberate, single-variable migration.

variable "fleet_bff_enabled" {
  type        = bool
  description = "Deploy the fleet control-plane BFF as a Cloud Run service (role=edge). OFF — the default — creates nothing in fleet_bff_service.tf, so an existing deployment plans to zero diff. ON requires the substrate root's internal fronts (provisioner, litellm, langfuse, otel, prometheus) and the flexprice root's two, because a Cloud Run instance is off-node and cannot dial a ClusterIP."
  default     = false
}

variable "fleet_bff_service_name" {
  type        = string
  description = "Cloud Run service name, and the Artifact Registry image name it pulls (`<artifact_repo>/<name>:<tag>`). Also the prefix for the sweep Job names."
  default     = "fleet-bff"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,58}$", var.fleet_bff_service_name))
    error_message = "fleet_bff_service_name must be a DNS label (lowercase letters, digits, hyphens)."
  }
}

variable "fleet_bff_image_tag" {
  type        = string
  description = "Tag for the fleet-bff image. Empty falls back to var.image_tag; CI passes the run SHA, which is also what the build step pushed. The BFF image bundles helm + kubectl (deploy/bff/Dockerfile) — the cluster leg that needs them is the in-cluster provisioner, and both legs run this one artifact."
  default     = ""
}

variable "fleet_bff_public_origin" {
  type        = string
  description = "The origin the SPA is served from, and the value the BFF builds facade/callback URLs against (config.publicOrigin). Required when fleet_bff_enabled: config.ts falls back to https://app.fleet.dev, which on a hosted stack would silently mint links to a cluster nobody deployed."
  default     = ""

  validation {
    condition     = trimspace(var.fleet_bff_public_origin) == "" || can(regex("^https://[a-z0-9.-]+(:[0-9]{1,5})?$", trimspace(var.fleet_bff_public_origin)))
    error_message = "fleet_bff_public_origin must be empty or an HTTPS origin with no path, query, or trailing slash."
  }
}

variable "fleet_bff_google_client_id" {
  type        = string
  description = "OAuth Web client id whose ID tokens the BFF verifies. A public audience string, not a credential — that is why it is a plain env here rather than the Secret/google-oauth keyRef the in-cluster Deployment used. Required when fleet_bff_enabled, because config.ts calls it req() and refuses to boot without it."
  default     = ""
}

variable "fleet_bff_auth_project_id" {
  type = string
  # The name is FLEET_AUTH_PROJECT_ID in the container, never FIREBASE_*: see the guard in
  # fleet_bff_service.tf. config.ts reads it into authProjectId (auth/firebase.ts issuer/audience).
  description = "Firebase project id whose ID tokens the edge ALSO accepts (config.authProjectId, emitted as the FLEET_AUTH_PROJECT_ID env), so the platform workspace page can call the edge with its Firebase Bearer. Empty leaves the edge Google-only — byte-identical to before this feature; required when fleet_bff_enabled, because the hosted edge exists to serve that page. Must be DNS-safe to match config.ts's boot-time regex."
  default     = ""

  validation {
    condition     = trimspace(var.fleet_bff_auth_project_id) == "" || can(regex("^[a-z0-9-]{6,30}$", trimspace(var.fleet_bff_auth_project_id)))
    error_message = "fleet_bff_auth_project_id must be empty or a DNS-safe Firebase project id (^[a-z0-9-]{6,30}$), the same shape config.ts refuses to boot without."
  }
}

variable "fleet_bff_allowed_origins" {
  type        = list(string)
  description = "Origins permitted to call the edge cross-origin — the platform site hosting the Fleet page (emitted as the comma-joined FLEET_ALLOWED_ORIGINS env that src/http/cors.ts reads). Empty registers no CORS, which on a hosted edge means no browser can reach it; refused at plan by fleet_bff_service.tf."
  default     = []

  validation {
    condition     = alltrue([for o in var.fleet_bff_allowed_origins : can(regex("^https://[a-z0-9.-]+(:[0-9]{1,5})?$", trimspace(o)))])
    error_message = "Each fleet_bff_allowed_origins entry must be an HTTPS origin with no path, query, or trailing slash."
  }
}

variable "fleet_bff_urls" {
  type        = map(string)
  description = <<-EOT
  Upstream addresses that differ from the in-cluster DNS defaults in fleet-local's config.ts.
  On a hosted stack these are the internal front URLs exported by the substrate and flexprice
  roots (e.g. FLEET_PROVISIONER_URL = http://provisioner.fleet.internal:8080). A name set to ""
  is omitted, so the config.ts default survives; an unknown key is refused by a check in
  fleet_bff_service.tf rather than shipped as an env nobody reads.
  EOT
  default     = {}

  validation {
    condition     = alltrue([for k, v in var.fleet_bff_urls : v == "" || can(regex("^https?://[^[:space:]]+$", v))])
    error_message = "Every fleet_bff_urls value must be empty or an http(s) URL."
  }
}

variable "fleet_bff_config" {
  type        = map(string)
  description = <<-EOT
  Non-secret BFF configuration that has no code default worth trusting on a hosted stack:
  FLEET_SHARED_NAMESPACE, LANGFUSE_PUBLIC_KEY, FLEXPRICE_ENVIRONMENT_ID, FLEXPRICE_PLAN_NAME,
  FLEET_MODELS, DEFAULT_ORG_TOPUP_CREDITS, DEFAULT_PROJECT_BUDGET_CREDITS, FLEET_HITL_TIMEOUT_MIN,
  and the digest-pinned *_RUNTIME_IMAGE entries. This is ConfigMap/fleet-bff-config's role; it is
  a map rather than fifteen variables because the values are operator/release data that changes
  with the model catalog, not infrastructure.
  EOT
  default     = {}

  validation {
    condition     = alltrue([for k in keys(var.fleet_bff_config) : can(regex("^[A-Z][A-Z0-9_]*$", k))])
    error_message = "fleet_bff_config keys must be upper-snake env names."
  }
}

variable "fleet_bff_secret_ids" {
  type        = map(string)
  description = <<-EOT
  ENV name -> Secret Manager id for every credential the edge reads (config.ts's req() set plus
  the optional ones): FLEET_DATABASE_URL, LITELLM_MASTER_KEY, FLEXPRICE_API_KEY,
  LANGFUSE_SECRET_KEY. Terraform CREATES each id empty and grants the edge access; the VERSION is
  seeded out-of-band by the CI secret-staging step, which refuses to generate a third-party key.
  Point a value at an existing platform secret id to share one rather than copying its bytes.
  FLEET_SESSION_SECRET and FLEET_PROVISIONER_TOKEN are absent by design: Terraform mints both.
  EOT
  default = {
    FLEET_DATABASE_URL  = "fleet-database-url"
    LITELLM_MASTER_KEY  = "fleet-litellm-master-key"
    FLEXPRICE_API_KEY   = "fleet-flexprice-api-key"
    LANGFUSE_SECRET_KEY = "fleet-langfuse-secret-key"
  }

  validation {
    condition = alltrue([
      for k, v in var.fleet_bff_secret_ids :
      can(regex("^[A-Z][A-Z0-9_]*$", k)) && can(regex("^[a-z0-9_-]{3,128}$", v))
    ])
    error_message = "fleet_bff_secret_ids keys must be upper-snake env names and values valid Secret Manager ids (lowercase alphanumeric, hyphen, underscore; 3-128 chars)."
  }
}

variable "fleet_bff_secrets_firestore_project" {
  type        = string
  description = "Project hosting the `secret_shares` collection the Credentials tab consumes (BYOK intake). Empty publishes an empty SECRETS_FIRESTORE_PROJECT, which is the off state — it cannot simply be omitted, because config.ts falls back to the GOOGLE_CLOUD_PROJECT that Cloud Run always injects and the tab would then read an ungranted collection in this stack. A value naming ANOTHER project still needs roles/datastore.user granted there by hand — google_project_iam_member cannot cross projects — so this root grants it only when it is this one."
  default     = ""
}

variable "fleet_bff_concurrency" {
  type        = number
  description = "Max concurrent requests per instance. 40 is the ceiling a 2-vCPU gen2 container may carry; the number that matters is concurrent open SSE streams, since one browser chat holds an instance for the length of a turn. A check in fleet_bff_service.tf refuses above 80 without a pg-pool review."
  default     = 40

  validation {
    condition     = var.fleet_bff_concurrency >= 1 && var.fleet_bff_concurrency <= 100
    error_message = "fleet_bff_concurrency must be between 1 and 100 (Cloud Run's gen2 ceiling)."
  }
}

variable "fleet_bff_cpu" {
  type        = string
  description = "vCPU per instance. 2 because the request budget is 40 concurrent and SSE holds each one open; a 1-vCPU instance with 40 open streams spends its time in the Fastify event loop, not in billing math."
  default     = "2"

  validation {
    condition     = contains(["1", "2"], var.fleet_bff_cpu)
    error_message = "fleet_bff_cpu must be 1 or 2 vCPU."
  }
}

variable "fleet_bff_memory" {
  type        = string
  description = "Memory per instance. 1Gi matches the in-cluster Deployment's limit, and is what the pg pool (max 10) plus buffered stream chunks fit inside. 2 vCPU requires at least 1Gi, so the smallest legal value is also the one already proven on kind."
  default     = "1Gi"

  validation {
    condition     = contains(["1Gi", "2Gi", "4Gi"], var.fleet_bff_memory)
    error_message = "fleet_bff_memory must be 1Gi, 2Gi, or 4Gi."
  }
}

variable "fleet_bff_min_instances" {
  type        = number
  description = "Minimum instances. 1 by default: it keeps the postgres pool warm (a scale-from-zero BFF reopens 10 connections on the first request after a quiet period) and removes cold start from the chat page. Set 0 to trade first-byte latency for cost once the sweeps run as Jobs."
  default     = 1

  validation {
    condition     = var.fleet_bff_min_instances >= 0 && var.fleet_bff_min_instances <= 10
    error_message = "fleet_bff_min_instances must be 0-10."
  }
}

variable "fleet_bff_max_instances" {
  type        = number
  description = "Maximum instances. This is a control plane, not a public API: the ceiling bounds pg connections (max_instances x pool 10 against one postgres) far before it bounds throughput, and a fleet whose org count grows gets a bigger database, not more BFF replicas."
  default     = 3

  validation {
    condition     = var.fleet_bff_max_instances >= 1 && var.fleet_bff_max_instances <= 20
    error_message = "fleet_bff_max_instances must be 1-20."
  }
}

variable "fleet_bff_sweep_schedules" {
  type        = map(string)
  description = <<-EOT
  sweep name -> cron, for running the metering, approval-expiry, and Qoder-token sweeps as
  Cloud Run Jobs instead of in-process timers. EMPTY is the default and the dark state: the
  service starts the timers itself (FLEET_SWEEP_MODE=interval), which is correct while it is a
  single instance. Adding any entry flips the service to job mode, so interval and job cannot
  both run from this one variable. Names must be among metering, approvals, qoder-tokens.
  EOT
  default     = {}

  validation {
    condition = alltrue([
      for k, v in var.fleet_bff_sweep_schedules :
      contains(["metering", "approvals", "qoder-tokens"], k) && can(regex("^[0-9*][^ ]*( [^ ]*){4,5}$", trimspace(v)))
    ])
    error_message = "fleet_bff_sweep_schedules keys must be metering, approvals or qoder-tokens, and each value a 5- or 6-field cron expression."
  }
}
