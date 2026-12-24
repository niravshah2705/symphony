provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

# The cluster belongs to ../terraform-substrate-gke. Read, never managed — the
# rule ../terraform-velero/main.tf:8-11 states, and the gate covering the data
# source is that root's reason too: "a plan of a disabled module must not fail on
# a missing cluster" (../terraform-litellm/variables.tf:34-41).
data "google_container_cluster" "substrate" {
  count    = var.kagent_enabled ? 1 : 0
  project  = var.project_id
  location = var.zone
  name     = var.cluster_name
}

# Configured from the cluster's own facts, never from the ambient kubeconfig. The
# kubeconfig fallback is what made this root laptop-only: `versions.tf` requires the
# kubernetes, helm and kubectl providers but nothing here configured them, so `kubectl`
# worked in CI (it reads the kubeconfig) while terraform's providers did not — a GKE
# kubeconfig mints its credential through an exec plugin, which the v2 kubernetes
# provider cannot run, so it resolved no host and dialed its own default. Observed
# 2026-12-10 on the first `kagent_reconcile` to reach an apply:
# `Get "http://localhost/api/v1/namespaces/kagent": dial tcp [::1]:80: connect:
# connection refused` on `kubernetes_namespace_v1.kagent[0]`, the root's first resource,
# in a job that had just listed those same nodes with kubectl. Same construction as
# ../terraform-flexprice/main.tf:57-77: the applying identity's own access token, so
# every object here is created by whoever ran the apply.
#
# A disabled plan is safe: an empty `cluster_host` would be an unusable provider, and
# every object in this root is gated on `var.kagent_enabled` (namespaces.tf:28,
# helm.tf:15,45, stores.tf:22,46, secrets.tf:40) — so with the flag off nothing reaches
# the providers at all, which is the case ../terraform-velero/main.tf relies on too.
provider "kubernetes" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
}

provider "helm" {
  kubernetes {
    host                   = local.cluster_host
    token                  = local.cluster_token
    cluster_ca_certificate = local.cluster_ca
  }
}

provider "kubectl" {
  host                   = local.cluster_host
  token                  = local.cluster_token
  cluster_ca_certificate = local.cluster_ca
  load_config_file       = false
}

locals {
  cluster_host  = var.kagent_enabled ? "https://${data.google_container_cluster.substrate[0].endpoint}" : ""
  cluster_ca    = var.kagent_enabled ? base64decode(data.google_container_cluster.substrate[0].master_auth[0].cluster_ca_certificate) : ""
  cluster_token = data.google_client_config.default.access_token

  common_labels = {
    "fleet.dev/managed-by" = "terraform"
    "fleet.dev/component"  = "kagent"
    "fleet.dev/root"       = "terraform-kagent"
  }

  # The same facts in the shape GCP labels accept: a GCP label key may not
  # contain '.'. Each root repeats this map rather than sharing a module.
  gcp_labels = {
    fleet_dev_managed_by = "terraform"
    fleet_dev_component  = "kagent"
    fleet_dev_root       = "terraform-kagent"
  }

  # --- the composed object names, each written ONCE ------------------------
  #
  # The chart builds every object as `<fullname>-<component>`, where `fullname` is
  # the release name when that name already contains the chart name. With the
  # release named `kagent` the objects are `kagent-controller`, `kagent-ui`,
  # `kagent-tools` — confirmed against the fleet-local cluster on 2026-12-09, which
  # runs this same chart at this same version. These locals exist because three of
  # the names are read from more than one place that must agree: the Service address
  # in outputs (which `KAGENT_API_URL` is built from), CI's verify step, and APPLY.md's
  # snippets. A name written twice and updated once is a verify step that checks an
  # object that does not exist.
  release_name        = var.chart_name
  controller_service  = "${var.chart_name}-controller"
  ui_service          = "${var.chart_name}-ui"
  tools_service       = "${var.chart_name}-tools"
  worker_pool_name    = "kagent-default"
  remote_mcp_resource = "${var.chart_name}-api"

  # The controller's in-cluster authority. NOT the substrate `dns:///` form: this is
  # an HTTP host:port, and docs/GCP_DEPLOY.md:536 expects an https host in
  # KAGENT_API_URL — which is the open decision APPLY.md §7 records, since this root
  # creates no front (see `auth_mode`).
  controller_authority = "${local.controller_service}.${var.namespace}.svc.${var.cluster_dns_domain}:8083"
  ui_authority         = "${local.ui_service}.${var.namespace}.svc.${var.cluster_dns_domain}:8080"

  # --- the substrate endpoints, from one namespace and the SHORT service form --
  #
  # Built here rather than written literally into values/kagent/base.yaml so the
  # substrate-namespace row stays ONE edit. The `dns:///` scheme is the gRPC resolver
  # prefix the controller's substrate client needs; the router and the issuer are plain https.
  #
  # NO `cluster_dns_domain` on these three, deliberately: Substrate's ate-api listener
  # serves its `servicedns.podcert.ate.dev/identity` certificate for the short
  # `<svc>.<ns>.svc` name and for nothing else. Measured on adlc-9e72f (2026-12-24) through
  # a port-forward of `svc/api`, reading the peer certificate per SNI:
  #
  #   SNI api.ate-system.svc               -> subject= (empty), SAN critical: DNS:api.ate-system.svc
  #   SNI api.ate-system.svc.cluster.local -> no certificate at all
  #
  # So the suffix is not a longer spelling of the same target, it is a name the server has
  # no certificate for. The same split holds for the router and the idp: from a pod in the
  # labelled namespace, `curl --cacert <projected trust-bundle.pem>` verifies
  # `atenet-router.ate-system.svc` (it reaches the server's own `certificate required` alert)
  # and `idp.ate-system.svc` (HTTP 404), and returns `curl (60) no alternative certificate
  # subject name matches` for each `.cluster.local` variant. Both names resolve to the same
  # ClusterIP, so this is the handshake, never DNS.
  #
  # The short form is also the canonical substrate identity on four independent axes: the
  # upstream chart's OWN defaults for both 1.0.0 and 1.1.0 are exactly these three strings
  # (`helm pull` values.yaml `config.substrate`), fleet-local ships
  # `dns:///api.ate-system.svc:443` (`fleet-local/deploy/kagent/values-base.yaml`),
  # `api.ate-system.svc` is the JWT audience ConfigMap `ate-api-authentication` carries and
  # `substrate-ingress-config.test.js` pins, and `terraform/variables.tf:1543` already
  # defaults `substrate_actor_jwt_issuer` to `https://idp.ate-system.svc`.
  #
  # What a wrong name costs is why this is pinned rather than tidied. `substrate.Dial` is
  # identical in 1.0.0 and 1.1.0 and fatal at startup in both (go/core/internal/substrate/
  # client.go `Dial` -> `waitConnReady` with a 10s `DialTimeout`, called from
  # go/core/pkg/app/app.go). gRPC verifies the peer against the target's host, the handshake
  # never completes, the connection never goes Ready, and the controller exits with
  # `substrate: dial ate-api "dns:///api.ate-system.svc.cluster.local:443": context deadline
  # exceeded` after ~10s of failed krt syncs — logged verbatim on the live pod. Under
  # `helm_release.kagent`'s `wait`/`atomic`/`timeout = 1500` that is a 25-minute apply that
  # then rolls back. The releases prove the direction: rev 1 and the rev-3 rollback that
  # restored it render the short endpoints and run (the 1.0.0 pod serves live ate-api RPCs
  # 12 days on), while rev 2 and rev 4 render the suffixed ones and both failed at this
  # step — rev 2 on the 1.0.0 chart, so the failure tracks the endpoint, not the version
  # bump. APPLY.md §8.
  substrate_api_endpoint = "dns:///api.${var.substrate_namespace}.svc:443"
  substrate_router_url   = "https://atenet-router.${var.substrate_namespace}.svc:443"
  substrate_jwt_issuer   = "https://idp.${var.substrate_namespace}.svc"

  # --- placement -----------------------------------------------------------
  #
  # Selects only, never tolerates: `substrate-system-node-pool` is UNTAINTED
  # (../terraform-substrate-gke/gke.tf declares no taint for it; re-read live on
  # 2026-12-09 as `<none>`), so a `fleet.dev/dedicated` toleration here would be a
  # rule for a taint that does not exist on the pool. The chart reads no top-level
  # `nodeSelector` — only `controller.`, `ui.`, `kagent-tools.` and the WorkerPool
  # template carry one — which is why this is a map per workload in helm.tf and not a
  # single global block. `kagent-infra.test.js` asserts a selector on all four.
  control_plane_placement = {
    nodeSelector = { "cloud.google.com/gke-nodepool" = var.node_pool_name }
  }

  # The workers are the exception: their pool IS tainted, with
  # `ate.dev/sandboxClass=gvisor:NoSchedule`, and the substrate controller adds the
  # matching toleration to the pods it creates from this WorkerPool. So the selector
  # is required, the toleration is deliberately absent, and the same asymmetry is
  # what .github/workflows/substrate-control-plane.yml:732-829 records for the
  # fleet's other WorkerPool.
  worker_placement = {
    nodeSelector = { "cloud.google.com/gke-nodepool" = var.worker_node_pool_name }
    resources = {
      requests = { cpu = "500m", memory = "1Gi" }
      limits   = { cpu = "2", memory = "4Gi" }
    }
  }

  # --- the credential container ---------------------------------------------
  #
  # ONE Secret Manager home for kagent's database logins, holding the two passwords
  # and the two connection strings. The DSNs have to live somewhere as complete
  # strings, because the chart's only database input is
  # `database.postgres.*ConnectionStringSecretRef` — it takes a DSN, not parts. The
  # duplication between a password key and a DSN key embedding it is therefore real,
  # and it is handled by verification rather than by promise: the last two lines of
  # the bootstrap script connect with each DSN and fail the Job if the store rejects
  # them, so a container whose two halves disagree cannot leave a healthy install.
  credentials_keys = [
    "ownerPassword",
    "readWritePassword",
    "ownerConnectionString",
    "readWriteConnectionString",
  ]

  infra_registry = var.image_registry_prefix == "" ? "" : "${var.image_registry_prefix}/"
  db_init_ref    = "${local.infra_registry}${var.db_init_image}"

  # The grant contract is fleet-local's, applied by s07-kagent.sh:38-45 from
  # substrate's `pkg/postgressetup/setup.sql`: two NOLOGIN roles, two LOGIN users that
  # assume them, and ALTER DEFAULT PRIVILEGES FOR ROLE <owner>. That last line is the
  # one docs/SUBSTRATE_KAGENT_LOCAL.md §1b calls out as load-bearing, and its symptom
  # is worth naming: without it the owner's migrations succeed, the controller is
  # healthy, and every runtime query then fails 42501 on tables the owner just made.
  #
  # Differences from fleet-local, both deliberate:
  #   - passwords instead of podcert. The logins are created WITH PASSWORD and the DSN
  #     carries it, because the shared store authenticates plainly; the chart's
  #     `clientCertificate.enabled` stays false (its own default) so no
  #     /run/postgres.podcert.ate.dev projection is added to the controller pod.
  #   - its own database instead of a schema inside the substrate's `atepg`. That is
  #     what lets this root create nothing inside ate-system.
  #
  # psql idioms matter here, so they are noted: `:'NAME'` emits the value as a
  # properly quoted SQL literal, and `%I`/`%L` quote identifiers and literals inside
  # format(). A statement is only executed when `\gexec` receives a row — ONE ROW, ONE
  # STATEMENT, which is why the existence guards below read `WHERE NOT EXISTS (...)` with
  # no `FROM`: `SELECT ... FROM pg_roles WHERE NOT EXISTS (...)` is true for every role in
  # the catalog — 17 identical rows against the live store's 17 roles on 2026-12-10,
  # where the fixed form returns 1 — so it hands `\gexec` the same `CREATE ROLE` once
  # per role. The first wins and the rest die on `role "…" already exists`, which under
  # `ON_ERROR_STOP` is a failed pod. Measured on the first cloud install 2026-12-10: four
  # `Error` pods before the Job's fifth attempt converged (the retries only pass because
  # each failure leaves its
  # roles behind for the next `NOT EXISTS` to skip). Idempotent by accident is not
  # idempotent. CREATE stays a no-op without a DO block, which cannot reference psql
  # variables anyway. Nothing interpolates a credential into shell text, so the value never
  # appears in the pod spec, in `kubectl get job -o yaml`, or in the Job name.
  db_init_sql = join("\n", [
    "\\set ON_ERROR_STOP on",
    "-- 1. the two NOLOGIN roles the controller assumes after connecting",
    "SELECT format('CREATE ROLE %I', :'owner_role') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_role') \\gexec",
    "SELECT format('CREATE ROLE %I', :'readwrite_role') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'readwrite_role') \\gexec",
    "-- 2. the two LOGIN users, each allowed to assume exactly one role. Repeating the",
    "--    ALTER is what makes a rotated password in the container take effect on the",
    "--    next reconcile without a manual GRANT.",
    "SELECT format('CREATE ROLE %I LOGIN', :'owner_user') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner_user') \\gexec",
    "SELECT format('CREATE ROLE %I LOGIN', :'readwrite_user') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'readwrite_user') \\gexec",
    "SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'owner_user', :'owner_password') \\gexec",
    "SELECT format('ALTER ROLE %I LOGIN PASSWORD %L', :'readwrite_user', :'readwrite_password') \\gexec",
    "SELECT format('GRANT %I TO %I', :'owner_role', :'owner_user') \\gexec",
    "SELECT format('GRANT %I TO %I', :'readwrite_role', :'readwrite_user') \\gexec",
    "-- 3. the database, owned by the role rather than by the admin, so the owner can",
    "--    create its own schema without a superuser in the migration path",
    "SELECT count(*) AS db_exists FROM pg_database WHERE datname = :'kagent_database' \\gset",
    "\\if :db_exists",
    "\\echo database already exists",
    "\\else",
    "SELECT format('CREATE DATABASE %I OWNER %I', :'kagent_database', :'owner_role') \\gexec",
    "\\endif",
    "\\connect :kagent_database",
    "-- 4. the schema, created BEFORE the default-privileges line: ALTER DEFAULT",
    "--    PRIVILEGES applies to objects created after it, so setting it first and",
    "--    letting the controller create the schema would leave the runtime role with no",
    "--    USAGE on the schema the migrations then write into.",
    "SELECT format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I', :'kagent_schema', :'owner_role') \\gexec",
    "SELECT format('GRANT USAGE ON SCHEMA %I TO %I', :'kagent_schema', :'readwrite_role') \\gexec",
    "SELECT format('GRANT ALL ON SCHEMA %I TO %I', :'kagent_schema', :'owner_role') \\gexec",
    "SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I', :'owner_role', :'kagent_schema', :'readwrite_role') \\gexec",
    "SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I', :'owner_role', :'kagent_schema', :'readwrite_role') \\gexec",
    "SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON FUNCTIONS TO %I', :'owner_role', :'kagent_schema', :'readwrite_role') \\gexec",
  ])

  db_init_script = join("\n", [
    "set -eu",
    "until pg_isready -h \"$PGHOST\" -p \"$PGPORT\" -U \"$PGUSER\" -d postgres; do",
    "  echo \"waiting for postgres at $PGHOST:$PGPORT\"",
    "  sleep 2",
    "done",
    "psql -h \"$PGHOST\" -p \"$PGPORT\" -U \"$PGUSER\" -d postgres \\",
    "  --set=owner_role=\"$OWNER_ROLE\" --set=readwrite_role=\"$READWRITE_ROLE\" \\",
    "  --set=owner_user=\"$OWNER_USER\" --set=readwrite_user=\"$READWRITE_USER\" \\",
    "  --set=owner_password=\"$OWNER_PASSWORD\" --set=readwrite_password=\"$READWRITE_PASSWORD\" \\",
    "  --set=kagent_database=\"$KAGENT_DATABASE\" --set=kagent_schema=\"$KAGENT_SCHEMA\" \\",
    "  -f /sql/db-init.sql",
    "# 5. verify BOTH DSNs, which is the check that the two password keys and the two",
    "#    connection-string keys in one container actually agree, and the check that",
    "#    turns fleet-local's T-15 class of failure (a DSN the driver rejects at parse",
    "#    time, discovered only when a migration times out) into a failed Job.",
    "psql \"$OWNER_DSN\" -v ON_ERROR_STOP=1 -Atc 'select 1' >/dev/null",
    "psql \"$READWRITE_DSN\" -v ON_ERROR_STOP=1 -Atc 'select 1' >/dev/null",
    "echo \"kagent db-init complete: roles, database, schema grants, and both DSNs verified\"",
  ])

  # The script is mounted from a ConfigMap, so a script change must re-create both the
  # ConfigMap and the Job. The credential container's NAME is in the hash and its
  # VALUES are not: rotating a password has to re-run the ALTER ROLE lines, and hashing
  # a secret value would copy it into the Job name, where `kubectl get jobs` prints it.
  db_init_hash = substr(sha256(join("\n", [
    local.db_init_ref,
    var.credentials_secret_id,
    var.postgres_host,
    tostring(var.postgres_port),
    var.kagent_database,
    local.db_init_sql,
    local.db_init_script,
  ])), 0, 8)

  db_init_configmap = "kagent-db-init-${local.db_init_hash}"
  db_init_job_name  = "kagent-db-init-${local.db_init_hash}"
}
