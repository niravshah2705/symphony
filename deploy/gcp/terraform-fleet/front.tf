# ---------------------------------------------------------------------------
# Public front — the browser-facing path to the BFF.
#
# Shape copied from ../terraform-flexprice/front.tf (the smallest per-root Envoy
# Gateway front) and ../terraform-substrate-gke/substrate.tf: a regional static
# address, an EnvoyProxy that pins the Gateway's Service to it, a Gateway with an
# HTTP listener as well as the HTTPS one, a redirect, the route, and the traffic
# policy that keeps a streaming turn alive.
#
# NOTHING HERE AUTHENTICATES A CALLER, and that is the design. The BFF verifies
# Google and Firebase ID tokens itself (src/auth/plugin.ts tries Firebase then
# Google, both against the Google STS JWKS), so an ingress-level auth layer would
# be a second identity system in front of the first — with its own allowlist to
# keep in step. Publishing the front makes the API reachable from the internet;
# it does not make it authorised differently.
#
# The HTTP listener is not a cleartext path left by accident. Envoy Gateway will
# not Program a Gateway whose TLS certificate Secret is missing, so a front with
# only an HTTPS listener has no data plane at all on the first run —
# Programmed=False, reason=AddressNotAssigned — and HTTP-01, which connects to
# port 80 of whatever the A record resolves to, can never reach it. The redirect
# below closes the loop once the certificate exists.
#
# Why its own Issuer rather than the cluster's `letsencrypt-prod` ClusterIssuer:
# that issuer's solvers come from local.acme_solver_parent_refs
# (../terraform-substrate-gke/substrate.tf:55-62), which names the substrate and
# agentgateway Gateways and nothing else. cert-manager presents an HTTP-01
# challenge by creating ONE HTTPRoute carrying every one of those parentRefs — so
# a challenge for this hostname would be attached to a front the hostname does
# not resolve to, and the failure mode is the worst kind: the Certificate sits
# Pending forever, the old expiry keeps serving, and nothing errors. Making that
# list complete would mean editing the substrate root to know about this stack's
# address. A front that owns its Gateway owns its solver.
# ---------------------------------------------------------------------------

resource "google_compute_address" "fleet_ip" {
  count = local.fleet_front_enabled ? 1 : 0

  name    = var.static_ip_name
  project = var.project_id
  region  = var.region
}

resource "kubectl_manifest" "fleet_issuer" {
  count = local.fleet_front_enabled ? 1 : 0

  # An empty email is a Let's Encrypt registration that fails after the Challenge
  # has already been created, which surfaces as a Pending Certificate rather than
  # as a plan error. Refuse it where it is readable.
  lifecycle {
    precondition {
      condition     = var.cert_email != ""
      error_message = "cert_email must be set when ingress_hostname is set: it is the ACME account contact on every expiry notice."
    }
  }

  yaml_body = yamlencode({
    apiVersion = "cert-manager.io/v1"
    kind       = "Issuer"
    metadata = {
      name      = "fleet-bff-issuer"
      namespace = var.namespace
    }
    spec = {
      acme = {
        server              = "https://acme-v02.api.letsencrypt.org/directory"
        email               = var.cert_email
        privateKeySecretRef = { name = "fleet-bff-issuer-account-key" }
        solvers = [{
          http01 = {
            gatewayHTTPRoute = {
              parentRefs = [{
                kind      = "Gateway"
                name      = "fleet-bff-ingress"
                namespace = var.namespace
              }]
            }
          }
        }]
      }
    }
  })

  depends_on = [
    kubectl_manifest.fleet_gateway,
    kubernetes_namespace_v1.fleet_system,
  ]
}

resource "kubectl_manifest" "fleet_certificate" {
  count = local.fleet_front_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "cert-manager.io/v1"
    kind       = "Certificate"
    metadata = {
      name      = "fleet-bff-server-tls"
      namespace = var.namespace
    }
    spec = {
      secretName = "fleet-bff-server-external-tls"
      issuerRef = {
        name = "fleet-bff-issuer"
        kind = "Issuer"
      }
      dnsNames = [var.ingress_hostname]
    }
  })

  depends_on = [kubectl_manifest.fleet_issuer]
}

resource "kubectl_manifest" "fleet_envoy_proxy" {
  count = local.fleet_front_enabled ? 1 : 0

  # Without this the Gateway's Envoy Service is created with an EPHEMERAL IP and
  # the fleet_bff_ingress_ip output is a lie that outlives the first rollout —
  # which is the moment the operator's A record starts pointing at a dead
  # address. Same reasoning and same shape as substrate-proxy-config.
  #
  # Envoy's own pods go on the system pool: the data plane belongs with the
  # cluster's ingress layer (one Envoy per front, shared placement), and pinning
  # it elsewhere would make this front depend on a pool the BFF does not need.
  yaml_body = yamlencode({
    apiVersion = "gateway.envoyproxy.io/v1alpha1"
    kind       = "EnvoyProxy"
    metadata = {
      name      = "fleet-bff-proxy-config"
      namespace = var.namespace
    }
    spec = {
      provider = {
        type = "Kubernetes"
        kubernetes = {
          envoyDeployment = {
            pod = {
              nodeSelector = {
                "cloud.google.com/gke-nodepool" = var.system_node_pool_name
              }
            }
          }
          envoyService = {
            type                  = "LoadBalancer"
            loadBalancerIP        = google_compute_address.fleet_ip[0].address
            externalTrafficPolicy = "Local"
            annotations = {
              # The address NAME, never its value, and the two fields want
              # DIFFERENT forms of the same address — which is why they are not
              # one interpolated local. GKE passes this string into the forwarding
              # rule's `address` field, which validates against an address-name
              # regex; an IP literal is a 400, so no forwarding rule is created,
              # the Service sits at EXTERNAL-IP <pending>, and the Gateway reports
              # Programmed=False / AddressNotAssigned while DNS, the certificate
              # and the pods all read healthy. Pinned by
              # ../fleet-gke-infra.test.js; the same assertion for the substrate,
              # agentgateway and flexprice fronts lives in
              # ../substrate-ingress-config.test.js's FRONTS table.
              "networking.gke.io/load-balancer-ip-addresses" = google_compute_address.fleet_ip[0].name
            }
          }
        }
      }
    }
  })

  depends_on = [google_compute_address.fleet_ip]
}

resource "kubectl_manifest" "fleet_gateway" {
  count = local.fleet_front_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "Gateway"
    metadata = {
      name      = "fleet-bff-ingress"
      namespace = var.namespace
    }
    spec = {
      gatewayClassName = "eg"
      infrastructure = {
        parametersRef = {
          group = "gateway.envoyproxy.io"
          kind  = "EnvoyProxy"
          name  = "fleet-bff-proxy-config"
        }
      }
      listeners = [
        {
          name     = "https"
          port     = 443
          protocol = "HTTPS"
          tls = {
            mode            = "Terminate"
            certificateRefs = [{ name = "fleet-bff-server-external-tls" }]
          }
          allowedRoutes = { namespaces = { from = "Same" } }
        },
        {
          name          = "http"
          port          = 80
          protocol      = "HTTP"
          allowedRoutes = { namespaces = { from = "Same" } }
        },
      ]
    }
  })

  depends_on = [kubectl_manifest.fleet_envoy_proxy]
}

resource "kubectl_manifest" "fleet_http_redirect" {
  count = local.fleet_front_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "HTTPRoute"
    metadata = {
      name      = "fleet-bff-http-redirect"
      namespace = var.namespace
    }
    spec = {
      # `sectionName` rather than the whole Gateway: a redirect attached to both
      # listeners would be a route that matches `https://host/` and sends it to
      # itself. Pinned to the HTTP listener, it does exactly the one job.
      parentRefs = [{ kind = "Gateway", name = "fleet-bff-ingress", sectionName = "http" }]
      hostnames  = [var.ingress_hostname]
      rules = [{
        filters = [{
          type = "RequestRedirect"
          requestRedirect = {
            scheme = "https"
            port   = 443
          }
        }]
      }]
    }
  })

  depends_on = [kubectl_manifest.fleet_gateway]
}

resource "kubectl_manifest" "fleet_api_route" {
  count = local.fleet_front_enabled ? 1 : 0

  # ONE catch-all rule rather than a route per path prefix. The BFF owns its own
  # routing and its own auth, `/healthz` is registered before any auth route
  # (server.ts:30) so it answers without a token, and a per-path route would only
  # give the front a second opinion about paths the app already decides. The one
  # thing that must not be path-shaped is the TIMEOUT, and that is the traffic
  # policy below.
  yaml_body = yamlencode({
    apiVersion = "gateway.networking.k8s.io/v1"
    kind       = "HTTPRoute"
    metadata = {
      name      = "fleet-bff-api"
      namespace = var.namespace
    }
    spec = {
      # HTTPS only, so the two routes here never contend for the same listener
      # and cleartext `/` always hits the redirect above.
      parentRefs = [{ kind = "Gateway", name = "fleet-bff-ingress", sectionName = "https" }]
      hostnames  = [var.ingress_hostname]
      rules = [{
        matches = [{ path = { type = "PathPrefix", value = "/" } }]
        backendRefs = [{
          name = kubernetes_service_v1.fleet_bff[0].metadata[0].name
          port = 8080
        }]
      }]
    }
  })

  depends_on = [
    kubectl_manifest.fleet_gateway,
    kubectl_manifest.fleet_http_redirect,
    kubernetes_service_v1.fleet_bff,
  ]
}

# ---------------------------------------------------------------------------
# The streaming override, and the omission this root is most exposed to.
#
# routes/a2a.ts, routes/agui.ts and routes/chat.ts stream SSE and hijack the reply
# (reply.hijack()), and a chat turn holds one request open for the whole turn.
# Envoy's default request timeout would abort it mid-stream, which reads as "the
# agent stopped" rather than as a proxy setting. `0s` disables the timeout so the
# client's own deadline owns the end of the request — the same treatment
# ../terraform-substrate-gke/substrate.tf:513-544 documents for the actor data
# plane, and the reason the Cloud Run edge carried timeout = "3600s".
#
# It is attached to the ROUTE rather than the Gateway: BackendTrafficPolicy
# targetRefs take a route, and a policy on the Gateway would also govern the
# redirect, which never streams.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "fleet_route_traffic" {
  count = local.fleet_front_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "gateway.envoyproxy.io/v1alpha1"
    kind       = "BackendTrafficPolicy"
    metadata = {
      name      = "fleet-bff-traffic"
      namespace = var.namespace
    }
    spec = {
      targetRefs = [{
        group = "gateway.networking.k8s.io"
        kind  = "HTTPRoute"
        name  = "fleet-bff-api"
      }]
      timeout = {
        http = {
          requestTimeout = "0s"
        }
      }
    }
  })

  depends_on = [kubectl_manifest.fleet_api_route]
}
