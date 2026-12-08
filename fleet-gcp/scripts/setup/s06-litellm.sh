#!/usr/bin/env bash
# s06 — converge terraform-litellm: image mirror, SM->k8s Secret mirror, plan+
# apply, and the §7 verification reads (those EXECUTE).
# Source of truth: deploy.yml litellm_reconcile (~1768-2255) and
# deploy/gcp/terraform-litellm/APPLY.md §2-§3,§7.
#
# WHY the mirror must precede the apply: litellm-helm has no image.digest key,
# so the TAG is the only place the release states which bytes it runs. `lts` is
# a moving channel; CI (and this recipe) resolve it to a digest, republish
# under ci-<digest12>, and pass that as var.image_tag. Applying the bare
# default points the chart at <AR>/litellm:lts — a tag that exists in no
# registry — and the pods sit at ErrImagePull until atomic rolls the release
# back (the exact failure this step exists to prevent; APPLY.md §3).
#
# Prereq: s04 (namespaces, containers), s05 (seeded versions).
set -euo pipefail
SD="$(cd "$(dirname "$0")" && pwd)"; cd "$SD/../../.."
source "$SD/_common.sh"

say "s06 — litellm: mirror, Secrets, apply (printed) + verification (executed)"

PG_USER="${LITELLM_POSTGRES_USER:-flexprice}"
CHART_VERSION="${LITELLM_CHART_VERSION:-1.109.1}"   # == terraform-litellm/variables.tf default == the CI smoke-render fallback
UPSTREAM="${LITELLM_UPSTREAM_IMAGE:-ghcr.io/berriai/litellm}:${LITELLM_UPSTREAM_TAG:-lts}"
DEST="$AR_HOST/$PROJECT/litellm-app/litellm"
FLEET_KEYS="OPENROUTER_API_KEY FLEXPRICE_API_KEY FLEXPRICE_API_URL FLEXPRICE_ENVIRONMENT_ID LITELLM_SALT_KEY"
FF=""   # --from-file pairs, built by loop: printf would consume the two lists pairwise, not front/back
for k in $FLEET_KEYS; do FF="$FF --from-file=$k=\"\$DIR/fleet-$k\""; done

for id in fleet-postgres-password litellm-masterkey litellm-fleet-secrets; do
  has_version "$id" || die "$id has no enabled version — run s05 first (the mirror step fails closed on exactly this)."
done

plan_block <<BLOCK
cd deploy/gcp/terraform-litellm
# 1) image mirror (never copy the channel name into a tag — content only):
DIGEST=\$(docker buildx imagetools inspect $UPSTREAM --format '{{ .Manifest.Digest }}')
docker buildx imagetools create --tag "$DEST:ci-\${DIGEST:7:12}" "$UPSTREAM"
docker buildx imagetools inspect "$DEST:ci-\${DIGEST:7:12}" --format '{{ .Manifest.Digest }}'  # must equal DIGEST

# 2) SM -> cluster Secrets (values move through 0700 files, never stdout).
DIR=\$(mktemp -d); chmod 700 "\$DIR"; trap 'rm -rf "\$DIR"' EXIT
gcloud secrets versions access latest --secret=fleet-postgres-password --project $PROJECT > "\$DIR/pg"
gcloud secrets versions access latest --secret=litellm-masterkey      --project $PROJECT > "\$DIR/masterkey"
gcloud secrets versions access latest --secret=litellm-fleet-secrets  --project $PROJECT > "\$DIR/fleet.json"
for k in $FLEET_KEYS; do   # jq -j, not -r: a trailing newline in a key reads as an invalid credential
  jq -e --arg k "\$k" 'has(\$k) and (.[\$k]|tostring|length>0)' "\$DIR/fleet.json" >/dev/null \\
    || { echo "\$k missing/empty in litellm-fleet-secrets — reseed per s05"; exit 1; }
  jq -j --arg k "\$k" '.[\$k]' "\$DIR/fleet.json" > "\$DIR/fleet-\$k"; chmod 600 "\$DIR/fleet-\$k"
done
kubectl -n shared-stores create secret generic shared-postgres-credentials \\
  --from-file=postgres-password="\$DIR/pg" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n litellm create secret generic litellm-postgres \\
  --from-literal=username=$PG_USER --from-file=password="\$DIR/pg" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n litellm create secret generic litellm-masterkey \\
  --from-file=masterkey="\$DIR/masterkey" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n litellm create secret generic litellm-fleet-secrets \\
  $FF \\
  --dry-run=client -o yaml | kubectl apply -f -
BLOCK
if [ "$(gh_var LITELLM_LANGFUSE_ENABLED)" = "true" ]; then
  plan "# langfuse_enabled: also mirror langfuse-public-key/langfuse-secret-key (owned by ../terraform) into litellm-langfuse-keys (deploy.yml mirror step)"
fi

plan "# 3) plan + apply with the CONTENT tag (replace <digest12> from step 1):"
plan "terraform plan -refresh=true -input=false -var=project_id=$PROJECT -var=zone=$ZONE -var=cluster_name=$CLUSTER -var=postgres_user=$PG_USER -var=image_tag=ci-<digest12> -out=ll.tfplan"
plan "terraform apply -input=false -auto-approve ll.tfplan   # any delete needs litellm_allow_destroy — read APPLY.md §4 first"

say "verification (read-only probes — skip while the stack is still half-built)"
if probe kubectl --context "$CTX" -n litellm get deploy litellm >/dev/null 2>&1; then
  probe kubectl --context "$CTX" -n litellm rollout status deploy/litellm --timeout=60s
  probe kubectl --context "$CTX" -n litellm get svc litellm -o jsonpath='{.spec.clusterIP}'; echo " <- must be a real IP, not None"
  probe kubectl --context "$CTX" -n litellm exec deploy/litellm -- ls /callbacks
else
  warn "deploy/litellm absent yet — run the paste block first; §7 checks are meaningless before the apply."
fi

paste_block
say "STEP6 OK — 'helm -n litellm list' shows deployed; /health/liveliness 200; /v1/models without a key answers 401/403."
echo "next: s07-flexprice-bootstrap.sh"
