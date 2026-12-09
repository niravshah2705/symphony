#!/usr/bin/env bash
# fleet-gcp — dry-run reference for the GKE cloud install.
#
# WHAT THIS IS: the operator-facing twin of fleet-local/scripts/setup-env.sh,
# pointed at the cloud stack: bootstrap -> substrate-gke -> litellm (+shared
# Postgres) -> flexprice -> app root -> verify. The suite PRINTS every
# mutating command (targeted terraform applies, gcloud secrets versions add,
# kubectl Secret mirrors, the image/chart pushes) and RUNS only read-only
# probes, so what you read is exactly what CI's reconcile jobs do
# (deploy.yml: s03 ~ gke_reconcile, s04-06 ~ litellm_reconcile,
# s07-09 ~ flexprice_reconcile) and nothing touches the shared state behind
# your back. That asymmetry with fleet-local is deliberate: one wrong
# -target on the cloud tfstate is billable and irrecoverable, so the
# automation stops at the print. You paste; you own the apply.
#
# Usage:
#   scripts/setup-gcp.sh              # walk all steps
#   scripts/setup-gcp.sh --step 5     # only s05
#   scripts/setup-gcp.sh --from 7     # resume at s07
#   scripts/setup-gcp.sh --list
#
# Environment expected:
#   gcloud (authenticated, project set or PROJECT_ID=) | gh (authed, REPO=owner/repo)
#   docker + helm + jq | deploy/gcp/bootstrap.sh already run for a new project (s01)
set -euo pipefail
cd "$(dirname "$0")/.."

STEPS=(
  "1:setup/s01-bootstrap.sh:project bootstrap (delegates deploy/gcp/bootstrap.sh: APIs, tfstate, gh-deployer SA, WIF, SM seeds, repo vars)"
  "2:setup/s02-cluster-creds.sh:kubectl creds for substrate-multitenant + repo-variable preflight (the only step that writes: kubeconfig)"
  "3:setup/s03-substrate-gke.sh:terraform-substrate-gke reconcile (live autoscaling bounds read-back, plan+apply printed, second-plan-empty check)"
  "4:setup/s04-litellm-bootstrap.sh:targeted applies: apis+AR repo, namespaces, the three Secret containers (unblocks CI's mirror-before-apply chicken-and-egg)"
  "5:setup/s05-litellm-seed.sh:seed fleet-postgres-password / litellm-masterkey / litellm-fleet-secrets ONCE (recipes with placeholders; values never minted or printed)"
  "6:setup/s06-litellm.sh:image mirror + SM->k8s Secret mirror + plan/apply + APPLY.md §7 verify (converges terraform-litellm incl. shared fleet-postgres)"
  "7:setup/s07-flexprice-bootstrap.sh:targeted applies: apis + 2 AR repos + namespace/pool (asserts the shared DB from s06 exists first)"
  "8:setup/s08-flexprice-seed.sh:seed the 4 flexprice-owned containers (reads fleet-postgres-password, never creates it — one-home rule)"
  "9:setup/s09-flexprice.sh:build pinned image + stage chart + push + SM mirror + plan/apply + operator leftovers"
  "10:setup/s10-app-root.sh:app root via deploy/gcp/deploy.sh (prefix ai-fleet/gcp; independent of 03-09)"
  "11:setup/s11-verify.sh:cross-root gate: shared DB host agreement, callbacks digest, wiring outputs, second-plan recheck, operator trio"
  "12:setup/s12-telemetry-seed.sh:seed the telemetry-plane containers (grafana admin pair — always together, one Secret — + the agentevals judge key when enabled; prereq of the telemetry reconcile's mirror step)"
)

FROM=1; ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="$2"; shift 2 ;;
    --step) ONLY="$2"; shift 2 ;;
    --list) for s in "${STEPS[@]}"; do IFS=: read -r n f d <<<"$s"; printf '%3s  %-38s %s\n' "$n" "$f" "$d"; done; exit 0 ;;
    *) echo "unknown flag: $1 (try --list / --from N / --step N)" >&2; exit 2 ;;
  esac
done

echo "MODE: dry-run reference — probes execute, mutating commands are printed only. No flag changes that."
for s in "${STEPS[@]}"; do
  IFS=: read -r n script desc <<<"$s"
  [ -n "$ONLY" ] && { [ "$n" = "$ONLY" ] && bash "scripts/$script"; continue; }
  [ "$n" -ge "$FROM" ] && bash "scripts/$script"
done
echo
echo "setup-gcp: requested steps finished (--list shows the map; docs/SETUP-GCP.md explains ordering and the CI-parity map)"
