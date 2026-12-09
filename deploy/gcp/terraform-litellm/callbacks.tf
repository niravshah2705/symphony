# ---------------------------------------------------------------------------
# ConfigMap litellm-callback — the /callbacks directory the proxy imports at boot.
#
# The file list is not this module's invention: it mirrors
# fleet-local/deploy/litellm/callback-files.sh, which is the single source of
# truth locally (both s03-litellm.sh and 30-litellm.sh read it, because two
# independent --from-file lists meant re-running the quiet script reverted the
# callback set). deploy/gcp/litellm-infra.test.js asserts the two lists are
# identical, so adding a callback here without adding it there — or the reverse —
# fails `npm test` instead of silently changing what the proxy prices with.
#
# Terraform reads these with file(), which is also what makes a dropped source a
# plan-time error rather than a partially-populated ConfigMap: `file()` on a
# missing path fails the plan, the same refusal sync_litellm_callbacks has.
#
# credit-rates.yaml reaches into the repo's OWN deploy/billing, not fleet-local's
# copy, for the reason that file records: the callback must price every call from
# the same card the orchestrator uses, and a second rate table is a third place a
# price can be wrong.
# ---------------------------------------------------------------------------

locals {
  callback_dir = "${path.module}/../../../fleet-local/deploy/litellm"
  litellm_callbacks = {
    "flexprice_callback.py" = file("${local.callback_dir}/flexprice_callback.py")
    "fleet_metadata.py"     = file("${local.callback_dir}/fleet_metadata.py")
    "fleet_identity.py"     = file("${local.callback_dir}/fleet_identity.py")
    "credit_rates.py"       = file("${local.callback_dir}/credit_rates.py")
    "topic_guardrail.py"    = file("${local.callback_dir}/topic_guardrail.py")
    "topic-policy.json"     = file("${local.callback_dir}/topic-policy.json")
    "usage_guardrail.py"    = file("${local.callback_dir}/usage_guardrail.py")
    "credit-rates.yaml"     = file("${path.module}/../../../deploy/billing/credit-rates.yaml")
  }

  # Order-independent and byte-sensitive, so a comment edit rolls the pods and a
  # reordered map does not.
  litellm_callbacks_sha256 = sha256(join("", [
    for name in sort(keys(local.litellm_callbacks)) : "${name}\n${local.litellm_callbacks[name]}\n"
  ]))
}

resource "kubectl_manifest" "litellm_callbacks" {
  count = var.litellm_enabled ? 1 : 0

  yaml_body = yamlencode({
    apiVersion = "v1"
    kind       = "ConfigMap"
    metadata = {
      name      = "litellm-callback"
      namespace = var.namespace
      labels = merge(local.common_labels, {
        "app.kubernetes.io/name"      = "litellm-callback"
        "app.kubernetes.io/component" = "callbacks"
      })
      annotations = {
        "ai-fleet.internal/owner" = "deploy/gcp/terraform-litellm"
        # The digest of what CI will diff on its next run. A ConfigMap is not
        # immutable, so this is a review aid rather than a guard: if the checksum
        # an operator reads here does not match the callback files at HEAD, the
        # cluster is running an import nobody sourced.
        "ai-fleet.internal/callbacks-sha256" = local.litellm_callbacks_sha256
      }
    }
    data = local.litellm_callbacks
  })

  depends_on = [kubernetes_namespace_v1.litellm]
}
