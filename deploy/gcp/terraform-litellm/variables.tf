# -----------------------------------------------------------------------------
# Inputs. Anything that decides WHAT runs is a variable; anything that only
# names an object has a default here and is left alone, because a renamed
# Secret, StorageClass or Service is a destroy-and-recreate of a database,
# not a preference.
# -----------------------------------------------------------------------------

variable "project_id" {
  type        = string
  description = "GCP project hosting the cluster, Artifact Registry and Secret Manager."
}

variable "region" {
  type        = string
  description = "Region for the state bucket. Storage is zonal, so this is not where the pods run — see var.zone."
  default     = "asia-south1"
}

variable "zone" {
  type        = string
  description = "The cluster's zone. The node pool and every PersistentDisk are zonal, so this must equal the cluster's location, not the region."
  default     = "asia-south1-a"
}

variable "cluster_name" {
  type = string
  # Read, never created. `substrate-multitenant` is the only cluster this repo
  # runs, and reusing it is a decision, not a default: LiteLLM needs the same
  # Envoy Gateway, cert-manager and node SA that the substrate root builds.
  description = "Existing GKE cluster to install into. Owned by ../terraform-substrate-gke."
  default     = "substrate-multitenant"
}

variable "litellm_enabled" {
  type = bool
  # The gate renders every k8s/helm resource in this root zero-count. It also
  # gates the cluster data source in main.tf: with the root disabled there is no
  # reason to require the cluster to exist, and a plan of a disabled module must
  # not fail on a missing cluster.
  description = "Build the LiteLLM gateway and the shared Postgres at all. False makes this root a no-op."
  default     = true
}

variable "namespace" {
  type = string
  # Not merely cosmetic: agentgateway.tf's default upstream, the kagent
  # ModelConfig api_base, and deploy/gcp/kagent-litellm-tenant.test.js all spell
  # `http://litellm.litellm.svc.cluster.local:4000/v1`. The release name, the
  # chart's nameOverride, and this namespace jointly produce that FQDN, so
  # changing any of the three silently breaks every consumer that hardcodes it.
  description = "Namespace for the LiteLLM release. The Service FQDN must stay litellm.litellm.svc.cluster.local."
  default     = "litellm"
}

variable "shared_stores_namespace" {
  type = string
  # The shared Postgres lives OUTSIDE var.namespace on purpose. terraform-flexprice
  # is a different root with a different lifecycle: a `terraform destroy` of this
  # root, or a re-install of the flexprice stack, must not be able to take the
  # database down with it. The namespace is the ownership boundary that expresses
  # that, and both roots reach the same Service through its FQDN.
  description = "Namespace hosting fleet-postgres, the database shared by LiteLLM and FlexPrice."
  default     = "shared-stores"
}

# --- Supply chain -------------------------------------------------------------
# Unlike FlexPrice, LiteLLM's artifacts are publicly pullable: the chart answers
# on `oci://ghcr.io/berriai/litellm-helm` and the proxy image on
# `ghcr.io/berriai/litellm` — the chart's own default `image.repository`, which is
# what the local kind install pulls (fleet-local/scripts/setup/s03-litellm.sh).
# Not docker.io/berriai/litellm: an anonymous Docker Hub pull is refused outright
# from a CI runner, while GHCR answers without credentials. The cloud therefore
# installs the upstream chart directly — there is no staging step and no
# `+fleet.N` version. The proxy image is republished into Artifact Registry,
# though, because the upstream tag `lts` is a moving pointer: a re-apply must not
# be able to silently change the binary that was probed.

variable "chart_repository" {
  type = string
  # The OCI *repository*, not the chart path: the helm provider composes
  # `<repository>/<chart>:<version>`, so `oci://ghcr.io/berriai/litellm-helm` here
  # would ask for litellm-helm/litellm-helm. The two joined are the exact string
  # s03-litellm.sh installs, and the parity test asserts that composition.
  description = "OCI repository of the upstream LiteLLM Helm chart."
  default     = "oci://ghcr.io/berriai"
}

variable "chart_name" {
  type        = string
  description = "Chart name within var.chart_repository."
  default     = "litellm-helm"
}

variable "chart_version" {
  type = string
  # Exact pin, and it must equal the literal that s03-litellm.sh installs:
  # the local and cloud stacks render the same templates, which is the parity
  # claim in docs/LITELLM_LOCAL_TO_GKE.md. deploy/gcp/litellm-infra.test.js
  # asserts the two strings are identical. A range here would let Helm pick a
  # template set no one measured.
  description = "Exact upstream chart version. Must match the version pinned in fleet-local/scripts/setup/s03-litellm.sh."
  default     = "1.109.1"
  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+[0-9A-Za-z+.\\-]*$", var.chart_version))
    error_message = "chart_version must be an exact SemVer (optionally with a build suffix), not a range."
  }
}

variable "image_repo" {
  type = string
  # Artifact Registry (DOCKER), because a litellm-helm render cannot pin a
  # digest: templates/deployment.yaml composes `image: <repository>:<tag>` and
  # the chart's values expose no image.digest key. So the pinning happens on the
  # artifact instead — CI resolves the upstream `lts` tag to its digest,
  # re-pushes those exact bytes into this repo under a content-derived tag, and
  # var.image_tag names that tag. The pod then runs an immutable reference by
  # construction rather than by luck.
  description = "Artifact Registry (DOCKER) repository the LiteLLM proxy image is mirrored into."
  default     = "litellm-app"
}

variable "image_registry_prefix" {
  type = string
  # Host prefix for the third-party images this root pulls (postgres). Empty keeps
  # the upstream reference; a Docker-mount or mirror repo in the same region routes
  # the pull through Artifact Registry, which is what stops an anonymous Docker Hub
  # throttle from failing a rollout on the cluster's shared egress IP. The same
  # value terraform-flexprice exposes, for the same reason — fleet-postgres must not
  # resolve to a different image than the one the flexprice stack expects.
  description = "Registry prefix that replaces docker.io for infrastructure images. Empty keeps upstream references."
  default     = ""
  validation {
    condition     = var.image_registry_prefix == "" || can(regex("^[a-z0-9.\\-]+(/[a-z0-9\\-]+)*$", var.image_registry_prefix))
    error_message = "image_registry_prefix must be empty or a registry host (optionally with path segments) and no trailing slash."
  }
}

variable "image_repository" {
  type        = string
  description = "Repository the proxy image is mirrored into, or a full upstream URL for a plan that has not mirrored yet. Empty means derive `<region>-docker.pkg.dev/<project>/<image_repo>/litellm`."
  default     = ""
}

variable "image_tag" {
  type = string
  # Fleet-local's values-base.yaml pins the `lts` channel, so that is the default
  # here too: a plan of this root and a `helm get values` of the kind cluster name
  # the same channel. It is a MOVING pointer, which is exactly why CI never applies
  # with it — the mirror step resolves it to a digest and passes a content-derived
  # tag, because litellm-helm has no image.digest key to pin through (main.tf).
  # Leaving the default in place is also the honest reading of an empty value: the
  # chart's own fallback is `.Chart.AppVersion`, a different build, so "" would not
  # mean "upstream default channel" here — it would mean an unrelated tag.
  description = "Tag of the proxy image. CI overrides this with a content-derived tag from the Artifact Registry mirror; the default matches the fleet-local channel and is only acceptable for a plan."
  default     = "lts"
  validation {
    condition     = can(regex("^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$", var.image_tag))
    error_message = "image_tag must be a single OCI tag (no registry host, no digest, no slash)."
  }
}

# --- Placement --------------------------------------------------------------

variable "node_pool_name" {
  type = string
  # Deliberately NOT one of the names .github/workflows/substrate-cluster-power.yml
  # parks. The substrate pools sleep at 03:00; a parked pool cannot serve the
  # shared Postgres that the FlexPrice migration Job and the LiteLLM proxy both
  # dial, and the StatefulSets here have no placement anywhere else.
  # deploy/gcp/litellm-infra.test.js asserts this name is absent from that
  # workflow's pool variables.
  description = "Dedicated node pool. Must never be named by the substrate power workflow's SUBSTRATE_NODE_POOL / SUBSTRATE_SYSTEM_NODE_POOL."
  default     = "litellm-pool"
}

variable "node_machine_type" {
  type        = string
  description = "Machine type for the pool. The proxy is memory-bound (it buffers streaming responses) and the Postgres is metadata-scale, so 4 vCPU / 16 GiB is headroom rather than a requirement."
  default     = "e2-standard-4"
}

variable "node_min_count" {
  type = number
  # 1, not 0 — the same argument terraform-flexprice records: a parked pool
  # leaves the shared StatefulSet unschedulable, and `atomic` then fails the
  # apply with nothing inspectable left in-cluster.
  description = "Minimum nodes. Below 1 the shared Postgres and the proxy have no pool to land on."
  default     = 1
  validation {
    condition     = var.node_min_count >= 1
    error_message = "node_min_count must be at least 1: fleet-postgres has no other pool to schedule onto."
  }
}

variable "node_max_count" {
  type        = number
  description = "Maximum nodes for the autoscaler. Kept small: one zonal pool with Retain volumes does not gain anything from spreading."
  default     = 3
}

variable "node_disk_gb" {
  type        = number
  description = "Boot disk size for pool nodes. Image cache lives here; the data lives in the PVC."
  default     = 100
}

variable "node_disk_type" {
  type = string
  # Unset, this field makes GKE boot nodes on pd-balanced, which the regional
  # SSD_TOTAL_GB quota (500 here, ~498 spent) accounts for — leaving no headroom
  # for a SURGE node, so a config change to this pool can fail with
  # QUOTA_EXCEEDED before it ever applies. node_pool.tf holds the full record.
  # pd-standard is counted by DISKS_TOTAL_GB (4096) instead, and
  # hyperdisk-balanced by neither; both are offered, nothing else is. Changing
  # the value recreates the pool (the field is ForceNew), which the Retain PVs
  # survive: their disks are independent resources.
  description = "Boot disk type for pool nodes. Must not be an SSD_TOTAL_GB-accounted tier."
  default     = "pd-standard"

  validation {
    condition     = contains(["pd-standard", "hyperdisk-balanced"], var.node_disk_type)
    error_message = "Use pd-standard or hyperdisk-balanced; pd-balanced and pd-ssd boot disks count against the exhausted regional SSD_TOTAL_GB quota."
  }
}

# --- Shared Postgres --------------------------------------------------------
# This root OWNS the database that FlexPrice also uses. The flexprice chart's
# own postgres is disabled (values mode: postgres.external.enabled=true) and
# pointed here, so there is one metadata Postgres for both apps rather than a
# per-app instance with two rotation paths. Both consumers reference
# fleet-postgres.<shared_stores_namespace>.svc.cluster.local, so a change to the
# name or namespace must be applied to terraform-flexprice's var.postgres_host
# in the same commit — deploy/gcp/litellm-infra.test.js pins that agreement.

variable "postgres_name" {
  type = string
  # The Service name is part of the FQDN both other roots hardcode; renaming it
  # is a coordinated three-root change, not a preference.
  description = "Name of the shared Postgres StatefulSet and Service."
  default     = "fleet-postgres"
}

variable "postgres_image" {
  type = string
  # Pinned to the exact version the local stack and the flexprice chart both run
  # (deploy/flexprice/helm/values-kind.yaml infra image, postgres:15.3). Two
  # applications sharing a cluster is where a minor-version skew stops being
  # theoretical, so the image tag is one value rather than two.
  description = "Postgres image reference for the shared instance. Keep it at the version the FlexPrice chart defaults to."
  default     = "postgres:15.3"
}

variable "postgres_user" {
  type = string
  # The initdb superuser. The local stack created FlexPrice's role as `flexprice`
  # (scripts/flexprice-provision.js / .env POSTGRES_USER), so the shared instance
  # keeps that name and both apps connect as it; renaming it after first install
  # means re-granting inside the database, not just re-rendering a manifest.
  description = "Postgres superuser role, created by initdb. FlexPrice and LiteLLM both connect as this role."
  default     = "flexprice"
}

variable "postgres_size" {
  type = string
  # 20Gi, not the 5Gi that terraform-flexprice sizes the single-app instance
  # with: this one now holds the FlexPrice metadata AND the LiteLLM spend-log
  # tables (LiteLLM writes a row per request when table copying is on), and a
  # zonal pd-ssd PVC is expand-only in place, so starting larger is free.
  description = "PersistentVolumeClaim size for the shared Postgres data volume."
  default     = "20Gi"
}

variable "postgres_storage_class" {
  type = string
  # Terraform-owned here, unlike terraform-flexprice where the chart creates its
  # class. The flexprice chart only renders that StorageClass inside its own
  # postgres template, which is exactly the template being disabled; and a
  # hand-rolled StatefulSet needs a class that already exists. One owner, one
  # declaration.
  description = "StorageClass for the shared Postgres volume, created by this root."
  default     = "fleet-retained"
  validation {
    condition     = can(regex("^[a-z0-9.\\-]+$", var.postgres_storage_class))
    error_message = "postgres_storage_class must be a lowercase DNS-label-compatible name."
  }
}

variable "postgres_password_secret_name" {
  type = string
  # The Kubernetes Secret that CI mirrors from Secret Manager. Its name is
  # shared-stores-scoped so the flexprice root (which needs the same password for
  # the `postgres-password` key of flexprice-secrets) reads the SM container
  # rather than copying the Secret across namespaces.
  description = "Kubernetes Secret holding the shared Postgres password, as `postgres-password`."
  default     = "shared-postgres-credentials"
}

variable "postgres_password_secret_key" {
  type        = string
  description = "Key within the Postgres Secret. Must match the key that CI's secret mirror writes; the flexprice chart's postgresPasswordSecretKey reads the same name."
  default     = "postgres-password"
}

# --- LiteLLM secrets --------------------------------------------------------

variable "masterkey_secret_name" {
  type = string
  # The chart skips creating `secret-masterkey` when masterkeySecretName is set,
  # which is what keeps the master key out of Terraform state: a key Terraform
  # mints is a key whose rotation is a plan (the same rule
  # ../terraform-flexprice/README.md records for the plane keys). CI mirrors it
  # from Secret Manager into this name.
  description = "Pre-created Kubernetes Secret holding the LiteLLM master key."
  default     = "litellm-masterkey"
}

variable "masterkey_secret_key" {
  type        = string
  description = "Key within the master-key Secret."
  default     = "masterkey"
}

variable "fleet_secrets_secret_name" {
  type = string
  # The provider credentials (openrouter / anthropic / langfuse). Its CONTENTS
  # are an operator decision recorded per org in the settings vault; this root
  # only declares the name so the deployment mounts it. The local twin also lists
  # `litellm-fleet-admin`, and this one deliberately does not — see README.
  description = "Pre-created Secret referenced by values envVars-driven os.environ lookups."
  default     = "litellm-fleet-secrets"
}

variable "langfuse_keys_secret_name" {
  type = string
  # The Kubernetes Secret the chart mounts (values/litellm/base.yaml's
  # environmentSecrets, and helm.tf's enabled branch). Its NAME is a contract with
  # fleet-local/scripts/verify-e2e.sh, which reads that literal; its SOURCE is not —
  # CI fills it from the root stack's `langfuse_secret_ids` containers rather than a
  # `litellm-langfuse-keys` Secret Manager container, so one pair has one home.
  description = "Pre-created Secret with the Langfuse public/secret pair that the callbacks read."
  default     = "litellm-langfuse-keys"
}

variable "langfuse_secret_ids" {
  type = map(string)
  # `<key> = <secret id>`: the Secret Manager containers CI reads to fill
  # var.langfuse_keys_secret_name. These belong to ../terraform (its
  # `extra_secret_ids` default creates them empty); this root only reads them, which
  # is why there is no matching google_secret_manager_secret resource and no extra
  # IAM below. Re-pointing a stack at dedicated containers is a values change here,
  # not an edit to secrets.tf.
  description = "Secret Manager containers holding the Langfuse pair, owned by the root stack."
  default = {
    LANGFUSE_PUBLIC_KEY = "langfuse-public-key"
    LANGFUSE_SECRET_KEY = "langfuse-secret-key"
  }
}

variable "langfuse_enabled" {
  type = bool
  # The local stack patches the langfuse callback in only when
  # `deploy/litellm/langfuse/` is configured (s03's conditional re-patch). The
  # cloud mirrors that: the values overlay adds the callback and the env pair
  # only when this is on, so a stack without Langfuse does not render a hook
  # that fails on every request.
  description = "Wire the langfuse custom callback and its key Secret into the proxy."
  default     = false
}

variable "langfuse_host" {
  type = string
  # No in-cluster default exists on GKE. This root does not install Langfuse, and
  # nothing in deploy/gcp creates `langfuse-web.langfuse.svc.cluster.local` — that
  # FQDN is the kind cluster's Service (fleet-local/deploy/langfuse/). Guessing it
  # was worse than refusing: the callback swallows the connect failure, so the proxy
  # reported healthy and every trace was dropped in silence. So an operator turning
  # langfuse_enabled on MUST set this to a URL that resolves from the pod (a hosted
  # Langfuse, or a Langfuse installed by some root outside this repo), and
  # helm.tf's precondition fails the plan when it is empty.
  description = "Langfuse base URL for the callback. Required, with no default, when langfuse_enabled is true."
  default     = ""
}
