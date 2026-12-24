# ---------------------------------------------------------------------------
# Two releases, in the order the cluster requires them.
#
# The split is upstream's, not this root's preference: kagent-crds renders its eight
# CustomResourceDefinitions as TEMPLATES (there is no crds/ directory in the chart), so
# they are not installed ahead of the rest the way Helm treats a crds/ payload, and the
# parent chart's Agent/ModelConfig/RemoteMCPServer objects need them present at render
# time. fleet-local hits this as an ordering fact and installs crds first with --wait
# (s07-kagent.sh:122-127); CI's "Install the CRDs and wait for the API group" step is the
# same guarantee for a fresh cluster, and APPLY.md §4 is the two-phase apply for a
# human.
# ---------------------------------------------------------------------------

resource "helm_release" "kagent_crds" {
  count = var.kagent_enabled ? 1 : 0

  name       = var.crds_chart_name
  repository = var.chart_repository
  chart      = var.crds_chart_name
  version    = var.crds_chart_version
  namespace  = var.namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  # No values: the CRD chart renders eight CustomResourceDefinition objects and reads
  # nothing configurable. `dependency_update = false` is honest here and in the release
  # below because both subcharts are VENDORED — `helm pull` of kagent 1.1.0 yields
  # charts/kagent-tools (0.3.2) and charts/oauth2-proxy (10.7.4) plus a Chart.lock digest — so
  # the release needs no network dependency resolution, and a chart that ever stops shipping
  # them turns that into an install error rather than a silent upstream fetch.
  # `kagent-infra.test.js` pins the two subchart names against Chart.lock so this stays
  # true.

  depends_on = [kubernetes_namespace_v1.kagent]
}

resource "helm_release" "kagent" {
  count = var.kagent_enabled ? 1 : 0

  name       = var.chart_name
  repository = var.chart_repository
  chart      = var.chart_name
  version    = var.chart_version
  namespace  = var.namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  force_update      = false
  dependency_update = false
  max_history       = 5

  # The migration budget, raised above the 900s the other Helm roots in this fleet
  # share, for one reason: the controller runs its migrations synchronously at startup,
  # the startup probe now allows 10 minutes of them (values/kagent/base.yaml), and
  # `atomic` must not roll back a release whose database is still mid-migration. The
  # local install uses `--timeout 15m` for the same arithmetic (s07-kagent.sh:127).
  #
  # This is the one place where the release posture deviates from
  # ../terraform-velero/velero.tf:26-49, so it is stated rather than hidden:
  # create_namespace, atomic, cleanup_on_fail, wait, force_update, dependency_update and
  # max_history are identical to it. (terraform-flexprice raises the same way, to 1800,
  # for the same reason in helm_migration.tf:38-68.)
  timeout = 1500

  values = concat(
    [file("${path.module}/values/kagent/base.yaml")],
    [yamlencode({
      global = {
        # The one knob that has to reach every in-cluster address at once. Both the
        # chart's URLs and the DSN host in the operator-minted Secret derive from the
        # same trust domain, which is why var.cluster_dns_domain exists; see the audit
        # row README.md "Known gaps" names.
        clusterDomain   = var.cluster_dns_domain
        imageRegistry   = var.kagent_image_registry
        watchNamespaces = var.watch_namespaces
      }

      config = {
        server = {
          auth = {
            mode = var.auth_mode
          }
        }

        # Each login assumes its role after connecting, which is what lets two logins and
        # two roles be the same pair on a store shared with FlexPrice and LiteLLM.
        database = {
          owner = {
            role = var.owner_role
          }
          readWrite = {
            role = var.readwrite_role
          }
          schema = var.kagent_schema
        }

        substrate = {
          apiEndpoint    = local.substrate_api_endpoint
          routerUrl      = local.substrate_router_url
          actorJwtIssuer = local.substrate_jwt_issuer
        }
      }

      database = {
        postgres = {
          ownerConnectionStringSecretRef = {
            name = var.owner_secret_name
            key  = "ownerConnectionString"
          }
          readWriteConnectionStringSecretRef = {
            name = var.readwrite_secret_name
            key  = "readWriteConnectionString"
          }
        }
      }

      providers = {
        openAI = {
          apiKey = var.provider_placeholder_key
        }
      }

      controller = {
        nodeSelector = local.control_plane_placement.nodeSelector
      }

      ui = {
        nodeSelector = local.control_plane_placement.nodeSelector
      }

      "kagent-tools" = {
        enabled      = var.kagent_tools_enabled
        nodeSelector = local.control_plane_placement.nodeSelector
      }

      substrateWorkerPool = {
        create           = true
        name             = local.worker_pool_name
        replicas         = var.worker_replicas
        workerImage      = var.worker_image
        sandboxClass     = var.sandbox_class
        sandboxConfigRef = var.sandbox_config_ref

        # `template` is rendered straight into WorkerPool.spec.template by the chart, so
        # it carries the pod scheduling the CRD accepts and nothing else. The chart adds
        # `serviceAccountName` to this map itself (templates/substrate-workerpool.yaml:29),
        # so writing one here would be overwritten rather than honored.
        template = local.worker_placement

        serviceAccount = {
          create = true
        }
      }
    })],
    var.extra_values,
  )

  depends_on = [
    helm_release.kagent_crds,
    kubectl_manifest.db_init_job,
  ]

  lifecycle {
    precondition {
      condition     = var.auth_mode != "trusted-proxy" || var.auth_mode_acknowledged
      error_message = "auth_mode = \"trusted-proxy\" needs auth_mode_acknowledged = true: this root installs no oauth2-proxy front, so the header the controller trusts is one any in-cluster caller can write, and the :8083 NetworkPolicy that makes the mode safe on fleet-local is not part of this install."
    }

    # The chart refuses to render a WorkerPool with no image
    # (templates/substrate-workerpool.yaml:2-4), and it does so at TEMPLATE time — which
    # with `atomic` presents as a rolled-back release, not as a validation error. Catching
    # it in the plan is the difference between a 3-second failure and a 25-minute one.
    precondition {
      condition     = trimspace(var.worker_image) != ""
      error_message = "worker_image must be a full tagged reference: substrateWorkerPool.create is true, and the chart fails template rendering without it."
    }

    # A DSN host that does not name the store the Job bootstraps is the silent half of this
    # install: the Job verifies whatever DSN it is handed, so the mismatch it cannot catch is
    # a container pointed at a DIFFERENT host. Both strings are in one place here so the
    # operator's mint command and the plan agree.
    precondition {
      condition     = var.postgres_host != "" && var.kagent_database != "" && var.kagent_schema != ""
      error_message = "postgres_host, kagent_database and kagent_schema are all interpolated into the DSNs the operator mints (APPLY.md §2) and into the bootstrap Job; an empty one produces a DSN that connects to the wrong place."
    }
  }
}
