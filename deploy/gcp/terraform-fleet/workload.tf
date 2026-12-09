# ---------------------------------------------------------------------------
# The workload: one Deployment, one Service, one ConfigMap, one ServiceAccount.
#
# This is fleet-local/deploy/bff/{deployment,configmap,rbac}.yaml rendered for
# GKE rather than a second copy of it. The ConfigMap is READ from fleet-local at
# plan time (main.tf) and only the values that differ are overridden, so the model
# catalog, the runtime image digests and the Qoder grant origins keep exactly one
# home. What this root deliberately changes is listed in main.tf's
# `fleet_config_overrides`.
#
# `FLEET_ROLE` is `all`, which is the shape fleet-local runs locally and the
# default in config.ts. Under it the process serves the browser API
# (servesBrowser), holds cluster access (holdsClusterAccess) and runs the sweeps
# as timers; it does NOT serve the provisioner's `/internal` cluster API
# (servesClusterApi is `role === 'cluster'`), which is why routes/internal.ts and
# the relay are dead code here and are removed in the split's cleanup.
# ---------------------------------------------------------------------------

locals {
  # A digest wins over a tag: the BFF is the one workload in this cluster that
  # holds cluster-admin, so "which bytes" must not be a question a mutable tag
  # can answer differently after a re-push.
  fleet_image = var.image_digest != "" ? "${var.image_repository}@${var.image_digest}" : "${var.image_repository}:${var.image_tag}"
}

resource "kubernetes_service_account_v1" "fleet_bff" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name      = "fleet-bff"
    namespace = kubernetes_namespace_v1.fleet_system[0].metadata[0].name
    labels    = local.common_labels

    # The Workload Identity half of the pair whose other half is
    # google_service_account_iam_member.fleet_bff_workload_identity (iam.tf).
    # The annotation is set whenever the root is enabled, NOT only when the
    # Firestore drop box is configured: an unannotated pod falls back to the
    # NODE's service account, which is a broader identity than anything this root
    # asked for, and a pod that quietly runs on the node identity is the failure
    # direction ../terraform-observability/iam.tf:50-53 calls out.
    annotations = {
      "iam.gke.io/gcp-service-account" = google_service_account.fleet_bff[0].email
    }
  }
}

resource "kubernetes_cluster_role_binding_v1" "fleet_bff_admin" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name   = "fleet-bff-admin"
    labels = local.common_labels
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "ClusterRole"
    name      = "cluster-admin"
  }

  subject {
    kind      = "ServiceAccount"
    name      = kubernetes_service_account_v1.fleet_bff[0].metadata[0].name
    namespace = kubernetes_namespace_v1.fleet_system[0].metadata[0].name
  }
}

resource "kubernetes_config_map_v1" "fleet_bff_config" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name      = local.fleet_local_configmap.metadata.name
    namespace = kubernetes_namespace_v1.fleet_system[0].metadata[0].name
    labels    = local.common_labels
  }

  data = local.fleet_config_data

  lifecycle {
    # Every one of these is a value config.ts reads at boot, and a wrong one is
    # not a degraded BFF — it is a pod that refuses to start, or (worse) one that
    # starts and silently answers the wrong origin. Refuse them where they are
    # rendered rather than letting the rollout discover it.
    precondition {
      condition     = var.ingress_hostname != ""
      error_message = "ingress_hostname is required when fleet_enabled: it is the front's hostname AND the value PUBLIC_ORIGIN is rendered from, and an empty one renders PUBLIC_ORIGIN as \"https://\" — a BFF that builds absolute URLs against no origin. The platform SPA reaches this stack cross-origin, so the hostname is part of the deployment, not an optional publish step."
    }

    precondition {
      condition     = trimspace(var.google_client_id) != ""
      error_message = "google_client_id is required when fleet_enabled: config.ts req()s GOOGLE_CLIENT_ID and refuses to boot without it, including on the Firebase path. It is a public OAuth audience string, not a credential."
    }

    precondition {
      condition     = trimspace(var.auth_project_id) != ""
      error_message = "auth_project_id is required when fleet_enabled: the platform SPA authenticates with Firebase and sends a Firebase ID token, and src/auth/plugin.ts only tries the Firebase verifier when this is set. Empty silently reduces the stack to Google-only auth, so the Fleet page 401s for every signed-in user."
    }

    precondition {
      condition     = trimspace(var.allowed_origins) != ""
      error_message = "allowed_origins is required when fleet_enabled: the SPA is on a different origin (platform.archagentix.com), and an empty FLEET_ALLOWED_ORIGINS registers no CORS layer at all (src/http/cors.ts), so every browser call fails preflight."
    }

    precondition {
      condition     = trimspace(var.langfuse_host) != "" && trimspace(var.langfuse_public_key) != ""
      error_message = "langfuse_host and langfuse_public_key are required when fleet_enabled: config.ts's ClusterDNS default resolves to nothing unless terraform-observability's release is installed, and the kind public key (pk-lf-fleet-local) is not this platform's. LANGFUSE_SECRET_KEY is req() regardless, so a stack that leaves these empty has a credential it cannot use."
    }

    precondition {
      condition     = trimspace(var.image_repository) != "" && (trimspace(var.image_digest) != "" || trimspace(var.image_tag) != "")
      error_message = "image_repository plus image_digest (preferred) or image_tag are required when fleet_enabled: CI pushes fleet-bff to Artifact Registry tagged with the commit SHA, and an empty reference is an ErrImagePull with an event that reads like a cluster problem."
    }

    precondition {
      # A key written twice is not an error Kubernetes reports — envFrom resolves
      # the ConfigMap and the Secret independently and the winner is not defined.
      # The Cloud Run edge refused it for the same reason
      # (../terraform/fleet_bff_service.tf:308-315).
      condition     = length(setintersection(keys(local.fleet_config_data), local.fleet_env_secret_keys)) == 0
      error_message = "fleet_config_extra must not name a key that also lives in the fleet-bff-env Secret: envFrom resolves both sources independently and which one wins is undefined, so a credential silently shadowed by config (or the reverse) is a debugging session rather than a plan error."
    }
  }
}

resource "kubernetes_deployment_v1" "fleet_bff" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name      = "fleet-bff"
    namespace = kubernetes_namespace_v1.fleet_system[0].metadata[0].name
    labels    = merge(local.common_labels, { app = "fleet-bff" })
  }

  spec {
    # ONE replica, deliberately. Under role=all this process shells helm directly
    # (src/clients/k8s.ts execLocal) and renders the tenant chart; two replicas
    # means two processes rendering the same tenant namespace concurrently. It is
    # not unsafe — src/db/advisory.ts fences the sweeps and
    # src/queue/onboard-lease.ts fences onboarding, which is what PR #440 added —
    # but on day one it is unnecessary risk for no throughput gain, because the
    # expensive work happens in the substrate actors, not here.
    replicas = 1

    selector {
      match_labels = { app = "fleet-bff" }
    }

    template {
      metadata {
        labels = merge(local.common_labels, { app = "fleet-bff" })
      }

      spec {
        service_account_name = kubernetes_service_account_v1.fleet_bff[0].metadata[0].name

        container {
          name  = "bff"
          image = local.fleet_image

          # IfNotPresent, not Always: the reference is a digest when the operator
          # supplies one, and re-pulling an immutable reference buys nothing.
          image_pull_policy = "IfNotPresent"

          port {
            name           = "http"
            container_port = 8080
          }

          # Both sources by reference. The Secret is NOT created here — see
          # secrets.tf — so a first apply leaves the pod Pending until CI's mirror
          # step writes fleet-system/fleet-bff-env. That is the same ordering
          # ../terraform-litellm/stores.tf:242 has, and APPLY.md states it.
          env_from {
            config_map_ref {
              name = kubernetes_config_map_v1.fleet_bff_config[0].metadata[0].name
            }
          }

          env_from {
            secret_ref {
              name = "fleet-bff-env"
            }
          }

          # No GOOGLE_APPLICATION_CREDENTIALS and no fleet-bff-gcp-creds volume:
          # the kind Deployment's JSON-key path is replaced by Workload Identity
          # (the annotation above plus iam.tf), which is what
          # fleet-local/deploy/bff/configmap.yaml:249-257 says the hosted profile
          # must do. A key file mounted into a cluster-admin pod is a credential
          # with a copy, a rotation path and an expiry nobody watches.

          readiness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 5
            period_seconds        = 5
          }

          liveness_probe {
            http_get {
              path = "/healthz"
              port = 8080
            }
            initial_delay_seconds = 15
            period_seconds        = 15
          }

          resources {
            requests = {
              cpu    = "100m"
              memory = "256Mi"
            }
            limits = {
              memory = "1Gi"
            }
          }
        }
      }
    }
  }

  depends_on = [
    kubernetes_cluster_role_binding_v1.fleet_bff_admin,
    kubernetes_config_map_v1.fleet_bff_config,
  ]
}

resource "kubernetes_service_v1" "fleet_bff" {
  count = var.fleet_enabled ? 1 : 0

  metadata {
    name      = "fleet-bff"
    namespace = kubernetes_namespace_v1.fleet_system[0].metadata[0].name
    labels    = merge(local.common_labels, { app = "fleet-bff" })
  }

  spec {
    # ClusterIP only. The public path is the Envoy Gateway front (front.tf); a
    # LoadBalancer here would publish a cluster-admin control plane on a second
    # address with none of the front's TLS, hostname or solver wiring.
    type = "ClusterIP"

    selector = { app = "fleet-bff" }

    port {
      name        = "http"
      port        = 8080
      target_port = 8080
    }
  }
}
