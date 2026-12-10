# ---------------------------------------------------------------------------
# The database bootstrap: one ConfigMap and one Job, both in this namespace.
#
# Why a Job and not `null_resource`/local-exec: no root in deploy/gcp runs a local
# provisioner, and a plan that shells out to `psql` from a laptop is neither
# reproducible in CI nor reviewable in a diff. The shape is copied from
# ../terraform-litellm/stores.tf, which bootstraps the `litellm` database on the same
# Postgres the same way (its header at :44-55 explains why the chart's own
# migrationJob cannot do it: it runs INSIDE a database it assumes exists).
#
# Why this must exist at all: the kagent chart ships no database bootstrap. It reads
# two DSN Secrets and expects the roles, the database and the schema grants to be
# there already — fleet-local therefore runs substrate's `setup.sql` by hand in
# s07-kagent.sh:34-62. On a cluster where nothing does that, the symptom of skipping
# it is a controller that CrashLoops on `run database migrations: … role
# "kagent_owner_user" does not exist`, and with `atomic = true` the release rolls back
# and leaves no trace of why. APPLY.md §2 is the credential-minting prerequisite this
# Job depends on.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "db_init_config" {
  count = var.kagent_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "v1"
    kind       = "ConfigMap"
    metadata = {
      name      = local.db_init_configmap
      namespace = var.namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name" = "kagent-db-init"
      })
      annotations = {
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-kagent"
      }
    }
    data = {
      "db-init.sql" = local.db_init_sql
    }
  })

  depends_on = [kubernetes_namespace_v1.kagent]
}

resource "kubectl_manifest" "db_init_job" {
  count = var.kagent_enabled ? 1 : 0

  # Wait for the Job as far as the provider will. It is NOT a wait for Complete:
  # measured on the first CI run (2026-12-11), the apply returned ~5s after create
  # while the pod needed ~20 more — an active Job reads as ready to this provider.
  # The authoritative completion gate is `.github/workflows/deploy.yml`'s Phase 1c
  # `kubectl wait --for=condition=complete`, and APPLY.md §4 says the same by hand;
  # without it the helm_release below races the bootstrap and `atomic` rolls the
  # release back over a migration that lost.
  wait = true

  yaml_body = yamlencode({
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata = {
      name      = local.db_init_job_name
      namespace = var.namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name" = "kagent-db-init"
      })
      annotations = {
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-kagent"
      }
    }
    spec = {
      backoffLimit            = 10
      ttlSecondsAfterFinished = var.db_init_ttl_seconds

      template = {
        metadata = {
          labels = merge(local.common_labels, {
            "app.kubernetes.io/name" = "kagent-db-init"
          })
        }
        spec = {
          restartPolicy = "Never"

          # Same reason the release has one: this pool is the untainted control-plane
          # pool, so a selector is enough and a toleration would be a rule for a taint
          # that is not there. A Pending Job is also the loud failure mode — `wait`
          # holds the apply until it either completes or times out.
          nodeSelector = local.control_plane_placement.nodeSelector

          securityContext = {
            runAsNonRoot = true
            runAsUser    = 1000
            fsGroup      = 1000
            seccompProfile = {
              type = "RuntimeDefault"
            }
          }

          containers = [{
            name    = "db-init"
            image   = local.db_init_ref
            command = ["/bin/sh", "-c"]
            args    = [local.db_init_script]

            # Every value here is a secretKeyRef or a plain name. Nothing in this
            # manifest carries a credential literal: the SQL reaches the container
            # through the mounted ConfigMap, and the passwords through the two
            # Secrets CI mirrors from the single container in secrets.tf.
            env = [
              { name = "PGHOST", value = var.postgres_host },
              { name = "PGPORT", value = tostring(var.postgres_port) },
              { name = "PGUSER", value = var.postgres_admin_user },
              {
                name = "PGPASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = "shared-postgres-credentials"
                    key  = "postgres-password"
                  }
                }
              },
              { name = "OWNER_ROLE", value = var.owner_role },
              { name = "READWRITE_ROLE", value = var.readwrite_role },
              { name = "OWNER_USER", value = var.owner_user },
              { name = "READWRITE_USER", value = var.readwrite_user },
              { name = "KAGENT_DATABASE", value = var.kagent_database },
              { name = "KAGENT_SCHEMA", value = var.kagent_schema },
              {
                name = "OWNER_PASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.credentials_secret_id
                    key  = "ownerPassword"
                  }
                }
              },
              {
                name = "READWRITE_PASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.credentials_secret_id
                    key  = "readWritePassword"
                  }
                }
              },
              {
                name = "OWNER_DSN"
                valueFrom = {
                  secretKeyRef = {
                    name = var.owner_secret_name
                    key  = "ownerConnectionString"
                  }
                }
              },
              {
                name = "READWRITE_DSN"
                valueFrom = {
                  secretKeyRef = {
                    name = var.readwrite_secret_name
                    key  = "readWriteConnectionString"
                  }
                }
              },
            ]

            volumeMounts = [{
              name      = "sql"
              mountPath = "/sql"
              readOnly  = true
            }]

            resources = {
              requests = { cpu = "50m", memory = "64Mi" }
              limits   = { cpu = "200m", memory = "128Mi" }
            }

            securityContext = {
              allowPrivilegeEscalation = false
              readOnlyRootFilesystem   = true
              capabilities = {
                drop = ["ALL"]
              }
            }
          }]

          volumes = [{
            name = "sql"
            configMap = {
              name = local.db_init_configmap
            }
          }]
        }
      }
    }
  })

  depends_on = [kubectl_manifest.db_init_config]
}
