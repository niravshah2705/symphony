# ---------------------------------------------------------------------------
# The Velero server, and the weekly Schedule.
#
# One release, two things it owns: the controller Deployment and the Schedule CRD
# instance. The Schedule rides INSIDE the release rather than being a separate
# kubectl_manifest for two concrete reasons:
#
#   1. Ordering. A manifest-based Schedule needs the velero.io CRDs to exist, and
#      a kubernetes_manifest provider reads the CRD's OpenAPI schema while
#      PLANNING — so on a first install it blocks the apply that would install the
#      very CRD it needs. terraform-observability/alerts.tf:13-21 works around
#      exactly this with the kubectl provider. Inside the release there is no
#      ordering question at all.
#   2. Failure attribution. A manifest whose API is missing dies with
#      "failed to discover API for this object" — a Terraform error, after the
#      release already succeeded. Inside the release, a malformed Schedule is a
#      Helm failure, `atomic` rolls the whole thing back, and the plan says so.
#
# Values arrive as base.yaml (static posture) + this generated block. Helm deep-
# merges successive values files for MAPS and REPLACES LISTS, so every list key
# here (initContainers, configuration.backupStorageLocation,
# configuration.volumeSnapshotLocation, schedules.*.template.excludedNamespaces)
# must appear in exactly one of the two — and they all appear only here.
# ---------------------------------------------------------------------------

resource "helm_release" "velero" {
  count = var.velero_enabled ? 1 : 0

  name = local.release_name
  # An OCI chart reference is composed by the helm provider as `${repository}/${chart}`, so
  # `repository` is the CONTAINER path and the chart name appears exactly once. Writing
  # "oci://ghcr.io/vmware-tanzu/helm-charts" here asks GHCR for
  # vmware-tanzu/helm-charts/velero/velero, and a nonexistent path on an anonymous pull answers
  # 403 at the token endpoint rather than 404 at the manifest — so the failure reads as missing
  # registry credentials. terraform-observability/collector.tf:23-32 records the identical trap.
  # The chart pages live at vmware-tanzu.github.io/helm-charts; the OCI chart does not.
  repository = "oci://ghcr.io/vmware-tanzu/charts"
  chart      = "velero"
  version    = var.velero_chart_version
  namespace  = var.namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  values = concat(
    [file("${path.module}/values/velero/base.yaml")],
    [
      yamlencode({
        # The chart's default tag is the one its appVersion was cut against
        # (Chart.yaml: version 12.2.5 / appVersion 1.18.2), so an empty
        # var.velero_image_tag means "ship the pairing the chart was tested with".
        # Overriding it is the documented upgrade path and must move
        # velero_chart_version in the same commit.
        image = merge(
          { repository = var.velero_image_repository, pullPolicy = "IfNotPresent" },
          var.velero_image_tag != "" ? { tag = var.velero_image_tag } : {},
        )

        # The plugin install mechanism in chart 12.x. There is NO
        # `configuration.plugins` key any more: the chart renders
        # .Values.initContainers verbatim into the pod spec and always provides the
        # `plugins` emptyDir volume that the velero container mounts at /plugins, so
        # an init container that copies its binary to /target is the whole contract
        # (charts/velero/README.md's own example). Get the mount NAME wrong and the
        # plugin lands nowhere: the pod goes Ready and every backup fails with
        # "no volume snapshotter capabilities found".
        initContainers = [{
          name  = "velero-plugin-for-gcp"
          image = var.gcp_plugin_image
          volumeMounts = [{
            mountPath = "/target"
            name      = "plugins"
          }]
        }]

        configuration = {
          backupStorageLocation = [{
            name     = local.bsl_name
            provider = "velero.io/gcp"
            bucket   = local.velero_bucket
            default  = true
            # Keys restricted to the plugin's ValidateObjectStoreConfigKeys:
            # kmsKeyName, serviceAccount, credentialsFile, storeEndpoint,
            # universeDomain. The chart README's generic example sets `region`,
            # which the GCP plugin REJECTS, putting the BSL into
            # InvalidConfiguration — and that presents as every Backup reading
            # ValidationFailed while the Deployment is healthy.
            config = local.bsl_config
          }]

          volumeSnapshotLocation = [{
            name     = local.vsl_name
            provider = "velero.io/gcp"
            # Keys restricted to ValidateVolumeSnapshotterConfigKeys:
            # snapshotLocation, snapshotType, project, credentialsFile,
            # volumeProject. NOTE the absence of any encryption key: PD snapshots
            # cannot be CMEK'd through Velero at all, so var.backup_cmek_enabled
            # encrypts the BUCKET only. Recorded as a gap, not silently half-done.
            config = local.vsl_config
          }]

          # Both ttl knobs set from ONE local: this one governs an ad-hoc
          # `velero backup create` during a restore drill, the Schedule's own ttl
          # governs the weekly copy, and a mismatch means the drill backup expires
          # on a different clock than the real one.
          defaultBackupTTL = local.backup_ttl

          # Per-volume snapshot cap. The weekly window is bounded by the nightly
          # node drain, so a hung snapshot must release rather than run into it and
          # leave a Backup stuck in InProgress across the outage.
          defaultItemOperationTimeout = var.backup_item_operation_timeout

          # Empty, and that is a verified choice rather than a default left alone:
          # EnableCSI would switch the snapshot mechanism from the Compute API to
          # in-cluster VolumeSnapshot CRDs, which moves the disks out of the ttl ->
          # DeleteSnapshot path this root depends on for reclaiming them. The GCP
          # plugin has handled pd.csi.storage.gke.io-provisioned volumes natively
          # since v1.4.0 (velero-plugin-for-gcp/README.md), which is what the
          # cluster's Retain StorageClasses are built on.
          features = ""
        }

        # The Workload Identity pair: this annotation and the workloadIdentityUser
        # binding in iam.tf are ONE fact in two places, both gated on
        # var.velero_enabled. The key path is serviceAccount.SERVER.name, not
        # serviceAccount.name — the latter does not exist in chart 12.x and silently
        # leaves the chart rendering its own <release>-server default, which means
        # the binding in iam.tf points at a ServiceAccount that was never created and
        # the pod falls back to the NODE identity with its full cloud-platform scope.
        serviceAccount = {
          server = {
            create = true
            name   = local.velero_ksa
            annotations = {
              "iam.gke.io/gcp-service-account" = local.velero_gsa_email
            }
          }
        }

        nodeSelector = local.velero_placement.nodeSelector

        # The top-level nodeSelector is honoured by BOTH the server Deployment and
        # the upgrade-CRDs pre-install Job, which is what makes the pinned pool real
        # for the hook too — an upgrade-CRDs pod scheduled onto a parked dedicated
        # pool fails the install before the Deployment is ever tried.

        resources = {
          limits = {
            cpu    = var.velero_cpu_limit
            memory = var.velero_memory_limit
          }
        }

        # --- the weekly backup itself ---------------------------------------
        #
        # The chart renders each key of `schedules` into a Schedule named
        # `<release>-<key>`, so the object is `velero-weekly-full`
        # (local.schedule_name), NOT `weekly-full`. Every runbook command must use
        # the composed name.
        schedules = {
          (local.schedule_key) = {
            # `paused` rather than `disabled`: the chart omits the object entirely
            # when disabled is true, which deletes the cluster's record of the
            # schedule — and a missing Schedule plus a `velero schedule get` that
            # prints nothing is indistinguishable from a namespace that was never
            # set up.
            paused          = var.backup_schedule_paused
            skipImmediately = var.backup_skip_immediately
            schedule        = var.backup_cron

            template = {
              ttl                     = local.backup_ttl
              storageLocation         = local.bsl_name
              volumeSnapshotLocations = [local.vsl_name]

              # Explicit rather than inherited from the chart default: this is the
              # single field that decides whether a backup can restore a database.
              # false still produces a Completed Backup containing every manifest
              # and NO data, which is the most convincing-looking empty backup there
              # is.
              snapshotVolumes = true

              # Whole-cluster scope is the ABSENCE of includedNamespaces, plus this
              # flag for the cluster-scoped objects. Without includeClusterResources
              # a restore onto a fresh cluster recreates no CRD, so it cannot
              # instantiate a single WorkerPool, EnvoyProxy or AlertmanagerConfig —
              # the namespaces come back empty and the Backup still reads Completed.
              includeClusterResources = var.include_cluster_scoped

              excludedNamespaces = local.excluded_namespaces

              itemOperationTimeout = var.backup_item_operation_timeout

              metadata = {
                labels = { "fleet.dev/backup" = "weekly" }
              }
            }
          }
        }
      })
    ]
  )

  # Every one of these is load-bearing, because `wait = true` only gates the
  # Deployment's readiness — and the pod goes Ready on /metrics regardless of
  # whether it can reach GCS or the Compute API. An install applied before its IAM
  # is a green release whose first backup fails validation twenty minutes later.
  depends_on = [
    kubernetes_namespace_v1.velero,
    google_storage_bucket.velero_backups,
    google_storage_bucket_iam_member.velero_backup_objects,
    google_service_account_iam_member.velero_workload_identity,
    google_project_iam_member.velero_snapshots,
    google_kms_crypto_key.backup,
    kubectl_manifest.velero_cluster_role,
  ]

  lifecycle {
    precondition {
      # Velero does not backfill a missed window, and
      # substrate-cluster-power.yml parks EVERY pool — including the system pool —
      # at 18:30 UTC nightly, restoring 03:00 UTC Mon-Fri. A cron outside that
      # weekday window is a backup that silently never happens, which is worse than
      # a cron that errors: the Schedule object exists and looks configured.
      # Parsed structurally rather than matched loosely so "0 10 * * 5,6" (which
      # contains a valid weekday) is refused too.
      #
      # Field order is minute HOUR dom month dow, so the hour is index 1. The first
      # live plan caught this reading index 2 (the `*` day-of-month): tonumber("*")
      # is not a false condition, it is an undiagnosed abort of the whole plan — the
      # precondition that exists to explain the missed window instead destroyed the
      # plan. try()-with-a-sentinel makes the comparison total, and deploy/gcp/
      # velero-infra.test.js pins the index so a re-edit to [2] fails offline.
      condition = (
        length(compact(split(" ", var.backup_cron))) == 5 &&
        contains(["1", "2", "3", "4", "5"], split(" ", var.backup_cron)[4]) &&
        try(tonumber(split(" ", var.backup_cron)[1]), -1) >= 4 &&
        try(tonumber(split(" ", var.backup_cron)[1]), -1) <= 16
      )
      error_message = "backup_cron must be a 5-field cron with dow restricted to a single weekday (1-5) and a plain hour (field 2 of 5) in 4-16 UTC. The cluster has no node between 18:30 UTC and 03:00 UTC, and none at all on Sat/Sun; a schedule that lands outside 04:00-17:00 UTC Mon-Fri will be missed rather than delayed."
    }

    precondition {
      # See this file's header: the node-agent DaemonSet is incompatible with the
      # nightly pool parking this cluster performs, and with the native-snapshot
      # mechanism the ttl -> DeleteSnapshot reclaim path depends on.
      condition     = !var.velero_enabled || var.deploy_node_agent == false
      error_message = "deploy_node_agent must stay false in this root. Enabling it installs a DaemonSet onto tenant nodes and turns volume data movement into a filesystem copy that the nightly drain interrupts; native PD snapshots (snapshotsEnabled = true) are the supported mechanism here."
    }

    precondition {
      # CMEK on, key missing: better to refuse at plan than to leave the bucket
      # unencrypted while var.backup_cmek_enabled says it is. The failure this prevents is
      # the silent one — an operator believes the tarballs are customer-key-wrapped and
      # Google's default is doing the work.
      condition     = !var.backup_cmek_enabled || local.backup_kms_key != ""
      error_message = "backup_cmek_enabled requires the KMS key in kms.tf to exist, which requires the keyring named by var.kms_keyring — created by ../terraform only when secret_vault_kms_enabled is true. APPLY.md §0 is the prerequisite."
    }

    precondition {
      # rbac.clusterAdministrator = false means the chart creates NO replacement
      # ClusterRole, so the narrower grant has to come from this root. It is asserted
      # as a text invariant on rbac.tf by deploy/gcp/velero-infra.test.js rather than
      # as a resource reference here, because a precondition that reads another
      # resource's count would create a dependency cycle through the depends_on block
      # below.
      condition     = !var.restrictive_rbac || fileexists("${path.module}/rbac.tf")
      error_message = "restrictive_rbac = true requires rbac.tf's ClusterRole: the chart binds cluster-admin only when rbac.clusterAdministrator is true, so neither half present means the server cannot list a single namespace — and a whole-cluster backup with no read access still reports Completed while containing nothing."
    }
  }
}
