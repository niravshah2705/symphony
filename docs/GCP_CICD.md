# GitHub Actions CD (deploy on merge to main)

`.github/workflows/deploy.yml` runs on every merge to `main`, but it is
**path-filtered** — a merge only does the work its diff actually requires.
Auth is **keyless** via Workload Identity Federation (WIF) — no service-account
key is stored in GitHub.

## Path-filtered deploys

A `changes` job (via `dorny/paths-filter`) computes a work plan; downstream jobs
are conditional on it:

| Changed paths | What runs |
|---|---|
| `services/gateway/**` (or its Dockerfile) | rebuild **gateway** image → `terraform apply` rolls **only** gateway |
| `services/orchestrator/**` (or its Dockerfiles) | rebuild **orchestrator** → apply rolls the pipeline-orchestrator service (agent surface + pipeline + substrate control plane); `deploy/gcp/Dockerfile.substrate-actor` additionally rebuilds the actor image |
| `services/proxy/**` (or its Dockerfile) | rebuild the shared proxy artifact → apply rolls the stream-token broker and egress sidecars |
| `packages/shared-core/**` | rebuild every consumer, including the SDK-free gateway/orchestrator and agent stages |
| `packages/shared/**` | rebuild the orchestrator and actor images |
| root `package.json`/`package-lock.json` | rebuild all service images **and** redeploy the SPA |
| `deploy/gcp/terraform/**` | rebuild the shared proxy artifact and run `terraform apply` (required for first broker creation) |
| `deploy/gcp/terraform-substrate-gke/**` | `gke_reconcile` job: plan **and apply** the multi-tenant Substrate GKE module (own state prefix, no images; any delete in the plan fails the run instead of applying) |
| `deploy/gcp/terraform-flexprice/**`, `deploy/flexprice/**`, `scripts/flexprice-*` | `flexprice_reconcile` job: stage + push the chart, plan **and apply** the billing module (own state prefix, own concurrency group). The upstream **image build is gated separately** on `deploy/flexprice/VERSION`, the tracked `flexprice/**` chart copy and `scripts/flexprice-stage-chart.js` — or the `flexprice_build` dispatch input — so a module-only merge plans against the image already running instead of recompiling Go and minting a new content-derived tag |
| `deploy/gcp/terraform-velero/**` | `velero_reconcile` job: plan **and apply** the disaster-recovery root (own state prefix `substrate/velero/`, own concurrency group, no images). It waits for a schedulable node on the Velero pool first, because the nightly power workflow parks it, and only exercises a real backup when the **`velero_backup_preflight`** dispatch input is set. `deploy_all` deliberately does **not** imply this job — see the paragraph below |
| `public/**`, `firebase.json`, SPA obfuscation/deploy tooling | **Firebase Hosting** deploy of the **app** site only (`firebase deploy --only hosting:app`; no images, no Terraform) |
| docs / anything else | nothing runs |

The marketing site has its **own workflow**: `.github/workflows/deploy-www.yml`
watches the static-content paths (`public/{pricing,about,
careers,newsroom,contact}/**`, `public/adlc/**`, `public/{sitemap.xml,robots.txt,
llms.txt,llms-full.txt}`, `scripts/build-marketing-site.js`, `firebase.json`,
`.firebaserc`, and itself). It regenerates the ADLC runtime config, **builds the
`marketing/` tree** (`node scripts/build-marketing-site.js` promotes
`public/adlc/**` to the site root, copies the company pages and discovery files,
rewrites `sitemap.xml` for the new URL scheme, and injects the GA4 gtag snippet
when the `GOOGLE_ANALYTICS_MEASUREMENT_ID` repo variable is set), then publishes
it to the second Hosting site `adlc-9e72f-marketing`
(`firebase deploy --only hosting:www`). `marketing/` is a gitignored artifact —
never edit it by hand; change `public/adlc/**` and let the build re-promote it.
The old `www` URLs under `/adlc/` are rewrite sources on that target only (one
rule per promoted page in `firebase.json`, never a 301), so the app site keeps
serving `public/adlc/**` unchanged. Run the workflow manually with
`gh workflow run deploy-www.yml --repo niravshah2705/symphony --ref main`.
The two workflows never race: each targets its own `hosting:` target via the
`firebase.json` targets array. Cutover and verification steps for
`www.archagentix.com` live in `docs/SEO_AEO.md`.

How "roll only one service" works: each unchanged service keeps its
**currently-deployed** image tag (resolved live from Cloud Run) while the
rebuilt service gets the new commit SHA, so `terraform apply` is a no-op for
everything except the service that changed (see the per-service
`*_image_tag` vars in `terraform/{variables,locals}.tf`).

Need a full rebuild + apply of everything (e.g. after a manual hotfix or to
re-converge state)? Trigger the workflow manually with **`deploy_all: true`**
(Actions → Deploy to GCP → Run workflow).

The GKE stack reconciles on its own, without touching images:
**`gke_reconcile: true`** plans and applies the module, `gke_plan_only: true`
stops after the plan, and `gke_allow_destroy: true` is the explicit opt-in that
lets a plan containing a delete through. See
`deploy/gcp/terraform-substrate-gke/README.md` for what the job reads back from
the live cluster and why.

The backup root reconciles the same way — **`velero_reconcile: true`**, with
`velero_plan_only: true` and `velero_allow_destroy: true` as the plan-stop and
delete-opt-in gates, and `velero_backup_preflight: true` to additionally run one
ad-hoc `velero backup create` and require it reach `Completed` with at least one
volume snapshot before deleting it and checking no orphan snapshot is left.
`FORCE_ALL`/`deploy_all` does **not** trigger it, unlike every other reconcile job:
this is the one root whose apply changes what the cluster *does* on a timer rather
than what is running, so a broad "redeploy everything" request must not silently
install a weekly snapshotter. Weekly backups themselves fire from the in-cluster
`Schedule` (`velero-weekly-full`), never from a `schedule:` stanza in `.github/` —
`.github/workflows/substrate-cluster-power.yml` has already parked every node pool
at a backup hour, and Velero does not backfill a missed window. See
`deploy/gcp/terraform-velero/{README,APPLY}.md`.

### A `type: boolean` input cannot be compared to `'true'` in an `if:`

GitHub coerces **both** operands of `==`/`!=` to numbers when one side is not a
string, and `Number('true')` is `NaN`, so `if: inputs.foo_plan_only != 'true'` is
**always true** — the step runs exactly when the operator asked it not to. Every
`*_plan_only` gate in this workflow was written that way, and a dispatch of
`velero_reconcile` + `velero_plan_only=true` applied 11 resources anyway. The
pattern the same file already used correctly is a step output, which arrives as a
genuine string:

```yaml
  - name: Plan
    id: mode                                  # without this, $GITHUB_OUTPUT is discarded
    env:
      PLAN_ONLY: ${{ inputs.foo_plan_only }}  # env coerces to a string: the shell check is sound
    run: |
      if [ "$PLAN_ONLY" = "true" ]; then echo "apply=false" >> "$GITHUB_OUTPUT"; …
  - name: Apply
    if: steps.mode.outputs.apply == 'true' && steps.plan.outputs.changed != '0'
```

All five reconcile roots now use that shape. `deploy/gcp/velero-infra.test.js`
holds it: it refuses `inputs.<root>_plan_only (!=|==) 'true'` in any `if:` and
requires each job to have an `id: mode` step that emits `apply=`. The same
coercion is why `inputs.X_allow_destroy` is read through an `env:` line and a
shell `[ … ]`, never inline in an expression.

The Velero preflight is the one post-apply step that does **not** require a
non-empty plan: it also runs when `velero_backup_preflight` is set on an
already-converged plane, because "a `Completed` backup with at least one volume
snapshot" is evidence an operator may want to produce or re-produce without
needing a Terraform diff to justify the run.

## SPA obfuscation (release-time)

The SPA ships to browsers as raw ES modules, so the `deploy-spa` job
**obfuscates `public/js/**` before the Firebase Hosting deploy**
(`node scripts/obfuscate-spa.js --in-place`, backed by `javascript-obfuscator`).
Cloud Build's `spa-publish` path does the same via its `spa-obfuscate` step
before the GCS rsync, so both served copies are obfuscated. The marketing CD
(`deploy-www.yml`) deliberately does **not** obfuscate — it publishes the
static marketing tree as committed (the app-shell copy at the www root
therefore serves readable `public/js/**`; the primary workspace entry is the
obfuscated app site).

- It runs **in the ephemeral CI checkout only** — the source in git stays
  readable. Locally, `npm run spa:obfuscate` writes an obfuscated copy to
  `dist/spa-obfuscated/` and never touches your working tree.
- `renameGlobals` and `renameProperties` are kept **off** so exported bindings,
  import specifiers, and DOM/data property names survive — otherwise the native
  (bundler-free) module graph would break. `config.js` (regenerated per deploy)
  and `vendor/` (pre-minified Firebase SDK) are left untouched.
- Strength is a selectable preset — **light | balanced | maximum**:

  | Preset | Adds | Size | Runtime cost |
  |---|---|---|---|
  | `light` *(default)* | rename locals only (strings stay clear-text) | ~0.9–1.1x | negligible |
  | `balanced` | + string-array encoding | ~1.5x | small |
  | `maximum` | + control-flow flattening, dead-code injection, self-defending | ~4–5x | noticeable |

  Choose it with `--strength <preset>`, the `SPA_OBFUSCATION_STRENGTH` env var,
  or the defaults baked into the pipelines: the GitHub Actions `deploy-spa` job
  reads the **`SPA_OBFUSCATION_STRENGTH` repo variable** (Actions → Variables),
  and Cloud Build reads the **`_SPA_OBFUSCATION_STRENGTH` substitution**. Both
  default to `light`. Preset definitions live in the `PRESETS` constant in
  `scripts/obfuscate-spa.js`.

The generated `config.js` also starts a cross-origin `preconnect` to the
gateway before the main module executes. Firebase Hosting, and the equivalent
metadata applied by the alternate GCS publish, serve `/`, `/index.html`, and
`config.js` without storage caching; native module and stylesheet assets remain
revalidated with `Cache-Control: no-cache` until the SPA adopts fingerprinted
filenames.

> Obfuscation raises the effort to read the client bundle; it is **not** a
> secret store. Anything that must stay private belongs server-side (the
> gateway), never in `public/`.

## Automated bootstrap (new project)

**`deploy/gcp/bootstrap.sh` does §1–§3 + the secret prerequisites in one run** —
enable APIs, create the state bucket, create the deployer SA + roles, set up WIF,
create the Pub/Sub service agent, seed Secret Manager, and set the GitHub
secrets/variables (then imports the secrets into TF state so the first `git push`
applies cleanly):

```bash
PROJECT_ID=my-proj REPO=owner/repo \
  ./deploy/gcp/bootstrap.sh
```

Linear credentials are added after deployment through the encrypted
organization/project vault; bootstrap never accepts or creates a global key.

When SMTP authentication is required, pass `EMAIL_SMTP_USER`,
`EMAIL_SMTP_PASSWORD`, `EMAIL_SMTP_HOST`, and `EMAIL_FROM` together. The
bootstrap writes the credential pair only to Secret Manager; it stores only the
non-secret `EMAIL_SMTP_AUTH_ENABLED` switch in GitHub Actions. It also sets
`EMAIL_PUBLIC_APP_URL` to the Firebase Hosting URL deployed by this workflow
(or to an explicit override), so invitation links cannot silently point at a
different hosting channel.

After it, only two console actions remain: **link a billing account** and
**enable the Google sign-in provider** in the Firebase console (the one Firebase
piece Terraform can't create). Then push to main (first run:
`gh workflow run deploy.yml -f deploy_all=true`).

The manual equivalents are documented below for reference / customization.

One-time setup below (values pre-filled for project `adlc-9e72f`, number
`819642330335`, repo `niravshah2705/symphony` — change if yours differ).

## 1. Deployer service account + roles

Terraform manages the whole stack, so the deployer SA needs broad admin on the
managed services (still least-privilege vs. Owner — no billing/org access):

```bash
PROJECT=adlc-9e72f
gcloud iam service-accounts create gh-deployer --project "$PROJECT" \
  --display-name "GitHub Actions deployer"
DEPLOYER="gh-deployer@${PROJECT}.iam.gserviceaccount.com"

for role in \
  roles/run.admin roles/cloudscheduler.admin roles/pubsub.admin \
  roles/artifactregistry.admin roles/datastore.owner roles/secretmanager.admin \
  roles/storage.admin roles/iam.serviceAccountAdmin roles/iam.serviceAccountUser \
  roles/resourcemanager.projectIamAdmin roles/serviceusage.serviceUsageAdmin \
  roles/firebase.admin roles/firebasehosting.admin roles/identityplatform.admin \
  roles/container.admin; do
  gcloud projects add-iam-policy-binding "$PROJECT" \
    --member="serviceAccount:${DEPLOYER}" --role="$role" --condition=None >/dev/null
done

# Terraform owns the regional static addresses the Envoy fronts publish on, and
# compute.viewer cannot create one. Narrower than roles/compute.networkAdmin,
# which would also give CI the project's firewalls, subnets and NAT.
# setLabels matters as much as create: google_compute_address labels the address
# in a separate call after it exists, so a role without it 403s mid-apply.
# createInternal is NOT implied by create: Compute gates an INTERNAL address
# (substrate-ip-internal, the front's default) behind its own permission, and the
# first cutover apply learned this after it had already released the public one.
gcloud iam roles create substrateStaticIpAdmin --project "$PROJECT" --quiet \
  --title "Static IP provisioner" --stage GA \
  --description "Create/update/delete and label the static addresses the Substrate and agentgateway fronts use." \
  --permissions "compute.addresses.create,compute.addresses.createInternal,compute.addresses.delete,compute.addresses.update,compute.addresses.get,compute.addresses.list,compute.addresses.setLabels"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:${DEPLOYER}" \
  --role="projects/${PROJECT}/roles/substrateStaticIpAdmin" --condition=None >/dev/null

# A project bootstrapped before this role existed cannot be fixed by re-running the
# block above: `roles create` fails on the name that is already there. Send the whole
# list to the existing role instead, which is what deploy/gcp/bootstrap.sh does (it
# describes the role first and updates it):
#   gcloud iam roles update substrateStaticIpAdmin --project "$PROJECT" \
#     --permissions "compute.addresses.create,compute.addresses.createInternal,compute.addresses.delete,compute.addresses.update,compute.addresses.get,compute.addresses.list,compute.addresses.setLabels"
```

## 2. Workload Identity Federation (bind the SA to this repo)

```bash
PROJECT=adlc-9e72f; PROJNUM=819642330335; REPO=niravshah2705/symphony
DEPLOYER="gh-deployer@${PROJECT}.iam.gserviceaccount.com"

gcloud iam workload-identity-pools create github \
  --project "$PROJECT" --location global --display-name "GitHub"

gcloud iam workload-identity-pools providers create-oidc github-oidc \
  --project "$PROJECT" --location global --workload-identity-pool github \
  --display-name "GitHub OIDC" \
  --issuer-uri "https://token.actions.githubusercontent.com" \
  --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository" \
  --attribute-condition "assertion.repository=='${REPO}'"

# Only this repo may impersonate the deployer SA.
gcloud iam service-accounts add-iam-policy-binding "$DEPLOYER" --project "$PROJECT" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PROJNUM}/locations/global/workloadIdentityPools/github/attribute.repository/${REPO}"
```

Provider resource name (for the `GCP_WIF_PROVIDER` secret):
```
projects/819642330335/locations/global/workloadIdentityPools/github/providers/github-oidc
```

## 3. GitHub repo secrets + variables

```bash
# Secrets (Settings → Secrets and variables → Actions → Secrets)
gh secret set GCP_WIF_PROVIDER --repo niravshah2705/symphony \
  --body "projects/819642330335/locations/global/workloadIdentityPools/github/providers/github-oidc"
gh secret set GCP_DEPLOYER_SA --repo niravshah2705/symphony \
  --body "gh-deployer@adlc-9e72f.iam.gserviceaccount.com"

# Variables (non-secret; Firebase web API key is public by design)
gh variable set GCP_PROJECT_ID   --repo niravshah2705/symphony --body "adlc-9e72f"
gh variable set GCP_REGION       --repo niravshah2705/symphony --body "asia-south1"
gh variable set SPA_BUCKET       --repo niravshah2705/symphony --body "adlc-9e72f-aifleet-spa"
gh variable set TF_STATE_BUCKET  --repo niravshah2705/symphony --body "adlc-9e72f-tfstate"
# Skills registry (see docs/GCP_DEPLOY.md "Skills registry"). NO repo variable is
# required for the bucket name: Terraform CREATES the bucket (var.skills_enabled,
# default true) with a derived name "<GCP_PROJECT_ID>-aifleet-skills", and
# .github/workflows/publish-skills.yml derives that SAME name from GCP_PROJECT_ID.
# SKILLS_BUCKET is only an OPTIONAL override if you pin a custom bucket name (it
# must then match Terraform var.skills_bucket_name):
# gh variable set SKILLS_BUCKET --repo niravshah2705/symphony --body "custom-bucket-name"
# FIREBASE_API_KEY is NOT needed — Terraform reads it from the managed Firebase
# web app (data.google_firebase_web_app_config) and injects it into the gateway.
# Optional: gh variable set FIREBASE_ALLOWED_DOMAIN --repo niravshah2705/symphony --body "yourco.com"
# Optional RBAC bootstrap: gh variable set AUTH_ADMIN_EMAILS --repo niravshah2705/symphony --body "you@corp.com"
#   (admins at sign-in) and AUTH_DEFAULT_ROLE (default "viewer"). Other roles are
#   assigned as Firebase custom claims via services/gateway/scripts/set-user-role.js.
# Optional Google Analytics 4 (public web-stream id; empty/unset = disabled):
# gh variable set GOOGLE_ANALYTICS_MEASUREMENT_ID --repo niravshah2705/symphony --body "G-XXXXXXXXXX"
# Transactional email (normally set by bootstrap.sh):
# gh variable set EMAIL_SMTP_AUTH_ENABLED --repo niravshah2705/symphony --body "true"
# gh variable set EMAIL_PUBLIC_APP_URL --repo niravshah2705/symphony --body "https://adlc-9e72f.web.app"
```

Both SPA and marketing deploys validate that optional Analytics variable:
`deploy-spa` writes it to the no-store `config.js` and `deploy-www` forwards it to
the marketing generator (empty/unset leaves both trees analytics-free). A
repo-variable-only change does not satisfy either workflow's path filter, so after
adding, rotating, or removing the measurement ID manually run `deploy.yml` with
`deploy_all=true` and `gh workflow run deploy-www.yml`.
See [Google Analytics](GOOGLE_ANALYTICS.md) for the GA4 stream settings and
verification steps.

## Prerequisites the pipeline assumes

- **`stream-token-secret` already seeded.** The pipeline never rotates it and
  the private stream-token broker will fail startup without an enabled version.
  `deploy/gcp/deploy.sh` / `bootstrap.sh` seed it. Linear has no global Secret
  Manager value: administrators store it through the encrypted
  organization/project vault after deployment.
  `org-jwt-secret` is **Terraform-managed** (`random_password` + version) — created
  and seeded by the apply, no manual step. `google-one-tap-client-id` is likewise
  Terraform-managed from the `google_one_tap_client_id` var (only when set).
- SMTP credential **values are not Terraform inputs**. The bootstrap creates and
  seeds `email-smtp-user` and `email-smtp-password`, then enables their all-or-none
  `latest` mounts through `EMAIL_SMTP_AUTH_ENABLED`. A missing half fails closed.
  Rotation happens in Secret Manager, without exposing a value to GitHub or
  Terraform state.
- The `TF_STATE_BUCKET` exists (created by `deploy.sh` / the first manual apply).
- The internal proxy-to-settings bearer is prepared automatically: CI reuses
  the enabled `internal-api-token` version or generates it on the first apply.
- Firebase console: Google provider enabled + gateway URL and SPA origin in
  **Authorized domains** (see docs/GCP_DEPLOY.md).

## Notes

- Keyless (WIF) — no static SA key in GitHub (cicd-pipeline checklist).
- `concurrency: gcp-deploy` serializes applies so two merges never race the state.
- A rebuilt service's image tag is the commit SHA, so it rolls a fresh Cloud Run
  revision; unchanged services keep their live tag and are left untouched.
- The proxy package is one reviewed artifact used by agent sidecars and the
  broker-only entrypoint. It is rebuilt on every Terraform-running deployment.
  Artifact Registry retains the five most recent versions per package so a
  known-good broker revision remains available during the migration rollback
  window.
- The first broker release intentionally leaves
  `stream_token_legacy_gateway_secret_access=true` for unreconciled tenant
  sidecars. Follow the two-phase gate in
  [GCP deployment](GCP_DEPLOY.md#stream-token-broker-migration-two-phases); IAM
  isolation is complete only when the operator-visible output is `false`.
- No untrusted event input (PR/commit text, `head_ref`) is used in any `run:` step.
- Path filters read only file paths (`dorny/paths-filter`), never event text.
- Skills are published by a **separate** workflow (`publish-skills.yml`), also WIF
  keyless, triggered by changes under `packages/shared-core/src/agent/skills/**`. It only
  writes GCS objects (never applies Terraform); roll a new version forward by bumping
  `skills_version`. See docs/GCP_DEPLOY.md ("Skills registry").
