# ---------------------------------------------------------------------------
# DNS-01 for a front Let's Encrypt cannot reach
# ---------------------------------------------------------------------------
# WHY THIS FILE EXISTS. An internal VIP has no path from the public internet, so
# HTTP-01 is dead: the challenge connects to port 80 of whatever the A record
# resolves to. DNS-01 instead asks Let's Encrypt to read a TXT record from the
# public chain, which needs (a) a PUBLIC Cloud DNS zone for the challenge label and
# (b) a credential cert-manager can write that zone with. This file creates both.
#
# THE CREDENTIAL IS WORKLOAD IDENTITY, NOT A SERVICE-ACCOUNT KEY. A key lands in
# Terraform state either way — as a google_service_account_key, or as a
# kubectl_manifest yaml body rendered from a Secret Manager version, which moves the
# ciphertext without removing the value from state — and a long-lived key in state
# needs a rotation owner nobody has here. WI's price is that the cluster must run
# workload_pool AND every node pool must run --workload-metadata=GKE_METADATA;
# gke.tf declares both and the live cluster already has them, so this is a check,
# not a migration. See docs/SUBSTRATE_INTERNAL_FRONT.md.
#
# WHAT IS OUTSIDE THIS REPO. Cloud DNS can only answer the challenge if the public
# chain points at it: whoever administers the parent zone must add NS records
# delegating _acme-challenge.<hostname> to the four name servers this zone reports.
# Nothing issues until that is done, Terraform cannot verify it, and
# var.substrate_acme_delegated is the interlock that keeps the cutover from running
# without it.
#
# WHY THE ISSUER IS NEW. letsencrypt-prod stays HTTP-01: agentgateway.tf still issues
# against it if its hostname is ever set, and local.acme_solver_parent_refs is shared
# by both issuers. Changing letsencrypt-prod to DNS-01 would move a second plane's
# certificate onto a validation path its front cannot serve.
# ---------------------------------------------------------------------------

locals {
  substrate_acme_enabled = local.substrate_front_internal_enabled

  # ONE LABEL WIDE, on purpose. Delegating _acme-challenge.<host> rather than the
  # apex keeps the delegation at a name nothing else uses, and leaves the parent zone
  # at the DNS host answering everything else — including the A record for the
  # hostname itself, which this change deliberately does not touch.
  substrate_acme_zone_dns_name = "_acme-challenge.${var.substrate_ingress_hostname}."

  # The Kubernetes ServiceAccount cert-manager's Helm release creates. It is
  # presented to the metadata server as the GSA below; the binding is what makes the
  # exchange legal.
  cert_manager_wi_member = "serviceAccount:${var.project_id}.svc.id.goog[cert-manager/cert-manager]"
}

resource "google_dns_managed_zone" "substrate_acme" {
  count = local.substrate_acme_enabled ? 1 : 0

  project     = var.project_id
  name        = var.substrate_acme_zone
  dns_name    = local.substrate_acme_zone_dns_name
  visibility  = "public"
  description = "ACME DNS-01 challenge records for ${var.substrate_ingress_hostname}. Delegated from the parent zone by NS records at the DNS host; nothing else lives here."
  # A destroy of this root is a cluster teardown, so the zone goes with it rather
  # than stranding the stack on "zone is not empty".
  force_destroy = true

  depends_on = [google_project_service.required_apis]
}

resource "google_service_account" "cert_manager_dns01" {
  count = local.substrate_acme_enabled ? 1 : 0

  project      = var.project_id
  account_id   = "cert-manager-dns01"
  display_name = "cert-manager DNS-01 solver (Workload Identity)"
}

# Authoritative binding, not google_dns_managed_zone_iam_member: this zone has
# exactly one principal that should ever hold dns.admin on it, and an authoritative
# binding makes a stray out-of-band grant visible in the next plan instead of
# silently surviving it. Scoped to the zone — a project-level roles/dns.admin would
# also hand the solver every other zone this project ever creates.
resource "google_dns_managed_zone_iam_binding" "substrate_acme_dns_admin" {
  count = local.substrate_acme_enabled ? 1 : 0

  project      = var.project_id
  managed_zone = google_dns_managed_zone.substrate_acme[0].name
  role         = "roles/dns.admin"
  members      = ["serviceAccount:${google_service_account.cert_manager_dns01[0].email}"]
}

resource "google_service_account_iam_member" "cert_manager_workload_identity" {
  count = local.substrate_acme_enabled ? 1 : 0

  service_account_id = google_service_account.cert_manager_dns01[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = local.cert_manager_wi_member
}

resource "kubectl_manifest" "letsencrypt_dns01" {
  count = local.substrate_acme_enabled ? 1 : 0

  yaml_body = <<-YAML
    apiVersion: cert-manager.io/v1
    kind: ClusterIssuer
    metadata:
      name: letsencrypt-dns01
    spec:
      acme:
        server: https://acme-v02.api.letsencrypt.org/directory
        email: ${var.cert_email}
        privateKeySecretRef:
          name: letsencrypt-dns01-account-key
        solvers:
          - dns01:
              clouddns:
                project: ${var.project_id}
                # hostedZoneName is the zone NAME. hostedZoneId is the numeric
                # alternative; passing the zone's DNS name here finds no zone, writes
                # no TXT record, and leaves the Certificate Pending with no event
                # saying why.
                hostedZoneName: ${google_dns_managed_zone.substrate_acme[0].name}
  YAML

  # The KSA annotation lives in helm_components.tf's values, not here: a
  # kubernetes_annotations resource would read the chart-owned ServiceAccount at plan
  # time and fail on a fresh cluster, and a kubernetes_service_account_v1 here would
  # fight the Helm release on every upgrade.
  depends_on = [
    helm_release.cert_manager,
    google_dns_managed_zone_iam_binding.substrate_acme_dns_admin,
    google_service_account_iam_member.cert_manager_workload_identity,
  ]
}
