provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

# The cluster belongs to ../terraform-substrate-gke. Read, never managed — the
# same rule terraform-litellm, terraform-flexprice and terraform-observability run
# under: a second owner would fight the first over node pools, and `terraform
# destroy` here must be incapable of taking the substrate control plane down.
data "google_container_cluster" "substrate" {
  count    = var.fleet_enabled ? 1 : 0
  project  = var.project_id
  location = var.zone
  name     = var.cluster_name
}

locals {
  cluster_host  = var.fleet_enabled ? "https://${data.google_container_cluster.substrate[0].endpoint}" : ""
  cluster_ca    = var.fleet_enabled ? base64decode(data.google_container_cluster.substrate[0].master_auth[0].cluster_ca_certificate) : ""
  cluster_token = data.google_client_config.default.access_token

  common_labels = {
    "fleet.dev/managed-by" = "terraform"
    "fleet.dev/component"  = "fleet-bff"
    "fleet.dev/root"       = "terraform-fleet"
  }

  # The same facts in the shape GCP labels accept: a GCP label key may not
  # contain '.', so feeding common_labels to a secret or address is a 400 at
  # apply time. (terraform-litellm/main.tf records it once; every root repeats it
  # deliberately rather than sharing a module.)
  gcp_labels = {
    fleet_dev_managed_by = "terraform"
    fleet_dev_component  = "fleet-bff"
    fleet_dev_root       = "terraform-fleet"
  }

  # The front is opt-in by hostname, the same shape terraform-flexprice/front.tf
  # uses: an empty ingress_hostname keeps address, issuer, certificate, Gateway,
  # routes and the traffic policy at count 0, so the BFF is reachable only inside
  # the cluster. That is the correct first state — publishing a control plane
  # that can re-render a tenant is a decision about exposure, and it should be
  # made after the data plane works.
  fleet_front_enabled = var.fleet_enabled && var.ingress_hostname != ""

  # The in-cluster addresses the BFF dials. Each one is a variable rather than a
  # literal because the repo bans a `remote_state` edge between these roots
  # (../terraform-observability/variables.tf:422-428 states it), so the value is
  # passed, never read — and the
  # default is what the owning root renders today. The two observability entries
  # are the ones that are easy to get wrong: config.ts's own defaults
  # (`prometheus.otel-system`, `opentelemetry-collector.otel-system`) are the KIND
  # namespace and Service names, and on GKE the observability root installs
  # `otel-collector` and `fleet-kps-prometheus` in `telemetry` instead
  # (../terraform-observability/main.tf:121, :137-139). Inheriting the kind
  # default here is not a slow failure — it is a BFF that boots healthy and
  # reports no metrics, because an unresolvable host inside a scrape is silent.
  litellm_url    = var.litellm_url
  flexprice_url  = var.flexprice_api_url
  otlp_endpoint  = var.otlp_endpoint
  prometheus_url = var.prometheus_url

  # The kind ConfigMap is the source of truth, READ at plan time rather than
  # forked into this root — the same reasoning ../terraform-observability/main.tf
  # records for the collector image. fleet-local/deploy/bff/configmap.yaml carries
  # the model catalog, the five runtime image digests and the Qoder grant origins,
  # none of which belong in a second home: a copied literal drifts the day
  # fleet-local moves, and cloud then runs a catalog nobody develops against.
  fleet_local_configmap = yamldecode(file("${path.module}/../../../fleet-local/deploy/bff/configmap.yaml"))

  # What differs on GKE, and only what differs. Every entry here is either a GKE
  # topology fact, a platform identity, or a value whose kind default is wrong
  # for a hosted stack:
  #
  #   * SPA_ROOT = "" — the SPA stays on Firebase Hosting at
  #     platform.archagentix.com. Empty is what config.ts reads as "do not mount
  #     fastifyStatic" (server.ts:55); the image bakes /app/apps/spa/dist, so
  #     leaving the kind value would answer a mistyped /api path with index.html
  #     and a 200.
  #   * PUBLIC_ORIGIN — config.ts defaults to https://app.fleet.dev, which is the
  #     kind/dev origin. It is the BFF's own origin, so it must equal the
  #     hostname this root's Gateway serves.
  #   * LANGFUSE_HOST / LANGFUSE_PUBLIC_KEY — the hosted service is what GKE
  #     defaults to, and `deploy/gcp/terraform-observability` can self-host one with
  #     `langfuse_enabled`; either way the kind ClusterDNS default and the kind
  #     public key are wrong for a deployment that has not made that choice, so
  #     both are inputs. LANGFUSE_SECRET_KEY is req() at boot either way, which is
  #     why the precondition in workload.tf refuses an empty host.
  #   * GOOGLE_CLIENT_ID — a public OAuth audience string, not a credential, which
  #     is why it is plain config here rather than the Secret/google-oauth keyRef
  #     the kind Deployment used. config.ts req()s it, including on the Firebase
  #     path, so an empty value is a pod that refuses to boot.
  #   * FLEET_ALLOWED_ORIGINS — the SPA's origin, which is CROSS-origin from the
  #     BFF. Empty means src/http/cors.ts registers no CORS layer at all and every
  #     browser call fails preflight, which reads as a broken page rather than a
  #     misconfiguration.
  #   * SECRETS_FIRESTORE_PROJECT — emitted even when empty: the code's fallback is
  #     GOOGLE_CLOUD_PROJECT, which Cloud Run injects and a GKE pod does not, so an
  #     absent name silently points the Credentials tab at an ungranted collection.
  fleet_config_overrides = merge(
    {
      SPA_ROOT                    = ""
      PUBLIC_ORIGIN               = "https://${var.ingress_hostname}"
      FLEET_ALLOWED_ORIGINS       = var.allowed_origins
      FLEET_AUTH_PROJECT_ID       = var.auth_project_id
      GOOGLE_CLIENT_ID            = var.google_client_id
      LITELLM_URL                 = local.litellm_url
      FLEXPRICE_API_URL           = local.flexprice_url
      OTEL_EXPORTER_OTLP_ENDPOINT = local.otlp_endpoint
      PROMETHEUS_URL              = local.prometheus_url
      LANGFUSE_HOST               = var.langfuse_host
      LANGFUSE_PUBLIC_KEY         = var.langfuse_public_key
      FLEXPRICE_ENVIRONMENT_ID    = var.flexprice_environment_id
      SECRETS_FIRESTORE_PROJECT   = var.secrets_firestore_project
      # The substrate control plane on this cluster is `ate-setup`'s static manifests, not a
      # helm release, so `helm get values substrate -n ate-system` — what fleet-local/kind
      # reads for the credential-provider's read gate — answers `release: not found` here.
      # The same list is the key `namespace-policy.yaml` of the ConfigMap
      # k8s-credential-provider-namespace-policy in var.substrate_namespace's default
      # namespace, which is what the base ConfigMap leaves unset.
      SUBSTRATE_POLICY_BACKEND = "configmap"
    },
    # Operator escape hatch, applied last so it can correct anything above. Kept
    # as a map rather than a file so `terraform plan` shows the rendered ConfigMap
    # in the diff — a value that only exists in a file is a value nobody reviews.
    var.fleet_config_extra,
  )

  # tostring() because yamldecode infers types and a Kubernetes ConfigMap's data
  # map is string-only: one unquoted number in fleet-local's file would otherwise
  # fail at apply with a type error naming the ConfigMap, not the line.
  fleet_config_data = {
    for key, value in merge(local.fleet_local_configmap.data, local.fleet_config_overrides) :
    key => tostring(value)
  }

  # The shared Postgres the BFF's fleet_control database lives in. Owned by
  # ../terraform-litellm (stores.tf), read here by name — this root never
  # creates, patches or deletes it.
  postgres_full_name = "${var.postgres_name}.${var.shared_stores_namespace}.svc.cluster.local"

  # Same rule terraform-litellm/stores.tf:29-33 records: an empty prefix leaves
  # the bare Docker Hub reference, a set prefix routes the db-init Job's pull
  # through an Artifact Registry mirror so an anonymous Docker Hub throttle on the
  # cluster's shared egress IP cannot fail it.
  postgres_image_ref = var.image_registry_prefix == "" ? var.postgres_image : "${var.image_registry_prefix}/${var.postgres_image}"

  # `fleet_control` is not created by anything else on GKE. initdb only makes
  # POSTGRES_DB (`flexprice`, the role both apps connect as), and the BFF's own
  # migrate() runs schema.sql against a database it assumes exists — its symptom
  # otherwise is a pod crash-looping on connection failure while every other
  # stack looks healthy. The local profile does the same thing by hand
  # (fleet-local/scripts/00-prereqs.sh:79-90).
  #
  # No dedicated `fleet` role is created. The DSN uses the `flexprice` superuser,
  # exactly as fleet-local/scripts/50-bff-spa.sh:39 does on kind, because a second
  # role means a second password with a second rotation path and nothing in the
  # BFF needs less than the superuser it already has locally. Narrowing it is a
  # follow-up, not a prerequisite — see APPLY.md.
  fleet_db_init_script = [
    "set -e",
    "until pg_isready -h \"$PGHOST\" -p \"$PGPORT\" -U \"$PGUSER\" -d \"$PGDATABASE\"; do",
    "  echo \"waiting for postgres at $PGHOST:$PGPORT\"",
    "  sleep 2",
    "done",
    "if psql -Atc \"SELECT 1 FROM pg_database WHERE datname='${var.fleet_database_name}'\" | grep -q '^1$'; then",
    "  echo \"database ${var.fleet_database_name} already exists\"",
    "else",
    "  createdb --host=\"$PGHOST\" --username=\"$PGUSER\" ${var.fleet_database_name}",
    "  echo \"created database ${var.fleet_database_name}\"",
    "fi",
    "psql -Atc \"GRANT ALL PRIVILEGES ON DATABASE ${var.fleet_database_name} TO \\\"$PGUSER\\\"\" >/dev/null",
    "echo \"fleet db-init complete\"",
  ]

  # A finished Job's pod template is immutable and kubectl_manifest cannot force a
  # recreate, so the inputs are hashed into the NAME and ttlSecondsAfterFinished
  # clears the completed one. Same rule terraform-litellm/stores.tf:74-76 records.
  fleet_db_init_hash = substr(sha256("${local.postgres_image_ref}\n${join("\n", local.fleet_db_init_script)}"), 0, 8)
}

provider "kubernetes" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
}

provider "kubectl" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
  load_config_file       = false
}
