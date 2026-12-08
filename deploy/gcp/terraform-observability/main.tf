provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

# The cluster belongs to ../terraform-substrate-gke. Read, never managed — the
# same rule terraform-flexprice and terraform-litellm run under: a second owner
# would fight the first over node pools, and `terraform destroy` here must be
# incapable of taking the substrate control plane down.
data "google_container_cluster" "substrate" {
  count    = var.stack_enabled ? 1 : 0
  project  = var.project_id
  location = var.zone
  name     = var.cluster_name
}

locals {
  cluster_host  = var.stack_enabled ? "https://${data.google_container_cluster.substrate[0].endpoint}" : ""
  cluster_ca    = var.stack_enabled ? base64decode(data.google_container_cluster.substrate[0].master_auth[0].cluster_ca_certificate) : ""
  cluster_token = data.google_client_config.default.access_token

  common_labels = {
    "fleet.dev/managed-by" = "terraform"
    "fleet.dev/component"  = "observability"
    "fleet.dev/root"       = "terraform-observability"
  }

  # The same facts in the shape GCP labels accept: a GCP label key may not
  # contain '.', so feeding common_labels to a node pool, secret or address is a
  # 400 at apply time. (terraform-litellm/main.tf records it once; every root
  # repeats it deliberately rather than sharing a module.)
  gcp_labels = {
    fleet_dev_managed_by = "terraform"
    fleet_dev_component  = "observability"
    fleet_dev_root       = "terraform-observability"
  }

  # The GCE NETWORK TAG this root's pool carries, and the reason it is SET rather than inherited:
  # GKE's own auto tag is `gke-<cluster>-<pool>-<hash>` and no Terraform can predict the hash, so a
  # firewall written against it either guesses or stops matching after node auto-repair — and for a
  # metrics path the second one is not an error, it is a series that quietly stops. A user-managed
  # tag makes the front's target a value this root owns, and `terraform plan` shows the day it
  # stops matching the pool.
  #
  # A TAG rather than a LABEL, because a label is not a firewall target at all:
  # google_compute_firewall takes `target_tags` and `target_service_accounts`, and the provider
  # schema rejects any label-based targeting (`target_service_labels` fails validate as
  # "Unsupported block type"). The other least-privilege axis, the node service account, is not
  # nameable from here: the cluster and its SA belong to ../terraform-substrate-gke. So
  # node_pool.tf writes this tag and front.tf targets it — ONE local, both sides of the grant.
  #
  # RFC1035 shape (lowercase letters, digits, dashes) is a hard API constraint on a tag, which is
  # why this is `fleet-observability` and not the dotted fleet.dev/* form used for Kubernetes labels.
  observability_node_tag = "fleet-observability"

  # The OTLP listeners, in the two shapes this root needs them in: a list of numbers for the
  # firewall's `allow.ports` (stringified there) and port stanzas for the NetworkPolicy. ONE local
  # because the front's Service, the firewall, and both ingress entries of the collector policy must
  # name the same two ports; a rule that lists 4317 and forgets 4318 is the OTLP/HTTP half — the one
  # this front exists for — failing closed.
  otel_otlp_ports = [4317, 4318]
  otel_otlp_policy_ports = [
    for port in local.otel_otlp_ports : { port = port, protocol = "TCP" }
  ]

  # Placement. The pool is tainted NO_SCHEDULE, so a pod that does not both select
  # and tolerate it is unschedulable — and it does not fail fast: it sits Pending
  # until `atomic` rolls the release back at 900s, which is why this is ONE local
  # shared by every release in this root (kps.tf, collector.tf, tempo.tf, loki.tf,
  # agentevals.tf) and by the hand-written pod objects in front.tf.
  observability_placement = {
    nodeSelector = { "cloud.google.com/gke-nodepool" = var.node_pool_name }
    tolerations = [{
      key      = "fleet.dev/dedicated"
      operator = "Equal"
      value    = "observability"
      effect   = "NoSchedule"
    }]
  }

  # The collector binary is READ from the local stack's manifest rather than
  # restated here. fleet-local/deploy/observability/otel-system.json is the source
  # of truth for the image the whole `substrate_*` contract was measured against,
  # and a literal copied into a variables.tf default is a second home that drifts:
  # the day the local digest moves, cloud keeps running the old binary and every
  # parity claim in docs/OBSERVABILITY_LOCAL_TO_GKE.md becomes about a version
  # nobody runs. Splitting the reference is what lets the chart pull by digest
  # (its `image.digest` key wins over the tag — see values/otel-collector/base.yaml).
  fleet_local_otel = jsondecode(file("${path.module}/../../../fleet-local/deploy/observability/otel-system.json"))
  fleet_local_collector = [
    for item in local.fleet_local_otel.items :
    item.spec.template.spec.containers[0].image
    if try(item.kind, "") == "Deployment" && try(item.metadata.name, "") == "opentelemetry-collector"
  ][0]

  # `<repo>:<tag>@<digest>` split into the three keys the chart takes. A registry
  # path never contains ':' but a tag never contains '@', so these splits are
  # unambiguous for the reference form fleet-local pins.
  fleet_local_collector_repo_tag = split("@", local.fleet_local_collector)[0]
  fleet_local_collector_repo     = split(":", local.fleet_local_collector_repo_tag)[0]
  fleet_local_collector_tag      = split(":", local.fleet_local_collector_repo_tag)[1]
  fleet_local_collector_digest   = try(split("@", local.fleet_local_collector)[1], "")

  collector_image = {
    # An empty var means "inherit exactly what fleet-local runs". A non-empty
    # value is the operator's override and the only supported way to diverge;
    # deploy/gcp/observability-infra.test.js pins the inherited shape by parsing
    # the same manifest file.
    repository = var.collector_image_repository != "" ? var.collector_image_repository : local.fleet_local_collector_repo
    tag        = var.collector_image_tag != "" ? var.collector_image_tag : local.fleet_local_collector_tag
    digest     = var.collector_image_digest != "" ? var.collector_image_digest : local.fleet_local_collector_digest
    pullPolicy = "IfNotPresent"
  }

  # Addresses, in the shape a producer pastes them. The blog's address form is
  # what the kagent/substrate chart values expect, so the release name and
  # fullnameOverride below are load-bearing, not cosmetic: renaming the release
  # changes every OTEL_EXPORTER_OTLP_ENDPOINT an operator has ever written down.
  collector_service = "otel-collector"
  collector_fqdn    = "${local.collector_service}.${var.namespace}.svc.cluster.local"

  # The three signals a producer ships, as one map, so APPLY.md and the outputs
  # cannot disagree about the port each one lands on.
  collector_otlp_grpc = "${local.collector_fqdn}:4317"
  collector_otlp_http = "http://${local.collector_fqdn}:4318"

  # The kube-prometheus-stack release name, and the reason it is ONE local: the
  # chart builds every service address from `kube-prometheus-stack.fullname`
  # (fullnameOverride, truncated to 26 chars) except the Grafana one, which the
  # grafana SUBCHART builds from `.Release.Name` (its own fullnameOverride is unset).
  # So fullnameOverride MUST equal the release name or the two families of addresses
  # diverge — and a Grafana datasource URL that points at a service that does not
  # exist is a panel that says "no data", not an error. values/kps/base.yaml takes
  # the value through @@KPS_FULLNAME@@ rather than a literal for the same reason.
  kps_release_name = "fleet-kps"

  prometheus_service   = "${local.kps_release_name}-prometheus"
  grafana_service      = "${local.kps_release_name}-grafana"
  alertmanager_service = "${local.kps_release_name}-alertmanager"
  tempo_service        = "tempo"
  loki_service         = "loki"

  # The five read addresses, as locals rather than strings inline in the one place that needed them
  # first: kps.tf writes Tempo and Loki into Grafana's datasource block, and outputs.tf must print the
  # SAME address an operator port-forwards. A restated literal in either place is a second home, and
  # the drift direction is the invisible one — a datasource URL that is one port off shows up as a
  # failing health check in the UI, not as a plan error.
  #
  # Every port here is the port the chart's own Service renders (verified against the rendered
  # manifests, not from the blog): Tempo's single-binary serves its query API on http_listen_port
  # 3200, Loki's single binary serves its HTTP API on 3100, and the KPS Services take the chart
  # defaults 9090 / 80 / 9093.
  prometheus_url   = "http://${local.prometheus_service}.${var.namespace}.svc.cluster.local:9090"
  grafana_url      = "http://${local.grafana_service}.${var.namespace}.svc.cluster.local:80"
  alertmanager_url = "http://${local.alertmanager_service}.${var.namespace}.svc.cluster.local:9093"
  tempo_url        = "http://${local.tempo_service}.${var.namespace}.svc.cluster.local:3200"
  loki_url         = "http://${local.loki_service}.${var.namespace}.svc.cluster.local:3100"

  # The same rule for the one service this root installs conditionally. kps.tf's Grafana
  # datasources already read local.tempo_service / local.loki_service rather than literal
  # strings; if the agentevals judge is reachable at all, it must be reachable at the ONE name
  # both its own release and the collector's exporter agree on — a DNSName that resolves to
  # nothing is an exporter that retries forever and a judge that looks healthy from its own pod.
  #
  # The name is NOT free, and the chart decides it: agentevals' own helper is the standard
  # `<release>-<chart>` fullname UNLESS the release name already contains the chart name
  # (charts/agentevals/templates/_helpers.tpl:6-16, the `contains $name .Release.Name` branch).
  # So a release named `agentevals` renders the bare `agentevals`, and a release named
  # `fleet-agentevals` would render `fleet-agentevals-agentevals` while this local still said
  # `agentevals`. fullnameOverride (agentevals.tf) is set to this exact string, which is what
  # makes the two agree independent of how the release is named.
  agentevals_service = "agentevals"
  agentevals_fqdn    = "${local.agentevals_service}.${var.agentevals_namespace}.svc.cluster.local"
  agentevals_otlp    = "http://${local.agentevals_fqdn}:${var.agentevals_otlp_port}"

  # The kagent UI service the plane's panel links OUT to, and which the ingress in
  # agentevals.tf must therefore name. Read from the repository's own local stack rather than
  # from the blog: fleet-local/deploy/oauth2-proxy/kagent.yaml:35 proxies
  # `kagent-ui.kagent.svc.cluster.local:8080`, and docs/GCP_DEPLOY.md:621 cites the
  # sibling `kagent-controller.kagent.svc.cluster.local:8083`. No root in this repository
  # installs the kagent release (the operator comes from the installer;
  # ../terraform-substrate-gke grants only the publish RBAC), so this is a READ of that
  # service's name, never a second owner: nothing in this file creates, patches, or
  # deletes a kagent object.
  #
  # A local rather than an inline string because the ingress (which needs the BARE name: an
  # Ingress backend is same-namespace by definition) and APPLY.md's verify step (which quotes the
  # FQDN) have to agree on it, and a backend Service that does not exist produces a 503 at request
  # time — and on GKE, an ingress sync error — rather than a plan error.
  kagent_ui_service = "kagent-ui"

  # The label the scrape objects carry and the operator's Prometheus selects on.
  # ONE local because a selector that does not match the label on the monitor is
  # the silent failure this root is most exposed to: the object exists, is
  # correctly named, and is never read — `up` for that job simply is absent.
  monitor_selector = var.monitor_selector_labels

  fleet_local_manifest_path = "${path.module}/../../../fleet-local/deploy/observability/otel-system.json"
}

provider "kubernetes" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
}

provider "helm" {
  kubernetes {
    host                   = local.cluster_host
    token                  = local.cluster_token
    cluster_ca_certificate = local.cluster_ca
  }
}

provider "kubectl" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
  load_config_file       = false
}
