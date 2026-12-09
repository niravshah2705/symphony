# ---------------------------------------------------------------------------
# Secrets: names only.
#
# The rule every Helm root in this fleet keeps, stated once at
# ../terraform-litellm/secrets.tf:1-90: this root declares the CONTAINER and no
# version of it ever reaches state, because whatever holds
# `roles/secretmanager.admin` — or read on the state bucket — can read state. There
# is accordingly no `data "google_secret_manager_secret_version"` anywhere in this
# directory, and `kagent-infra.test.js` asserts that absence rather than trusting this
# sentence.
#
# What CI does with the name (deploy.yml's kagent_reconcile job, "Mirror the Secret
# Manager values into the cluster", the litellm and observability step of the same
# name) is two writes, both derived from this one container:
#
#   kubectl -n $NS create secret generic $OWNER_SECRET --from-literal=ownerConnectionString=…
#   kubectl -n $NS create secret generic $READWRITE_SECRET --from-literal=readWriteConnectionString=…
#
# two because the chart reads two separate `Secret` objects through
# `database.postgres.*ConnectionStringSecretRef` — one container, two projections of
# it, which is mirrors rather than a second home for the value.
#
# The Job in stores.tf also reads `shared-postgres-credentials`, the admin login for
# the shared store. That Secret is NOT declared here: its container belongs to
# ../terraform-litellm (`fleet-postgres-password`), and this root references the name
# the way ../terraform-flexprice references the host — read, never own. CI mirrors it
# into the kagent namespace as well as into shared-stores, because a Kubernetes Secret
# is namespace-scoped and the bootstrap Job runs here rather than there: creating the
# Job inside shared-stores would put a kagent-owned object in a namespace this root has
# no business writing to.
# ---------------------------------------------------------------------------

locals {
  kagent_secret_ids = {
    credentials = var.credentials_secret_id
  }
}

resource "google_secret_manager_secret" "kagent" {
  for_each = var.kagent_enabled ? local.kagent_secret_ids : {}

  secret_id = each.value

  labels = merge(local.gcp_labels, {
    fleet_dev_component = "kagent"
  })

  replication {
    auto {}
  }
}
