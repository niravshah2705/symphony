# ---------------------------------------------------------------------------
# agentevals: the LLM-as-judge that turns agent turns into scores.
#
# This is the ONE component of the blog's stack that is installed as a release rather than
# as a store: it is a consumer of the plane, not part of it. That distinction is what puts it
# in its own namespace (namespaces.tf) and behind its own count — removing the judge must
# never take a trace store with it, and a judge that cannot reach its model endpoint should
# page nobody in `telemetry`.
#
# Two deliberate deviations from the blog's install steps:
#
#   1. The judge's credential is NOT copied out of kagent's Secret. The blog runs
#      `kubectl get secret default-model-config -n kagent -o jsonpath='{.data.OPENAI_API_KEY}'
#      | base64 -d | kubectl create secret generic agentevals-judge -n agentevals`. That
#      decodes a raw provider key into a terminal, then gives it a second home in a second
#      namespace with a second rotation path — against CLAUDE.md's "one home per credential"
#      and the egress rule that no raw provider key sits where model-influenced code can read
#      it. Here Terraform declares only the Secret NAME (var.agentevals_judge_secret_name);
#      CI mirrors the value from Secret Manager, and the value is the org's LiteLLM virtual
#      key, not a provider key.
#   2. storage.backend stays "memory". The chart's own values.yaml:300 says its bundled
#      Postgres is "Not suitable for production", and external Postgres would be a fourth
#      stateful service in a root whose pool is already carrying three stores. What has to
#      survive a judge restart is the SCORES, and those leave the judge as OTLP logs
#      (`gen_ai.evaluation.result`) into Loki, which IS durable and is what the Agent
#      Evaluations panel reads. What is lost on a restart is the in-flight session list —
#      the chart's replicaCount comment says live sessions live in the receiving pod's memory
#      anyway, so 2 replicas would not save them either.
# ---------------------------------------------------------------------------

resource "helm_release" "agentevals" {
  count = var.agentevals_enabled ? 1 : 0

  name = local.agentevals_service
  # Container path, not the full chart ref: the provider appends `chart`, and repeating the
  # name here is the same doubled path that makes collector.tf fail with a 403 at the token
  # endpoint. var.agentevals_enabled defaults to false, so this release has never been pulled
  # and the mistake was invisible.
  repository = "oci://ghcr.io/agentevals-dev/agentevals/helm"
  chart      = "agentevals"
  version    = var.agentevals_chart_version
  namespace  = var.agentevals_namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  values = [
    yamlencode({
      # See main.tf: the chart's fullname is `<release>-agentevals` unless the release name
      # already contains the chart name, and the collector's exporter dials the bare name.
      # Overriding explicitly is what stops a rename of the release from silently breaking
      # the pipeline.
      fullnameOverride = local.agentevals_service
      replicaCount     = 1

      service = {
        # ClusterIP: the only in-cluster caller of the OTLP receivers is this plane's own
        # collector, and the UI is reached through the ingress below or `kubectl port-forward`
        # (the blog uses port-forward svc/agentevals 8001:8001).
        type = "ClusterIP"
        # The port the collector's otlp_http/agentevals exporter is pointed at must be THIS
        # one, which is why both read var.agentevals_otlp_port rather than each spelling it.
        # BOTH halves of the chart's pair are set: `port` is the Service's, `containerPort` is
        # what the pod listens on, and service.yaml wires them by NAME (targetPort: otlp-http),
        # so overriding only `port` moves the Service front off the number the collector dials —
        # a connection refused that reads as "the judge is not scoring".
        otlpHttp = {
          port          = var.agentevals_otlp_port
          containerPort = var.agentevals_otlp_port
        }
      }

      # Off, on the chart's own reasoning (values.yaml: "Every caller that can reach the port is
      # trusted"). The judge's gRPC API has no authentication, and this is a shared plane whose
      # namespace is reachable from every producer pod; the collector only ever PUSHES OTLP, and the
      # UI/REST path an operator uses is served on `service.http`. Nothing here needs the API.
      grpcApi = { enabled = false }

      serviceAccount = {
        create = true
        # The judge's only credential arrives through envFrom below, and rbac.create stays
        # false (the chart's own comment: that Role exists for the kubernetes *secret
        # resolver*, i.e. for reading Secrets through the API). A pod that reads no API needs
        # no mounted token, so automount is off: an unusable bearer credential inside a pod
        # that holds a model key is still a credential.
        automount = false
      }

      rbac = { create = false }

      # The judge's model ENDPOINT is configuration, so it is rendered here rather than parked
      # inside the mirrored Secret next to the credential: one secret per secret, and an operator
      # who points the judge at the wrong LiteLLM sees it in `helm get values` instead of in a
      # Secret value they cannot read. Empty means the image's own default (api.openai.com), which
      # is the single-tenant dev case, not this plane. The chart appends `.Values.env` verbatim
      # (templates/deployment.yaml:118).
      env = var.agentevals_model_base_url != "" ? [{
        name  = "OPENAI_BASE_URL"
        value = var.agentevals_model_base_url
      }] : []

      # The credential only: envFrom turns every key of this Secret into an env var, so the
      # mirrored Secret carries OPENAI_API_KEY (the org's LiteLLM virtual key) and nothing else.
      envFrom = [{
        secretRef = { name = var.agentevals_judge_secret_name }
      }]

      storage = { backend = "memory" }

      resources = {
        requests = { cpu = "100m", memory = "256Mi" }
        limits   = { memory = "1Gi" }
      }

      nodeSelector = local.observability_placement.nodeSelector
      tolerations  = local.observability_placement.tolerations
    })
  ]

  depends_on = [
    kubernetes_namespace_v1.agentevals,
    google_container_node_pool.observability,
  ]

  lifecycle {
    precondition {
      # The chart refuses to render when storage.backend is "postgres" and no DSN is set
      # (values.yaml:270, "If none is configured the chart fails to render"), and it would
      # start a bundled Postgres otherwise. backend is hardcoded to "memory" above, so the
      # only input that can break the release is the port: an OTLP receiver on port 0 or on
      # the same port as the judge's UI means an exporter that connects to a HTTP server and
      # gets 404 on /v1/traces — which looks like a judge that is not scoring, not a
      # misconfiguration.
      condition     = var.agentevals_otlp_port > 0 && var.agentevals_otlp_port != var.kagent_ui_port
      error_message = "agentevals_otlp_port must be a real port (the chart serves OTLP HTTP, the UI, and OTLP gRPC on three different ports; 4318/8001/4317)."
    }

    precondition {
      condition     = var.agentevals_judge_secret_name != ""
      error_message = "agentevals_judge_secret_name must name a Secret: envFrom with an empty secretRef is a pod that starts with no model credential and every evaluation fails at judge time, after the trace has already been scored as unscoreable."
    }
  }
}

# ---------------------------------------------------------------------------
# The kagent UI, fronted.
#
# Why this lives in the agentevals file: the judge is only useful once someone runs agent
# sessions, and the blog's walkthrough reaches the UI with `kubectl port-forward`. An
# operator following APPLY.md needs a URL, so the plane that owns the observability
# walkthrough owns the front for it.
#
# What it does NOT do: touch kagent. The Ingress must sit in the backend Service's own
# namespace — an Ingress cannot reference a Service across namespaces, which is the only
# reason this root writes into var.kagent_namespace at all. It creates no Service, no
# Deployment, and no RBAC there, and `terraform destroy` leaves kagent exactly as it found it
# except for this one object.
#
# gce-internal on purpose. The blog's host is a public DNS name and the UI it fronts is
# UNAUTHENTICATED: fleet-local does not expose it that way —
# fleet-local/deploy/ingress/kagent.yaml routes kagent.fleet.dev through
# kagent-oauth2-proxy, which proxies to kagent-ui.kagent.svc:8080 (the same chain in
# fleet-local/deploy/oauth2-proxy/kagent.yaml:35). An internal class makes the default shape
# reach-the-cluster rather than reach-the-internet; an operator who wants the blog's public
# URL must add the proxy (or equivalent) in front of this ingress, not replace the class.
# ---------------------------------------------------------------------------
resource "kubernetes_ingress_v1" "kagent_ui" {
  count = var.agentevals_enabled && var.kagent_ingress_host != "" ? 1 : 0

  metadata {
    name      = "kagent-ui"
    namespace = var.kagent_namespace

    labels = local.common_labels

    annotations = {
      # Read the annotation rather than spec.ingressClassName: on GKE the two forms select
      # different LB stacks, and the class name here is the provider's own string.
      "kubernetes.io/ingress.class" = "gce-internal"
    }
  }

  spec {
    rule {
      host = var.kagent_ingress_host

      http {
        path {
          path = "/"

          backend {
            service {
              name = local.kagent_ui_service

              port {
                number = var.kagent_ui_port
              }
            }
          }
        }
      }
    }
  }

  lifecycle {
    precondition {
      # Same-namespace is a Kubernetes rule, not a style preference: with a cross-namespace
      # backend the GKE controller leaves the URL map pointing at nothing and the ingress
      # reports healthy.
      condition     = var.kagent_namespace != ""
      error_message = "kagent_namespace must be the namespace the kagent-ui Service actually lives in (fleet-local/deploy/oauth2-proxy/kagent.yaml:35 says kagent-ui.kagent.svc.cluster.local:8080): an Ingress cannot reference a Service in another namespace, so a wrong value is a 503 with no error anywhere in this root."
    }
  }
}
