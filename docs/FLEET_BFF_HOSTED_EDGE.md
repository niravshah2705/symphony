# Hosted fleet-bff edge on GCP — Phase E deploy runbook

This is the operator runbook for running the fleet control plane as a **hosted edge**
(`role=edge`) on Cloud Run, surfaced as the native **Fleet** page on
`platform.archagentix.com`. The application code, Terraform, SPA view, and CI parity for it
merged in `feat(fleet): surface the hosted fleet edge in the platform UI` (PR #462). What that
change deliberately **did not do** is the subject of this file: standing the edge up against a
live project — substrate internal fronts, Direct VPC egress, seeded secrets, and the
Firebase-token allowlist — which cannot be done from a diff.

Two things are true before you start:

- Everything here is **dark by default**. `fleet_bff_enabled`, `internal_fronts_enabled`, and
  `internal_dns_enabled` are all `false` ([`variables.tf:1445`](../deploy/gcp/terraform/variables.tf),
  substrate/flexprice `variables.tf:87`/`:289`), so a stack that never opts in plans to zero diff.
- The edge **holds no kube credential**. Cluster mutation stays with the in-cluster provisioner
  behind the `/internal` seam (`deploy/gcp/terraform/fleet_bff_service.tf:1-12`). The browser-facing
  workload is exactly the one that must not be able to re-render a tenant.

## How the pieces relate

Three **separate Terraform roots** with distinct state (the repo bans a `remote_state` edge between
them, so you pass values, you don't read them):

| Root | Owns | Flag you turn on |
| --- | --- | --- |
| `deploy/gcp/terraform-substrate-gke` | VPC/subnet, the private `fleet.internal.` DNS zone, substrate fronts (`provisioner`, `litellm`, `otel-collector`, `prometheus`) | `internal_fronts_enabled` + `internal_dns_enabled` |
| `deploy/gcp/terraform-flexprice` | flexprice-namespace fronts (`flexprice-api`, `flexprice-postgres`) | `internal_fronts_enabled` + `internal_dns_enabled` |
| `deploy/gcp/terraform` (platform) | the `fleet-bff` Cloud Run edge service | `fleet_bff_enabled` |

**Why fronts at all.** A Cloud Run instance on Direct VPC egress is off-node, and a ClusterIP only
exists inside a node. Every `http://<svc>.<ns>.svc.cluster.local:<port>` in `config.ts` becomes
undialable the moment the BFF leaves the cluster ([`internal_fronts.tf:4-9`](../deploy/gcp/terraform-substrate-gke/internal_fronts.tf)).
The fix is one internal L4 front per dialable target: a VIP from the subnet's **primary** range
(which the VPC does route), a second Service cloning the workload's own selector, and an `A` record
under `fleet.internal.`. The front is a *second* Service, never a conversion — in-cluster callers
keep working and rollback is a `terraform destroy` of one object per front.

### The front URLs the edge dials

| `config.ts` default (in-cluster, undialable on Cloud Run) | hosted front you pass |
| --- | --- |
| `http://provisioner…:8080` | `http://provisioner.fleet.internal:8080` |
| `http://litellm.litellm.svc.cluster.local:4000` | `http://litellm.fleet.internal:4000` |
| `http://opentelemetry-collector…:4318` | `http://otel-collector.fleet.internal:4318` |
| `http://prometheus…:9090` | `http://prometheus.fleet.internal:9090` |
| `http://flexprice-api.flexprice.svc.cluster.local` | `http://flexprice-api.fleet.internal:80` |
| fleet_control DB `:5432` | `http://flexprice-postgres.fleet.internal:5432` (host in the DSN) |
| kagent-controller `:8083` | **not fronted** — the edge reaches kagent through the provisioner's `/internal/cluster/a2a` relay. Do **not** set `KAGENT_CONTROLLER_URL`. |
| Langfuse | **not fronted** — hosted service. Set `LANGFUSE_HOST` to the public HTTPS URL. |

Front key → DNS name is `<key>.fleet.internal.` (suffix default `fleet.internal.`,
substrate `variables.tf:71`). The `otel-collector` and `provisioner` keys differ from their Service
names (`opentelemetry-collector`, `fleet-provisioner`) — the key is what you dial, not the Service.
Hosts `.16–.63` belong to the substrate root, `.64+` to flexprice ([`variables.tf:99-155`](../deploy/gcp/terraform-substrate-gke/variables.tf),
flexprice `:299`). The readable key set is `local.fleet_bff_url_names` (`fleet_bff_service.tf:30-38`);
any other key is refused by the `check "fleet_bff_urls"` block at plan time.

## 0. Prerequisites

```bash
gcloud auth login && gcloud config set project <PLATFORM_PROJECT_ID>
gcloud config set run/region <REGION>     # must equal var.region (e.g. asia-south1)
```

Already running **in-cluster**: `fleet-provisioner` (fleet-system), `litellm` (litellm),
`opentelemetry-collector` + `prometheus` (otel-system), `flexprice-api` + `flexprice-postgres`
(flexprice). The front `data "kubernetes_service_v1"` reads fail loudly on a missing target — the
intended behaviour, not a bug ([`internal_fronts.tf:201-214`](../deploy/gcp/terraform-substrate-gke/internal_fronts.tf)).
Record the substrate cluster's **VPC name** and **regional subnet** (`substrate-subnet`, primary
range `10.10.0.0/20`); the platform root needs them as `vpc_network` / `vpc_subnet`, and egress IPs
come from the **primary** range, not the pods/services secondary ranges.

## 1. Build & push the fleet-bff image

`deploy.sh` and `cloudbuild.yaml` never build this image (both hardcode `__FLEET_BFF__=""`), so this
is a manual step. Build from the **`fleet-local/`** context (`fleet-local/deploy/bff/Dockerfile:2-3`),
pinned to **amd64** for Cloud Run:

```bash
TAG=$(git rev-parse --short HEAD)
REG=asia-south1-docker.pkg.dev; REPO=ai-fleet   # must match var.region / var.artifact_repo
cd fleet-local
docker build --platform linux/amd64 -f deploy/bff/Dockerfile \
  -t "$REG/$PROJECT_ID/$REPO/fleet-bff:$TAG" .
docker push "$REG/$PROJECT_ID/$REPO/fleet-bff:$TAG"
```

The image bakes `SPA_ROOT=/app/apps/spa/dist`, but the edge plan forces `SPA_ROOT=""`
(`fleet_bff_service.tf:67-72`) — it is **API-only**; the hosted SPA stays on Firebase Hosting. This
avoids the not-found fallback that answers a mistyped `/api` path with `index.html` and a 200.

## 2. Turn on the substrate fronts

In `deploy/gcp/terraform-substrate-gke`, apply with `internal_fronts_enabled = true` and
`internal_dns_enabled = true`. Leave `internal_fronts` at its default. Then confirm each LB is
**Programmed with endpoints** and the records exist:

```bash
gcloud compute addresses list --filter 'name~"^fleet-front-"' --project <SUBSTRATE_PROJECT>
kubectl -n fleet-system get svc fleet-provisioner-internal -o wide   # EXTERNAL-IP set, not <pending>
```

A `check "internal_front_dns"` block refuses fronts-enabled / zone-disabled
(`internal_fronts.tf:209-214`) — if you see it, you turned one flag on and not the other.

## 3. Turn on the flexprice fronts

In `deploy/gcp/terraform-flexprice`: `internal_fronts_enabled = true`, `internal_dns_enabled = true`,
and `internal_front_carve` at its default `10.10.0.0/24` (hosts `.64`/`.65` are the two flexprice
fronts). Verify `flexprice-api-internal` and `flexprice-postgres-internal` are Programmed. Both roots
share the one `fleet-internal` zone / `fleet.internal.` suffix; the `.64` split keeps them off each
other's addresses.

## 4. Create the secret IDs (Terraform mints 2, seeds 0)

Apply the platform root **once, targeted**, so Terraform creates the four empty third-party secret
IDs + IAM and mints the two ownerless values (`fleet_bff_service.tf:118-188`):

```bash
cd deploy/gcp/terraform
terraform init -input=false -reconfigure \
  -backend-config="bucket=$TF_STATE_BUCKET" -backend-config="prefix=$TF_STATE_PREFIX"
terraform apply -input=false -auto-approve \
  -var="project_id=$PROJECT_ID" -var="region=$REGION" -var="artifact_repo=$REPO" \
  -var="fleet_bff_enabled=true" -var="fleet_bff_image_tag=$TAG" \
  -target=google_service_account.fleet_bff \
  -target=google_secret_manager_secret.fleet_bff_seeded \
  -target=google_secret_manager_secret.fleet_bff_session_secret \
  -target=google_secret_manager_secret.fleet_bff_provisioner_token
```

`fleet-session-secret` and `fleet-provisioner-token` get their version from a Terraform-owned
`random_password` (rotation logs every user out, so both secrets are `prevent_destroy`). The four in
`fleet_bff_secret_ids` (`fleet-database-url`, `fleet-litellm-master-key`, `fleet-flexprice-api-key`,
`fleet-langfuse-secret-key`) are created **empty** — Terraform never mints a third-party key, because
a random LiteLLM master key is permanently invalid and reads as a working deployment.

## 5. Seed the four secret versions (out-of-band)

```bash
gcloud secrets versions add fleet-database-url \
  --data-file=<(printf 'postgres://fleet:<PW>@flexprice-postgres.fleet.internal:5432/fleet_control')
gcloud secrets versions add fleet-litellm-master-key --data-file=./litellm-master-key
gcloud secrets versions add fleet-flexprice-api-key  --data-file=./flexprice-api-key
gcloud secrets versions add fleet-langfuse-secret-key --data-file=./langfuse-secret-key
```

The `fleet-database-url` password is the fleet_control DB's own. ⚠️ **If your GKE layout puts
fleet_control in `shared-stores/fleet-postgres` (the arrangement the terraform-litellm root
establishes) rather than the flexprice namespace**, add a front for *that* Service to the flexprice
root's `internal_fronts` and use its DNS name in the DSN — the default `flexprice-postgres` front
assumes the flexprice-namespace DB.

## 6. Hand the provisioner token to the in-cluster delegate

The edge authenticates both `/internal/cluster/exec` (kubectl/helm) and `/internal/cluster/a2a`
(the kagent turn relay) with `fleet-provisioner-token`. The provisioner verifies the **same** value,
so one identity reaches the cluster and rotation touches both legs:

```bash
PT=$(gcloud secrets versions access latest --secret=fleet-provisioner-token --project $PROJECT_ID)
kubectl -n fleet-system patch secret fleet-provisioner-token \
  --type merge -p "{\"stringData\":{\"token\":\"$PT\"}}"   # match the key the provisioner reads
kubectl -n fleet-system rollout restart deploy/fleet-provisioner
```

## 7. Full platform apply with the edge enabled

Write `deploy/gcp/terraform/fleet-bff.tfvars`. Required fields are marked; the values are your
platform's.

```hcl
fleet_bff_enabled          = true
fleet_bff_image_tag        = "0f1a2b3"                                  # tag pushed in step 1
fleet_bff_service_name     = "fleet-bff"

fleet_bff_public_origin    = "https://platform.archagentix.com"         # REQUIRED, https origin, no path
fleet_bff_google_client_id = "xxxx.apps.googleusercontent.com"          # REQUIRED; config.ts req()s it even on the Firebase path
fleet_bff_auth_project_id  = "<firebase-web-project-id>"                # REQUIRED, ^[a-z0-9-]{6,30}$, EXACTLY the platform's Firebase projectId (token issuer/audience)
fleet_bff_allowed_origins  = ["https://platform.archagentix.com"]       # REQUIRED, ≥1 https origin. app.fleet.dev is dev-only — omit for prod

vpc_network     = "<substrate-vpc-name>"                                # REQUIRED; the network vpc_subnet is on
vpc_subnet      = "substrate-subnet"                                    # REQUIRED; regional, in var.region, free primary IPs
vpc_egress_mode = "PRIVATE_RANGES_ONLY"                                 # default: public egress (GitHub/Linear/LLM) stays on the Cloud Run path

fleet_bff_urls = {
  FLEET_PROVISIONER_URL       = "http://provisioner.fleet.internal:8080"
  LITELLM_URL                 = "http://litellm.fleet.internal:4000"
  FLEXPRICE_API_URL           = "http://flexprice-api.fleet.internal:80"
  OTEL_EXPORTER_OTLP_ENDPOINT = "http://otel-collector.fleet.internal:4318"
  PROMETHEUS_URL              = "http://prometheus.fleet.internal:9090"
  LANGFUSE_HOST               = "https://<your-hosted-langfuse>"
  # KAGENT_CONTROLLER_URL intentionally absent (relay path)
}

# Non-secret config mirrored from fleet-local/deploy/bff/configmap.yaml.
# Do NOT re-declare SPA_ROOT / PUBLIC_ORIGIN / GOOGLE_CLIENT_ID / FLEET_AUTH_PROJECT_ID /
# FLEET_ALLOWED_ORIGINS / SECRETS_FIRESTORE_PROJECT / the fleet_bff_urls keys — the env-collision
# precondition (fleet_bff_service.tf:308-315) refuses a name written twice. No key may contain FIREBASE.
fleet_bff_config = {
  FLEET_SHARED_NAMESPACE         = "tenant-common"
  LANGFUSE_PUBLIC_KEY            = "pk-lf-fleet-local"
  FLEXPRICE_ENVIRONMENT_ID       = "00000000-0000-0000-0000-000000000000"
  FLEXPRICE_PLAN_NAME            = "Software Factory Usage - Payg"
  DEFAULT_ORG_TOPUP_CREDITS      = "50"
  DEFAULT_PROJECT_BUDGET_CREDITS = "2000"
  FLEET_HITL_TIMEOUT_MIN         = "15"
  FLEET_MODELS                   = "[ …copy your catalog JSON… ]"
  QODER_RUNTIME_IMAGE            = "ghcr.io/…/qoder-runtime@sha256:…"    # digest, never a tag (config.ts refuses a tag)
  DEEPAGENT_RUNTIME_IMAGE        = "ghcr.io/…/deepagent-runtime@sha256:…"
  DEEPSEEK_RUNTIME_IMAGE         = "ghcr.io/…/deepseek-runtime@sha256:…"
  OPENCODE_RUNTIME_IMAGE         = "ghcr.io/…/opencode-runtime@sha256:…"
  GEMINI_RUNTIME_IMAGE           = "ghcr.io/…/gemini-runtime@sha256:…"
  # …plus the QODER_* / DEEPAGENT_* / NPM_GRANT_ORIGINS lines from the ConfigMap as needed…
}

# The project hosting the `secret_shares` BYOK drop box the Credentials tab consumes.
# "" = tab inert (fails as "not configured", not a permission error). If it names ANOTHER
# project, grant fleet-bff-sa roles/datastore.user THERE by hand — google_project_iam_member
# cannot cross projects (fleet_bff_service.tf:436-447).
fleet_bff_secrets_firestore_project = ""
```

Apply with the same base vars `deploy.sh` uses, plus the file:

```bash
terraform apply -input=false -auto-approve \
  -var-file=fleet-bff.tfvars \
  -var="project_id=$PROJECT_ID" -var="region=$REGION" -var="artifact_repo=$REPO" \
  -var="image_tag=$TAG"
```

If it refuses, the message names the fix. It is one of the eight `precondition`s
(`fleet_bff_service.tf:264-316`) — delegate URL present, DSN key present, origin + client id set,
auth project set, ≥1 allowed origin, `vpc_network` + `vpc_subnet` set, subnet on that network, no env
collision — or one of the three `check` blocks (unknown URL key, bad sweep name, concurrency > 80,
a `FIREBASE*` env name).

## 8. Point the platform SPA at the edge

The Fleet view ships inert because both `deploy.sh:319` and `cloudbuild.yaml` force
`FLEET_BFF_URL=""`. Republish the SPA so `config.js` carries
`window.__FLEET_BFF__ = 'https://fleet-bff-<PROJECT_NUMBER>.<REGION>.run.app'` — re-run the
`spa-publish` step / `firebase deploy` with `FLEET_BFF_URL` set to the edge URL. Until then the page
renders "not configured". The three deploy paths emit identical `config.js` lines, held by
[`deploy/gcp/analytics-config.test.js`](../deploy/gcp/analytics-config.test.js); setting the value at
deploy time (not in the committed repo default) is what keeps that invariant intact.

## 9. Verify

```bash
EDGE=$(gcloud run services describe fleet-bff --region $REGION --format 'value(status.url)')
curl -s $EDGE/healthz                          # → {"ok":true}
curl -s -X OPTIONS $EDGE/api/orgs \
  -H "Origin: https://platform.archagentix.com" \
  -H "Access-Control-Request-Method: GET" -D- -o /dev/null   # → 204 + access-control-allow-origin echoed
```

Then in the platform workspace, open the **Fleet** page and confirm each layer:

- **Org list loads** → the Firebase ID token verified (`FLEET_AUTH_PROJECT_ID` matches the platform
  project) and CORS answers the cross-site preflight (`FLEET_ALLOWED_ORIGINS`). Note `*.run.app` is a
  public suffix, so `_fleet_sess` is third-party and never sent — the browser flow is Bearer-only with
  `credentials:'omit'`, and the edge falls back to `request.fleetSessionToken`.
- **A chat / A2A turn streams** → the provisioner `/internal/cluster/a2a` relay is reachable and the
  step-6 token matches in-cluster.
- **Onboarding for one org completes** (namespace → project → flexprice) → every front is dialable and
  the secrets resolve.

Watch the sidecar metrics `fleet_egress_cred_unavailable` / `fleet_egress_no_route` for a mis-wired
secret route.

## 10. Optional, once stable

- **Sweeps as Jobs.** Set `fleet_bff_sweep_schedules = { metering=…, approvals=…, qoder-tokens=… }`.
  Any entry flips the service to `FLEET_SWEEP_MODE=job` and one Job per entry with a scheduler tick
  (`fleet_bff_service.tf:449-575`). Interval and job mode cannot both run — a second sweeper
  double-writes `flexprice.bulkEvents` (a wrong invoice, not a warning). Once they run as Jobs you may
  set `fleet_bff_min_instances = 0`.
- **Rollback.** Flip `fleet_bff_enabled = false` and re-apply: removes the service, its SA, the IAM,
  and any Job(s). The two minted secrets are `prevent_destroy` and stay (destroying the session key
  would strand the service). Turning the fronts back off is a `terraform destroy` per front object.

---

### Notes on the shape, so a future edit doesn't undo an invariant

- **No `FIREBASE_*` env name.** The Firebase bridge is verified with `jose` against the same Google
  STS JWKS as the Google path (`fleet-local/apps/control-plane/src/auth/firebase.ts`), so its input is
  `FLEET_AUTH_PROJECT_ID` and its allowlist `FLEET_ALLOWED_ORIGINS`. A `check` block enforces this at
  plan time (`fleet_bff_service.tf:598-611`).
- **`local.common_env` is deliberately not merged** into the edge: that map is the platform cloud
  profile (`AUTH_MODE=firebase`, Firestore/PubSub, Firebase web config) and the BFF imports
  `@fleet-local/shared`, reading none of it (`fleet_bff_service.tf:40-45`).
- **The edge is `INGRESS_TRAFFIC_ALL`, not internal-only.** Access control is the ID token the app
  verifies, not the transport; internal-only would refuse the SPA's own cross-origin calls
  (`fleet_bff_service.tf:257-260`).
- **`SECRETS_FIRESTORE_PROJECT` is emitted even when empty.** Cloud Run always injects
  `GOOGLE_CLOUD_PROJECT`, which `config.ts` falls back to — omitting the name silently points the
  Credentials tab at this stack's own ungranted collection (`fleet_bff_service.tf:79-85`).
