# ---------------------------------------------------------------------------
# The shared tenant: the namespace, ServiceAccount and WorkerPool that every
# organisation created WITHOUT a dedicated pool runs in.
#
# WHY IT IS HERE AND NOT IN THE CONTROL PLANE. In shared mode these four objects are
# cluster infrastructure, not the first org's property: the control plane reads them to
# verify and to name the Harness, and it must never create, relabel or delete them, or the
# org that tears down first would take the pool its neighbours are running on. fleet-local
# provisions them with scripts/setup/s07b-shared-tenant.sh; on GKE there is no such step to
# run from a browser, so this root owns them. The BFF still never writes them.
#
# WHAT IS DELIBERATELY NOT HERE. The credential-provider's read gate
# (ate-system/k8s-credential-provider-namespace-policy) is NOT declared: `ate-setup` writes
# that ConfigMap and a re-install resets it to `policies: []`, so a Terraform owner would
# either collide on the field manager or silently wipe fleet's grants on the next install.
# The control plane appends its own entries through it instead — see
# fleet-local/apps/control-plane/src/clients/substratePolicy.ts and SUBSTRATE_POLICY_BACKEND
# in ../terraform-fleet/main.tf.
#
# THE ISOLATION CLAIM THIS BUYS DOWN. A shared-mode org is a CAPACITY decision, not a
# security boundary: the publisher Role below is namespace-wide, so it spans every org in
# the namespace, and the credential-provider's Secret names are fixed
# (ghcr-pull-and-clone, openrouter-api-key, image-registry-creds) — two orgs syncing secrets
# into one namespace overwrite each other's credential. Dedicated pools are the isolated
# path. fleet-local/deploy/charts/kagent-tenant/README.md records the same rule locally.
# ---------------------------------------------------------------------------

locals {
  # A shared pool needs a substrate worker pool, and that needs substrate_enabled: on a
  # cluster that cannot run agents, this would be a namespace nothing can schedule onto.
  shared_tenancy_on = var.shared_tenancy_enabled && var.substrate_enabled

  # The publisher grant for the shared namespace, merged into kagent_rbac.tf's spaces. The
  # organisation id is empty because the namespace serves many of them: an org stamped on it
  # would read as an owner that does not exist.
  shared_grant_space = local.shared_tenancy_on ? { (var.shared_tenant_namespace) = "" } : {}
}

resource "kubernetes_namespace_v1" "shared_tenant" {
  count = local.shared_tenancy_on ? 1 : 0

  # A precondition, not a variable validation: a validation block may only read its own
  # variable, and "required" here is a property of the pair. It fires only when the tenant is
  # being created, which is exactly when an empty image would apply a WorkerPool that places
  # nothing.
  lifecycle {
    precondition {
      condition     = var.shared_tenant_worker_image != ""
      error_message = "shared_tenancy_enabled requires shared_tenant_worker_image: the shared pool must run the same ateworker image as the dedicated pools beside it, so it is named by the operator rather than defaulted. Read it off the live pool with `kubectl -n <tenant-ns> get workerpool -o jsonpath='{.items[0].spec.workerImage}'`."
    }
  }

  metadata {
    name = var.shared_tenant_namespace

    labels = {
      tenant = "shared"
      # The label the substrate gate reads. namespace.ts refuses a shared org without it,
      # and it is the one field of this namespace the control plane checks by value.
      "ate.dev/api-access"                 = "true"
      "substrate.ate.dev/atespace"         = "true"
      "pod-security.kubernetes.io/enforce" = "restricted"
      "kagent.io/tenancy"                  = "shared"
      "fleet.local/shared"                 = "true"
    }

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-substrate-gke"
    }
  }

  depends_on = [google_container_node_pool.substrate_nodes]
}

# Holds no bindings, on purpose: a shared worker pod must be able to read nothing, so the
# credentials an actor uses arrive only through the credential-provider's grant above.
resource "kubernetes_service_account_v1" "shared_tenant" {
  count = local.shared_tenancy_on ? 1 : 0

  metadata {
    name      = var.shared_tenant_service_account
    namespace = kubernetes_namespace_v1.shared_tenant[0].metadata[0].name

    labels = {
      "fleet.local/shared" = "true"
    }

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-substrate-gke"
    }
  }
}

# The WorkerPool whose NAME is the contract: Harness.spec.substrate.workerPoolRef resolves by
# name inside the Harness's own namespace, so one pool per namespace is what a shared tenant
# needs. Shape mirrors deploy/gcp/substrate-recreate.sh:322-343 — the cloud sandbox class
# carries NO configRef (that name is fleet-local's kind SandboxConfig), and no toleration is
# spelled because ate-controller adds the `ate.dev/sandboxClass=gvisor` toleration for the
# pool's own class (substrate.tf:80-94 records why the taint key is upstream's).
resource "kubectl_manifest" "shared_tenant_pool" {
  count = local.shared_tenancy_on ? 1 : 0

  # Wait for the pods to be Ready rather than created: `shared_tenancy_enabled` turning on
  # means the next org is created in shared mode, and a pool that never places a worker is a
  # 409-free org that fails on its first prompt.
  wait = true

  yaml_body = yamlencode({
    apiVersion = "ate.dev/v1"
    kind       = "WorkerPool"
    metadata = {
      name      = var.shared_tenant_pool
      namespace = kubernetes_namespace_v1.shared_tenant[0].metadata[0].name
      labels = {
        "kagent.dev/worker-pool-name"      = var.shared_tenant_pool
        "kagent.dev/worker-pool-namespace" = var.shared_tenant_namespace
        "fleet.local/shared"               = "true"
      }
      annotations = {
        # The pool outlives the root: a destroy that took the pool while a shared org still
        # referenced it would strand that org's actors with nothing to select.
        "helm.sh/resource-policy" = "keep"
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-substrate-gke"
      }
    }
    spec = {
      replicas    = var.shared_tenant_replicas
      workerImage = var.shared_tenant_worker_image
      sandboxClasses = [
        { name = var.shared_tenant_sandbox_class },
      ]
      template = {
        serviceAccountName = var.shared_tenant_service_account
        nodeSelector = {
          "cloud.google.com/gke-nodepool" = var.substrate_node_pool_name
        }
        resources = {
          requests = { cpu = "500m", memory = "1Gi" }
          limits   = { cpu = "2", memory = "4Gi" }
        }
      }
    }
  })

  depends_on = [
    kubernetes_namespace_v1.shared_tenant,
    kubernetes_service_account_v1.shared_tenant,
  ]
}

# The one contradiction this file's `count` would otherwise swallow: shared tenancy asked for,
# substrate asked off, and a plan that shows nothing being created. A check block (warn, not
# fail) because `local.substrate_enabled` may itself be resolving a live cluster's state.
check "shared_tenancy_needs_substrate" {
  assert {
    condition     = !var.shared_tenancy_enabled || var.substrate_enabled
    error_message = "shared_tenancy_enabled without substrate_enabled creates nothing: the shared pool needs the substrate worker node pool. Turn substrate_enabled on, or leave shared tenancy off."
  }
}
