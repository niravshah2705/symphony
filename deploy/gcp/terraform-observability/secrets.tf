# ---------------------------------------------------------------------------
# Secret Manager — two Kubernetes Secrets, four containers, zero values.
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

  # Every container this root owns, flattened to a single map so `for_each` has ONE key space.
  # The keys are "<k8s secret>.<key>" because the same key name could legitimately appear in two
  # Secrets, and a mirror step needs to know which Secret it is filling.
  observability_secret_ids = merge(
    { for key, sm_id in local.grafana_secret_keys : "${var.grafana_admin_secret_name}.${key}" => sm_id },
    { for key, sm_id in local.agentevals_secret_keys : "${var.agentevals_judge_secret_name}.${key}" => sm_id },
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
