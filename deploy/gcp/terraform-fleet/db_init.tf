# ---------------------------------------------------------------------------
# The `fleet_control` database.
#
# Nothing else creates it. initdb only makes POSTGRES_DB (`flexprice`, the role
# both apps connect as), and the BFF's own migrate() runs schema.sql as one query
# against a database it assumes exists — schema.sql is `CREATE TABLE IF NOT EXISTS`
# throughout with no version table, so it is fully idempotent but it cannot
# create the database. Without this Job the pod crash-loops on connection failure
# while every other stack in the cluster reads healthy. The local profile does
# the same thing by hand (fleet-local/scripts/00-prereqs.sh:79-90).
#
# WHY THE JOB RUNS IN shared-stores AND NOT IN fleet-system. It needs the shared
# Postgres password, and the Secret holding it (`shared-postgres-credentials`) is
# shared-stores-scoped because ../terraform-litellm declared it that way so the
# flexprice root could read the Secret Manager container instead of copying the
# value across namespaces. A Job in fleet-system would need that password
# mirrored into a second namespace — a second copy of a credential, with its own
# rotation path. So the Job runs beside the database and reads the one Secret.
# That is a write into another root's namespace, and it is the same shape
# ../terraform-litellm/stores.tf:346 already uses for `litellm`: two roots, two
# differently-named Jobs, no shared object and no second owner.
#
# The DSN therefore connects as the `flexprice` superuser — exactly what
# fleet-local/scripts/50-bff-spa.sh:39 does on kind. A dedicated `fleet` role is
# the better long-term shape and is recorded as a follow-up in APPLY.md, not done
# here: it means a second password with a second rotation path, and nothing the
# BFF does needs less than the superuser it already has locally.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "fleet_db_init" {
  count = var.fleet_enabled ? 1 : 0

  wait = true

  yaml_body = yamlencode({
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata = {
      # The inputs are hashed into the NAME because a finished Job's pod template
      # is immutable and kubectl_manifest cannot force a recreate — so a changed
      # script would otherwise leave the OLD completed Job in place and the new
      # one rejected. ttlSecondsAfterFinished clears the completed one.
      name      = "fleet-db-init-${local.fleet_db_init_hash}"
      namespace = var.shared_stores_namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name"    = "fleet-db-init"
        "app.kubernetes.io/part-of" = "shared-stores"
      })
    }
    spec = {
      backoffLimit            = 10
      ttlSecondsAfterFinished = 3600
      template = {
        metadata = {
          labels = { "app.kubernetes.io/name" = "fleet-db-init" }
        }
        spec = {
          restartPolicy = "Never"
          # No nodeSelector or tolerations: this pod only runs psql/createdb over
          # TCP against the Service, so it has no reason to sit on a tainted
          # workload pool, and pinning it to one would make the BFF's bootstrap
          # depend on a pool it never otherwise uses.
          #
          # The restricted-clean posture ../terraform-litellm/stores.tf:374-381
          # holds, for the same reason: shared-stores enforces `baseline` and
          # audits `restricted`, so a pod that can be restricted should be.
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
            args    = [join("\n", local.fleet_db_init_script)]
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
}
