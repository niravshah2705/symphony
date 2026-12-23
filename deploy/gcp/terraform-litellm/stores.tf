# ---------------------------------------------------------------------------
# The shared Postgres: StorageClass, Service, StatefulSet, database bootstrap.
#
# Why hand-rolled rather than borrowed from a chart, in order of how much it
# matters:
#
#   1. It has two consumers in two different Terraform roots. The flexprice chart
#      can render this database (templates/infra/postgres.yaml is a working
#      hand-rolled StatefulSet), but an object owned by terraform-flexprice's
#      release cannot be read by terraform-litellm's state without either a
#      remote_state hand-off or a second owner. The plan chose single ownership:
#      one root declares the store, the other points at it.
#   2. The litellm chart's own option is a bitnami subchart (db.deployStandalone),
#      whose CRD-less chart was deliberately turned OFF in the flexprice install
#      for the same three-releases-in-one-namespace reason README.md records.
#      Letting litellm stand one up would put FlexPrice's metadata behind a
#      second chart's defaults.
#   3. A Retain-volume, single-replica zonal database is exactly the object you
#      want visible in a plan rather than rendered by a subchart whose values
#      surface it does not expose.
#
# The manifest shape is the flexprice chart's own postgres template, field for
# field (uid/fsGroup 999, PGDATA in a subdirectory, pg_isready exec probes, the
# keep annotation on the claim), so the cloud database is the same process the
# local kind cluster runs. `helm template flexprice/infrastructure/helm/flexprice`
# is the reference when this drifts.
# ---------------------------------------------------------------------------

locals {
  # Same rule terraform-flexprice runs: an empty prefix leaves the bare Docker Hub
  # reference (which the kubelet resolves), and a set prefix routes the pull
  # through an Artifact Registry Docker mirror so anonymous-pull throttling cannot
  # fail a rollout on the cluster's shared egress IP.
  litellm_infra_registry = var.image_registry_prefix == "" ? "" : "${var.image_registry_prefix}/"

  postgres_full_name = "${var.postgres_name}.${var.shared_stores_namespace}.svc.cluster.local"

  postgres_labels = {
    "app.kubernetes.io/name"      = var.postgres_name
    "app.kubernetes.io/component" = "postgres"
    "app.kubernetes.io/part-of"   = "shared-stores"
  }

  # The proxy's schema bootstrap needs the `litellm` DATABASE, and nothing creates
  # it: initdb only makes POSTGRES_DB (flexprice, the role FlexPrice already uses),
  # and the litellm chart's migrationJob runs `prisma migrate` INSIDE a database it
  # assumes exists — its symptom otherwise is a Job that fails with
  # `database "litellm" does not exist` while the pod stays healthy. The local
  # profile does the same thing by hand: s03-litellm.sh execs
  # `CREATE DATABASE litellm` before the upgrade.
  #
  # Only `litellm` is created here. The `temporal` database stays the flexprice
  # root's Job (extras.tf) even though this root owns the server: two Jobs
  # asserting the same database is two owners of one logical object, and the
  # flexprice one also carries the GRANT its Deployment depends on.
  litellm_db_init_script = [
    "set -e",
    "until pg_isready -h \"$PGHOST\" -p \"$PGPORT\" -U \"$PGUSER\" -d \"$PGDATABASE\"; do",
    "  echo \"waiting for postgres at $PGHOST:$PGPORT\"",
    "  sleep 2",
    "done",
    "if psql -Atc \"SELECT 1 FROM pg_database WHERE datname='litellm'\" | grep -q '^1$'; then",
    "  echo \"database litellm already exists\"",
    "else",
    "  createdb --host=\"$PGHOST\" --username=\"$PGUSER\" litellm",
    "  echo \"created database litellm\"",
    "fi",
    "psql -Atc \"GRANT ALL PRIVILEGES ON DATABASE litellm TO \\\"$PGUSER\\\"\" >/dev/null",
    "echo \"litellm db-init complete\"",
  ]

  # Same rule the flexprice extras record: a finished Job's pod template is
  # immutable and kubectl_manifest cannot force a recreate, so the inputs are
  # hashed into the NAME and `ttlSecondsAfterFinished` clears the completed one.
  litellm_db_init_hash = substr(sha256("${local.postgres_image_ref}\n${join("\n", local.litellm_db_init_script)}"), 0, 8)

  postgres_image_ref = "${local.litellm_infra_registry}${var.postgres_image}"
}

# ---------------------------------------------------------------------------
# StorageClass
#
# Terraform-owned here — the opposite of the flexprice root, which explicitly
# refuses to declare its class because the chart renders it. Here no chart owns
# the object (the database is hand-rolled), so there is exactly one owner and no
# conflicting field manager.
#
# `pd-standard`, not a regional class: on a zonal cluster in asia-south1-a a regional
# PersistentDisk StorageClass is unavailable, which is the same deviation
# ../terraform-flexprice/README.md records. The type is `pd-standard`, not
# `pd-ssd`: it is the cheapest capacity per GiB-month (~4x cheaper than SSD)
# and the workloads this class backs — a metadata-scale Postgres and the
# retention-bounded telemetry stores — can trade IOPS for price for now.
# pd-standard is HDD-backed and its IOPS scale with volume size, so a slow
# probe is the signal to move to `pd-balanced` (same migration procedure in
# docs/GCP_PD_STANDARD_MIGRATION.md). ReclaimPolicy Retain + the keep
# annotation on the claim are what make `terraform destroy` and `helm uninstall`
# both incapable of deleting billing or spend data.
# ---------------------------------------------------------------------------

resource "kubernetes_storage_class_v1" "fleet_retained" {
  count = var.litellm_enabled ? 1 : 0

  metadata {
    name = var.postgres_storage_class

    labels = merge(local.common_labels, {
      "app.kubernetes.io/part-of" = "shared-stores"
    })

    annotations = {
      "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
    }
  }

  storage_provisioner    = "pd.csi.storage.gke.io"
  reclaim_policy         = "Retain"
  volume_binding_mode    = "WaitForFirstConsumer"
  allow_volume_expansion = true

  parameters = {
    # Kubernetes forbids updating a StorageClass's parameters, so editing this
    # line replaces the class object; only claims provisioned AFTER the recreate
    # get a pd-standard disk. Existing PVs keep their disk until migrated —
    # docs/GCP_PD_STANDARD_MIGRATION.md is the procedure (and the move to
    # pd-balanced if standard proves too slow).
    type = "pd-standard"
  }

  # Expansion, not just provisioning: the claim is 20Gi on a store that now takes
  # writes from three clients (FlexPrice metadata, Temporal schemas, LiteLLM spend
  # rows), and a PVC on a zonal disk is growable in place only if the class says so.
  # Growing `var.postgres_size` still needs the sequence in APPLY.md §4, because
  # StatefulSet volumeClaimTemplates are immutable — but the PV survives it.
  depends_on = [google_container_node_pool.litellm]
}

# ---------------------------------------------------------------------------
# Service
#
# The FQDN of THIS object is the value that terraform-flexprice's
# var.postgres_host and the litellm values db.endpoint both hardcode, and
# deploy/gcp/litellm-infra.test.js asserts the three agree. A headless service
# would be wrong here: the clients want one stable name, not pod DNS.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "postgres_service" {
  count = var.litellm_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "v1"
    kind       = "Service"
    metadata = {
      name      = var.postgres_name
      namespace = var.shared_stores_namespace
      labels = merge(local.common_labels, local.postgres_labels, {
        "fleet.dev/component" = "shared-store"
      })
      annotations = {
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
      }
    }
    spec = {
      type     = "ClusterIP"
      selector = local.postgres_labels
      ports = [{
        name       = "postgres"
        port       = 5432
        targetPort = 5432
        protocol   = "TCP"
      }]
    }
  })

  depends_on = [kubernetes_namespace_v1.shared_stores]
}

# ---------------------------------------------------------------------------
# StatefulSet
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "postgres_statefulset" {
  count = var.litellm_enabled ? 1 : 0

  # Wait for the pod to become Ready rather than merely Created. The two objects
  # that follow both dial this database (the db-init Job and the proxy's
  # migrationJob), and `atomic` on the helm_release below converts a slow
  # database into a rolled-back release with nothing left to inspect.
  wait = true

  yaml_body = yamlencode({
    apiVersion = "apps/v1"
    kind       = "StatefulSet"
    metadata = {
      name      = var.postgres_name
      namespace = var.shared_stores_namespace
      labels = merge(local.common_labels, local.postgres_labels, {
        "fleet.dev/component" = "shared-store"
      })
      annotations = {
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
      }
    }
    spec = {
      serviceName = var.postgres_name
      replicas    = 1
      selector = {
        matchLabels = local.postgres_labels
      }
      template = {
        metadata = {
          labels = local.postgres_labels
          annotations = {
            # Surfacing the Secret that holds the password as an annotation does
            # not copy the secret — it names where the credential lives, which is
            # the thing an operator needs at 3 a.m. when the pod is in
            # CreateContainerConfigError.
            "ai-fleet.internal/credential-source" = "Secret Manager: ${var.project_id}/${var.postgres_password_secret_name}"
          }
        }
        spec = {
          nodeSelector = local.litellm_placement.nodeSelector
          tolerations  = local.litellm_placement.tolerations
          # uid 999 is the postgres image's own `postgres` user, and fsGroup 999
          # is what makes a freshly provisioned pd-standard volume writable by
          # it. The
          # upstream entrypoint needs CHOWN on that volume, which is why
          # shared-stores enforces `baseline` rather than `restricted`
          # (namespaces.tf).
          securityContext = {
            fsGroup   = 999
            runAsUser = 999
          }
          terminationGracePeriodSeconds = 60
          containers = [{
            name            = "postgres"
            image           = local.postgres_image_ref
            imagePullPolicy = "IfNotPresent"
            ports = [{
              name          = "postgres"
              containerPort = 5432
              protocol      = "TCP"
            }]
            env = [
              { name = "POSTGRES_USER", value = var.postgres_user },
              # flexprice is the database initdb creates, and the name the
              # FlexPrice chart expects on first contact (values postgres.dbname).
              # Renaming it after the first install is an in-database operation,
              # not a manifest edit.
              { name = "POSTGRES_DB", value = "flexprice" },
              {
                name = "POSTGRES_PASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.postgres_password_secret_name
                    key  = var.postgres_password_secret_key
                  }
                }
              },
              # PGDATA below the mount, never at it: a Retain volume mounted
              # directly at /var/lib/postgresql/data carries the lost+found that
              # GCE attaches, and initdb refuses a non-empty data directory.
              { name = "PGDATA", value = "/var/lib/postgresql/data/pgdata" },
            ]
            # Three clients, one server: FlexPrice's app + consumer + worker,
            # Temporal's own pool, and LiteLLM's prisma engine (which the chart
            # may also front with in-pod pgbouncer). The image default of 100
            # connections is what the flexprice root never had to raise because
            # its databases were per-app.
            command = ["docker-entrypoint.sh"]
            args = [
              "postgres",
              "-c", "max_connections=300",
              "-c", "shared_buffers=512MB",
            ]
            volumeMounts = [{
              name      = "data"
              mountPath = "/var/lib/postgresql/data"
            }]
            resources = {
              requests = { cpu = "250m", memory = "1Gi" }
              limits   = { cpu = "2", memory = "4Gi" }
            }
            readinessProbe = {
              # -h localhost: pg_isready reports "accepting connections" only
              # after the recovery run finishes, which is exactly the property
              # the two consumers need before they connect. There is no -i
              # option; a probe built with one exits "invalid option" on every
              # check, so the pod never turns Ready and liveness kills a
              # healthy database.
              exec = {
                command = [
                  "pg_isready",
                  "-U", var.postgres_user,
                  "-d", "flexprice",
                  "-h", "localhost",
                ]
              }
              initialDelaySeconds = 5
              periodSeconds       = 5
              timeoutSeconds      = 20
              failureThreshold    = 6
            }
            livenessProbe = {
              exec = {
                command = [
                  "pg_isready",
                  "-U", var.postgres_user,
                  "-d", "flexprice",
                  "-h", "localhost",
                ]
              }
              initialDelaySeconds = 30
              periodSeconds       = 10
              timeoutSeconds      = 20
              failureThreshold    = 6
            }
            securityContext = {
              allowPrivilegeEscalation = false
              capabilities             = { drop = ["ALL"], add = ["CHOWN", "SETGID", "SETUID", "FOWNER"] }
            }
          }]
        }
      }
      volumeClaimTemplates = [{
        metadata = {
          name = "data"
          annotations = {
            # The reason Retain on the class is not enough: without this, the
            # StatefulSet's own object deletion is what releases the claim, and a
            # Retained PV with no claim is an orphan nobody can find in a console.
            "helm.sh/resource-policy" = "keep"
            "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
          }
        }
        spec = {
          accessModes      = ["ReadWriteOnce"]
          storageClassName = var.postgres_storage_class
          resources = {
            requests = { storage = var.postgres_size }
          }
        }
      }]
    }
  })

  depends_on = [
    kubernetes_namespace_v1.shared_stores,
    kubernetes_storage_class_v1.fleet_retained,
    kubectl_manifest.postgres_service,
  ]
}

# ---------------------------------------------------------------------------
# The `litellm` database
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "litellm_db_init" {
  count = var.litellm_enabled ? 1 : 0

  wait = true

  yaml_body = yamlencode({
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata = {
      name      = "litellm-db-init-${local.litellm_db_init_hash}"
      namespace = var.shared_stores_namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name"    = "litellm-db-init"
        "app.kubernetes.io/part-of" = "shared-stores"
        "fleet.dev/component"       = "llm-gateway"
      })
    }
    spec = {
      backoffLimit            = 10
      ttlSecondsAfterFinished = 3600
      template = {
        metadata = {
          labels = { "app.kubernetes.io/name" = "litellm-db-init" }
        }
        spec = {
          restartPolicy = "Never"
          nodeSelector  = local.litellm_placement.nodeSelector
          tolerations   = local.litellm_placement.tolerations
          # Only psql/createdb run here, over TCP against the Service, so this pod
          # keeps the restricted-clean posture the flexprice db-init pod holds.
          securityContext = {
            runAsNonRoot   = true
            runAsUser      = 1000
            fsGroup        = 1000
            seccompProfile = { type = "RuntimeDefault" }
          }
          containers = [{
            name    = "db-init"
            image   = local.postgres_image_ref
            command = ["/bin/sh", "-c"]
            args    = [join("\n", local.litellm_db_init_script)]
            env = [
              { name = "PGHOST", value = var.postgres_name },
              { name = "PGPORT", value = "5432" },
              { name = "PGUSER", value = var.postgres_user },
              { name = "PGDATABASE", value = "flexprice" },
              {
                name = "PGPASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.postgres_password_secret_name
                    key  = var.postgres_password_secret_key
                  }
                }
              },
            ]
            resources = {
              requests = { cpu = "50m", memory = "64Mi" }
              limits   = { cpu = "200m", memory = "128Mi" }
            }
            securityContext = {
              allowPrivilegeEscalation = false
              readOnlyRootFilesystem   = true
              capabilities             = { drop = ["ALL"] }
            }
          }]
        }
      }
    }
  })

  depends_on = [kubectl_manifest.postgres_statefulset]
}
