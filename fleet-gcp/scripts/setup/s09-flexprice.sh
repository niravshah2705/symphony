#!/usr/bin/env bash
# s09 — build, stage, mirror, and converge terraform-flexprice.
# Source of truth: deploy.yml flexprice_reconcile (~1431-2011) and
# terraform-flexprice/APPLY.md. CI builds the image only when an artifact input
# moved (deploy/flexprice/VERSION, the tracked chart, the staging script) and
# otherwise reuses the tag the live Deployment carries; a workstation has no such
# signal, so this recipe builds every time it runs.
#
# WHY build steps belong in a runbook at all: the upstream chart is NOT
# pullable (oci://ghcr.io/flexprice/charts answers 401 anonymously) and the
# image is not either — BOTH artifacts exist only because something builds
# them from the commit in deploy/flexprice/VERSION. Offline, that is this
# recipe; in CI it is the job.
#
# Prereq: s07 (repos + namespace), s08 (versions seeded), s06 (shared DB live).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s09 — flexprice: build + chart + apply (printed), verification (executed)"

CHART_VERSION="${FLEXPRICE_CHART_VERSION:-1.12.1+fleet.3}"   # == deploy.yml fallback + module default
FP_KEYS="postgres-password=fleet-postgres-password clickhouse-password=flexprice-clickhouse-password auth-secret=flexprice-auth-secret encryption-key=flexprice-encryption-key api-key-keys=flexprice-api-key-keys"

COMMIT="$(probe sed -n 's/^commit=//p' deploy/flexprice/VERSION)"
REF="$(probe sed -n 's/^ref=//p' deploy/flexprice/VERSION)"
printf '%s' "$COMMIT" | grep -Eq '^[0-9a-f]{40}$' \
  || die "deploy/flexprice/VERSION has no 40-hex commit= line (got ${COMMIT:-<empty>}) — everything must build from one exact tree."
echo "  pin: $REF ($COMMIT)"

plan_block <<BLOCK
# 1) image: build the pinned upstream tree, push, and re-tag by CONTENT digest
#    (the migration Job's NAME hashes <repo>:<tag> — a stable tag with a moved
#    digest is the silent-skip case; APPLY.md records it).
git clone --filter=blob:none --no-checkout https://github.com/flexprice/flexprice /tmp/fp-upstream
git -C /tmp/fp-upstream fetch --depth 1 origin $COMMIT && git -C /tmp/fp-upstream checkout --quiet FETCH_HEAD
gcloud auth configure-docker $AR_HOST --quiet
IMG=$AR_HOST/$PROJECT/flexprice-app/flexprice-app
docker build -t "\$IMG:ci-local" -f /tmp/fp-upstream/Dockerfile /tmp/fp-upstream
docker push "\$IMG:ci-local"
DIGEST=\$(gcloud artifacts docker images describe "\$IMG:ci-local" --format 'value(image_summary.digest)')
docker tag "\$IMG:ci-local" "\$IMG:${REF}-ci\${DIGEST:7:12}" && docker push "\$IMG:${REF}-ci\${DIGEST:7:12}"

# 2) chart: stage the repo-TRACKED copy (same one fleet-local installs), lint
#    with the module's own values, push (registry is content-addressed; a
#    DIFFERENT chart under the pinned version must be refused, not overwritten).
node scripts/flexprice-stage-chart.js --source flexprice/infrastructure/helm/flexprice \\
  --out /tmp/fp-staged/flexprice --version $CHART_VERSION | tee /tmp/stage.log
helm lint /tmp/fp-staged/flexprice --values deploy/gcp/terraform-flexprice/values/base.yaml
helm package /tmp/fp-staged/flexprice -d /tmp/fp-pkg
gcloud auth print-access-token | helm registry login oci://$AR_HOST --username=oauth2accesstoken --password-stdin
helm push "/tmp/fp-pkg/flexprice-$CHART_VERSION.tgz" oci://$AR_HOST/$PROJECT/flexprice-chart

# 3) SM -> cluster Secret (five keys; postgres-password READS the litellm-owned
#    container — one home, s08). Files in a 0700 dir, values never on argv.
DIR=\$(mktemp -d); chmod 700 "\$DIR"; trap 'rm -rf "\$DIR"' EXIT
for pair in $FP_KEYS; do
  gcloud secrets versions access latest --secret="\${pair#*=}" --project $PROJECT > "\$DIR/\${pair%%=*}" \\
    || { echo "no enabled version for \${pair#*=} — seed per s05/s08"; exit 1; }
done
grep -q '00000000-0000-0000-0000-000000000000' "\$DIR/api-key-keys" || { echo "api-key-keys names no seeded tenant"; exit 1; }
kubectl -n flexprice create secret generic flexprice-secrets \\
  \$(for pair in $FP_KEYS; do printf -- '--from-file=%s="\$DIR/%s" ' "\${pair%%=*}" "\${pair%%=*}"; done)\\
  --dry-run=client -o yaml | kubectl apply -f -

# 4) plan + apply (any delete needs flexprice_allow_destroy; APPLY.md §4).
cd deploy/gcp/terraform-flexprice
terraform plan -refresh=true -input=false \\
  -var=project_id=$PROJECT -var=zone=$ZONE -var=cluster_name=$CLUSTER \\
  -var=chart_version=$CHART_VERSION -var=image_digest=\$DIGEST -var=image_tag=${REF}-ci\${DIGEST:7:12} \\
  -out=fp.tfplan
terraform apply -input=false -auto-approve fp.tfplan
BLOCK

say "verification (read-only probes; they execute)"
if probe kubectl --context "$CTX" -n flexprice get deploy flexprice-api >/dev/null 2>&1; then
  for d in flexprice-api flexprice-consumer flexprice-worker; do
    probe kubectl --context "$CTX" -n flexprice rollout status "deploy/$d" --timeout=60s
  done
  probe kubectl --context "$CTX" -n shared-stores get statefulset fleet-postgres >/dev/null \
    && echo "  shared-stores/fleet-postgres present (the hard assert deploy.yml makes)"
else
  warn "flexprice not deployed yet — run the paste block first; the verify reads below need it."
fi

say "still the operator's job (deploy.yml 'What is still the operator's job' step)"
cat <<'EOF'
  * scripts/flexprice-provision.js — mints the plane API keys into
    deploy/flexprice/.env once the front exists (never run here).
  * The A record (<hostname> -> ingress IP, TTL 300) — nothing in-repo writes DNS.
  * FLEXPRICE_BILLING_CUTOVER_ENABLED stays off until docs/FLEXPRICE_AGPL_MEMO.md clears.
EOF

paste_block
say "STEP9 OK — after the block: /health -> 200 and /v1/meters (no key) -> 401 over svc/flexprice-api port-forward."
echo "next: s10-app-root.sh (independent) then s11-verify.sh"
