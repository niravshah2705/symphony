# ---------------------------------------------------------------------------
# Agent Substrate — the execution substrate this root exists for. Everything
# here lands in the SAME cluster as the platform add-ons (the approved plan's
# "reuses this cluster" decision), separated by node pool, taint and namespace
# rather than by machine.
#
# Scope of THIS file (all gated behind var.substrate_enabled, which now means
# "the cluster can run agents at all" — with OpenShell retired there is no other
# substrate to fall back to):
#   * a dedicated, tainted worker node pool (isolates Substrate actors from the
#     tenant pool),
#   * snapshot StorageClass + VolumeSnapshotClass for atelet actor snapshots,
#   * the credential-provider read grant (raw Secrets live only in the
#     substrate-credentials namespace; the egress gateway reads them, the actor
#     never does),
#   * an actor data-plane ingress (Gateway + HTTPRoute) fronting atenet-router,
#     reusing the same Envoy Gateway + cert-manager stack, on its OWN Envoy data
#     plane bound to a reserved address — the internal VIP from the front carve
#     (var.substrate_front_internal, the default) or the EXTERNAL substrate-ip.
#     The per-Gateway infra override is the rule now, not an exception: the
#     GatewayClass carries no EnvoyProxy, so a Gateway that forgets its own
#     parametersRef gets a default ephemeral-IP Service instead of silently
#     claiming another plane's address (see gateway_class in helm_components.tf).
#   * optionally, the ateapi control plane on that same hostname behind a
#     path-prefix match (var.substrate_control_plane_public, off by default).
#
# The ate-system CONTROL PLANE itself (ateapi/atelet/atecontroller/
# ate-idp-server/atenet-router/atenet-egress/podcertcontroller + the ate.dev
# CRDs + the gVisor SandboxConfig) is installed by the UPSTREAM substrate
# installer, run from CI by .github/workflows/substrate-control-plane.yml —
# because the manifests only exist inside the installer's own checkout (its
# images are ko-built, so we pass --image-repo/--image-tag to use the published
# release images instead of building any). Terraform never renders them. See
# docs/SUBSTRATE_INTEGRATION.md §5.2. Our backend then talks to it over gRPC only.
# ---------------------------------------------------------------------------

locals {
  substrate_enabled = var.substrate_enabled
  # The front exists only with a hostname to serve.
  substrate_front_enabled = local.substrate_enabled && var.substrate_ingress_hostname != ""
  # One front, one mode. substrate_front_internal is the cutover switch: when it is
  # on the EXTERNAL address resource is not created at all, so substrate_ip is
  # RELEASED rather than converted — address_type, subnetwork and purpose are
  # immutable on google_compute_address, so editing one resource in place would be
  # a destroy-then-create on a live front either way.
  substrate_front_internal_enabled = local.substrate_front_enabled && var.substrate_front_internal
  # cert-manager presents HTTP-01 by creating one HTTPRoute carrying every one of
  # these parentRefs, so the challenge answers on whichever front the hostname's
  # A record resolves to — an unprogrammed parent still Accepts the route.
  #
  # It is a list, not an inlined parentRef, because each public front this root
  # builds must append itself: substrate-ingress for the actor plane,
  # agentgateway for the LLM plane (see agentgateway.tf). An issuer that names
  # only some of the Gateways ties a challenge to the wrong front by accident,
  # and the failure is silent — the Certificate just never becomes Ready, and
  # the only symptom is a hostname that keeps serving the old expiry.
  #
  # substrate-ingress drops out when the front is internal, and that is the one
  # edit here with teeth: this list feeds BOTH letsencrypt-staging and
  # letsencrypt-prod (helm_components.tf), and agentgateway.tf still issues
  # against letsencrypt-prod. With the port-80 listener gone, cert-manager would
  # keep creating one HTTPRoute whose parentRef matches no listener — the route
  # is rejected and retried forever, and the collateral damage is the AGENTGATEWAY
  # certificate, not the substrate one. letsencrypt-prod stays the only issuer here:
  # an internal front ships no Certificate at all (substrate_certificate's count),
  # because DNS-01 would need a Cloud DNS zone this root does not manage.
  #
  # With no front enabled the list is empty and that is correct: nothing here
  # requests a certificate, so the solver has no challenge to place. Do not
  # "help" by leaving a stale Gateway in the list; an HTTPRoute attached to a
  # parent that does not exist is rejected, and cert-manager retries forever.
  acme_solver_parent_refs = concat(
    local.substrate_front_enabled && !local.substrate_front_internal_enabled ? [
      { name = "substrate-ingress", namespace = "ate-system", kind = "Gateway" },
    ] : [],
    local.agentgateway_front ? [
      { name = var.agentgateway_gateway_name, namespace = var.agentgateway_namespace, kind = "Gateway" },
    ] : [],
  )
  # The taint key is upstream's contract, not ours to invent: ate.dev/sandboxClass
  # =<class> is what the atelet DaemonSet tolerates (for any value) and what
  # ate-controller adds to every worker pod automatically for the pool's own
  # class (workerpool_apply.go applySandboxClassToleration). A pool tainted with
  # any other key repels both, so the node would host neither atelet nor workers
  # and no sandbox could ever be created on it — while every pod simply sat
  # Pending with a taint-and-toleration message. The value names the class this
  # pool runs, which must equal the WorkerPool's sandboxClasses entry (gvisor,
  # matching SUBSTRATE_SANDBOX_CLASSES); a microVM class needs its own pool, not
  # this one, because it is the pool that has to provide nested virtualization.
  substrate_taint = {
    key    = "ate.dev/sandboxClass"
    value  = "gvisor"
    effect = "NO_SCHEDULE"
  }
  # GKE rejects provisioned IOPS / throughput on a Persistent Disk boot disk, so
  # the two hyperdisk-only fields are set only when the operator asked for a
  # hyperdisk type.
  substrate_worker_hyperdisk = startswith(var.substrate_worker_disk_type, "hyperdisk-")
}

# ---------------------------------------------------------------------------
# Dedicated worker node pool (parked to 0 by the power workflow, like primary)
# ---------------------------------------------------------------------------

resource "google_container_node_pool" "substrate_nodes" {
  count = local.substrate_enabled ? 1 : 0

  name     = var.substrate_node_pool_name
  project  = var.project_id
  location = var.zone
  cluster  = google_container_cluster.primary.name

  autoscaling {
    min_node_count  = var.substrate_min_nodes
    max_node_count  = var.substrate_max_nodes
    location_policy = "BALANCED"
  }

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  upgrade_settings {
    strategy        = "SURGE"
    max_surge       = 1
    max_unavailable = 0
  }

  node_config {
    machine_type = var.substrate_machine_type
    # boot_disk, not the sibling disk_type / disk_size_gb: those two only speak
    # Persistent Disk, and N4 supports no Persistent Disk type at all (see
    # substrate_worker_disk_type). A pd-balanced boot disk here failed live with
    # "[UNSUPPORTED_OPERATION] pd-balanced disk type cannot be used by
    # n4-standard-4 machine type" — at instance-creation time, after the plan
    # looked clean, because GKE validates the disk type against the machine type
    # only when the MIG provisions a node.
    boot_disk {
      disk_type = var.substrate_worker_disk_type
      size_gb   = var.substrate_worker_disk_size_gb
      # GKE's own baseline for Hyperdisk Balanced, and the point above which the
      # type is billed: provisioning more buys snapshot-throughput headroom, not
      # a bigger disk.
      provisioned_iops       = local.substrate_worker_hyperdisk ? var.substrate_worker_disk_provisioned_iops : null
      provisioned_throughput = local.substrate_worker_hyperdisk ? var.substrate_worker_disk_provisioned_throughput : null
    }
    # COS, not the UBUNTU_CONTAINERD the other pools use: the Substrate docs
    # require COS_CONTAINERD on worker nodes for ComputeClass and for the
    # gc_thresh* / inotify sysctls the installer tunes, and runsc (gVisor) is
    # installed by the substrate installer itself on either image, so Ubuntu
    # bought nothing here. Changing image_type recreates the pool's nodes.
    image_type = "COS_CONTAINERD"

    # This label is for operators, not for the scheduler. The actor's
    # `workerSelector: { ate.dev/worker-pool: <pool> }` matches the labels of the
    # Worker objects — scheduling.go compares against worker.GetLabels(), and
    # ate-controller stamps `ate.dev/worker-pool=<WorkerPool name>` onto the pool's
    # pods itself — so no node label places an actor, and a pool that carries this
    # label but no WorkerPool still schedules nothing. Where actors land is decided
    # by the WorkerPool's own spec.template.nodeSelector (see
    # docs/SUBSTRATE_INTEGRATION.md §5.3). Keeping the label here costs
    # nothing and makes the pool recognizable by eye in `kubectl get nodes`.
    labels = {
      "ate.dev/worker-pool" = var.substrate_worker_pool_label
    }

    oauth_scopes = [
      "https://www.googleapis.com/auth/cloud-platform",
    ]

    metadata = {
      disable-legacy-endpoints = "true"
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }

    shielded_instance_config {
      enable_integrity_monitoring = true
      enable_secure_boot          = false
    }

    taint {
      key    = local.substrate_taint.key
      value  = local.substrate_taint.value
      effect = local.substrate_taint.effect
    }

    kubelet_config {
      insecure_kubelet_readonly_port_enabled = "FALSE"
      max_parallel_image_pulls               = 2
    }
  }

  depends_on = [google_container_cluster.primary]
}

# ---------------------------------------------------------------------------
# Snapshot storage for atelet (actors snapshot to PersistentVolumes)
# ---------------------------------------------------------------------------

resource "kubernetes_storage_class_v1" "substrate_snapshots" {
  count = local.substrate_enabled ? 1 : 0

  metadata {
    name = var.substrate_snapshot_storage_class
  }

  storage_provisioner = "pd.csi.storage.gke.io"
  reclaim_policy      = "Retain"
  volume_binding_mode = "WaitForFirstConsumer"

  parameters = {
    type = "pd-balanced"
  }
}

resource "kubernetes_namespace_v1" "substrate_snapshots" {
  count = local.substrate_enabled ? 1 : 0

  metadata {
    name = "substrate-snapshots"

    labels = {
      "substrate.ate.dev/snapshots"        = "true"
      "pod-security.kubernetes.io/enforce" = "restricted"
    }
  }

  depends_on = [google_container_node_pool.primary_nodes]
}

# The kubernetes provider has no VolumeSnapshotClass resource, so render the
# CRD directly. Snapshots bound to substrate-snapshots' StorageClass persist
# actor suspend/resume state.
resource "kubectl_manifest" "substrate_snapshot_class" {
  count = local.substrate_enabled ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: snapshot.storage.k8s.io/v1
    kind: VolumeSnapshotClass
    metadata:
      name: substrate-snapshot-class
    deletionPolicy: Retain
    driver: pd.csi.storage.gke.io
    parameters:
      namespace: ${kubernetes_namespace_v1.substrate_snapshots[0].metadata[0].name}
  YAML

  depends_on = [kubernetes_storage_class_v1.substrate_snapshots]
}

# ---------------------------------------------------------------------------
# Credential-provider read grant (the step the substrate "Important" note
# requires before ANY credential is injected): the egress gateway's service
# account may read Secrets ONLY in the substrate-credentials namespace.
#
# Default deny is preserved: no wildcards, secrets-only, get/list/watch.
# ---------------------------------------------------------------------------

resource "kubernetes_role_v1" "substrate_credential_reader" {
  count = local.substrate_enabled ? 1 : 0

  metadata {
    name      = "substrate-credential-reader"
    namespace = kubernetes_namespace_v1.substrate_credentials[0].metadata[0].name
  }

  rule {
    api_groups = [""]
    resources  = ["secrets"]
    verbs      = ["get", "list", "watch"]
  }
}

# The ate-system namespace + egress gateway ServiceAccount are created by the
# upstream installer; the subject is parameterized so it can be corrected without
# editing resources. Bound to the installer's atenet-egress SA by default.
resource "kubernetes_role_binding_v1" "substrate_credential_reader" {
  count = local.substrate_enabled ? 1 : 0

  metadata {
    name      = "substrate-credential-reader"
    namespace = kubernetes_namespace_v1.substrate_credentials[0].metadata[0].name
  }

  subject {
    kind      = "ServiceAccount"
    name      = "atenet-egress"
    namespace = "ate-system"
  }

  role_ref {
    kind      = "Role"
    name      = kubernetes_role_v1.substrate_credential_reader[0].metadata[0].name
    api_group = "rbac.authorization.k8s.io"
  }

  depends_on = [kubernetes_role_v1.substrate_credential_reader]
}

# ---------------------------------------------------------------------------
# Actor data-plane ingress (substrateIngressUrl): front atenet-router on its own
# Envoy data plane, reusing the existing Envoy Gateway + cert-manager stack. The
# front is an INTERNAL L4 VIP from the front carve by default
# (var.substrate_front_internal); the EXTERNAL static IP + Let's Encrypt cert is
# the rollback branch. Skipped entirely when substrate_ingress_hostname is empty.
# ---------------------------------------------------------------------------

# The ingress below lives in ate-system, and Terraform runs BEFORE the installer
# that normally creates that namespace (§5 step 2 vs step 3) — the apply then
# dies with `namespaces "ate-system" not found` and no ingress at all. So claim
# it here, gated on the same condition as its contents: with no hostname asked
# for, the installer stays the sole owner. Its own `kubectl apply` of the
# namespace merges into this one rather than failing.
resource "kubernetes_namespace_v1" "substrate_system" {
  count = local.substrate_front_enabled ? 1 : 0

  metadata {
    name = "ate-system"
  }

  depends_on = [google_container_node_pool.primary_nodes]
}

# The two addresses are mutually exclusive, not alternatives on one resource.
# `address_type`, `subnetwork` and `purpose` are immutable, so an EXTERNAL ->
# INTERNAL edit would be a destroy-then-create on the same name anyway; making the
# external one conditional states the intent instead of leaving a plan that reads
# like an in-place update.
resource "google_compute_address" "substrate_ip" {
  count = local.substrate_front_enabled && !local.substrate_front_internal_enabled ? 1 : 0

  name    = "substrate-ip"
  project = var.project_id
  region  = var.region

  depends_on = [google_project_service.required_apis]
}

resource "google_compute_address" "substrate_ip_internal" {
  count = local.substrate_front_internal_enabled ? 1 : 0

  name    = "substrate-ip-internal"
  project = var.project_id
  region  = var.region

  subnetwork = google_compute_subnetwork.subnet.name
  # SHARED_LOADBALANCER_VIP because that is what an L4 ILB's forwarding rule
  # requires of a reserved internal address: a plain internal address is refused by
  # the rule create. It also means the address is a VIP rather than an interface, so
  # nothing may bind it — which is the point: the only consumer is the Service's
  # static-IP pin, and on this branch that pin is the address NAME in
  # `networking.gke.io/load-balancer-ip-addresses` (see the locals below the address
  # pair for why the value field is not rendered as well).
  address_type = "INTERNAL"
  purpose      = "SHARED_LOADBALANCER_VIP"
  address      = cidrhost(local.front_ip_carve, var.substrate_front_host)

  lifecycle {
    precondition {
      # The carve's first usable host is .16: GCP keeps .0-.1, the network, the
      # gateway and the broadcast, and reserves .2-.15 for the internal LB's own
      # machinery.
      condition     = var.substrate_front_host >= 16 && var.substrate_front_host <= 254
      error_message = "substrate_front_host=${var.substrate_front_host} of ${local.front_ip_carve}; internal front VIPs must be allocated from .16 upward."
    }
    # No in-root collision check, because there is nothing left to collide with: the
    # fleet-edge fronts that used to claim hosts in this carve were deleted with the
    # Cloud Run edge, and this is the only address the root pins. The residual risk is
    # cross-root and therefore not computable here (the repo bans a remote_state edge):
    # ../terraform-observability/front.tf allocates its OTLP ILB from this same primary
    # range, and unless an operator pins `telemetry_ilb_ip` GCP may hand out 10.x.0.21.
    # That is a documented operator choice, not something this plan can assert.
    precondition {
      # The interlock. This root creates no Cloud DNS record and no Certificate on
      # the internal branch, so it cannot observe whether the name answers with this
      # VIP or whether the TLS Secret exists — and a green apply here destroys the
      # public front, leaving a hostname that resolves to a released address and a
      # listener with no Secret. The assertion is the only gate that holds.
      condition     = var.substrate_front_dns_tls_ready
      error_message = "substrate_front_internal=true destroys the external front, so point ${var.substrate_ingress_hostname} at ${cidrhost(local.front_ip_carve, var.substrate_front_host)} for VPC clients and create TLS Secret substrate-server-external-tls in ate-system for that name first, then set substrate_front_dns_tls_ready=true. Neither is managed here; docs/SUBSTRATE_INTERNAL_FRONT.md has both."
    }
    # No guard against a host outside the carve, because none is reachable: cidrhost
    # FAILS the plan on an out-of-range host ("prefix of 24 does not accommodate a
    # numbered host 300"), which is louder and earlier than any precondition here.
  }

  depends_on = [google_compute_subnetwork.subnet, google_project_service.required_apis]
}

locals {
  # The asymmetry is load-bearing and pinned by substrate-ingress-config.test.js: the
  # annotation takes the address NAME (GKE feeds that string into the forwarding
  # rule's `address` field, which validates against an address-name regex, so an IP
  # literal is a 400 and no forwarding rule is ever created) while the deprecated
  # `loadBalancerIP` field takes the VALUE.
  #
  # Both branches index a counted resource. Terraform's conditional does not
  # evaluate the branch it does not take, so the `[0]` on the count=0 side is never
  # reached; if a future provider change makes it eager, wrap each side in
  # try(..., null) rather than collapsing the two fields back into one.
  substrate_front_address_name = local.substrate_front_internal_enabled ? google_compute_address.substrate_ip_internal[0].name : google_compute_address.substrate_ip[0].name
  substrate_front_address_ip   = local.substrate_front_internal_enabled ? google_compute_address.substrate_ip_internal[0].address : google_compute_address.substrate_ip[0].address

  # One static-IP source, not two, on the branch that actually runs. GKE says so
  # directly on the Service: `MixedStaticIP — Found both .Spec.LoadBalancerIP and
  # the address-name annotation; consider using the annotation only.` The first
  # cutover apply then spent ~9 minutes in DeletingLoadBalancer →
  # UnexpectedlyRemovedFinalizer gke.networking.io/l4-ilb-v2 → SyncLoadBalancerFailed
  # 409 OPERATION_CANCELED_BY_USER before it settled on the VIP, with the Gateway at
  # AddressNotAssigned the whole time: an in-place external→internal conversion of a
  # Service that carries the address twice is the worst case for that controller. So the
  # internal front is pinned by NAME through the annotation alone, and the value field
  # survives only on the rollback branch, where the address is EXTERNAL and that field is
  # still the documented pin.
  #
  # Rendered as a whole line or nothing, never as an empty string: `loadBalancerIP` set to
  # `""` relies on envoy-gateway's omitempty to keep it off the Service, and set to null it
  # renders the literal word null.
  substrate_front_service_ip_field = local.substrate_front_internal_enabled ? "" : "loadBalancerIP: \"${local.substrate_front_address_ip}\""

  # Merge, not "set to null": a null attribute is rendered, and an annotation the
  # GKE controller does not know is silently ignored — which reads as a decision
  # nobody made rather than as an absence.
  substrate_front_lb_annotations = merge(
    { "networking.gke.io/load-balancer-ip-addresses" = local.substrate_front_address_name },
    local.substrate_front_internal_enabled ? {
      "cloud.google.com/load-balancer-type"  = "Internal"
      "networking.gke.io/load-balancer-mode" = "Regional"
    } : {},
  )

  # Deliberately NO networking.gke.io/internal-load-balancer-allow-global-access,
  # not even `= "false"`. Global access would advertise the ateapi route — which
  # carries no caller authentication — to every network peered or attached to this
  # VPC, and the only callers that need this VIP reach it from inside it.
}

resource "kubectl_manifest" "substrate_certificate" {
  count = local.substrate_front_enabled && !local.substrate_front_internal_enabled ? 1 : 0

  # HTTP-01 only works while the front is publicly reachable on port 80, which is
  # exactly what substrate_front_internal removes — and no DNS-01 issuer may be
  # substituted here either, because that needs a Cloud DNS zone for cert-manager to
  # write the challenge TXT into and this root manages no Cloud DNS. So the internal
  # branch ships no Certificate at all: the operator places the tls Secret by hand,
  # substrate_front_dns_tls_ready asserts it exists, and renewal is theirs.
  yaml_body = <<-YAML
    apiVersion: cert-manager.io/v1
    kind: Certificate
    metadata:
      name: substrate-server-tls
      namespace: ate-system
    spec:
      secretName: substrate-server-external-tls
      issuerRef:
        name: letsencrypt-prod
        kind: ClusterIssuer
        group: cert-manager.io
      dnsNames:
        - "${var.substrate_ingress_hostname}"
  YAML

  # The Secret name stays `substrate-server-external-tls` on both branches: the
  # Gateway's certificateRefs names it, and renaming forces a re-issue into a new
  # Secret with a window where the Gateway references one that does not exist. The
  # misnomer is follow-up work, not this change.
  depends_on = [
    helm_release.cert_manager,
    kubernetes_namespace_v1.substrate_system,
  ]
}

resource "kubectl_manifest" "substrate_envoy_proxy" {
  count = local.substrate_front_enabled ? 1 : 0

  # Per-Gateway infra override, bound to the front's reserved address. The GatewayClass
  # carries no EnvoyProxy any more, so this is what pins the front to its own
  # address; without it Envoy Gateway would create a default LoadBalancer Service
  # with an ephemeral IP and the substrate_ingress_ip output would be a lie.
  # Lives in ate-system so parametersRef needs no cross-namespace ReferenceGrant.
  #
  # The annotations are a rendered map, so an internal front's extra two appear and
  # the external front's absence of them is an absence rather than a null. The
  # static-IP pin above the annotations is one field per branch for the same reason:
  # GKE warns on the Service that sets both, and the address must never be spelled two
  # ways that a later edit can move apart.
  yaml_body = <<-YAML
    apiVersion: gateway.envoyproxy.io/v1alpha1
    kind: EnvoyProxy
    metadata:
      name: substrate-proxy-config
      namespace: ate-system
    spec:
      provider:
        type: Kubernetes
        kubernetes:
          envoyDeployment:
            pod:
              nodeSelector:
                "cloud.google.com/gke-nodepool": "${var.system_node_pool_name}"
          envoyService:
            type: LoadBalancer
            ${local.substrate_front_service_ip_field}
            externalTrafficPolicy: Local
            annotations:
              ${indent(10, yamlencode(local.substrate_front_lb_annotations))}
  YAML

  # externalTrafficPolicy stays Local: this Service is Envoy-owned, not a clone of a
  # ClusterIP the way ../terraform-observability/front.tf's front is, and Local is what
  # preserves the caller's real address. "Fixing" it to Cluster to match that file would
  # drop the source IP and, on a later NEG/BackendConfig move, silently drop packets.
  depends_on = [
    helm_release.envoy_gateway,
    google_compute_address.substrate_ip,
    google_compute_address.substrate_ip_internal,
    kubernetes_namespace_v1.substrate_system,
  ]
}

locals {
  # The port-80 listener existed ONLY so HTTP-01 could reach the front: with an
  # HTTPS listener alone the missing certificate Secret means no data plane at all
  # (Programmed=False, reason=AddressNotAssigned), and HTTP-01 connects to port 80
  # of whatever the A record resolves to. On an internal front there is no
  # reachable port 80 and no HTTP-01, so the listener goes rather than lingering as
  # a cleartext path whose stated reason has disappeared. Every real route already
  # pins sectionName: https.
  substrate_front_listeners = concat(
    [{
      name     = "https"
      port     = 443
      protocol = "HTTPS"
      tls = {
        mode            = "Terminate"
        certificateRefs = [{ name = "substrate-server-external-tls" }]
      }
      allowedRoutes = { namespaces = { from = "Same" } }
    }],
    local.substrate_front_internal_enabled ? [] : [{
      name          = "http"
      port          = 80
      protocol      = "HTTP"
      allowedRoutes = { namespaces = { from = "Same" } }
    }],
  )
}

resource "kubectl_manifest" "substrate_ingress_gateway" {
  count = local.substrate_front_enabled ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: gateway.networking.k8s.io/v1
    kind: Gateway
    metadata:
      name: substrate-ingress
      namespace: ate-system
    spec:
      gatewayClassName: eg
      infrastructure:
        parametersRef:
          group: gateway.envoyproxy.io
          kind: EnvoyProxy
          name: substrate-proxy-config
      listeners:
        ${indent(4, yamlencode(local.substrate_front_listeners))}
  YAML

  depends_on = [
    kubectl_manifest.gateway_class,
    kubectl_manifest.substrate_certificate,
    kubectl_manifest.substrate_envoy_proxy,
  ]
}

resource "kubectl_manifest" "substrate_http_redirect" {
  count = local.substrate_front_enabled && !local.substrate_front_internal_enabled ? 1 : 0

  # sectionName pins this to the port-80 listener; the actor and control-plane
  # routes below attach to every listener they match, so without it actor
  # traffic would terminate in plaintext. It cannot shadow the ACME challenge:
  # Envoy Gateway sorts routes by match precedence (Exact > Regex > PathPrefix,
  # and a "/" prefix counts as the least specific of all), so cert-manager's
  # exact-path solver route always wins on this listener.
  yaml_body = <<-YAML
    apiVersion: gateway.networking.k8s.io/v1
    kind: HTTPRoute
    metadata:
      name: substrate-http-redirect
      namespace: ate-system
    spec:
      parentRefs:
        - group: gateway.networking.k8s.io
          kind: Gateway
          name: substrate-ingress
          sectionName: http
      hostnames:
        - "${var.substrate_ingress_hostname}"
      rules:
        - matches:
            - path:
                type: PathPrefix
                value: /
          filters:
            - type: RequestRedirect
              requestRedirect:
                scheme: https
                port: 443
                statusCode: 301
  YAML

  depends_on = [kubectl_manifest.substrate_ingress_gateway]
}

resource "kubectl_manifest" "substrate_actor_route" {
  count = local.substrate_front_enabled ? 1 : 0

  # atenet-router forwards to the target actor via the `ate-target-actor`
  # header the backend sets; the router service/port come from the installer.
  yaml_body = <<-YAML
    apiVersion: gateway.networking.k8s.io/v1
    kind: HTTPRoute
    metadata:
      name: substrate-actors
      namespace: ate-system
    spec:
      parentRefs:
        - name: substrate-ingress
          namespace: ate-system
          # https only. Attaching to the port-80 listener too would tie with the
          # redirect route on match precedence (both are a "/" PathPrefix, which
          # Envoy Gateway scores as zero characters), leaving it to insertion
          # order whether this traffic answers in plaintext.
          sectionName: https
      hostnames:
        - "${var.substrate_ingress_hostname}"
      rules:
        - matches:
            - path:
                type: PathPrefix
                value: /
          backendRefs:
            - name: atenet-router
              port: 8444
  YAML

  depends_on = [kubectl_manifest.substrate_ingress_gateway]
}

# ---------------------------------------------------------------------------
# Long-lived request overrides. Envoy's default request timeout would abort a
# streaming planning run (the actor data plane holds one POST open for the whole
# run) and a control-plane gRPC stream; the client-side SUBSTRATE_TIMEOUT_MS is
# the real bound. `0s` disables the timeout, so the client owns the deadline.
# Any front added later needs the same treatment on its streaming routes —
# agentgateway spells it `traffic.timeouts.request: 0s` on the policy plus
# `backend.http.requestTimeout` on the backend, and a run that dies at 30s in
# the middle of a stream is this exact omission.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "substrate_actor_route_traffic" {
  count = local.substrate_front_enabled ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: gateway.envoyproxy.io/v1alpha1
    kind: BackendTrafficPolicy
    metadata:
      name: substrate-actors-traffic
      namespace: ate-system
    spec:
      targetRefs:
        - group: gateway.networking.k8s.io
          kind: HTTPRoute
          name: substrate-actors
      timeout:
        http:
          requestTimeout: 0s
  YAML

  depends_on = [kubectl_manifest.substrate_actor_route]
}

# ---------------------------------------------------------------------------
# Control-plane ingress (substrateUrl): serve the ateapi gRPC service on the
# SAME hostname, matched by its service-path prefix so it outranks the actor
# route's "/" catch-all. Opt-in, because this adds no caller authentication and
# ateapi creates/deletes actors and mints actor JWTs.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "substrate_control_plane_route" {
  count = local.substrate_front_enabled && var.substrate_control_plane_public ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: gateway.networking.k8s.io/v1
    kind: HTTPRoute
    metadata:
      name: substrate-control-plane
      namespace: ate-system
    spec:
      parentRefs:
        - name: substrate-ingress
          namespace: ate-system
          # https only. Attaching to the port-80 listener too would tie with the
          # redirect route on match precedence (both are a "/" PathPrefix, which
          # Envoy Gateway scores as zero characters), leaving it to insertion
          # order whether this traffic answers in plaintext.
          sectionName: https
      hostnames:
        - "${var.substrate_ingress_hostname}"
      rules:
        - matches:
            - path:
                type: PathPrefix
                # SERVICE_PATH in packages/shared-core/src/agent/substrate.js
                value: /substrate.ateapi.v1.Control
          backendRefs:
            - name: ${var.substrate_ateapi_service}
              port: ${var.substrate_ateapi_port}
  YAML

  depends_on = [kubectl_manifest.substrate_ingress_gateway]
}

resource "kubectl_manifest" "substrate_control_plane_traffic" {
  count = local.substrate_front_enabled && var.substrate_control_plane_public ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: gateway.envoyproxy.io/v1alpha1
    kind: BackendTrafficPolicy
    metadata:
      name: substrate-control-plane-traffic
      namespace: ate-system
    spec:
      targetRefs:
        - group: gateway.networking.k8s.io
          kind: HTTPRoute
          name: substrate-control-plane
      timeout:
        http:
          requestTimeout: 0s
  YAML

  depends_on = [kubectl_manifest.substrate_control_plane_route]
}

# ---------------------------------------------------------------------------
# Minting the control-plane bearer, narrowly.
#
# The ateapi Control plane admits exactly one credential: a projected service
# account token for `system:serviceaccount:ate-system:ate-client` with audience
# `api.ate-system.svc` (ConfigMap ate-api-authentication). The gateway and
# planner run on Cloud Run and cannot reach the cluster API server as
# themselves, so `.github/workflows/substrate-token-rotate.yml` mints it with
#   kubectl -n ate-system create token ate-client \
#     --audience=api.ate-system.svc --duration=43200s
# and publishes it to Secret Manager (deploy/gcp/terraform/substrate_token.tf
# holds the container and its two IAM grants). Terraform writes none of the
# VALUE — only the permission to create it.
#
# `kubectl create token` is NOT a `serviceaccounts` call: it hits the
# `serviceaccounts/token` SUBRESOURCE with verb `create`. Granting `get` or
# `create` on `serviceaccounts` leaves the command at a 403 that reads like a
# missing role rather than a missing subresource.
#
# Do not lean on roles/container.admin. GKE's RBAC model does not promise that
# an IAM role implies a Kubernetes RBAC rule, so the day the project swaps
# container.admin for a narrower pool role the rotation breaks in CI instead of
# at apply. One verb is cheaper than that outage, and it is the same argument
# ci_rbac.tf:9 makes for the power workflow.
# ---------------------------------------------------------------------------

locals {
  # Gated on the FRONT, not on the control-plane route. The Role grants `create` on
  # `serviceaccounts/token` for `ate-client` only, to one User; it publishes no hop
  # and reaches nothing, and substrate-token-rotate.yml needs it whether or not the
  # ateapi route is published on the front. Gating it on
  # var.substrate_control_plane_public coupled a CI permission to a routing decision
  # for no reason: flipping the route off would have deleted the mint grant and
  # broken the rotator, even though the orchestrator still needs that bearer however
  # it reaches the control plane.
  #
  # The route itself still spells its own gate inline — substrate-workflow-config.test.js
  # asserts exactly that, because that is the switch that decides whether ateapi is
  # reachable from outside the cluster.
  substrate_token_minter_enabled = local.substrate_front_enabled

  # A GCP service account that reaches GKE through Workload Identity Federation
  # is presented by the auth webhook with its email as the Kubernetes USERNAME,
  # so the subject below is a User and not a ServiceAccount (see ci_rbac.tf:55
  # for the same statement). A `kind: ServiceAccount` subject names only a
  # Kubernetes-native SA in that namespace and would bind nothing.
  substrate_token_creator_user = var.substrate_token_creator_user != "" ? var.substrate_token_creator_user : "gh-deployer@${var.project_id}.iam.gserviceaccount.com"
}

resource "kubectl_manifest" "substrate_ate_client_token_role" {
  count = local.substrate_token_minter_enabled ? 1 : 0

  # Pinned to ate-client by resourceNames: without them this would let the job
  # mint tokens for every service account in ate-system, including the
  # installer's own privileged ones.
  yaml_body = <<-YAML
    apiVersion: rbac.authorization.k8s.io/v1
    kind: Role
    metadata:
      name: substrate-ate-client-token-minter
      namespace: ate-system
    rules:
      - apiGroups: [""]
        resources: ["serviceaccounts/token"]
        resourceNames: ["ate-client"]
        verbs: ["create"]
  YAML

  depends_on = [kubernetes_namespace_v1.substrate_system]
}

resource "kubectl_manifest" "substrate_ate_client_token_role_binding" {
  count = local.substrate_token_minter_enabled ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: rbac.authorization.k8s.io/v1
    kind: RoleBinding
    metadata:
      name: substrate-ate-client-token-minter
      namespace: ate-system
    roleRef:
      apiGroup: rbac.authorization.k8s.io
      kind: Role
      name: substrate-ate-client-token-minter
    subjects:
      - apiGroup: rbac.authorization.k8s.io
        kind: User
        name: ${local.substrate_token_creator_user}
  YAML

  depends_on = [kubectl_manifest.substrate_ate_client_token_role]
}
