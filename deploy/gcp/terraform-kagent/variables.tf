# ---------------------------------------------------------------------------
# Inputs. Every default here is the value this fleet actually runs, and
# deploy/gcp/kagent-infra.test.js asserts that terraform.tfvars.example restates
# each pinned one identically (the velero/litellm rule) — so a default changed
# without the example, or the example without the parity doc, fails the build.
# ---------------------------------------------------------------------------

variable "project_id" {
  description = "The GCP project hosting the substrate cluster. Same project as ../terraform-substrate-gke."
  type        = string
}

variable "region" {
  description = "GCP region for the provider. The cluster itself is zonal; this only scopes the provider."
  type        = string
  default     = "asia-south1"
}

variable "zone" {
  description = "The cluster location, passed to the cluster data source. ../terraform-substrate-gke runs a zonal cluster, so a region here would 404."
  type        = string
  default     = "asia-south1-a"
}

variable "cluster_name" {
  description = "The substrate cluster, read (never managed) from ../terraform-substrate-gke."
  type        = string
  default     = "substrate-multitenant"
}

# ---------------------------------------------------------------------------
# The master switch.
# ---------------------------------------------------------------------------

variable "kagent_enabled" {
  description = <<-EOT
    false creates nothing at all, which is what keeps an opt-out deployment
    byte-identical (the wording terraform-observability/variables.tf:36-39 uses
    for the same reason). Turning this on installs the kagent platform; it does
    NOT turn on the app's kagent backend: `KAGENT_ENABLED` is the Cloud Run
    root's variable (docs/GCP_DEPLOY.md:456-536), and the `kagent` namespace this
    root creates is the platform ../terraform-substrate-gke's `kagent_rbac.tf`
    publishes INTO: that root's Roles bind per tenant atespace, and the name of
    this namespace reaches them only through that root's `kagent_publisher_namespaces`
    list — which `gke_reconcile` composes from the repository variable
    `KAGENT_PUBLISHER_NAMESPACES`, so the name of this namespace is an operator
    input over there, not an output of this root. All three roots must agree or the feature reads enabled and answers 503.
    APPLY.md §1 is that ordering.
  EOT
  type        = bool
  default     = false
}

variable "namespace" {
  description = <<-EOT
    The kagent namespace. This name is load-bearing across roots, so it is one
    variable rather than a literal: it must equal `var.kagent_namespace` in
    ../terraform-observability, whose collector scrapes `kagent-ui` here as a
    guest (its variables.tf:336-340), the app root's `var.kagent_namespace` ->
    `KAGENT_NAMESPACE` (deploy/gcp/terraform/kagent.tf:59, default per
    docs/GCP_DEPLOY.md:469), and — only if the app publishes into it — one entry of
    ../terraform-substrate-gke's `kagent_publisher_namespaces` — a list CI builds
    from the repository variable `KAGENT_PUBLISHER_NAMESPACES`
    (.github/workflows/deploy.yml:1564-1567), not a value this root can export.
    deploy/gcp/kagent-infra.test.js pins the first three. A namespace the publish
    RBAC names that no root creates is the exact failure
    docs/GCP_DEPLOY.md:547-550 warns about.
  EOT
  type        = string
  default     = "kagent"

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$", var.namespace))
    error_message = "Must be a valid DNS-1123 label."
  }
}

# ---------------------------------------------------------------------------
# Placement.
# ---------------------------------------------------------------------------

variable "node_pool_name" {
  description = <<-EOT
    Pool for the kagent control-plane pods (controller, ui, built-in tools).
    Must be an UNTAINTED pool: this root declares no tolerations anywhere, so
    pointing at `flexprice-pool` / `litellm-pool` / `observability-node-pool`
    (each `fleet.dev/dedicated:NoSchedule`) yields a Pending pod that `atomic`
    rolls back at 900s without saying why — the same warning
    ../terraform-velero/variables.tf:55-59 carries for the same reason, and for
    the same reason `kagent-infra.test.js` asserts the absence of tolerations
    rather than trusting this comment.
  EOT
  type        = string
  default     = "substrate-system-node-pool"
}

variable "worker_node_pool_name" {
  description = <<-EOT
    Pool for the kagent WorkerPool's worker pods — a DIFFERENT pool from the
    control plane, and not a placement preference: `substrate-worker-pool` is the
    one carrying `ate.dev/sandboxClass=gvisor:NoSchedule`
    (../terraform-substrate-gke/substrate.tf:185-189) and running atelet, which is
    the DaemonSet that actually creates the gVisor sandboxes. On the untainted
    system pool the workers would schedule onto nodes with no atelet and the
    Harness would hang waiting for a sandbox.
    No toleration is declared here even though the pool IS tainted: the substrate
    controller injects the `ate.dev/sandboxClass` toleration into worker pods
    itself (the recorded reason at .github/workflows/substrate-control-plane.yml:732-829,
    which creates the fleet's other WorkerPool the same way).
  EOT
  type        = string
  default     = "substrate-worker-pool"
}

# ---------------------------------------------------------------------------
# Chart and image pins.
# ---------------------------------------------------------------------------

variable "chart_repository" {
  description = <<-EOT
    The OCI repository holding both charts, as a CONTAINER path. The helm provider
    composes `<repository>/<chart>:<version>`, so adding `/kagent` here would ask
    for `.../helm/kagent/kagent` and an anonymous pull answers 403, not 404 (the
    trap ../terraform-velero/velero.tf:30-36 records for its own chart). The joined
    string must equal fleet-local's install source exactly, or the cloud would be
    reconciling a different chart than the local cluster runs.
  EOT
  type        = string
  default     = "oci://ghcr.io/kagent-dev/kagent/helm"

  validation {
    condition     = can(regex("^oci://[^/]+(/[^/]+)+$", var.chart_repository)) && !can(regex("/(kagent|kagent-crds)$", var.chart_repository))
    error_message = "Must be an oci:// container path and must NOT end in the chart name (the provider appends it)."
  }
}

variable "chart_name" {
  description = "The kagent application chart. Paired with `chart_repository`; the release carries this name verbatim."
  type        = string
  default     = "kagent"
}

variable "chart_version" {
  description = <<-EOT
    Exact chart pin, never a range (the posture of every Helm release in this
    fleet): 1.1.0 is what fleet-local's s07-kagent.sh:126 installs and what the
    live kind release runs, so the two clusters stay on one chart. Upstream 1.0.x
    changed the WorkerPool template's `sandboxClasses` shape and 1.1.0 added
    `SandboxTemplate.spec.workspace`, so a floating pin would take either change
    silently.
  EOT
  type        = string
  default     = "1.1.0"

  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.chart_version))
    error_message = "Must be an exact semantic version."
  }
}

variable "crds_chart_name" {
  description = "The CRD chart. Its CRDs are TEMPLATES (eight of them under templates/, not a crds/ directory), so helm does not install them ahead of the rest — see the CI wait step and APPLY.md §4."
  type        = string
  default     = "kagent-crds"
}

variable "crds_chart_version" {
  description = "Exact pin for the CRD chart. fleet-local pairs kagent-crds 1.1.0 with kagent 1.1.0; the two are versioned independently and a mismatch is a missing-CRD install failure at `atomic` rollback time. 1.1.0 is where `SandboxTemplate.spec.workspace` and EgressPolicy `destinations[].rules` land; versus 1.0.1 the eight CRDs are additive except `ModelConfig.spec.azureOpenAI.azureAdToken`, which is removed (unused here, but a stored ModelConfig carrying it is rejected on its next write)."
  type        = string
  default     = "1.1.0"

  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.crds_chart_version))
    error_message = "Must be an exact semantic version."
  }
}

variable "kagent_image_registry" {
  description = <<-EOT
    The chart's air-gap mirror knob (`global.imageRegistry`): when set, it
    overrides the registry of the controller, the UI, the sandbox guest image,
    `substrateWorkerPool.workerImage` and the built-in Harness images at once.
    Empty keeps pulling from ghcr.io. This fleet's reason to set it is the one
    ../terraform-litellm records for its images: the cluster has one shared egress
    IP and anonymous ghcr pulls are throttled, which shows up as an ImagePullBackOff
    mid-`atomic`-wait. Nothing here stages those images, so if you set this, mirror
    them first (APPLY.md §3).
  EOT
  type        = string
  default     = ""
}

variable "worker_image" {
  description = <<-EOT
    The gVisor worker image for kagent's WorkerPool, as a full tagged reference.
    Required whenever the pool is created (the chart template `fail`s without it).
    Default is the SAME reference the live `substrate-workers/planner-pool` runs,
    read on 2026-12-09 from this cluster: one substrate install, one worker image.
    fleet-local's `deploy/kagent/values-base.yaml:58` uses
    `ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0` instead, which is a
    different build of the same tag — recorded as a divergence in
    docs/KAGENT_LOCAL_TO_GKE.md rather than silently copied, because a kagent worker
    built against a different atepspace protocol than the router beside it is a
    runtime failure, not a plan difference.
  EOT
  type        = string
  default     = "ghcr.io/agent-substrate/substrate/ateworker-gvisor:v1.0.0"

  validation {
    condition     = can(regex(":[0-9A-Za-z._-]+$", var.worker_image)) && !can(regex(":latest$", var.worker_image))
    error_message = "Must be a fully-qualified, explicitly tagged reference; `latest` is refused because a reconciled pool must not change underneath a restore."
  }
}

variable "worker_replicas" {
  description = "Worker pods in kagent's WorkerPool. One gVisor sandbox host per replica; the planner pool beside it runs 2. Start at 1 because every replica is a pod on the tainted worker pool, and that pool is sized for actors, not for a second platform."
  type        = number
  default     = 1

  validation {
    condition     = var.worker_replicas >= 1
    error_message = "Must be at least 1: a zero-replica WorkerPool leaves every Harness pending with no sandbox to bind."
  }
}

variable "sandbox_class" {
  description = "Sandbox runtime family for workers and kagent-generated ActorTemplates. `microvm` additionally needs runtime assets and KVM-capable nodes with atelet's device plugin, none of which this fleet's worker pool provides."
  type        = string
  default     = "gvisor"

  validation {
    condition     = contains(["gvisor", "microvm"], var.sandbox_class)
    error_message = "Must be `gvisor` or `microvm` (the two classes the chart's comment names)."
  }
}

variable "sandbox_config_ref" {
  description = <<-EOT
    The SandboxConfig this class resolves to. Empty defers to the chart's default
    (`gvisor-default` for this class), which is also the ONLY SandboxConfig on this
    cluster — read live on 2026-12-09, `sandboxconfig.ate.dev/gvisor-default`,
    class gvisor, defaultVersion v7. Left empty on purpose: a hardcoded name here
    would silently pin the install to one gvisor asset release while the substrate
    installer owns that object's version list.
  EOT
  type        = string
  default     = ""
}

# ---------------------------------------------------------------------------
# Cluster DNS / trust domain.
# ---------------------------------------------------------------------------

variable "cluster_dns_domain" {
  description = <<-EOT
    The cluster DNS suffix for the addresses THIS root serves or resolves by FQDN: the
    shared Postgres DSN host and the controller/ui authorities. Default matches both the
    chart's own `global.clusterDomain` and this cluster's current trust domain.

    It is deliberately NOT applied to the three `config.substrate.*` endpoints. Substrate
    issues its serving certificates for the short `<svc>.<ns>.svc` name, so the suffix
    there is a TLS hostname mismatch, not a longer spelling of the same target — see the
    measurement in main.tf. So if `substrate_trust_domain` ever moves off `cluster.local`,
    that change reaches the DSN host through this variable and must NOT be copied onto the
    substrate endpoints; those follow whatever SAN ConfigMap `ate-api-authentication` and
    the `servicedns` signer actually publish.
  EOT
  type        = string
  default     = "cluster.local"

  validation {
    condition     = can(regex("^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$", var.cluster_dns_domain))
    error_message = "Must be a bare DNS suffix, without a leading dot or scheme."
  }
}

# ---------------------------------------------------------------------------
# The database.
# ---------------------------------------------------------------------------

variable "postgres_host" {
  description = <<-EOT
    The Postgres kagent's schema lives on. Default is `fleet-postgres` in
    `shared-stores` — the store ../terraform-litellm owns and exports as
    `shared_postgres_host`, which ../terraform-flexprice already consumes the same
    way (outputs.tf of that root documents the `terraform output -raw` hand-off).
    Short form (no `.svc.cluster.local` suffix) on purpose: it resolves to the same
    Service from any namespace, and it does not hardcode `cluster_dns_domain` into a
    second place — the DSN an operator mints from this value must move if the trust
    domain moves, and one variable should decide that, not two.
    Deliberately NOT fleet-local's target, `postgres.ate-system.svc`: that database
    is the substrate installer's, its `pg_hba.conf` admits only `substrate_*_user`
    logins (read live on 2026-12-09), its NetworkPolicy admits only
    `app=ate-api-server`, and `podcertificate-controller` carries no kagent client
    arg. Opening it would mean patching three installer-owned objects, which
    fleet-local's own s07 comments admit are reverted on a step-6 rerun.
  EOT
  type        = string
  default     = "fleet-postgres.shared-stores.svc"
}

variable "postgres_port" {
  description = "Postgres port. The shared store publishes 5432 and every other consumer in the fleet dials that."
  type        = number
  default     = 5432
}

variable "shared_stores_namespace" {
  description = "The namespace owning `fleet-postgres`, read from ../terraform-litellm's `shared_stores_namespace`. Used for the address assertion in APPLY.md §2 and the smoke check in §6; this root creates nothing in it."
  type        = string
  default     = "shared-stores"
}

variable "postgres_admin_user" {
  description = <<-EOT
    The bootstrap login the db-init Job connects as, and the only role allowed to
    CREATE ROLE on the shared store: the store's initdb superuser. The Job reads its
    password from the `shared-postgres-credentials` Kubernetes Secret, which CI
    mirrors from ../terraform-litellm's `fleet-postgres-password` container — a name
    this root references and never declares, so there is still one home for that
    value.
  EOT
  type        = string
  default     = "flexprice"
}

variable "kagent_database" {
  description = "Database name for kagent. fleet-local shares the substrate's `atepg` and separates installs by SCHEMA; on the shared store kagent gets its own database, which is what makes `config.database.schema` and the pgvector `extensions` schema independent of any other tenant's migration."
  type        = string
  default     = "kagent"

  validation {
    condition     = can(regex("^[a-z_][a-z0-9_]*$", var.kagent_database))
    error_message = "Must be a lowercase identifier: it is interpolated into CREATE DATABASE and quoted SQL."
  }
}

variable "owner_role" {
  description = "The role the owner login assumes (`config.database.owner.role`). Named to match fleet-local's grant contract in docs/SUBSTRATE_KAGENT_LOCAL.md §1b so the same migration set runs against either store."
  type        = string
  default     = "kagent_owner"
}

variable "readwrite_role" {
  description = "The role the runtime login assumes (`config.database.readWrite.role`). Every runtime query runs as this role, so the migrations the owner applies must grant it the tables — see the ALTER DEFAULT PRIVILEGES line in the db-init script."
  type        = string
  default     = "kagent_readwrite"
}

variable "owner_user" {
  description = "Login for the owner role. fleet-local's setup.sql creates this name too, so the two installs share one vocabulary even though the auth differs (podcert there, password here)."
  type        = string
  default     = "kagent_owner_user"
}

variable "readwrite_user" {
  description = "Login for the read/write role."
  type        = string
  default     = "kagent_readwrite_user"
}

variable "owner_secret_name" {
  description = "Kubernetes Secret holding the owner DSN. The chart reads it through `database.postgres.ownerConnectionStringSecretRef`, whose default is exactly this name; changing one without the other is a controller that starts and then fails its first migration with a missing-secret error."
  type        = string
  default     = "kagent-postgres-owner"
}

variable "readwrite_secret_name" {
  description = "Kubernetes Secret holding the read/write DSN (`database.postgres.readWriteConnectionStringSecretRef`)."
  type        = string
  default     = "kagent-postgres-readwrite"
}

variable "credentials_secret_id" {
  description = <<-EOT
    ONE Secret Manager container for kagent's database logins, holding the four keys
    in `local.credentials_keys`. Declared here as a NAME: no `secret_version` data
    source appears in any root in this repository, because whatever holds
    `container.admin` on the state bucket can read state, and a value in state is the
    rule terraform-litellm/secrets.tf:1-90 keeps. CI mirrors it into the two
    Kubernetes Secrets the chart reads (APPLY.md §2 mints it).
  EOT
  type        = string
  default     = "kagent-postgres-credentials"
}

variable "db_init_image" {
  description = "Image for the database bootstrap Job — the psql/createdb client used as a Job, not a server. Same tag ../terraform-litellm runs its own db-init Job with, so the two bootstrap Jobs on this store are one client version."
  type        = string
  default     = "postgres:15.3"
}

variable "image_registry_prefix" {
  description = "Optional mirror prefix for the db-init Job image (e.g. `<region>-docker.pkg.dev`), following ../terraform-litellm/stores.tf:34: empty leaves the bare Docker Hub reference the kubelet resolves."
  type        = string
  default     = ""
}

variable "db_init_ttl_seconds" {
  description = "ttlSecondsAfterFinished on the bootstrap Job. It must be non-zero and short: a finished Job's pod template is immutable, so this root re-creates the Job under a hashed NAME when the script changes and relies on the TTL to clear the completed object rather than on a delete."
  type        = number
  default     = 3600
}

# ---------------------------------------------------------------------------
# Auth posture.
# ---------------------------------------------------------------------------

variable "auth_mode" {
  description = <<-EOT
    `config.server.auth.mode`. `insecure` (the chart's own default) is what this
    fleet deploys on GKE, per the operator's recorded decision for the internal
    substrate: kagent is reached only from inside the cluster — the app's proxy and
    the substrate's own egress — and this root deliberately creates no front for it,
    because the controller parses a Bearer JWT without verifying its signature
    (fleet-local's `deploy/networkpolicy/kagent-controller.yaml:1-4`, the policy that
    contains exactly that) and this install ships no such policy — so a VIP here is an
    impersonation boundary rather than an address. `trusted-proxy` is fleet-local's mode
    and is REJECTED here unless
    `auth_mode_acknowledged` is set: with no oauth2-proxy in front, the header it
    trusts is one any caller can write, which is strictly worse than `insecure`
    because it looks like authentication.
    The upgrade path when the fleet does want real auth is the chart's Kubernetes
    TokenReview opt-in (`config.server.auth.serviceAccount.authority: kubernetes`),
    not a front and not a widened ipBlock.
  EOT
  type        = string
  default     = "insecure"

  validation {
    condition     = contains(["insecure", "trusted-proxy"], var.auth_mode)
    error_message = "Must be `insecure` or `trusted-proxy`."
  }
}

variable "auth_mode_acknowledged" {
  description = "Must be true to deploy `trusted-proxy` on GKE, where this root installs no oauth2-proxy front: the value is an operator's acknowledgement that the mode without a proxy in front of it trusts a header any in-cluster caller can set."
  type        = bool
  default     = false
}

variable "kagent_tools_enabled" {
  description = "The vendored `kagent-tools` subchart (built-in tool servers). true matches both the chart default and what fleet-local's cluster runs, and the built-in Agents resolve their tools through it; false leaves the controller healthy with no tool server and every tool-bearing Agent failing at call time."
  type        = bool
  default     = true
}

variable "provider_placeholder_key" {
  description = <<-EOT
    The inline key for the chart's default `openAI` ModelConfig. It is NOT a
    credential and must never become one: every real LLM call goes to LiteLLM
    through a per-tenant ModelConfig (`api_base =
    http://litellm.litellm.svc.cluster.local:4000/v1`), and this string exists only
    so the generated default provider block validates — fleet-local
    `deploy/kagent/values-base.yaml:51-54` carries the identical placeholder for the
    identical reason. `kagent-infra.test.js` fails if this default is changed to
    something that looks like a real key.
  EOT
  type        = string
  default     = "sk-kagent-placeholder"

  validation {
    condition     = !can(regex("^sk-(proj-)?[A-Za-z0-9]{20,}", var.provider_placeholder_key))
    error_message = "Must be a placeholder. A real provider key belongs in the org vault or the managed container, never in a values file (and never as a fifth place for a key)."
  }
}

variable "extra_values" {
  description = <<-EOT
    Escape hatch appended as the LAST values element, so it wins every merge. Not
    for secrets: Helm renders values into the release Secret, and CI's smoke step
    asserts the release has no `kind: Secret` of its own. Anything here must also
    appear in docs/KAGENT_LOCAL_TO_GKE.md, because a per-deployment override that
    fleet-local does not have is exactly the kind of drift this root exists to
    remove.
  EOT
  type        = list(string)
  default     = []
}

# ---------------------------------------------------------------------------
# The substrate seam.
# ---------------------------------------------------------------------------

variable "substrate_namespace" {
  description = <<-EOT
    Where the Agent Substrate control plane runs, and the namespace every kagent
    endpoint is built from: `api.<ns>.svc`, `atenet-router.<ns>.svc`,
    `idp.<ns>.svc`. Defaults to the name ../terraform-substrate-gke creates and the
    name fleet-local hardcodes in `deploy/kagent/values-base.yaml:18-20`.
    It is a variable because all three addresses derive from it, and a kagent
    controller pointed at a namespace with no api service does not fail to install:
    it boots, migrates, and then dies on `substrate: dial ate-api … context deadline
    exceeded` (fleet-local's s07:109-114 records that exact symptom).
  EOT
  type        = string
  default     = "ate-system"
}

variable "watch_namespaces" {
  description = <<-EOT
    `global.watchNamespaces`: the namespace list the controller's RBAC is built from.
    Empty — the default, and what fleet-local runs — renders CLUSTER-SCOPED
    ClusterRoles, and the chart's own reconciliation rules include
    `get/list/watch on "" secrets, configmaps, services` (templates/rbac/
    reconciliation-role.yaml:54-63). On this cluster that grant spans
    `substrate-credentials`, which holds every organization's GitHub and LLM Secret,
    and it is the one thing about this install that does not follow from the
    "internal only" waiver: the waiver is about who may call kagent, not about what
    kagent may read.
    Set it to the namespaces the platform actually reconciles — `kagent` plus the
    tenant namespaces the app provisions — to turn the same rules into per-namespace
    Roles. It is a variable rather than a computed list because those namespaces are
    created at onboarding time by ../terraform-substrate-gke and the provisioner, not
    here, and a stale list is a permanent Forbidden loop at runtime (the chart's own
    comment on this key). README.md "Auth posture and residual risk" records the
    tradeoff and what scoping it would buy.
  EOT
  type        = list(string)
  default     = []
}

variable "kagent_schema" {
  description = <<-EOT
    `config.database.schema`: the schema kagent's tables live in, created by the
    bootstrap Job BEFORE the ALTER DEFAULT PRIVILEGES statements so the read/write
    role inherits rights on tables the owner creates afterwards. Same name as
    fleet-local's (s07-kagent.sh:41 passes it as substrate_schema), because the
    controller's migrations assume one schema and the grant contract is written
    against that name.
  EOT
  type        = string
  default     = "kagent"

  validation {
    condition     = can(regex("^[a-z_][a-z0-9_]*$", var.kagent_schema))
    error_message = "Must be a lowercase identifier: it is used as a schema name in quoted SQL."
  }
}
