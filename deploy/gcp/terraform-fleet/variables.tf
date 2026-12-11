# ---------------------------------------------------------------------------
# Placement and identity
# ---------------------------------------------------------------------------

variable "project_id" {
  type        = string
  description = "GCP project holding the cluster, the Secret Manager containers and the front's static address."
}

variable "region" {
  type        = string
  description = "Region for the front's regional static address. Must match the cluster's region."
  default     = "asia-south1"
}

variable "zone" {
  type = string
  # The cluster data source is read by location, so this must equal the
  # cluster's location, not merely its region.
  description = "The cluster's zone."
  default     = "asia-south1-a"
}

variable "cluster_name" {
  type = string
  # Read, never created. `substrate-multitenant` is the only cluster this repo
  # runs, and reusing it is a decision, not a default: a second cluster would
  # need its own Envoy Gateway, cert-manager and issuer before the BFF's front
  # could Program.
  description = "Existing GKE cluster to install into. Owned by ../terraform-substrate-gke."
  default     = "substrate-multitenant"
}

variable "system_node_pool_name" {
  type = string
  # The front's Envoy pods belong on the ingress pool, not on a workload pool:
  # one Envoy per front with the cluster's other fronts, and a data plane that
  # keeps working when a workload pool is busy or draining. The BFF pins there
  # too: it is the cluster-admin control plane, and an unpinned pod can be
  # scheduled onto the tenant pool and moved by its autoscaling.
  description = "Existing pool that hosts Envoy Gateway data planes and the fleet BFF."
  default     = "substrate-system-node-pool"
}

variable "fleet_enabled" {
  type        = bool
  description = "Build the fleet BFF at all. False renders every resource in this root zero-count, which is how the module stays reviewable before it is real."
  default     = false
}

variable "namespace" {
  type        = string
  description = "Namespace the BFF, its ServiceAccount and (when published) the certificate live in."
  default     = "fleet-system"
}

# ---------------------------------------------------------------------------
# The front
# ---------------------------------------------------------------------------

variable "ingress_hostname" {
  type = string
  # Empty keeps the whole front at count 0: address, issuer, certificate,
  # Gateway, routes and the traffic policy. The BFF is then reachable only
  # inside the cluster, which is the correct first state — this workload holds
  # cluster access and can re-render a tenant, so publishing it is a decision
  # about exposure and should be made after the data plane works.
  #
  # It also becomes PUBLIC_ORIGIN, which is why an empty value cannot simply
  # fall back to config.ts's https://app.fleet.dev default.
  description = "Hostname the BFF is published on, e.g. fleet.archagentix.com. Empty keeps the front dark."
  default     = ""
}

variable "cert_email" {
  type        = string
  description = "ACME account contact for this front's Issuer. Let's Encrypt expiry notices go here."
  default     = ""
}

variable "static_ip_name" {
  type        = string
  description = "Name of the regional static address the front's Envoy Service is pinned to. Create the A record for var.ingress_hostname at its address."
  default     = "fleet-bff-ip"
}

# ---------------------------------------------------------------------------
# The image
# ---------------------------------------------------------------------------

variable "image_repository" {
  type = string
  # CI already builds and pushes this image — the `fleet_reconcile` job's
  # "Build + push the fleet-bff image" step in .github/workflows/deploy.yml, which
  # builds `fleet-local/deploy/bff/Dockerfile` from the `fleet-local` context into
  # the `ai-fleet` Artifact Registry repository, tagged with the full commit SHA.
  # Cited by job and step rather than by line: the workflow above it moves on every
  # unrelated edit, and a stale line number here is a claim nobody checks.
  description = "Artifact Registry repository holding the fleet-bff image, without the package, tag or digest — image_name supplies the package."
  default     = ""
}

variable "artifact_repo" {
  type = string
  # Read, never created: the same job creates it on first push (its build step
  # describes-then-creates the repository before `docker push`). Named here only so
  # iam.tf can grant the node pool's service account read on it.
  description = "Artifact Registry repository CI pushes fleet-bff into."
  default     = "ai-fleet"
}

variable "image_name" {
  type = string
  # The package path WITHIN image_repository. AR stores an image at
  # `<registry>/<repo>/<package>`, so a repository on its own names no image and the
  # kubelet's complaint is a plain ErrImagePull.
  description = "Artifact Registry package CI builds fleet-bff under, appended to image_repository."
  default     = "fleet-bff"
}

variable "image_tag" {
  type        = string
  description = "Tag CI pushed. Ignored when image_digest is set, because a digest is the immutable reference and a tag is not."
  default     = ""
}

variable "image_digest" {
  type = string
  # Preferred over the tag: the BFF is the one workload here that holds cluster
  # access, so "which bytes" should not be a question a mutable tag can answer
  # differently after a re-push.
  description = "Immutable digest of the fleet-bff image, e.g. sha256:.... Wins over image_tag when set."
  default     = ""
}

# ---------------------------------------------------------------------------
# Platform identity — the values that make this stack THIS platform's
# ---------------------------------------------------------------------------

variable "google_client_id" {
  type = string
  # A public OAuth audience string, not a credential — that is why it is plain
  # config rather than the Secret/google-oauth keyRef the kind Deployment used.
  # config.ts req()s it, so an empty value is a pod that refuses to boot.
  description = "OAuth Web client id whose ID tokens the BFF verifies."
  default     = ""
}

variable "auth_project_id" {
  type = string
  # The STS project id (issuer https://securetoken.google.com/<id>, audience
  # <id>), never the Firebase web config — hence this name and not a FIREBASE_*
  # one. The platform workspace authenticates via Firebase and sends a Firebase
  # ID token, and src/auth/plugin.ts only tries the Firebase verifier when this
  # is set, so leaving it empty silently reduces the stack to Google-only auth.
  description = "GCP/Firebase project whose ID tokens the BFF also accepts. Must be exactly the platform's Firebase projectId."
  default     = ""
}

variable "allowed_origins" {
  type = string
  # The SPA is on a DIFFERENT origin (platform.archagentix.com), so this is the
  # cross-origin path, unchanged from the Cloud Run edge: Bearer-only,
  # credentials:'omit', and request.fleetSessionToken as the fallback. Empty
  # registers no CORS layer at all and every browser call fails preflight.
  description = "Comma-separated browser origins allowed to call this API cross-origin. The platform SPA's origin."
  default     = ""
}

variable "langfuse_host" {
  type = string
  # Required rather than defaulted, because the two shapes this fleet can run are
  # two different addresses: the hosted service's HTTPS origin, or the in-cluster
  # release `deploy/gcp/terraform-observability` installs (`langfuse_public_base_url`
  # from that root, which resolves for this workload because it runs on the same
  # cluster). config.ts's ClusterDNS default resolves to nothing unless that install
  # exists, and a trace sink that resolves to nothing is silent.
  # LANGFUSE_SECRET_KEY is req() regardless, which is why an empty host is
  # refused rather than inherited.
  description = "Base URL of the Langfuse this stack traces to: the hosted HTTPS origin, or terraform-observability's in-cluster address when langfuse_enabled is on there."
  default     = ""
}

variable "langfuse_public_key" {
  type        = string
  description = "Public key of the Langfuse project this stack writes to — the `langfuse-public-key` container's value, whether the project is hosted or the self-hosted release. The kind default (pk-lf-fleet-local) belongs to neither."
  default     = ""
}

variable "flexprice_environment_id" {
  type = string
  # The kind ConfigMap carries a placeholder that fleet-local/scripts/
  # seed-flexprice.sh patches per database. On GKE the real value is the CI
  # variable FLEXPRICE_ENVIRONMENT_ID that the platform root threads
  # (.github/workflows/deploy.yml:736). NOT the litellm-fleet-secrets blob: it
  # holds the all-zeros placeholder, so reading it there yields a shape that
  # validates and bills into nothing.
  description = "FlexPrice environment UUID this stack bills into."
  default     = ""

  validation {
    condition = (
      var.flexprice_environment_id == ""
      || (
        can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.flexprice_environment_id))
        && lower(var.flexprice_environment_id) != "00000000-0000-0000-0000-000000000000"
      )
    )
    error_message = "flexprice_environment_id must be empty or a real UUID — the all-zeros placeholder passes the shape but names no environment."
  }
}

variable "secrets_firestore_project" {
  type = string
  # The BYOK drop box the Credentials tab consumes. Empty is a real state — the
  # tab reports "not configured" rather than a permission error. A project OTHER
  # than this one needs roles/datastore.user granted there by hand, because
  # google_project_iam_member cannot cross projects (iam.tf).
  description = "Project hosting the secret_shares Firestore collection. Empty leaves the Credentials tab inert."
  default     = ""
}

variable "fleet_config_extra" {
  type        = map(string)
  description = "Extra non-secret ConfigMap keys, applied over both fleet-local's ConfigMap and this root's GKE overrides. For values this root cannot know."
  default     = {}
}

# ---------------------------------------------------------------------------
# The services the BFF dials. Passed, never read — the repo bans a
# `remote_state` edge between these roots, so each default is what the owning
# root renders today and a rename there is a coordinated change here.
# ---------------------------------------------------------------------------

variable "litellm_url" {
  type        = string
  description = "In-cluster LiteLLM admin/model endpoint. Owned by ../terraform-litellm."
  default     = "http://litellm.litellm.svc.cluster.local:4000"
}

variable "flexprice_api_url" {
  type        = string
  description = "In-cluster FlexPrice API. Owned by ../terraform-flexprice."
  default     = "http://flexprice-api.flexprice.svc.cluster.local"
}

variable "otlp_endpoint" {
  type = string
  # NOT config.ts's default (opentelemetry-collector.otel-system): that is the
  # kind namespace and Service name. On GKE the observability root installs
  # `otel-collector` in `telemetry` (../terraform-observability/main.tf:121).
  description = "In-cluster OTLP/HTTP endpoint of the collector. Owned by ../terraform-observability."
  default     = "http://otel-collector.telemetry.svc.cluster.local:4318"
}

variable "prometheus_url" {
  type = string
  # Same trap as otlp_endpoint, and worse: config.ts's default names a Service
  # that never exists on GKE, and an unresolvable scrape target is a missing
  # series rather than an error. The real one is built from the
  # kube-prometheus-stack release name (main.tf:137-139).
  description = "In-cluster Prometheus query endpoint. Owned by ../terraform-observability."
  default     = "http://fleet-kps-prometheus.telemetry.svc.cluster.local:9090"
}

# ---------------------------------------------------------------------------
# The shared Postgres. Owned by ../terraform-litellm; read here by name only.
# ---------------------------------------------------------------------------

variable "shared_stores_namespace" {
  type        = string
  description = "Namespace the shared Postgres and its credentials Secret live in."
  default     = "shared-stores"
}

variable "postgres_name" {
  type        = string
  description = "Name of the shared Postgres StatefulSet and Service."
  default     = "fleet-postgres"
}

variable "postgres_user" {
  type        = string
  description = "Postgres superuser role, created by initdb. The fleet_control DSN connects as this role."
  default     = "flexprice"
}

variable "postgres_image" {
  type        = string
  description = "Postgres image for the db-init Job. Keep it at the version the shared instance runs."
  default     = "postgres:15.3"
}

variable "postgres_password_secret_name" {
  type        = string
  description = "Kubernetes Secret holding the shared Postgres password, as `postgres-password`."
  default     = "shared-postgres-credentials"
}

variable "postgres_password_secret_key" {
  type        = string
  description = "Key within the Postgres Secret. Must match the key CI's mirror writes."
  default     = "postgres-password"
}

variable "image_registry_prefix" {
  type        = string
  description = "Registry prefix that replaces docker.io for the db-init Job's image. Empty keeps the upstream reference."
  default     = ""
}

variable "fleet_database_name" {
  type        = string
  description = "Database the BFF's migrate() runs schema.sql against. Created by db_init.tf; nothing else creates it."
  default     = "fleet_control"
}

# ---------------------------------------------------------------------------
# Secrets. Terraform renders Secret Manager NAMES only — see secrets.tf.
# ---------------------------------------------------------------------------

variable "fleet_database_url_secret_id" {
  type = string
  # The whole DSN, seeded out-of-band. It is not composed here because the
  # password lives in another root's container and composing it would put a
  # database password into this root's state.
  description = "Secret Manager container holding the fleet_control DSN."
  default     = "fleet-database-url"
}

variable "fleet_session_secret_id" {
  type        = string
  description = "Secret Manager container holding the session signing key. Ownerless, so Terraform mints it."
  default     = "fleet-session-secret"
}

variable "shared_secret_ids" {
  type = map(string)
  # The four third-party values the BFF req()s, as `<k8s Secret key> = <Secret
  # Manager id>`. This root READS them; it must not create a second container for
  # any of them, because one credential with two containers is two rotation paths
  # and one audit gap.
  description = "Secret Manager ids for the third-party values the BFF reads, keyed by the fleet-bff-env key they fill."
  default = {
    LITELLM_MASTER_KEY  = "litellm-masterkey"
    FLEXPRICE_API_KEY   = "litellm-fleet-secrets"
    LANGFUSE_SECRET_KEY = "langfuse-secret-key"
  }
}
