# ---------------------------------------------------------------------------
# The proxy release.
#
# One release, not the three-way split terraform-flexprice uses. That root splits
# because its migration Job is a pre-install hook that waits on a Postgres Service
# from the same install; here the database is a separate object created (and
# waited on) before this resource, so there is nothing left to deadlock on and one
# release keeps `helm list` in the namespace readable.
#
# The chart is installed from its upstream OCI repository rather than from a staged
# copy: unlike the FlexPrice chart, litellm-helm needs no template edits. The two
# things a staged chart would have been for are both values-driven here — probe
# windows (startupProbe.*) and placement (nodeSelector/tolerations) — so the cloud
# and local installs render the same templates at the same version, and the parity
# claim in docs/LITELLM_LOCAL_TO_GKE.md §3 is about values rather than packaging.
# ---------------------------------------------------------------------------

locals {
  # The langfuse half of the local install arrives as a second step
  # (scripts/30-litellm.sh patches the release once Langfuse exists). Cloud is one
  # apply, so the same shape is expressed as a conditional overlay — and because
  # Helm REPLACES lists, each branch carries the COMPLETE list. A partial
  # `callbacks` here would silently drop topic_guardrail, and the symptom is the
  # proxy pricing from nothing while every health check stays green.
  litellm_callback_chain = var.langfuse_enabled ? [
    "topic_guardrail.topic_guard",
    "usage_guardrail.usage_guard",
    "flexprice_callback.flexprice_logger",
    "fleet_metadata.fleet_hook",
    "langfuse",
    ] : [
    "topic_guardrail.topic_guard",
    "usage_guardrail.usage_guard",
    "flexprice_callback.flexprice_logger",
    "fleet_metadata.fleet_hook",
  ]

  litellm_environment_secrets = var.langfuse_enabled ? [
    var.fleet_secrets_secret_name,
    var.langfuse_keys_secret_name,
    ] : [
    var.fleet_secrets_secret_name,
  ]

  litellm_langfuse_env = var.langfuse_enabled ? {
    # One value, one source: var.langfuse_host, verbatim except for the two shapes an
    # operator pastes (surrounding whitespace, a trailing slash that turns
    # `/api/public/ingestion` into `//api/...`). Nothing is guessed. A previous
    # revision fell back to `langfuse-web.langfuse.svc.cluster.local:3000` — the kind
    # cluster's Service, created by no root in deploy/gcp — and the failure mode was
    # invisible: langfuse_logger swallows a failed export, so the proxy passed every
    # probe while dropping every trace. The lifecycle precondition below is what turns
    # that silence back into a plan error.
    LANGFUSE_HOST = strtrim(trimspace(var.langfuse_host), "/")
  } : {}
}

resource "helm_release" "litellm" {
  count = var.litellm_enabled ? 1 : 0

  # The release name, the chart's `nameOverride: "litellm"`, and var.namespace
  # together produce the DNS name that agentgateway.tf, the kagent ModelConfigs and
  # deploy/gcp/kagent-litellm-tenant.test.js all hardcode as
  # `litellm.litellm.svc.cluster.local:4000`. Rename any of the three and the
  # gateway's upstream silently 502s rather than failing to plan.
  name       = "litellm"
  repository = var.chart_repository
  chart      = var.chart_name
  version    = var.chart_version
  namespace  = var.namespace

  # This root owns the namespace, its Pod Security labels and its tags; a chart
  # that recreated the object would drop all three on the next upgrade.
  create_namespace = false

  atomic          = true
  cleanup_on_fail = true
  wait            = true
  timeout         = 900
  force_update    = false
  max_history     = 5

  values = [
    file("${path.module}/values/litellm/base.yaml"),
    yamlencode(merge({
      image = local.litellm_image

      # The pool is tainted NoSchedule, so the proxy pod needs both halves.
      nodeSelector = local.litellm_placement.nodeSelector
      tolerations  = local.litellm_placement.tolerations

      podAnnotations = {
        # Why this exists: the chart's own `checksum/config` on the Deployment
        # hashes templates/configmap-litellm.yaml ONLY (deployment.yaml:30), so an
        # edit to a callback file updates the litellm-callback ConfigMap and rolls
        # NOTHING. Kubernetes then refreshes the mounted file while the running
        # process keeps its already-imported modules — the edit is invisible, which
        # is the hazard fleet-local/deploy/litellm/callback-files.sh records and
        # solves locally with `30-litellm.sh --callbacks-only`. An annotation over
        # the file digests is the declarative equivalent: change a callback, the pod
        # template moves, the rollout re-imports it.
        "fleet.dev/callbacks-sha256" = local.litellm_callbacks_sha256
      }

      migrationJob = {
        # Turned ON as a Helm hook rather than left as a plain resource. As a plain
        # resource the Job is named `litellm-migrations` with a fixed name and an
        # immutable pod template, so a change to envVars inside the 120s TTL window
        # fails the upgrade on `field is immutable` — locally that is
        # TROUBLESHOOTING.md T-26, worked around by deleting the finished Job. As a
        # hook, `helm.sh/hook-delete-policy: before-hook-creation` deletes the old
        # Job before rendering the new one, so the trap is gone rather than
        # documented, and the migrations run before the Deployment comes up (which is
        # what the proxy's own boot-time schema check wants).
        hooks = {
          helm   = { enabled = true }
          argocd = { enabled = false }
        }
      }

      # envVars is a map, and Helm deep-merges maps, so this partial overlay adds
      # the langfuse host without erasing the guardrail flags from base.yaml.
      envVars = local.litellm_langfuse_env

      proxy_config = {
        litellm_settings = {
          callbacks = local.litellm_callback_chain
        }
      }
      }, {
      # Kept out of `merge` above because the top-level list and the proxy_config
      # subtree must move together — a release with the langfuse callback listed but
      # its Secret unmounted crashes on a missing LANGFUSE_PUBLIC_KEY, and the
      # reverse leaves keys mounted for a hook that never fires.
      environmentSecrets = local.litellm_environment_secrets
    }))
  ]

  depends_on = [
    kubernetes_namespace_v1.litellm,
    # The ConfigMap must exist before the pod mounts it: a missing ConfigMap is a
    # pod stuck in ContainerCreating, which `atomic` turns into a rolled-back release
    # whose only clue is an event on an object nobody created.
    kubectl_manifest.litellm_callbacks,
    # Prisma migrations dial a database that has to exist, and the litellm DATABASE
    # is created by the Job below — not by initdb, which only makes POSTGRES_DB.
    kubectl_manifest.postgres_statefulset,
    kubectl_manifest.litellm_db_init,
  ]

  # A lifecycle precondition rather than a `validation` block on langfuse_host:
  # cross-variable validation needs Terraform >= 1.9 and versions.tf declares
  # >= 1.5.0 (same choice as ../terraform-flexprice/front.tf's cert_email guard).
  lifecycle {
    precondition {
      condition     = !var.langfuse_enabled || trimspace(var.langfuse_host) != ""
      error_message = "langfuse_host must be set when langfuse_enabled is true: this root installs no Langfuse, so there is no in-cluster address to fall back to. Point it at a Langfuse that resolves from the pod: a hosted deployment, or the release ../terraform-observability installs when its langfuse_enabled is on (that root's langfuse_public_base_url output). Leaving it off is also valid — the proxy then bills and proxies without traces."
    }
  }
}
