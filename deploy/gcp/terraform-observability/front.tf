# ---------------------------------------------------------------------------
# The internal front: how a Cloud Run service pushes OTLP to a cluster-internal collector.
#
# billing and the orchestrator run on Cloud Run (../terraform), so their actor-session metric
# push (packages/shared-core/src/otel/actor-metrics.js, D5/D6) has no route to
# otel-collector.telemetry.svc.cluster.local — that name only resolves in-cluster. The front is
# a private address in the VPC plus Direct VPC egress on the two services, and it is DARK by
# default on both sides: var.telemetry_front_enabled here, the matching `vpc_access` change in
# ../terraform there. APPLY.md states the pairing, because the failure of setting only one half
# is invisible at plan time — with egress but no front, the exporter dials a connection-refused;
# with a front but no egress, Cloud Run quietly resolves the private name to nothing and the
# series simply never appear, which reads as "the sweeper is not running" rather than a network
# problem.
#
# Two services, deliberately, for the collector, in one file:
#
#   1. The reserved address. Only created when the operator has not supplied one
#      (var.telemetry_ilb_ip), so an existing `observability-otlp-ilb` can be adopted without
#      Terraform trying to own it.
#   2. A SECOND Service object selecting the collector's pods, rather than flipping the chart's
#      own ClusterIP to LoadBalancer. The chart's service is what the in-cluster producers dial
#      and what the ServiceMonitor's `selector.matchLabels` resolve through; making it a
#      cluster-managed LB adds an annotation surface the chart does not model, and a chart
#      upgrade would reset it. A separate front means the ClusterIP stays exactly as
#      values/otel-collector/base.yaml renders it.
#
# The address field/annotation asymmetry is the repo's own, recorded in each front
# (terraform-substrate-gke/agentgateway.tf:89-120 and substrate.tf:368-377) and asserted for
# every public front by substrate-ingress-config.test.js's "the static IP annotation is fed the
# address NAME" test: `loadBalancerIP` takes the
# VALUE, `networking.gke.io/load-balancer-ip-addresses` takes the NAME — an IP literal in the
# annotation is rejected by the forwarding-rule create, so the front silently never gets its
# reserved address. Kept as the raw deprecated field here for the same reason the substrate root
# keeps it: on the newer backend-service path the field alone is ignored, and the annotation
# alone races the ephemeral IP the controller grabbed first. Both, in these two shapes.
#
# The file carries a second front at the bottom — the same shape pointed at the self-hosted
# Langfuse instead of the collector. It is here rather than in langfuse.tf because the address,
# the firewall source range and the node tag it targets are this file's decisions, and
# langfuse.tf's own header says it installs the release without fronting it.
# ---------------------------------------------------------------------------

locals {
  telemetry_front_enabled = var.stack_enabled && var.telemetry_front_enabled
  # Whichever address the front pins: the operator's existing one, or the one this root
  # reserves. ONE local because the firewall, the Service, the outputs and APPLY.md's verify
  # step all have to name the same IP, and a second spelling is how an output ends up
  # reporting an address the Service never bound.
  telemetry_front_ip = local.telemetry_front_enabled ? (
    var.telemetry_ilb_ip != "" ? var.telemetry_ilb_ip : google_compute_address.telemetry_ilb[0].address
  ) : ""
}

resource "google_compute_address" "telemetry_ilb" {
  count = local.telemetry_front_enabled && var.telemetry_ilb_ip == "" ? 1 : 0

  name         = "observability-otlp-ilb"
  project      = var.project_id
  region       = var.region
  address_type = "INTERNAL"
  # SHARED_LOADBALANCER_VIP is the only purpose an ILB Service may consume; a plain internal
  # address (purpose "") is rejected by the GKE controller with an error that names the
  # subnet, not the purpose, which is a fun ten minutes.
  purpose    = "SHARED_LOADBALANCER_VIP"
  subnetwork = var.vpc_subnet

  labels = local.gcp_labels

  lifecycle {
    precondition {
      condition     = !local.telemetry_front_enabled || var.telemetry_ilb_ip != "" || var.vpc_subnet != ""
      error_message = "vpc_subnet is required when telemetry_front_enabled is set and telemetry_ilb_ip is empty: a regional internal address must be allocated inside the subnet the Service's backend is in."
    }
  }
}

resource "kubernetes_service_v1" "otlp_front" {
  count = local.telemetry_front_enabled ? 1 : 0

  metadata {
    name      = "otel-collector-ilb"
    namespace = var.namespace

    labels = merge(local.common_labels, { "fleet.dev/role" = "front" })

    annotations = merge(
      { "cloud.google.com/load-balancer-type" = "Internal" },
      # Only when this root owns the address: the annotation wants a resource NAME, and an
      # operator-supplied IP has no name this root knows. With the field alone the front gets
      # the right IP on the current GKE backends, and APPLY.md's verify reads the bound address
      # back rather than trusting it.
      var.telemetry_ilb_ip == "" ? {
        "networking.gke.io/load-balancer-ip-addresses" = google_compute_address.telemetry_ilb[0].name
      } : {},
    )
  }

  spec {
    type = "LoadBalancer"

    # The collector chart's own selector labels (verified in the rendered Service above),
    # including `component`, which is what distinguishes the collector's pods from any other
    # `app.kubernetes.io/name` match in the namespace.
    selector = {
      "app.kubernetes.io/name"     = "opentelemetry-collector"
      "app.kubernetes.io/instance" = local.collector_service
      "component"                  = "standalone-collector"
    }

    # Both OTLP listeners: 4317 gRPC for the kagent/substrate producers, 4318 HTTP for the
    # Cloud Run services (packages/shared-core/src/otel/actor-metrics.js speaks OTLP/HTTP, so
    # 4318 is the half this front exists for; 4317 rides along because a front that serves one
    # and not the other is a second object to remember later).
    port {
      name        = "otlp"
      port        = 4317
      target_port = 4317
      protocol    = "TCP"
    }

    port {
      name        = "otlp-http"
      port        = 4318
      target_port = 4318
      protocol    = "TCP"
    }

    # The chart's own ClusterIP service stays untouched; this object only exists to be
    # fronted, so an operator who removes the front removes nothing in-cluster.
    internal_traffic_policy = "Cluster"
  }

  depends_on = [
    helm_release.collector,
    kubernetes_namespace_v1.telemetry,
  ]
}

# ---------------------------------------------------------------------------
# The one firewall rule, and why it is scoped the way it is.
#
# Direct VPC egress from Cloud Run arrives at a node with a source IP from the subnet's PRIMARY range
# (var.cloud_run_egress_cidr) — that is the shape ../terraform configures for the gateway, with no
# paid Serverless connector, and ../terraform/variables.tf:350-353 states the primary-range rule
# explicitly. So that is the source half of the grant: tcp 4317/4318 from that range only. (A Serverless
# VPC connector, which this fleet does not use, would instead come from a PRIVATE_NATIVE_INGRESS
# secondary range — an operator who switches one on must move this value with it, and `terraform plan`
# shows the rule changing.) The target half is `target_tags` on the tag this root's own pool carries
# (node_pool.tf sets local.observability_node_tag). It is a user-managed tag rather than GKE's auto
# tag because the auto tag is `gke-<cluster>-<pool>-<hash>`: the hash changes when the pool is
# recreated, so an auto-tag-scoped rule silently stops matching after an auto-repair — which for a
# metrics path is not an error, it is a series that quietly stops.
#
# Why a tag and not a label: a GCP firewall has exactly two target axes, `target_tags` and
# `target_service_accounts`. Label-based targeting does not exist in the provider schema
# (`target_service_labels` fails validate as "Unsupported block type"), and the SA axis would name
# a service account this root does not own — the cluster and its node SA belong to
# ../terraform-substrate-gke. That is also why the pool carries `local.gcp_labels` for identification
# but the GRANT rides on tags.
#
# One honest limit of the tag form, stated here rather than discovered at apply time: target_tags
# matches INSTANCES by tag, so any future VM or pool in this network that carries the same tag is
# also a target. That is why the tag lives on THIS pool and nowhere else in the repo, and why the
# NetworkPolicy below is the half that narrows the grant to the collector's pods.
#
# The alternative this refuses: `0.0.0.0/0` or no target filter at all. A GKE firewall rule on
# the OTLP ports open to the VPC is an unauthenticated span/log ingest endpoint (OTLP receivers
# do not authenticate by default), and without a target filter it permits those ports on EVERY
# node in the network — including the substrate pools, where a gVisor actor runs
# model-influenced code. Same conclusion the actor-egress RBAC reaches from the other side.
# ---------------------------------------------------------------------------
resource "google_compute_firewall" "telemetry_otlp" {
  # NOT `&& var.cloud_run_egress_cidr != ""`: a rule skipped because its source is empty is a front with
  # no reachable backends and no error, and a lifecycle precondition inside a resource whose count
  # is 0 never evaluates. So the count depends on the flag alone and the guard below does the
  # refusing — a plan that fails beats a front that quietly does nothing.
  count = local.telemetry_front_enabled ? 1 : 0

  name    = "fleet-observability-otlp-from-services"
  project = var.project_id
  network = var.vpc_network

  direction = "INGRESS"
  priority  = 1000

  allow {
    protocol = "tcp"
    # The same list the Service exposes and the NetworkPolicy admits, from one local (main.tf).
    # tostring() because the API takes strings and the local is a list of numbers.
    ports = [for port in local.otel_otlp_ports : tostring(port)]
  }

  source_ranges = [var.cloud_run_egress_cidr]
  # The same string node_pool.tf writes into node_config.tags, from one local — the rule cannot
  # target a tag the pool does not have, and a two-spelling grant is how this becomes a front whose
  # traffic is denied by a rule that reads correctly.
  target_tags = [local.observability_node_tag]

  lifecycle {
    precondition {
      condition     = !local.telemetry_front_enabled || (var.vpc_network != "" && var.cloud_run_egress_cidr != "")
      error_message = "vpc_network and cloud_run_egress_cidr are required when telemetry_front_enabled is true: the firewall needs the network to attach to and the egress source range to allow, and an empty source_ranges is a rule that permits NOTHING (which is how a front comes up with no reachable backends and no error)."
    }

    precondition {
      # cloud_run_egress_cidr feeds BOTH halves (the firewall's source_ranges and the NetworkPolicy's
      # ipBlock), and both take a CIDR block, not a `<subnet>/<range-name>` pair. A value in the
      # name form is not a network: the firewall rejects it at apply, but the NetworkPolicy is a
      # kubernetes_manifest — the API accepts any string in `cidr` and then matches nothing, so
      # the Cloud Run half of the front fails closed with no error anywhere. Checked once, here.
      condition     = !local.telemetry_front_enabled || can(cidrhost(var.cloud_run_egress_cidr, 0))
      error_message = "cloud_run_egress_cidr must be a CIDR block (e.g. 10.24.0.0/20), not a <subnet>/<range-name> pair: it is the firewall's source range AND the NetworkPolicy's ipBlock, and a name-form value parses into no network — the pod layer then admits nobody while the rule reads correct."
    }
  }
}

# ---------------------------------------------------------------------------
# The collector's NetworkPolicy — the pod-level half of the same grant.
#
# Why both objects exist: the firewall decides which PACKETS reach this VPC's nodes; the
# NetworkPolicy decides which of them the collector's pod accepts. On the substrate pools that
# separation is load-bearing rather than theoretical — `deploy/gcp/terraform-substrate-gke/
# network.tf` installs a default-deny in `ate-system` with explicitly whitelisted peers and
# deliberately does NOT trust the fabric, so on those nodes the NetworkPolicy layer is what
# actually admits traffic and a firewall rule alone buys nothing. On this dedicated pool nothing
# denies by default, so the firewall is what protects the collector, and this object is what
# keeps it that way if a default-deny is ever applied cluster-wide.
#
# Why the policy has to be written at all, per the cluster's current state:
# terraform-substrate-gke/gke.tf:56 sets `network_policy_config { disabled = true }`, so as of
# this root the object is admitted and then not enforced by the dataplane. That is NOT a reason
# to omit it — it is the reason it sits next to the firewall rule with both reading the same
# locals: the firewall is real today, the NetworkPolicy is the pod-scoped rule that takes effect
# the day the addon is switched on, and the pair cannot drift because there is one value.
# Recorded as a gap in docs/OBSERVABILITY_LOCAL_TO_GKE.md §6 rather than presented as protection.
#
# egress is deliberately not restricted: the collector's egress set is dynamic (it dials Tempo,
# Loki, optionally Cloud Trace, and any kagent/substrate pod is a peer), and a policy that
# enumerates egress is the failure mode where a new store silently stops receiving.
# ---------------------------------------------------------------------------
resource "kubernetes_manifest" "collector_network_policy" {
  count = local.telemetry_front_enabled ? 1 : 0

  manifest = {
    apiVersion = "networking.k8s.io/v1"
    kind       = "NetworkPolicy"

    metadata = {
      name      = "otel-collector-otlp-ingress"
      namespace = var.namespace
      labels    = merge(local.common_labels, { "fleet.dev/telemetry" = "enabled" })
    }

    spec = {
      podSelector = {
        # The collector chart's own selector labels, for the same reason the ServiceMonitor
        # matches on them: a policy that selects no pod is a policy that denies everything
        # to the front and looks correctly applied.
        matchLabels = {
          "app.kubernetes.io/name"     = "opentelemetry-collector"
          "app.kubernetes.io/instance" = local.collector_service
          "component"                  = "standalone-collector"
        }
      }

      policyTypes = ["Ingress"]

      ingress = [
        # (a) the producer namespaces, by name label. A NetworkPolicy `from` accepts only
        # podSelector / namespaceSelector / ipBlock — there is no node selector, which is worth
        # stating because "allow this pool's nodes" is the intuitive rule and is not
        # expressible. `kubernetes.io/metadata.name` is the immutable label every namespace
        # carries since 1.21, so this is a name match, not a label the operator has to add.
        {
          from = [{
            namespaceSelector = {
              matchExpressions = [{
                key      = "kubernetes.io/metadata.name"
                operator = "In"
                values = [
                  var.namespace,
                  var.substrate_namespace,
                  var.kagent_namespace,
                ]
              }]
            }
          }]
          ports = local.otel_otlp_policy_ports
        },
        # (b) the Cloud Run side of the front: Direct VPC egress arrives from the subnet's
        # serverless secondary range, which is not a namespace, so it can only be expressed as an
        # ipBlock. The SAME var.cloud_run_egress_cidr the firewall allows, on purpose: the rule and the
        # policy are two layers of one grant, and two variables is how you get a firewall that
        # admits a range the pod layer drops. Its shape is validated once, in the firewall block.
        {
          from = [{
            ipBlock = { cidr = var.cloud_run_egress_cidr }
          }]
          ports = local.otel_otlp_policy_ports
        },
      ]
    }
  }

  depends_on = [
    kubernetes_namespace_v1.telemetry,
    helm_release.collector,
  ]

  lifecycle {
    precondition {
      condition     = !local.telemetry_front_enabled || var.cloud_run_egress_cidr != ""
      error_message = "cloud_run_egress_cidr is required when the front is enabled: the NetworkPolicy's second ingress entry is the Cloud Run source range, and an empty cidr is a policy that admits only in-cluster traffic — so the front's own purpose (a Cloud Run OTLP push) fails closed with no error anywhere."
    }
  }
}


# ---------------------------------------------------------------------------
# The Langfuse front: the same shape, aimed at the trace store instead of the collector.
#
# WHY IT EXISTS. langfuse.tf installs the release ClusterIP-only, so every consumer that lives inside
# the cluster dials `langfuse-web.<langfuse_namespace>.svc.cluster.local:3000` — right for kagent
# pods, LiteLLM and the fleet BFF (../terraform-fleet), wrong for billing and the orchestrator, which
# run on Cloud Run (../terraform) and cannot resolve a cluster name at all. Those two are not
# optional consumers of the same host: the orchestrator is the OTLP sink writer
# (packages/shared/src/agent/langfuse.js) and one of the platform's two Analytics readers
# (services/orchestrator/src/routes/observability.js → GET /api/public/v2/observations). Without a
# front, repointing ../terraform's `langfuse_base_url` at the in-cluster address is a silently dead
# sink — `langfuse_logger` swallows an export failure, so the service keeps passing its probes while
# writing zero traces. docs/CONTEXT_INSPECTOR.md states the read half, and which of the two readers
# the panel belongs to; this is the reach that makes the other one possible off-cluster.
#
# WHAT IT DOES NOT DO. It fronts the API/ingest port to the VPC and nothing else. No Ingress, no
# Gateway, no HTTPRoute, no Certificate, and `langfuse_console_url` stays unset: the console
# remains a `kubectl port-forward` (docs/LANGFUSE_LOCAL_TO_GKE.md §3), which is the half of the
# old "Langfuse gets no front of its own, not even an internal one" rule that still holds — see
# deploy/gcp/langfuse-cloud.test.js, rewritten with this section rather than routed around. The
# part that relaxed is the reachability clause, and it could relax because what sits behind this
# port authenticates: every route under /api/public wants the Basic key pair, whereas an OTLP
# receiver accepts any span from anyone. That asymmetry is also why the collector's front is the
# one that refuses to be open to the VPC at large.
#
# WHY ITS OWN ADDRESS RATHER THAN THE COLLECTOR'S. Two GKE ILB Services may share one reserved
# internal address when their port sets are disjoint, and sharing would buy nothing: an internal
# address is free, whereas a shared one couples two decisions that have no reason to move
# together — the collector front gaining a third OTLP listener would collide with this Service at
# apply time, and APPLY.md §5's verify step reads back "the bound address" of one named Service.
# One front, one address, one output to read.
#
# NOT PAIRED WITH A NetworkPolicy, unlike the collector above, and that is the more careful choice
# rather than the less. A policy has to enumerate what it admits, and langfuse-web's in-cluster
# dialers are not all objects this root owns (LiteLLM's callback, the fleet's own services, an
# operator's port-forward). Nothing in this namespace denies today, so a partial policy would be
# the ONLY thing restricting in-cluster clients — an outage waiting for
# terraform-substrate-gke/gke.tf to flip `network_policy_config` on, disguised as a hardening
# step. The boundary is the firewall (source range + this pool's tag) plus the port's own
# authentication. Recorded as an open gap in docs/OBSERVABILITY_LOCAL_TO_GKE.md §6.
#
# DARK ON THREE FLAGS, each one load-bearing separately: `stack_enabled` (no cluster, nothing to
# front), `langfuse_enabled` (no release, so a front with no backends), `langfuse_front_enabled`
# (the operator's choice). The last is deliberately NOT folded into `langfuse_enabled`, because
# installing a trace store is not a request to publish it to the network — an operator may
# self-host Langfuse purely for in-cluster producers, which is the shape fleet-local runs.
# ---------------------------------------------------------------------------

locals {
  langfuse_front_enabled = var.stack_enabled && var.langfuse_enabled && var.langfuse_front_enabled
  # Same single-local rule as the collector front: the address the Service pins, the address the
  # outputs report and the address APPLY.md tells the operator to curl must be one value, because
  # `var.langfuse_ilb_ip` lets an existing address be adopted without this root owning it.
  langfuse_front_ip = local.langfuse_front_enabled ? (
    var.langfuse_ilb_ip != "" ? var.langfuse_ilb_ip : google_compute_address.langfuse_ilb[0].address
  ) : ""
}

resource "google_compute_address" "langfuse_ilb" {
  count = local.langfuse_front_enabled && var.langfuse_ilb_ip == "" ? 1 : 0

  name         = "observability-langfuse-ilb"
  project      = var.project_id
  region       = var.region
  address_type = "INTERNAL"
  purpose      = "SHARED_LOADBALANCER_VIP"
  subnetwork   = var.vpc_subnet

  labels = local.gcp_labels

  lifecycle {
    precondition {
      condition     = !local.langfuse_front_enabled || var.langfuse_ilb_ip != "" || var.vpc_subnet != ""
      error_message = "vpc_subnet is required when langfuse_front_enabled is set and langfuse_ilb_ip is empty: a regional internal address must be allocated inside the subnet the Service's backend is in."
    }
  }
}

resource "kubernetes_service_v1" "langfuse_front" {
  count = local.langfuse_front_enabled ? 1 : 0

  metadata {
    name      = "langfuse-web-ilb"
    namespace = var.langfuse_namespace

    labels = merge(local.common_labels, { "fleet.dev/role" = "front" })

    annotations = merge(
      { "cloud.google.com/load-balancer-type" = "Internal" },
      # The name/VALUE asymmetry recorded at the top of this file: the field wants the IP, the
      # annotation wants the resource NAME, and only when this root owns the address.
      var.langfuse_ilb_ip == "" ? {
        "networking.gke.io/load-balancer-ip-addresses" = google_compute_address.langfuse_ilb[0].name
      } : {},
    )
  }

  spec {
    type = "LoadBalancer"

    # The web pods only — never the workers. A front that selects both would send API traffic to
    # a pod with no HTTP listener bound on 3000 and report the failure as intermittent 503s.
    selector = local.langfuse_web_pod_selector

    # One port, and it is the console's port: Langfuse v3 serves the OTLP sink
    # (/api/public/otel/v1/traces) and the Analytics reads (/api/public/v2/observations) on the
    # same NextJS listener as the UI. Fronting that listener publishes the API, not the UI,
    # because nothing here answers a browser — there is no DNS name, no TLS and no route to the
    # login flow, which is what keeps the console half of the old invariant intact.
    port {
      name        = "langfuse-api"
      port        = local.langfuse_web_port
      target_port = local.langfuse_web_port
      protocol    = "TCP"
    }

    # The chart's own ClusterIP service stays untouched, exactly as with the collector: this
    # object exists only to be fronted, and in-cluster producers keep dialing the Service name.
    internal_traffic_policy = "Cluster"
  }

  depends_on = [
    helm_release.langfuse,
    kubernetes_namespace_v1.langfuse,
  ]

  lifecycle {
    precondition {
      # A front for an install that does not exist is not a dark front, it is a LoadBalancer with
      # no endpoints: the address binds, the health check fails, and the consumer's dial hangs
      # until its own timeout — the worst possible shape for a path that swallows failures.
      condition     = !local.langfuse_front_enabled || var.langfuse_enabled
      error_message = "langfuse_front_enabled requires langfuse_enabled: this root cannot front a Langfuse it does not install, and an ILB with no healthy backends reads as a network problem rather than a missing release."
    }

    precondition {
      # Same one-value rule as the collector front: the firewall below is the only thing keeping
      # this address from being dialable by every VM in the network, including the substrate
      # pools that run model-influenced code. An empty source range would make the rule permit
      # nothing while the front looks up.
      condition     = !local.langfuse_front_enabled || (var.vpc_network != "" && var.cloud_run_egress_cidr != "")
      error_message = "vpc_network and cloud_run_egress_cidr are required when langfuse_front_enabled is true: the firewall needs the network to attach to and the egress source range to allow, and an empty source_ranges is a rule that permits NOTHING — a bound address nobody can dial, with no error anywhere in the plan."
    }
  }
}

# The pod-level half is deliberately absent (see the header). This rule is the whole grant, so it
# reads the same two locals the collector's rule does: one source range, one node tag.
resource "google_compute_firewall" "langfuse_api" {
  # `&& var.cloud_run_egress_cidr != ""` is NOT in the count, for the reason recorded on the
  # collector's rule: a resource skipped because its input is empty produces no error, and a
  # precondition inside a count = 0 resource never evaluates. The guard below does the refusing.
  count = local.langfuse_front_enabled ? 1 : 0

  name    = "fleet-observability-langfuse-from-services"
  project = var.project_id
  network = var.vpc_network

  direction = "INGRESS"
  priority  = 1000

  allow {
    protocol = "tcp"
    # The one port the Service exposes, from the same local — a rule that allows 3001 because the
    # Service says 3000 is a front that refuses.
    ports = [tostring(local.langfuse_web_port)]
  }

  source_ranges = [var.cloud_run_egress_cidr]
  target_tags   = [local.observability_node_tag]
}
