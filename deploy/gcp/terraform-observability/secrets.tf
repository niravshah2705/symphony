# ---------------------------------------------------------------------------
# Secret Manager — three Kubernetes Secrets, eight containers, zero values.
#
# Same rule as ../terraform-flexprice/secrets.tf and ../terraform-litellm/secrets.tf:
# Terraform renders Secret *names* only. Anything with `container.admin` can read state, and
# state that contains a Grafana admin password is a leak with a plan-approval workflow attached
# to it. CI writes the versions (the grant below) and mirrors them into the cluster; no workload
# in this plane reads Secret Manager at runtime.
#
# What is NOT here, and why that is the point:
#   - No provider/API key for the collector or the stores. The collector pushes to Tempo, Loki and
#     (optionally) Cloud Trace using in-cluster addresses and Workload Identity — iam.tf grants the
#     trace role on a dedicated GSA, so there is no key to store.
#   - No LiteLLM master key and no per-org provider key for the judge. agentevals receives the
#     org's *virtual* key (var.agentevals_judge_secret_name), which is the same class of credential
#     the egress proxy resolves for every agent: rotation belongs to the vault/settings service, and
#     the container below is a mirror of that value for one pod, not a fifth home for a provider key.
#   - No Alertmanager receiver token. If a webhook needs auth, its credential stays inside the URL
#     the operator supplies (var.alertmanager_receiver_url), which CI owns — never a second copy.
#   - No blob-store key for Langfuse. The chart's `storageProvider: gcs` falls back to the pod's own
#     identity, so langfuse.tf grants `roles/storage.objectUser` on the bucket to the workload
#     identity instead of storing an HMAC pair. A `langfuse-s3-access-key` container would be a
#     second, longer-lived path to the same objects — and the reason the kind stack uses MinIO
#     credentials at all is that there is no ADC there.
# ---------------------------------------------------------------------------

locals {
  # k8s Secret key -> Secret Manager id, per mirrored Secret. The KEY names are the consumers'
  # contracts, not ours:
  #
  #   - grafana: the kube-prometheus-stack grafana subchart reads TWO keys from `admin.existingSecret`
  #     (admin-user and admin-password, templates/secret.yaml + _pod.tpl). A Secret with only the
  #     password renders a pod that starts and then refuses every login, which looks like a wrong
  #     password rather than a missing key.
  #   - agentevals: the judge reads OPENAI_API_KEY from envFrom, i.e. the key name IS the env var
  #     name the image looks for (the blog's copy step uses the same name off kagent's
  #     default-model-config). Its sibling OPENAI_BASE_URL is NOT a key here — agentevals.tf renders
  #     it from var.agentevals_model_base_url, because an endpoint is configuration.
  #
  # The SM ids are `<secret-purpose>-<key>` in the repo's existing lowercase-hyphen form, one
  # container per key, so a rotation touches one object and the mirror step can read the id off the
  # key it is filling.
  grafana_secret_keys = var.stack_enabled ? {
    "admin-user"     = "grafana-admin-user"
    "admin-password" = "grafana-admin-password"
  } : {}

  agentevals_secret_keys = var.agentevals_enabled ? {
    "OPENAI_API_KEY" = "agentevals-judge-openai-api-key"
  } : {}

  # The four values a Langfuse instance signs and stores with, which have no owner
  # anywhere else: an install-time salt, the EE/API-key encryption key, the NextAuth
  # JWT secret, and the console admin password. They are new containers because they
  # are new secrets — nothing in this project held them before, and kind mints them on
  # first run in 20-langfuse.sh:14-21 instead.
  #
  # What is deliberately NOT in this map, because a container per credential is the
  # rule (`CLAUDE.md`: one credential, one home):
  #   - the Postgres password: `fleet-postgres-password`, created by
  #     ../terraform-litellm and mirrored into flexprice the same way
  #     (terraform-flexprice/secrets.tf:45). A `langfuse-postgres-password` container
  #     would be the second rotation path that retirement existed to remove.
  #   - the ClickHouse password: `flexprice-clickhouse-password`, owned by
  #     ../terraform-flexprice/secrets.tf:36.
  langfuse_secret_keys = var.langfuse_enabled ? {
    "salt"                    = "langfuse-salt"
    "encryption-key"          = "langfuse-encryption-key"
    "nextauth-secret"         = "langfuse-nextauth-secret"
    "langfuse-admin-password" = "langfuse-admin-password"
  } : {}

  # The containers this root READS and must never create, as the same
  # `<k8s key> = <Secret Manager id>` shape terraform-flexprice/secrets.tf uses for
  # `flexprice_shared_secret_ids`. Not in `observability_secret_ids` below: a resource
  # for a container owned by another root is two states believing they own one
  # rotation. CI mirrors these into `langfuse-stores` alongside the owned four, which
  # is how a credential crosses into a namespace without acquiring a second home — the
  # Secret is a copy of a value at rest in exactly one container.
  #
  # The project key pair is here rather than being minted by the chart: Langfuse would
  # otherwise generate its own pair on first boot, and the sidecar, LiteLLM and the fleet
  # BFF already read `langfuse-public-key` / `langfuse-secret-key` from the root stack's
  # containers (`../terraform`'s extra_secret_ids). Two halves of one pair, mirrored, are
  # what turn those containers from placeholders into a working ingest path. The public
  # half crosses as a mirrored key and NOT as a `data` read, so that Terraform state keeps
  # holding names only even for the identifier-shaped half of a credential.
  langfuse_shared_secret_keys = var.langfuse_enabled ? {
    "postgres-password"   = "fleet-postgres-password"
    "clickhouse-password" = "flexprice-clickhouse-password"
    "langfuse-secret-key" = "langfuse-secret-key"
    "langfuse-public-key" = var.langfuse_public_key_secret_id
  } : {}

  # Every key `langfuse-stores` must hold, owned and shared together. The helm release
  # and the two db-init Jobs read from this one Secret, and
  # deploy/gcp/langfuse-cloud.test.js asserts the workflow mirrors exactly this set —
  # a key CI does not fill is a pod in CreateContainerConfigError whose only clue is a
  # Secret name.
  langfuse_k8s_secret_ids = merge(
    local.langfuse_secret_keys,
    local.langfuse_shared_secret_keys,
  )

  # Every container this root owns, flattened to a single map so `for_each` has ONE key space.
  # The keys are "<k8s secret>.<key>" because the same key name could legitimately appear in two
  # Secrets, and a mirror step needs to know which Secret it is filling. `langfuse_shared_secret_keys`
  # is absent on purpose: those containers belong to other roots and are listed there only so the
  # mirror set and the plan-time assertions can name them.
  observability_secret_ids = merge(
    { for key, sm_id in local.grafana_secret_keys : "${var.grafana_admin_secret_name}.${key}" => sm_id },
    { for key, sm_id in local.agentevals_secret_keys : "${var.agentevals_judge_secret_name}.${key}" => sm_id },
    { for key, sm_id in local.langfuse_secret_keys : "${var.langfuse_stores_secret_name}.${key}" => sm_id },
  )
}

resource "google_secret_manager_secret" "observability" {
  for_each = local.observability_secret_ids

  project   = var.project_id
  secret_id = each.value
  labels    = merge(local.gcp_labels, { component = "observability" })

  replication {
    auto {}
  }

  lifecycle {
    precondition {
      # Both names come from operator-settable variables, and an empty one would produce a
      # container id like `.<admin-password>` — an invalid secret_id that fails at apply, after the
      # plan already looked right.
      condition     = !var.stack_enabled || var.grafana_admin_secret_name != ""
      error_message = "grafana_admin_secret_name must be a non-empty Kubernetes Secret name: it is the prefix of the mirrored Secret Manager ids, and an empty value is an invalid container name."
    }

    precondition {
      condition     = !var.agentevals_enabled || var.agentevals_judge_secret_name != ""
      error_message = "agentevals_judge_secret_name must be a non-empty Kubernetes Secret name when the judge is enabled: it is the prefix of its mirrored Secret Manager id."
    }

    precondition {
      condition     = !var.langfuse_enabled || var.langfuse_stores_secret_name != ""
      error_message = "langfuse_stores_secret_name must be a non-empty Kubernetes Secret name when Langfuse is enabled: the helm release and both db-init Jobs read every key from that one Secret, so an empty name is a CreateContainerConfigError with no visible cause."
    }
  }
}

# Writer: the CI identity that seeds and rotates the values, and that mirrors them into the
# cluster. `secretVersionAdd` is not bindable at secret scope — the fine-grained version roles only
# attach to a version, which does not exist yet (the same wall ../terraform-flexprice/secrets.tf:71
# records) — so secretVersionManager is the smallest role Secret Manager accepts. It also implies
# versions.access, which the mirror step needs to read the value back.
#
# What this grant is NOT: a runtime grant. Nothing in `telemetry` or `agentevals` is bound to
# secretmanager. The collector's workload identity gets roles/cloudtrace.agent and nothing else
# (iam.tf), so a compromised collector pod cannot enumerate this root's containers.
resource "google_secret_manager_secret_iam_member" "observability_ci_writer" {
  for_each = google_secret_manager_secret.observability

  project   = var.project_id
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretVersionManager"
  # Spelled from project_id rather than read through a data source: gh-deployer is created by
  # deploy/gcp/bootstrap.sh, outside this state.
  member = "serviceAccount:gh-deployer@${var.project_id}.iam.gserviceaccount.com"
}
