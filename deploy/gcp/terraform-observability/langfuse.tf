# ---------------------------------------------------------------------------
# Self-hosted Langfuse (docs/LANGFUSE_LOCAL_TO_GKE.md §5, now an install rather
# than a plan).
#
# This file is the cloud counterpart of fleet-local/scripts/20-langfuse.sh: same
# chart (2.2.0), same image pin (v3), same four `deploy: false` blocks against
# stores that already exist, same ClusterIP-only posture. Three things differ
# from kind, each for a reason worth stating before someone "fixes" it:
#
#   * The blob store is GCS through `s3.storageProvider: gcs` + Workload
#     Identity, not a sixth in-cluster object store. §5 recorded "Blob store =
#     GCS, not a sixth RustFS"; the mechanism it sketched (S3-interop endpoint +
#     an HMAC pair in a Secret) is replaced by the chart's native `gcs` provider,
#     which needs no credential at all — so there is no key to give a home.
#   * The credentials live in Secret Manager containers, not in a script that
#     `openssl rand`s them on first run. Same rule as every other root: names
#     here (secrets.tf), values by CI, no workload reading Secret Manager at
#     runtime.
#   * The databases are created by Jobs. `autoMigrate: true` migrates a schema
#     inside a database; it does not create one, and both engines refuse to start
#     against a missing one. Kind does this by hand in 00-prereqs.sh:79-101.
#
# It runs on the observability node pool and in its own namespace for the same
# reason `agentevals` does: this is a consumer-side store, and an operator
# retiring the trace sink must not be able to take the plane's collector,
# Prometheus or the PVCs down with it. One placement local still governs, so the
# pods land on the pool that survives a workload-pool park.
# ---------------------------------------------------------------------------

locals {
  # Object names are rendered by the chart from the release name, and the release
  # name is `langfuse` (which already contains the chart name, so the helper's
  # `<release>-<chart>` branch collapses to the bare `langfuse`). Verified against
  # `helm template` of 2.2.0 rather than inferred, because two of these strings
  # are load-bearing in ways a rename cannot survive: the Workload Identity member
  # below names the Kubernetes ServiceAccount, and `svc/langfuse-web` is the
  # address every consumer dials (config.ts's own default, fleet-local's port
  # forward, docs/LANGFUSE_LOCAL_TO_GKE.md §3).
  langfuse_release_name    = "langfuse"
  langfuse_service_account = "langfuse"
  langfuse_web_service     = "langfuse-web"
  langfuse_web_port        = 3000
  # The web pods' own labels, which front.tf selects on. Read off a live install rather than
  # derived from the chart's naming helpers, because two of the three are not what the Service is
  # called: `app.kubernetes.io/name` is the CHART name (`langfuse`), not `langfuse-web`, and the
  # axis that separates the web pods from the worker pods is the bare `app=web` label — a front
  # written on `name = langfuse-web` selects no pod, gets no health-checking backends, and binds
  # an address that refuses connections forever. `helm template` output for 2.2.0 and
  # `kubectl -n langfuse get svc langfuse-web -o jsonpath='{.spec.selector}'` agree on all three.
  langfuse_web_pod_selector = {
    "app.kubernetes.io/name"     = "langfuse"
    "app.kubernetes.io/instance" = "langfuse"
    "app"                        = "web"
  }
  langfuse_fqdn           = "${local.langfuse_web_service}.${var.langfuse_namespace}.svc.cluster.local"
  langfuse_url            = "http://${local.langfuse_fqdn}:${local.langfuse_web_port}"
  langfuse_gsa_account_id = "langfuse-sa"
  # Guarded, because a `locals` block is evaluated whether or not the install exists: the flag's
  # own resource is `count = var.langfuse_enabled ? 1 : 0`, and with the flag off an unguarded
  # `[0]` anywhere in this block is `Invalid index: google_service_account.langfuse is empty tuple`
  # at PLAN time — a fleet that never turned the feature on cannot deploy the plane. outputs.tf
  # gets away with the same index because it guards inside one conditional expression, which IS
  # short-circuited; a reference crossing two nodes is not. Empty is legal here: this string is
  # substituted into a values file nothing renders when the flag is off.
  langfuse_gsa_email    = var.langfuse_enabled ? google_service_account.langfuse[0].email : ""
  langfuse_bucket       = var.langfuse_gcs_bucket != "" ? var.langfuse_gcs_bucket : "${var.project_id}-langfuse"
  langfuse_gcs_location = var.langfuse_gcs_location != "" ? var.langfuse_gcs_location : var.region

  # The @@TOKEN@@ substitution for values/langfuse/base.yaml, in the root's one legal shape: an
  # explicit nested replace() chain (kps.tf:27 states why — Terraform's native syntax has no lambda
  # argument, so a fold over a token map is a parse error, not merely ugly). An unsubstituted
  # placeholder is not a render error either: Helm takes the literal string, the pod boots, and
  # Langfuse spends its life dialing a host named @@PG_HOST@@. Two chains rather than 26 levels of
  # nesting, split along the line an operator edits — everything in the first is this install's own
  # identity, everything in the second is a store this root REUSES from another one.
  #
  # tostring() wraps the numeric vars because replace() rejects a number argument; trimspace() wraps
  # every host because each arrives on a tfvars line copied out of `kubectl get svc`, and a trailing
  # space inside a connection string is a DNS failure that reads as a missing Service.
  langfuse_values_app = replace(
    replace(
      replace(
        replace(
          replace(
            replace(
              replace(
                replace(
                  replace(
                    replace(
                      replace(
                        file("${path.module}/values/langfuse/base.yaml"),
                        "@@ADMIN_NAME@@", var.langfuse_admin_name
                      ),
                      "@@ADMIN_EMAIL@@", var.langfuse_admin_email
                    ),
                    "@@PROJECT_NAME@@", var.langfuse_init_project_name
                  ),
                  "@@PROJECT_ID@@", var.langfuse_init_project_id
                ),
                "@@ORG_NAME@@", var.langfuse_init_org_name
              ),
              "@@ORG_ID@@", var.langfuse_init_org_id
            ),
            "@@NEXTAUTH_URL@@", var.langfuse_console_url
          ),
          "@@GSA_EMAIL@@", local.langfuse_gsa_email
        ),
        "@@SA_NAME@@", local.langfuse_service_account
      ),
      "@@SECRET_NAME@@", var.langfuse_stores_secret_name
    ),
    "@@IMAGE_TAG@@", var.langfuse_image_tag
  )

  # The reused half: Postgres, ClickHouse, Redis and the blob bucket. Nothing here is a
  # store this root creates (docs/LANGFUSE_LOCAL_TO_GKE.md §5: "Reuse the stores; add none"),
  # so every one of these addresses is another root's Service, and a wrong one is a
  # pending-and-retrying migration rather than a plan error.
  langfuse_values_yaml = replace(
    replace(
      replace(
        replace(
          replace(
            replace(
              replace(
                replace(
                  replace(
                    replace(
                      replace(
                        replace(
                          replace(
                            replace(
                              local.langfuse_values_app,
                              "@@GCS_REGION@@", local.langfuse_gcs_location
                            ),
                            "@@BUCKET@@", local.langfuse_bucket
                          ),
                          "@@CH_USER@@", var.langfuse_clickhouse_user
                        ),
                        "@@CH_DB@@", var.langfuse_clickhouse_database
                      ),
                      "@@CH_NATIVE_PORT@@", tostring(var.langfuse_clickhouse_native_port)
                    ),
                    "@@CH_HTTP_PORT@@", tostring(var.langfuse_clickhouse_http_port)
                  ),
                  "@@CH_HOST@@", trimspace(var.langfuse_clickhouse_host)
                ),
                "@@REDIS_DB@@", tostring(var.langfuse_redis_database)
              ),
              "@@REDIS_PORT@@", tostring(var.langfuse_redis_port)
            ),
            "@@REDIS_HOST@@", trimspace(var.langfuse_redis_host)
          ),
          "@@PG_DB@@", var.langfuse_postgres_database
        ),
        "@@PG_USER@@", var.langfuse_postgres_user
      ),
      "@@PG_PORT@@", tostring(var.langfuse_postgres_port)
    ),
    "@@PG_HOST@@", trimspace(var.langfuse_postgres_host)
  )

  # The `langfuse` Postgres database. `flexprice` is the role and the initdb
  # database; nothing creates Langfuse's.
  langfuse_pg_init_script = [
    "set -e",
    "until pg_isready -h \"$PGHOST\" -p \"$PGPORT\" -U \"$PGUSER\" -d \"$PGDATABASE\"; do",
    "  echo \"waiting for postgres at $PGHOST:$PGPORT\"",
    "  sleep 2",
    "done",
    "if psql -Atc \"SELECT 1 FROM pg_database WHERE datname='${var.langfuse_postgres_database}'\" | grep -q '^1$'; then",
    "  echo \"database ${var.langfuse_postgres_database} already exists\"",
    "else",
    "  createdb --host=\"$PGHOST\" --username=\"$PGUSER\" ${var.langfuse_postgres_database}",
    "  echo \"created database ${var.langfuse_postgres_database}\"",
    "fi",
    "psql -Atc \"GRANT ALL PRIVILEGES ON DATABASE ${var.langfuse_postgres_database} TO \\\"$PGUSER\\\"\" >/dev/null",
    "echo \"langfuse postgres db-init complete\"",
  ]

  # No registry-prefix indirection, unlike terraform-fleet: every image this root
  # runs is public (iam.tf's header), and the two below are already overridable in
  # full, so a mirror is a value change rather than a new variable.
  langfuse_pg_init_image_ref = var.langfuse_postgres_init_image
  langfuse_pg_init_hash      = substr(sha256("${local.langfuse_pg_init_image_ref}\n${join("\n", local.langfuse_pg_init_script)}"), 0, 8)

  # ClickHouse has no initdb equivalent: `CREATE DATABASE` is the whole job, and the shared server's
  # `flexprice` user holds ALL ON *.* WITH GRANT OPTION (variables.tf's langfuse_clickhouse_user), so
  # it may create this install's database. The wait is BOUNDED and the last attempt prints its error,
  # because `SELECT 1` couples two different failures: a server still starting, and a credential the
  # server will never accept. An unbounded loop turns the second into a Job that sits Running for
  # hours with `waiting for clickhouse` scrolling past, while `wait = true` holds the apply and the
  # operator has no evidence the database was ever reachable — which it was. 30 × 2s is generous for a
  # pod restart and short enough that a wrong user is a failed Job in the same apply.
  langfuse_ch_init_script = [
    "set -e",
    "ch() { clickhouse-client --host \"$CH_HOST\" --port \"$CH_PORT\" --user \"$CH_USER\" --password \"$CH_PASSWORD\" --query \"$1\"; }",
    "tries=0",
    "until ch \"SELECT 1\" >/dev/null 2>&1; do",
    "  tries=$((tries + 1))",
    "  if [ \"$tries\" -ge 30 ]; then",
    "    echo \"clickhouse at $CH_HOST:$CH_PORT never accepted user $CH_USER; the server's own error follows\" >&2",
    "    ch \"SELECT 1\" || true",
    "    exit 1",
    "  fi",
    "  echo \"waiting for clickhouse at $CH_HOST:$CH_PORT ($tries/30)\"",
    "  sleep 2",
    "done",
    "ch \"CREATE DATABASE IF NOT EXISTS ${var.langfuse_clickhouse_database}\"",
    "echo \"langfuse clickhouse db-init complete\"",
  ]

  langfuse_ch_init_image_ref = var.langfuse_clickhouse_init_image
  langfuse_ch_init_hash      = substr(sha256("${local.langfuse_ch_init_image_ref}\n${join("\n", local.langfuse_ch_init_script)}"), 0, 8)
}

# ---------------------------------------------------------------------------
# The blob store.
#
# A bucket rather than a volume: Langfuse v3 puts event uploads, media, batch
# exports and the global export files in object storage by design, and a
# PVC-backed SeaweedFS on a zonal pool would make trace payloads a function of
# one zone's disk. `force_destroy` stays false, so `terraform destroy` here
# cannot silently delete a year of trace blobs — the same posture as
# `fleet-session-secret`'s `prevent_destroy` in terraform-fleet.
# ---------------------------------------------------------------------------

resource "google_storage_bucket" "langfuse" {
  count = var.langfuse_enabled ? 1 : 0

  name     = local.langfuse_bucket
  project  = var.project_id
  location = local.langfuse_gcs_location

  # Uniform access, because bucket-level IAM is the only grant this root writes.
  # Fine-grained ACLs would put a second, per-object authorization path next to
  # the Workload Identity one and make "who can read tenant traces" two questions.
  uniform_bucket_level_access = true
  force_destroy               = false
  storage_class               = "STANDARD"
  labels                      = merge(local.gcp_labels, { component = "langfuse" })

  # Versioning off: these are trace payloads and exports, not documents, and every
  # non-current version is billable forever with no consumer.
  versioning {
    enabled = false
  }

  # Langfuse deletes within a project on its own retention settings; this is the
  # backstop for the case where the deployment is retired and the bucket is not,
  # which is the only way this bucket becomes a compliance problem.
  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      age = var.langfuse_blob_max_age_days
    }
  }
}

resource "google_service_account" "langfuse" {
  count = var.langfuse_enabled ? 1 : 0

  project      = var.project_id
  account_id   = local.langfuse_gsa_account_id
  display_name = "Software Factory Langfuse (GCS blob store)"
  description  = "Identity for the self-hosted Langfuse web/worker pods. Blob store access only."
}

# The Workload Identity pair, in the same two-place shape iam.tf documents for
# the collector: this binding, plus the `iam.gke.io/gcp-service-account`
# annotation the chart renders onto the Kubernetes ServiceAccount
# (values/langfuse/base.yaml, through @@GSA_EMAIL@@).
#
# This identity exists for exactly one API: storage.objects.* on the bucket
# below. Specifically NOT secretmanager — the egress rule (CLAUDE.md) is that no
# workload in this repo reads Secret Manager at runtime, and a trace store that
# could enumerate `fleet-postgres-password` is a worse position than the
# collector, because it accepts spans from tenants it does not trust.
resource "google_service_account_iam_member" "langfuse_workload_identity" {
  count = var.langfuse_enabled ? 1 : 0

  service_account_id = google_service_account.langfuse[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.langfuse_namespace}/${local.langfuse_service_account}]"

  lifecycle {
    precondition {
      # Half a pair fails in the direction nobody sees: annotated with no binding,
      # the pod silently takes the NODE's identity, which on this pool is broad
      # enough to succeed. So the name in the member string and the name the chart
      # stamps must be one value, and this is what notices when they are not.
      condition     = local.langfuse_service_account == "langfuse"
      error_message = "The Workload Identity member string assumes the chart's Kubernetes ServiceAccount is named `langfuse` (it is set through langfuse.serviceAccount.name); if that changes, both sides must change."
    }
  }
}

# `objectUser` rather than `objectAdmin`: it has no IAM or bucket-metadata write,
# and Langfuse never needs either. It is also the role Google recommends for a
# workload that reads and writes objects inside one bucket.
resource "google_storage_bucket_iam_member" "langfuse_blob" {
  count = var.langfuse_enabled ? 1 : 0

  bucket = google_storage_bucket.langfuse[0].name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.langfuse[0].email}"
}

# The project key pair never passes through Terraform. Both halves reach the install as keys of the
# `langfuse-stores` Secret that CI mirrors (secrets.tf): the public half from the container
# `../terraform` owns — `var.langfuse_public_key_secret_id` names that SOURCE, it is not an input value
# — and the secret half from `langfuse-secret-key`. Pinning both, rather than letting Langfuse mint a
# pair on first boot, is what makes the install agree with the sidecar, LiteLLM and the BFF by
# construction; two copies of the string is a trace-ingestion failure that reads as "no traces arrived".
#
# The alternative — a `data.google_secret_manager_secret_version` read of the public half — was
# rejected on the rule this root states in outputs.tf and README: Terraform declares names only, and no
# value ever lands in state or a plan. Even an identifier-shaped half goes through the mirror, because
# one exception is the exception the next contributor copies. The cost is honest and recorded in
# APPLY.md: an unseeded container fails at the mirror step, which names the id, rather than at plan
# time.

# ---------------------------------------------------------------------------
# The two databases. Neither shared store has a `langfuse` schema, and neither root that owns one will
# create it: `fleet-postgres` boots with `POSTGRES_DB=flexprice` and the `flexprice` role, and
# ClickHouse's only real user is the shared release's `flexprice` (there is no `default` password on
# the server, so a password sent for `default` is refused as bad auth). Langfuse migrates on first
# boot, so it needs a
# database that exists and a user that can CREATE in it — two Jobs, run before the release
# (`create_before_destroy`, names hashed from their own manifest so a credential change replaces a Job
# instead of skipping a no-op one). Both run in the `langfuse` namespace and read `langfuse-stores`,
# which is why neither needs a credential from another root's namespace: CI mirrors the owning container
# into this Secret (secrets.tf), and `shared-postgres-credentials` / `flexprice-secrets` stay where they
# are. (terraform-fleet's db-init runs in `shared-stores` for the opposite reason — it needs a role
# grant on the server, not just the password.) This is the one part of the cloud shape that fleet-local
# does not share; docs/LANGFUSE_LOCAL_TO_GKE.md §6 records why.
# ---------------------------------------------------------------------------

resource "kubectl_manifest" "langfuse_pg_init" {
  count = var.langfuse_enabled ? 1 : 0

  wait = true

  yaml_body = yamlencode({
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata = {
      name      = "langfuse-db-init-pg-${local.langfuse_pg_init_hash}"
      namespace = var.langfuse_namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name"    = "langfuse-db-init"
        "app.kubernetes.io/part-of" = "langfuse"
      })
    }
    spec = {
      backoffLimit            = 10
      ttlSecondsAfterFinished = 3600
      template = {
        metadata = {
          labels = { "app.kubernetes.io/name" = "langfuse-db-init" }
        }
        spec = {
          restartPolicy = "Never"
          # No placement block: this pod only speaks TCP to two Services, so
          # pinning it to the tainted pool would make the trace store's bootstrap
          # depend on a node the pool may not have spare (the same reasoning
          # terraform-fleet/db_init.tf:59-62 records).
          securityContext = {
            runAsNonRoot   = true
            runAsUser      = 1000
            fsGroup        = 1000
            seccompProfile = { type = "RuntimeDefault" }
          }
          containers = [{
            name    = "db-init"
            image   = local.langfuse_pg_init_image_ref
            command = ["/bin/sh", "-c"]
            args    = [join("\n", local.langfuse_pg_init_script)]
            env = [
              { name = "PGHOST", value = trimspace(var.langfuse_postgres_host) },
              { name = "PGPORT", value = tostring(var.langfuse_postgres_port) },
              { name = "PGUSER", value = var.langfuse_postgres_user },
              { name = "PGDATABASE", value = "flexprice" },
              {
                name = "PGPASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.langfuse_stores_secret_name
                    key  = "postgres-password"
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

  depends_on = [kubernetes_namespace_v1.langfuse]
}

resource "kubectl_manifest" "langfuse_ch_init" {
  count = var.langfuse_enabled ? 1 : 0

  wait = true

  yaml_body = yamlencode({
    apiVersion = "batch/v1"
    kind       = "Job"
    metadata = {
      name      = "langfuse-db-init-ch-${local.langfuse_ch_init_hash}"
      namespace = var.langfuse_namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name"    = "langfuse-db-init"
        "app.kubernetes.io/part-of" = "langfuse"
      })
    }
    spec = {
      backoffLimit            = 10
      ttlSecondsAfterFinished = 3600
      template = {
        metadata = {
          labels = { "app.kubernetes.io/name" = "langfuse-db-init" }
        }
        spec = {
          restartPolicy = "Never"
          securityContext = {
            runAsNonRoot   = true
            runAsUser      = 1000
            fsGroup        = 1000
            seccompProfile = { type = "RuntimeDefault" }
          }
          containers = [{
            name    = "db-init"
            image   = local.langfuse_ch_init_image_ref
            command = ["/bin/sh", "-c"]
            args    = [join("\n", local.langfuse_ch_init_script)]
            env = [
              { name = "CH_HOST", value = trimspace(var.langfuse_clickhouse_host) },
              { name = "CH_PORT", value = tostring(var.langfuse_clickhouse_native_port) },
              { name = "CH_USER", value = var.langfuse_clickhouse_user },
              {
                name = "CH_PASSWORD"
                valueFrom = {
                  secretKeyRef = {
                    name = var.langfuse_stores_secret_name
                    key  = "clickhouse-password"
                  }
                }
              },
            ]
            resources = {
              requests = { cpu = "50m", memory = "128Mi" }
              limits   = { cpu = "500m", memory = "512Mi" }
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

  depends_on = [kubernetes_namespace_v1.langfuse]
}

resource "helm_release" "langfuse" {
  count = var.langfuse_enabled ? 1 : 0

  name       = local.langfuse_release_name
  repository = "oci://ghcr.io/langfuse/langfuse-k8s/charts"
  chart      = "langfuse"
  version    = var.langfuse_chart_version
  namespace  = var.langfuse_namespace

  create_namespace  = false
  atomic            = true
  cleanup_on_fail   = true
  wait              = true
  timeout           = 900
  force_update      = false
  dependency_update = false
  max_history       = 5

  values = [
    local.langfuse_values_yaml,
    yamlencode({
      langfuse = {
        nodeSelector = local.observability_placement.nodeSelector
        tolerations  = local.observability_placement.tolerations
      }
    }),
  ]

  # The Jobs, not just the namespace: `autoMigrate: true` runs prisma and the
  # ClickHouse migration against databases that must already exist, and a web pod
  # that cannot reach either sits unready until `atomic` rolls the whole release
  # back at 900s — which reports a rollout timeout, not the missing database.
  depends_on = [
    kubernetes_namespace_v1.langfuse,
    google_container_node_pool.observability,
    kubectl_manifest.langfuse_pg_init,
    kubectl_manifest.langfuse_ch_init,
    google_storage_bucket_iam_member.langfuse_blob,
  ]

  lifecycle {
    precondition {
      # Both engines refuse to start on a database that does not exist, and the
      # chart's migrations cannot create one. If an operator points either store
      # somewhere other than the shared instances, the db-init Jobs above still
      # create the database on the host these same variables name — so the pair
      # has to move together, and this is what says so.
      condition     = trimspace(var.langfuse_postgres_host) != "" && trimspace(var.langfuse_clickhouse_host) != "" && trimspace(var.langfuse_redis_host) != ""
      error_message = "postgres, clickhouse and redis hosts must all be set: this install adds no stores (docs/LANGFUSE_LOCAL_TO_GKE.md §5), and an empty host renders a connection string that names nothing."
    }

    precondition {
      # The Redis db index is the one collision this install can cause on a server
      # it does not own. flexprice's app uses the default (0), and kind's Langfuse
      # deliberately took 2. A shared server with two consumers in one index is a
      # key-space fight nobody asked for.
      condition     = var.langfuse_redis_database != 0
      error_message = "langfuse_redis_database must not be 0: that index belongs to the flexprice app on the same shared server (kind uses 2 for exactly this reason)."
    }

    precondition {
      # v4 is not an option until the server that hosts it is upgraded, and that
      # server belongs to ../terraform-flexprice. Installing a v4 image here would
      # be a release that starts, reports healthy migrations from its own probes,
      # and then fails every analytics read.
      condition     = !can(regex("^4\\.", var.langfuse_image_tag))
      error_message = "langfuse_image_tag must stay on v3 until ClickHouse is >= 25.12: the flexprice release pins clickhouse/clickhouse-server:24.9-alpine, and Langfuse v4 requires the newer server (fleet-local/deploy/langfuse/values.yaml:2-3 records the same wall)."
    }

    precondition {
      # The client must not outrun the server: a clickhouse-client from a newer
      # release against a 24.9 server is a protocol error inside an init Job,
      # which reads as a database problem rather than a tag mismatch. Anchored on
      # the COLON, not the string start: the value is an image reference
      # (`clickhouse/clickhouse-server:24.9-alpine`), so `^24\.9` matches nothing and
      # the guard would fail its own default.
      condition     = can(regex(":24\\.9(-|$)", var.langfuse_clickhouse_init_image))
      error_message = "langfuse_clickhouse_init_image must stay at the 24.9 line the flexprice ClickHouse server runs, so the db-init client speaks the same protocol as the server it is talking to."
    }

    precondition {
      condition     = var.langfuse_admin_email != ""
      error_message = "langfuse_admin_email is required when the instance is enabled: LANGFUSE_INIT_USER_EMAIL is the only account the headless provisioning creates, so an empty value installs a console nobody can log into."
    }
  }
}
