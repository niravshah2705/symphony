variable "project_id" {
  description = "Google Cloud project ID"
  type        = string
}

variable "region" {
  description = "GCP region for regional resources"
  type        = string
  default     = "asia-south1"
}

variable "zone" {
  description = "GCP zone for the zonal GKE cluster"
  type        = string
  default     = "asia-south1-a"
}

variable "cluster_name" {
  description = "GKE cluster name. Renamed from openshell-multitenant when OpenShell was retired: nothing live carried the old name (the cluster was destroyed before this root was re-pointed), and the remote state at prefix substrate/gke holds no resources, so this is a create, not a rename."
  type        = string
  default     = "substrate-multitenant"
}

variable "node_pool_name" {
  description = "Name of the dedicated tenant node pool"
  type        = string
  default     = "substrate-node-pool"
}

variable "vpc_name" {
  description = "VPC network name"
  type        = string
  default     = "default"
}

variable "subnet_name" {
  description = "Dedicated subnet name for this cluster"
  type        = string
  default     = "substrate-subnet"
}

variable "subnet_primary_cidr" {
  description = "Primary IP range for the subnet"
  type        = string
  default     = "10.10.0.0/20"
}

variable "pods_cidr" {
  description = "Secondary IP range for Pods"
  type        = string
  default     = "10.20.0.0/14"
}

variable "services_cidr" {
  description = "Secondary IP range for Services"
  type        = string
  default     = "10.24.0.0/20"
}

variable "internal_dns_enabled" {
  description = <<-EOT
    Create the private Cloud DNS zone that publishes internal front addresses to the VPC
    (network.tf). Off by default: kind has no Cloud DNS, and on GKE the zone is only worth
    its name servers once a workload outside the cluster — a Cloud Run control plane on
    Direct VPC egress — has to dial a Service by name.
  EOT
  type        = bool
  default     = false
}

variable "internal_dns_suffix" {
  description = <<-EOT
    Zone suffix the fronts are published under, with its trailing dot ("fleet.internal." →
    front names like provisioner.fleet.internal). Deliberately not "svc.cluster.local.":
    claiming that in the VPC would make every in-VPC resolver answer for names that belong to
    whichever cluster it points at, including clusters that do not have those Services.
  EOT
  type        = string
  default     = "fleet.internal."

  validation {
    condition     = endswith(var.internal_dns_suffix, ".")
    error_message = "internal_dns_suffix must be a fully qualified zone name ending in a dot."
  }
}

variable "internal_fronts_enabled" {
  description = <<-EOT
    Provision the internal L4 fronts in internal_fronts.tf: a reserved VIP from the
    subnet's PRIMARY range, a second Service cloning the workload's own selector, and a
    record in the private zone. Off by default, and it must stay off against a kind
    cluster — kind has no LB controller, so `type: LoadBalancer` sits at `<pending>`
    forever and reads as deployed.
  EOT
  type        = bool
  default     = false
}

variable "internal_fronts" {
  description = <<-EOT
    One entry per Service the hosted edge must dial, keyed by the DNS label it gets under
    internal_dns_suffix. `host` is the address taken from the front carve (16 + host →
    10.10.0.<host>) and is stated rather than derived: changing it moves a live front,
    which is destructive to every pool and cached record pointed at the old IP, so a new
    front gets the next free host and no existing entry is ever renumbered.

    Only the `service` is read from the cluster; the front never edits it. Point entries at
    the REAL Service, not at an in-cluster alias: `flexprice-postgresql` is an ExternalName
    alias of `flexprice-postgres` created by fleet-local/scripts/setup/s03-litellm.sh, and
    an alias has no selector to clone.

    Hosts .16-.63 belong to this root; .64 upward belongs to ../terraform-flexprice, whose
    own fronts live there because that root owns the `flexprice` Namespace object. A front
    created here into a Namespace another root owns is deleted by that root's destroy and
    then fails to reapply, which is a worse failure than two files.
  EOT
  type = map(object({
    namespace    = string
    service      = string
    host         = number
    front_labels = optional(map(string), {})
  }))
  default = {
    # The cluster-mutation leg: the only thing the edge needs kubectl/helm for.
    provisioner = { namespace = "fleet-system", service = "fleet-provisioner", host = 16 }
    # Admin API: per-tenant virtual keys, teams, budgets. Not covered by the agentgateway
    # front, which sits in front of the LLM data path only.
    litellm = { namespace = "litellm", service = "litellm", host = 17 }
    # Langfuse is deliberately absent, and stays so even with the self-hosted option
    # turned on. `deploy/gcp/terraform-observability/langfuse.tf` may install one, in the
    # `langfuse` namespace on the observability pool; this root fronts what a Cloud Run
    # consumer cannot reach in-cluster, and the Langfuse release is reached by in-cluster
    # workloads that need no front (docs/LANGFUSE_LOCAL_TO_GKE.md §5 records the
    # ClusterIP-only posture `langfuse-cloud.test.js` enforces). A front here would point
    # at `langfuse-web` while the release is dark, which is the fleet-local kind Service
    # wearing a GKE name.
    # OTLP metrics push, and the PromQL the cost reconciler runs.
    otel-collector = { namespace = "otel-system", service = "opentelemetry-collector", host = 19 }
    prometheus     = { namespace = "otel-system", service = "prometheus", host = 20 }
    # kagent-controller:8083 is deliberately absent. Fronting it would widen an
    # impersonation boundary (the controller parses the Bearer JWT without verifying the
    # signature) and its NetworkPolicy admits by pod/namespace selector only, so an LB
    # path is silently dropped anyway. The A2A/AG-UI hops stay on the in-cluster leg.
  }

  validation {
    condition = alltrue([
      for name, f in var.internal_fronts : can(regex("^[a-z][a-z0-9-]{0,62}$", name))
    ])
    error_message = "Every internal_fronts key must be a DNS label: lowercase, hyphens, no dots (the zone suffix is appended)."
  }

  validation {
    condition = alltrue([
      for name, f in var.internal_fronts : f.host >= 16 && f.host <= 63
    ])
    error_message = "This root allocates internal front VIPs from host 16 to 63 of the carve; 64 and above belong to terraform-flexprice, and a shared host is two fronts on one address."
  }
}

variable "cert_email" {
  description = "Email address for ACME / Let's Encrypt certificates"
  type        = string
}

variable "cert_manager_version" {
  description = "Helm chart version for cert-manager"
  type        = string
  default     = "v1.20.3"
}

variable "envoy_gateway_version" {
  description = "Helm chart version for Envoy Gateway"
  type        = string
  default     = "v1.8.1"
}

variable "tenant_bindings" {
  description = <<-EOT
    Explicit organization-id -> Substrate atespace bindings, for tenants that this
    root should provision up front. The atespace is a namespace boundary: one
    organization per value, and nothing here is inferred from the shape of an org
    id. Empty by default because the login-triggered environment-init job owns
    binding a live organization (services/provisioner/src/gke-tenant.js) — terraform
    renders this table, it does not read the org database, so that a stale org doc
    can never make a reconcile destroy a namespace that is serving traffic.
  EOT
  type        = map(string)
  default     = {}

  validation {
    condition     = length(distinct(values(var.tenant_bindings))) == length(var.tenant_bindings)
    error_message = "Each organization must bind its own atespace; two organizations in one namespace is not tenancy."
  }
}

variable "machine_type" {
  description = "GKE node machine type"
  type        = string
  default     = "e2-standard-2"
}

variable "disk_size_gb" {
  description = "Node boot disk size in GB"
  type        = number
  default     = 50
}

variable "disk_type" {
  description = "Node boot disk type"
  type        = string
  default     = "pd-standard"
}

variable "min_nodes" {
  description = "Minimum node-pool size when the cluster is 'started' (the power workflow sets this to 0 to stop)"
  type        = number
  default     = 2
}

variable "max_nodes" {
  description = "Maximum node-pool size"
  type        = number
  default     = 8
}

variable "system_node_pool_name" {
  description = "Node pool hosting the platform add-ons, so the tenant pool can drain to zero; the power workflow parks it last"
  type        = string
  default     = "substrate-system-node-pool"
}

variable "system_machine_type" {
  description = "Machine type for the system node pool"
  type        = string
  # e2-standard-2, not e2-standard-4, left no headroom for the bundled
  # PostgreSQL: ate-setup gives postgres-0 a 2 CPU request, which can never
  # schedule on a 2-vCPU node alongside the gateway, cert-manager and the
  # control-plane add-ons, and the install dies waiting for the StatefulSet.
  default = "e2-standard-4"
}

variable "system_min_nodes" {
  description = "Size of the system node pool when the cluster is started; the power workflow parks it to 0 on stop and deploy.yml feeds the live bounds back, so this is the fresh-stack default"
  type        = number
  default     = 1
}

variable "system_max_nodes" {
  description = "Maximum size of the system node pool"
  type        = number
  default     = 3
}

variable "power_ci_sa_email" {
  description = "Identity the cluster power workflow drains nodes with, bound to the node-drain ClusterRole. Only needed when that identity holds a pool-scoped IAM role instead of roles/container.admin; empty skips the binding."
  type        = string
  default     = ""
}

variable "master_authorized_networks_cidr" {
  description = "HARDENING TODO: tighten to operator/CI egress CIDRs once verified — 0.0.0.0/0 matches the live cluster today"
  type        = string
  default     = "0.0.0.0/0"
}

variable "deletion_protection" {
  description = "Protect the GKE cluster from terraform destroy"
  type        = bool
  default     = true
}

# ---------------------------------------------------------------------------
# Agent Substrate (optional second execution substrate; reuses this cluster)
# ---------------------------------------------------------------------------

variable "substrate_enabled" {
  description = "Provision the Agent Substrate worker pool, namespaces, snapshot storage and actor ingress. This root has no other execution substrate now, so false means the cluster is a bare platform stack with nothing to run agents on. The ate-system control plane is installed by the upstream substrate installer (see docs/SUBSTRATE_INTEGRATION.md), not by this config."
  type        = bool
  default     = false
}

variable "substrate_node_pool_name" {
  description = "Dedicated node pool for Substrate worker pods, isolated from the tenant pool by taint and selector"
  type        = string
  default     = "substrate-worker-pool"
}

variable "substrate_worker_pool_label" {
  description = "The one string the actor workerSelector resolves to: it names the WorkerPool custom resource (ate-controller stamps ate.dev/worker-pool=<WorkerPool name> on the pool's pods, and the ate API matches the selector against those), and substrate.tf copies it onto this node pool as a label so the pool is recognizable by eye. No node label places an actor. It must equal substrate_worker_pool in ../terraform/variables.tf, DEFAULT_WORKER_POOL in packages/shared-core/src/agent/substrate.js and SUBSTRATE_WORKER_POOL on the Cloud Run side; substrate-env.test.js fails if they drift."
  type        = string
  default     = "planner-pool"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.substrate_worker_pool_label))
    error_message = "substrate_worker_pool_label must be a lowercase DNS-label-like name."
  }
}

variable "substrate_machine_type" {
  description = <<-EOT
    Machine type for Substrate worker nodes (resume wants headroom memory).
    N4, not E2: the Substrate docs exclude "machine series that run on mixed CPU
    architectures", which is what E2 is, and a snapshot resumed on a different CPU
    generation than it was taken on is the failure mode that makes this worth
    moving off. c3-standard-4 does not exist in asia-south1-a (only -lssd
    variants), so N4 is the family available in this zone.
  EOT
  type        = string
  default     = "n4-standard-4"
}

variable "substrate_min_nodes" {
  description = "Minimum Substrate worker nodes when started (parked to 0 by the power workflow when stopped)"
  type        = number
  default     = 1
}

variable "substrate_max_nodes" {
  description = <<-EOT
    Maximum Substrate worker nodes. 4: the bound that used to justify it — the
    regional SSD_TOTAL_GB quota (limit 500, which the postgres claim consumes at
    50 GiB today) — does NOT apply to a hyperdisk-balanced boot disk, measured on
    2026-11-10: a 100 GB worker node disk left SSD_TOTAL_GB at 50/500 and the region
    reports no Hyperdisk capacity quota at all. What still bounds this number is
    cost per running node and the CPUS quota (4 vCPU x nodes against a limit of 100),
    plus the fact that the power workflow has to park the pool when idle.
  EOT
  type        = number
  default     = 4
}

variable "substrate_worker_disk_size_gb" {
  description = <<-EOT
    Boot disk size for Substrate worker nodes, separate from var.disk_size_gb
    that the other pools share. Actor snapshots stage on the boot disk under
    /var/lib/ate/snapshots, so a worker whose disk fills mid-snapshot fails
    resume, not just a pod eviction.
  EOT
  type        = number
  default     = 100
}

variable "substrate_worker_disk_type" {
  description = <<-EOT
    Boot disk type for Substrate worker nodes. hyperdisk-balanced, because N4
    supports no Persistent Disk type at all: a pd-balanced boot disk here failed
    live with [UNSUPPORTED_OPERATION] "pd-balanced disk type cannot be used by
    n4-standard-4 machine type", and Compute's machine-series table lists N4 as
    unsupported for pd-standard / pd-balanced / pd-ssd. Hyperdisk Balanced is the
    boot-eligible choice (Extreme / ML / Throughput are not boot disks) and, unlike
    pd-balanced, its capacity is not metered by the regional SSD_TOTAL_GB quota.
    Only IOPS and throughput above the 3000 / 140 MiB/s baseline are billed, and
    GKE provisions exactly that baseline, so the price matches pd-balanced at the
    same size.
  EOT
  type        = string
  default     = "hyperdisk-balanced"
}

variable "substrate_worker_disk_provisioned_iops" {
  description = <<-EOT
    Provisioned IOPS for the worker boot disk; only valid on hyperdisk-balanced
    (substrate.tf omits it for any other type, which GKE rejects). 3000 is GKE's
    default and the free baseline — raising it is the knob for snapshot write
    throughput, and it costs per provisioned IOPS, not per GB.
  EOT
  type        = number
  default     = 3000
}

variable "substrate_worker_disk_provisioned_throughput" {
  description = <<-EOT
    Provisioned throughput (MiB/s) for the worker boot disk; only valid on
    hyperdisk-balanced. 140 is GKE's default and the free baseline.
  EOT
  type        = number
  default     = 140
}

variable "substrate_ingress_hostname" {
  description = "Hostname fronting the atenet-router actor data plane (substrateIngressUrl). Empty provisions no ingress; a hostname gets its own Envoy data plane bound to the front's reserved address — the internal VIP when substrate_front_internal is true, the EXTERNAL substrate-ip otherwise. The hostname is the same either way; only what it resolves to inside the VPC moves."
  type        = string
  default     = ""
}

variable "substrate_ateapi_service" {
  description = <<EOT
    Name of the Control-plane Service created by `ate-setup deploy ate-system`,
    used as the control-plane route backend. It is `api`, not `ateapi`: `ateapi`
    is the proto package in the route's path match
    (`/substrate.ateapi.v1.Control`) and the name of the token's Secret Manager
    container, and neither is a Service name. The credential's audience is the
    FQDN built from this name — `api.ate-system.svc`, per ConfigMap
    ate-api-authentication and substrate-token-rotate.yml — so a wrong value here
    does not merely misroute, it makes the token the cluster demands
    unverifiable. `substrate-ingress-config.test.js` pins the three spellings
    together.
EOT
  type        = string
  default     = "api"
}

variable "substrate_ateapi_port" {
  description = <<EOT
    Port of the Control-plane Service, used as the control-plane route backend
    port. The `api` Service exposes 443 (`grpc`) and 8445 (`exchange`); 443 is
    the Control API. There is no 8443 in ate-system.
EOT
  type        = number
  default     = 443
}

variable "substrate_control_plane_public" {
  description = <<EOT
    Also route the ateapi gRPC control plane over substrate_ingress_hostname
    (path prefix /substrate.ateapi.v1.Control), so substrateUrl can be the same
    public host as substrateIngressUrl. Default false: the control plane creates
    and deletes actors and mints actor JWTs, and this config adds no caller
    authentication in front of it. Leave false until the orchestrator reaches ateapi
    over VPC egress or an authN policy is attached to that route.
EOT
  type        = bool
  default     = false
}

variable "substrate_front_internal" {
  description = <<EOT
    Put the Substrate front on an internal LoadBalancer VIP carved from
    local.front_ip_carve instead of a regional EXTERNAL static address, so nothing
    outside the VPC can reach the actor plane or the ateapi route.

    DEFAULT TRUE, which means the next apply IS the cutover: address_type,
    subnetwork and purpose are immutable on google_compute_address, so
    google_compute_address.substrate_ip is destroyed and substrate_ip_internal is
    created — there is no alongside phase in this configuration, and the external
    IP is not recoverable afterwards. Read docs/SUBSTRATE_INTERNAL_FRONT.md first.

    It also drops the port-80 listener and creates NO Certificate. Both existed only
    for HTTP-01, which connects to port 80 of whatever the A record resolves to — so
    on a VPC-only front it could never validate, and there is no issuer this root may
    substitute: DNS-01 needs a Cloud DNS zone to write the challenge TXT into, and
    this root manages no Cloud DNS at all (the operator owns resolution and the
    certificate). See substrate_front_dns_tls_ready for the two manual steps that
    have to be true first, or the front serves nothing.

    Set false to hold the public front; that is the rollback, and it is a
    maintenance window, not a variable flip (see the doc's Rollback section).
EOT
  type        = bool
  default     = true
}

variable "substrate_front_host" {
  description = <<EOT
    Host number inside local.front_ip_carve for the internal front VIP, so
    cidrhost(carve, host) is 10.10.0.<host>. STATED, never derived from a map
    index, for the reason var.internal_fronts states it: an index that moves
    changes a live front's address, and the DNS record plus every connection pool
    pointed at the old IP move with it.

    var.internal_fronts claims 16/17/19/20 and 18 is unclaimed, so 21 is the next
    free host. The address resource refuses a value below 16 (GCP keeps .0-.1, the
    gateway, the broadcast and .2-.15 for the internal LB's own machinery) and one
    that collides with an entry of var.internal_fronts.
EOT
  type        = number
  default     = 21
}

variable "substrate_front_dns_tls_ready" {
  description = <<EOT
    The operator's assertion that the TWO things this root does not create are already
    in place for substrate_ingress_hostname, by hand:

      1. RESOLUTION — the name answers with the internal VIP
         (cidrhost(local.front_ip_carve, substrate_front_host)) to every client that
         dials it: a private Cloud DNS zone bound to var.vpc_name, a split-horizon
         record on the existing resolver, or an equivalent. This root creates no
         google_dns_managed_zone and no google_dns_record_set for the front, so after
         the cutover the public answer still points at a released address until
         somebody changes it.
      2. TLS — a kubernetes.io/tls Secret named substrate-server-external-tls in
         ate-system holding a certificate for that hostname. The Gateway's
         certificateRefs names it; with the Secret missing the listener reports
         ResolvedRefs=False and the front never programs. Renewal is manual too: no
         Certificate resource exists on this branch, so nothing watches the expiry.

    Default false, and it is the interlock on the address resource: Terraform can
    read neither a DNS answer nor a cluster Secret it does not own at plan time, so
    the only thing standing between substrate_front_internal=true and a destroyed
    public front with no replacement is this assertion. Flip it true in the same
    change as the manual steps, never ahead of them.
EOT
  type        = bool
  default     = false
}

variable "substrate_token_creator_user" {
  description = <<EOT
    Kubernetes USER allowed to mint the ate-client token that
    substrate-token-rotate.yml publishes. Empty derives the identity the
    workflows federate as, gh-deployer@<project>.iam.gserviceaccount.com —
    spelled from var.project_id rather than read through a data source,
    because bootstrap.sh creates that service account outside this state.

    Subject kind matters: a GCP service account reaching GKE through Workload
    Identity Federation arrives with its email as its Kubernetes username, so
    this names a User. Putting a `serviceAccount:` member there binds nothing
    and the mint fails as a 403 on the `serviceaccounts/token` subresource,
    which is easy to misread as a missing verb.
EOT
  type        = string
  default     = ""
}

variable "substrate_snapshot_storage_class" {
  description = "StorageClass backing atelet actor snapshots (PersistentVolumes)"
  type        = string
  default     = "substrate-snapshot-pd"
}

variable "substrate_credentials_namespace" {
  description = "Namespace holding the credential-provider Secrets the ate-space may read (raw values never enter the actor)"
  type        = string
  default     = "substrate-credentials"
}


# ---------------------------------------------------------------------------
# agentgateway — the in-cluster L7 front in front of LiteLLM (agentgateway.tf)
# ---------------------------------------------------------------------------

variable "agentgateway_enabled" {
  description = "Deploy the agentgateway control plane and its LLM front. Off by default and off in CI until an authenticated Cloud Run <-> GKE path is proven: the mode table stays {langsmith, litellm} either way, so this only decides whether the physical hop exists to be pointed at. See docs/LLM_GATEWAY.md and the risk note in the approved plan."
  type        = bool
  default     = false
}

variable "agentgateway_version" {
  description = "Pinned version for BOTH agentgateway Helm charts (control plane and CRDs). They ship as a pair; two versions in one cluster is an unsupported xDS schema mismatch that surfaces as a Gateway stuck in Accepted=False."
  type        = string
  default     = "v1.7.0"
}

variable "agentgateway_namespace" {
  description = "Namespace for the agentgateway control plane, its CRD release metadata, and its data plane."
  type        = string
  default     = "agentgateway-system"
}

variable "agentgateway_gateway_name" {
  description = "Gateway name. The agentgateway controller names the data plane Deployment AND Service after this value, so it is also the cluster DNS name the egress sidecar reaches: <name>.<agentgateway_namespace>.svc.cluster.local"
  type        = string
  default     = "agentgateway-proxy"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,62}$", var.agentgateway_gateway_name))
    error_message = "agentgateway_gateway_name must be a lowercase DNS label; it becomes the data plane Service name."
  }
}

variable "agentgateway_ingress_hostname" {
  description = "Optional public hostname for the LLM front. Empty keeps the data plane Service ClusterIP, which is the intended posture: this hop holds provider keys. A hostname provisions a static IP (agentgateway-ip), an HTTPS listener and a certificate, and the A record must point at the printed substrate-style output before TLS can issue."
  type        = string
  default     = ""
}

variable "agentgateway_llm_upstream_host" {
  description = "Bare host of the LiteLLM proxy agentgateway forwards to (no scheme, no path), e.g. the in-cluster litellm.litellm.svc.cluster.local — the Service ../terraform-litellm creates (its `litellm_service_fqdn` output; the fleet Cloud Run gateway was removed 2026-12). Empty keeps the front dark, which is why the default is empty rather than this host: pointing at a proxy that has not been applied is a route that 503s with no owner. The egress boundary depends on this being the only LLM target the gateway knows."
  type        = string
  default     = ""

  validation {
    condition     = var.agentgateway_llm_upstream_host == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.agentgateway_llm_upstream_host))
    error_message = "agentgateway_llm_upstream_host must be a bare hostname: no scheme, no port, no path, no credentials."
  }
}

variable "agentgateway_llm_upstream_port" {
  description = "Port of the LiteLLM proxy. 443 for a TLS origin; 4000 for the in-cluster LiteLLM Service (the fleet default since the Cloud Run gateway was removed)."
  type        = number
  default     = 443
}

variable "agentgateway_llm_upstream_tls" {
  description = "Forward to LiteLLM over TLS, setting SNI to the upstream host. True only for a public origin; false (with the in-cluster Service as host) is the current shape, where the cluster network or mesh terminates."
  type        = bool
  default     = true
}

variable "agentgateway_provider_key_secret" {
  description = "NAME ONLY of the Secret in the agentgateway namespace holding the LiteLLM key used on the way out. Contents are written by the gw.virtualkey step of environment init, never by terraform: a raw key in config, tfvars or state is readable by anyone with container.admin, which is exactly the identity the CI deployer holds."
  type        = string
  default     = "agentgateway-litellm-key"
}

variable "agentgateway_models" {
  description = <<-EOT
    Model ids the gateway may serve — the allowlist that the tenant's virtual
    key is scoped to. Must equal the model names the in-cluster LiteLLM serves,
    i.e. the litellm-era rows of deploy/billing/credit-rates.yaml (the fleet
    deploy/litellm/config.yaml was removed 2026-12), which in turn must equal
    the `model` field of every claude/codex preset in
    packages/shared/src/agent/model-presets.js. Deploy-billing CI pins the card
    against this list, because the runtime symptom of a missing entry is a 403
    in the middle of a coding run.
    Empty renders a deny-everything rule rather than an allow-all rule.
  EOT
  type        = list(string)
  default     = []
}

variable "agentgateway_virtual_keys" {
  description = <<-EOT
    organization-id -> sha256:<hex> hash of that org's agentgateway virtual key.
    Hashes, never keys: the proxy hashes what the client presents and compares,
    so the plaintext key never enters the cluster. Empty means every request
    401s (mode: Strict against zero hashes), which is the correct state for a
    deployment whose gw.virtualkey step has not run. Written by environment
    init; a raw key here is a leaked key, and a rotation is an entry swap.
  EOT
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for k, v in var.agentgateway_virtual_keys : can(regex("^sha256:[0-9a-f]{64}$", v))])
    error_message = "Every agentgateway_virtual_keys value must be a sha256:<64 lowercase hex> hash. Raw keys do not belong in terraform."
  }

  validation {
    condition     = alltrue([for k, _ in var.agentgateway_virtual_keys : can(regex("^[0-9a-z-]{6,64}$", k))])
    error_message = "agentgateway_virtual_keys keys are organization ids and become ConfigMap entry names: lowercase, DNS-safe."
  }
}


# ---------------------------------------------------------------------------
# Workflow publishing into tenant namespaces (kagent_rbac.tf)
# ---------------------------------------------------------------------------

variable "kagent_enabled" {
  description = <<EOT
    Grant the control plane the right to apply workflow CRs (Agents, Harnesses,
    ModelConfigs, prompt ConfigMaps) into every tenant namespace this root
    provisions. Off by default: publishing is a capability, and a root that grants
    it without KAGENT_API_URL / KAGENT_TOKEN_FILE pointing at this cluster (see
    deploy/gcp/terraform/kagent.tf for the env half of the pair) opens a permission
    nothing uses. terraform plan renders no error for that mistake — the 503 shows
    up on the first publish, which is why deploy/gcp/kagent-env.test.js holds the
    env map and this file holds the RBAC against the same resource list.
EOT
  type        = bool
  default     = false
}

variable "kagent_publisher_user" {
  description = <<EOT
    Kubernetes USER the gateway presents when it applies workflow CRs — usually the
    email of the GCP service account it federates as through Workload Identity
    Federation. Empty derives substrate_token_creator_user, the identity the
    substrate workflow already uses, so a single-deployer cluster needs no second
    name. Subject kind matters here exactly as it does at substrate.tf:641: a GCP SA
    arriving over WIF is a User, and a `serviceAccount:` subject in the same
    RoleBinding binds nothing while looking correct in the plan.
EOT
  type        = string
  default     = ""
}

variable "kagent_publisher_namespaces" {
  description = <<EOT
    Extra atespace names to grant publishing in, comma-separated, IN ADDITION to the
    namespaces this root creates. It exists because var.tenant_bindings is not the
    live tenant list: an organization's atespace is settled at first login by the
    provisioner (services/provisioner/src/handler.js -> ensureAtespace, over ateapi),
    and the deploy path deliberately does not import those namespaces — terraform
    owning an object it did not create is how a repo-variable typo turns into a
    destroy of a namespace serving traffic. So the grant follows the space *names*
    (CI feeds the values of SUBSTRATE_ATESPACE_BY_ORG, the same table the gateway
    reads) while ownership of the namespace stays where it already is. A name that
    does not exist yet fails the apply loudly ("namespaces X not found") rather than
    granting into nothing.
EOT
  type        = string
  default     = ""

  validation {
    condition = alltrue([
      for ns in [for raw in split(",", replace(var.kagent_publisher_namespaces, " ", "")) : trimspace(raw)] :
      ns == "" || can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", ns))
    ])
    error_message = "kagent_publisher_namespaces is a comma-separated list of namespace names (lowercase DNS labels)."
  }
}

variable "kagent_publisher_role_name" {
  description = "Role / RoleBinding name inside each tenant namespace. Namespaced objects, so one name per tenant is not a collision."
  type        = string
  default     = "kagent-workflow-publisher"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,62}$", var.kagent_publisher_role_name))
    error_message = "kagent_publisher_role_name must be a lowercase DNS label; it becomes the Role name in every tenant namespace."
  }
}
