# =============================================================================
# The fleet observability plane on GKE — Terraform
# =============================================================================
# fleet-local runs a real telemetry trio (collector + Prometheus + Jaeger, from
# fleet-local/deploy/observability/otel-system.json) and the two contract
# ConfigMaps under deploy/flexprice/kind/ that decide whether `substrate_actor_*`
# exists at all. Until this root, GKE ran NONE of it: its whole observability
# story was Cloud Run stdout -> Log Router -> log-based metrics and a GCS bucket
# (../terraform/observability.tf), plus GKE Managed Prometheus for node and
# kubelet series. There was no place on cloud to put a span, a Prometheus series
# derived from OTLP, or an agent evaluation score.
#
# This root installs the reference agentic-observability stack documented at
# https://kagent.dev/blog/instrumenting-agentic-observability: kube-prometheus-stack
# (Prometheus + Grafana-as-code + Alertmanager), an OpenTelemetry Collector,
# Tempo, Loki, the ServiceMonitor/PodMonitor scrape objects, and an optional
# agentevals judge — all in namespace `telemetry`, on a dedicated node pool.
# The local stack is unchanged and stays the development oracle; the parity map,
# the deviations from the blog, and the remaining gaps are
# docs/OBSERVABILITY_LOCAL_TO_GKE.md.
#
# Like the flexprice and litellm roots, this one does NOT create the cluster: it
# reads `substrate-multitenant` (../terraform-substrate-gke) through a data
# source, so destroying this stack can never take a cluster with it. It also
# never writes a metric the money path depends on: log-based metrics stay the
# billing oracle and PromQL is the twin (docs/BILLING_IMPLEMENTATION_PLAN.md).
#
# Initialize with a remote state bucket (never local state — same rule as
# ../terraform/versions.tf), under its own prefix:
#   terraform init \
#     -backend-config="bucket=<YOUR_TF_STATE_BUCKET>" \
#     -backend-config="prefix=substrate/observability"
# =============================================================================

terraform {
  required_version = ">= 1.5.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 2.30"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.13"
    }
    kubectl = {
      source  = "gavinbunney/kubectl"
      version = ">= 1.19"
    }
  }

  backend "gcs" {}
}
