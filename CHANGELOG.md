# Changelog

All notable changes to Software Factory (tech-symphony). Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The project is not yet
tagged by semver, so entries are grouped by the date they landed on `main`.

## 2026-12-20

### Fixed

- **The marketing font request moved off Google's CDN to ours.** Every public page blocked on
  `fonts.googleapis.com/css2?family=…` — a cross-origin round trip (850 ms in the Lighthouse
  audit) before `Familjen Grotesk`, `IBM Plex Sans`, and `JetBrains Mono` could even be fetched.
  The 15 woff2 subsets and the sheet are now committed under `public/fonts/` with root-relative
  urls, so both hosts serve them from Firebase Hosting with `max-age=31536000, immutable`
  (the file names are content-hashed, so a font update is a new url, never a stale cache).
  `scripts/build-marketing-site.js` promotes `fonts/` like `brand/`, the app and www CSPs
  dropped the `fonts.googleapis.com` / `fonts.gstatic.com` allowances, and `adlc-static.test.mjs`
  fails if any public page or the legal generator revives the remote origin.
- **www brand and media assets get a real cache policy.** The `www` hosting target had no image
  rules, so `/brand/archagentix-mark.svg` and the `/media/**` screenshots fell back to Firebase's
  1h CDN default — the Lighthouse "Serve static assets with an efficient cache policy" finding.
  `firebase.json` now serves both at `public, max-age=604800`, matching the app target's
  `/brand/**` rule, and `adlc-static.test.mjs` pins the parity while asserting the service worker
  and sheets stay `no-cache`. The two remaining Lighthouse items from the same audit are not site
  bugs: the Loom entry is the auditor's browser extension, and the gtag "unused JavaScript" line is
  the async GA4 bootstrap Lighthouse always flags — kept intentionally for journey measurement.
- **`/about/` no longer canonicalises to `/adlc/` (ARC-70).** `public/adlc/app.js` is loaded by
  every marketing page, not just the ADLC landing, and its `canonicalOrigin` handling rewrote
  `link[rel="canonical"]` and `og:url` to `${canonicalOrigin}/adlc/` regardless of which page ran
  it. Googlebot executes the page, saw `platform.archagentix.com/about/` pointing at
  `www.archagentix.com/adlc/`, and treated it as a duplicate of the landing. The rewrite now keeps
  each page's own declared canonical path and swaps only its origin, so the operator's
  `ADLC_CANONICAL_ORIGIN` config still moves the canonical host without flattening every page onto
  one url. The generated www copy is unaffected: it already carried no `/adlc/` literal to rewrite.
  `adlc-static.test.mjs` now runs the real script in a stubbed DOM and asserts a marketing page
  keeps its path, the landing keeps `/adlc/`, and a page without a canonical link is left alone.

## 2026-12-11

### Added

- **The Harness page downloads its own manifests.** `Download harnesses` collects every card the
  origin filter leaves in view into one multi-document YAML file — Harness, ModelConfig, Agent,
  ConfigMap — and the text is byte-identical to what the aside printed, because nothing re-serializes
  it: `crPreview` already hands each document as a rendered string, the inspector puts that string in
  a `<pre>`, and `public/js/harness-bundle.mjs` concatenates the same cached strings. It is a data-in
  / text-out module with no DOM, network or clock, so the identity claim is unit-testable
  (`harness-bundle.test.mjs` runs the real renderer and asserts each served document survives).
  - **Two header fields name the tenant.** `#/harness` gained a `Tenant namespace` and a
    `Worker pool` input; both ride the query parameters the preview route already accepted
    (`?namespace=&workerPool=`), so the aside and the file move together instead of the download
    re-rendering somewhere else. A value `cleanContextId` would reject snaps back in the field rather
    than reaching a request.
  - **The report says which pool it used.** `crPreview` now echoes `workerPool` and
    `snapshotLocation` alongside `namespace`. A bundle header stamped from a browser-side default
    would be wrong the day an operator overrides the pool, and that file is what they take to the
    cluster; the fields' placeholders and the summary line carry the renderer's answer, not the
    page's guess.
  - **Gaps are comments, not silence.** A template that renders no CR (`openspec`,
    `github-actions`, `otel`) contributes a section quoting the report's own `noKagentCr` reason, a
    preview that failed says it failed, and the header counts both plus the two things the materialize
    path does not emit at all — the declared `EgressPolicy` objects and `modelConfig.apiFormat`
    (`docs/HARNESS_CAPABILITY_MATRIX.md`). A bundle that quietly dropped a harness reads as a
    complete one.
  - **It is still a read.** Every request is the same GET the page was already making; the page
    issued no write before or after the download, which `e2e/harness-page.spec.js` now checks against
    the captured Blob.

## 2026-12-10

### Changed

- **The fleet app is a microfrontend inside the platform's Fleet view, not a second SPA.**
  `platform.archagentix.com/fleet/` shipped its own header, org switcher and sign-out — the whole
  shell, duplicated — so the platform's rail, topbar and footer vanished the moment an operator
  opened Fleet. `deploy-spa` now builds the same app in Vite library mode
  (`fleet-local/apps/spa/vite.embed.config.ts`) and stages it at `/fleet-embed/`;
  `public/js/views/fleet.js` imports that module and calls `mountFleet(view, …)`, so React renders
  into the platform's own `#view` with its chrome intact. The entry is a module, never a page: the
  build fails if a `dist-embed/index.html` ever appears.
  - **The guest stylesheet cannot reach the host, and the host palette still reaches the guest.**
    The app declares `--bg/--panel/--border/--text/--muted/--accent/--radius` on `:root` — the
    same names the platform declares — and Tailwind's preflight zeroes every element the host does
    not style, so a document-level mount would have repainted the shell. It renders into a shadow
    root instead, and `src/theme/platform.css` maps the app's `--c-*` tokens onto the platform's on
    `:host`; custom properties inherit across the boundary, so light/dark follows
    `:root[data-theme]` with no copy of the palette. `@font-face` and `@property` are
    document-scoped, so `mountFleet` splits them out of the shadow stylesheet and links them into
    the head — which is also why the extracted stylesheet keeps a stable name and is never cached.
  - **Third-party overlays stay inside the shadow tree.** CopilotKit's attachment lightbox and
    every Radix popover portal to `document.body` by default, where the guest's stylesheet cannot
    reach them and they paint unstyled over the platform; a Vite `pre` transform points those two
    spellings at a portal element inside the shadow root, and the AG-UI inspector — which docks
    against the document — is disabled.
  - **The host supplies the identity.** The guest no longer injects `/config.js` nor initialises a
    Firebase app (a second `initializeApp` throws `app/duplicate-app`); it takes the platform's ID
    token and the BFF/gateway origins from the mount options, and the native Fleet view's
    cross-origin client (`public/js/fleet-api.js`) is deleted along with the view it served.
  - **`/fleet/` is withdrawn from the site.** Its rewrites and cache rules are gone, so the path now
    answers the platform shell. The standalone build is untouched and still serves fleet-local and
    kind from the BFF at the origin root.
  - **A mounted app is released when its view is discarded.** `app.js` gained a `dispose()` hook
    on every route and calls it from `freshView()` — the one place every path discards `#view` — so
    a mounted root cannot keep streams, timers and observers alive after navigating away or
    switching workspace.

### Fixed

- **`terraform-kagent` configured none of its three cluster providers, so CI applied to
  `http://localhost`.** `versions.tf` requires `kubernetes`, `helm` and `kubectl`, but the root
  declared only `provider "google"`; a missing block is not an error, it is a fallback to a
  kubeconfig, and the one `gcloud container clusters get-credentials` writes in a runner
  authenticates through an exec plugin the v2 provider cannot run. The first `kagent_reconcile` to
  reach an apply died on `kubernetes_namespace_v1.kagent[0]` with
  `dial tcp [::1]:80: connect: connection refused` in a job that had listed the same nodes with
  kubectl seconds earlier. `main.tf` now builds the three from the cluster data source the way
  `terraform-flexprice/main.tf` does, and every cluster object in the root was confirmed gated on
  `var.kagent_enabled` so a disabled plan configures nothing. The failure stayed invisible because
  the live state (namespace, CRD release, bootstrap Job, no `helm_release.kagent`) had been written
  from a laptop, where the ambient kubeconfig does work.
- **The kagent bootstrap Job created each role once per catalog row, and failed.** The existence guards
  read `SELECT format('CREATE ROLE %I', …) FROM pg_roles WHERE NOT EXISTS (…) \gexec`, and
  `\gexec` executes one statement per ROW it receives — so the guard returned the same `CREATE
  ROLE` once per catalog entry (measured on the live shared store: 17 rows from the old form
  against its 17 roles, 1 from the fixed one), the first won, and the rest died on `role "kagent_owner_user"
  already exists` under `ON_ERROR_STOP`. Four `Error` pods preceded the fifth attempt, which
  "succeeded" only because each failure left its roles behind for the next `NOT EXISTS` to skip.
  The four guards now read `WHERE NOT EXISTS (…)` with no `FROM`, so a CREATE is emitted at most
  once; `kagent-infra.test.js` pins both halves of that.

- **On GKE the control plane read the substrate credential gate through a Helm release that does
  not exist, so every shared-mode org reported itself ungated.** `substratePolicy.ts` asked
  `helm get values substrate -n ate-system -o json`, which is exactly right on kind — where the
  substrate *is* release `substrate` — and answers `Error: release: not found` on the cluster
  `ate-setup` installs with static manifests. The same list lives there as the key
  `namespace-policy.yaml` of the ConfigMap `k8s-credential-provider-namespace-policy`, so the
  module now dispatches on `SUBSTRATE_POLICY_BACKEND` (`helm` | `configmap`, validated at boot —
  an unknown value is refused rather than silently picking one), reads and writes that ConfigMap
  through `patchConfigMap`, and `terraform-fleet` sets `configmap`. kind keeps the default, so its
  flow is unchanged. The reader is fail-closed: YAML it cannot parse exactly is refused, because
  appending to a list it half-read would drop the tenants it did not parse.
  `test/substrate-policy.test.ts` holds the installer shapes, the round-trip and the refusals;
  `substrate-env.test.js`'s vocabulary test now pins the ConfigMap name and key against
  `substrate-runner.js`, which mounts it.
- **`flexprice-api-key-keys` was seeded as `{tenant id: raw key}` while the server keys on
  `sha256(raw key)`, so every meter write answered 401 with the stack entirely healthy.** The
  container name invites the wrong reading, and `s08-flexprice-seed.sh` printed the wrong shape;
  both guards that could have caught it — the mirror step's grep for the tenant literal, and
  `flexprice-helm.js`'s presence check — passed it. The seed recipe now digests the key
  (`printf '%s' "$FK" | shasum -a 256`, no trailing newline) and maps it to
  `{tenant_id, user_id, name, is_active}`; the CI grep is replaced by a `jq` shape assertion that
  requires 64-hex keys and an active default tenant, so the old document fails the deploy; and
  `terraform-flexprice/README.md` gained the "Where the keys come from" section that
  `values/base.yaml` already pointed at. Pinned by `deploy/gcp/flexprice-infra.test.js`.
- **One refused connection to Postgres killed the BFF's boot, and the front answered 503 until
  the pod backed off.** `migrate()` was a single `pool.query`, and `main().catch` exits 1 — so when
  a node-pool recreate moved `fleet-postgres-0` and its ClusterIP briefly had no ready endpoints
  (a ClusterIP with no endpoints answers `ECONNREFUSED` rather than hanging), the BFF crashed,
  restarted into the same window, and crashed again: nine restarts on one pod while
  `{"service":"fleet-control-plane","error":"Service Unavailable"}` was all a browser could get.
  The boot now retries connection-level failures for 15 × 2 s — inside the liveness budget, so a
  genuinely absent database still fails the boot instead of starting a server that answers 500.
  `fleet-gcp/docs/TROUBLESHOOTING-GCP.md` T-G12.
- **The mounted Fleet app died on import with `process is not defined`.** Vite library mode
  deliberately does not replace `process.env.NODE_ENV` — a real library must let its consumer
  decide — and react, assistant-ui and copilotkit all read it in module top-level statements, so
  the first `import('/fleet-embed/fleet-embed.js')` threw a `ReferenceError` and the Fleet view
  showed its fallback banner instead of the app. The app build never hit this because app mode
  applies that replacement by default; `vite.embed.config.ts` now declares
  `process.env.NODE_ENV: 'production'` itself, which also prunes the dev branches (~725 kB off
  the entry chunk). `fleet-embed-hosting.test.js` pins the define, since the symptom is a browser
  error with nothing on the server to inspect.
- **The CopilotKit mount answered its own CORS preflight, so every cross-origin chat turn was refused.**
  `src/copilot/mount.ts` registered `OPTIONS` on its route behind `preHandler: requireAuth`, and
  find-my-way prefers a concrete route over `src/http/cors.ts`'s wildcard — so a preflight, which
  carries no `Authorization`, reached the auth gate and got a 401. The browser reports that as
  "Failed to fetch" on every chat turn, and the only trace is a 401 on an `OPTIONS` nobody asked
  for. The mount no longer registers OPTIONS (its runtime is built with `cors: false`, so it never
  dispatched one), and `ALLOW_HEADERS` now grants `X-Fleet-Model` — the header that same mount
  reads on every proxied request, which until now failed the preflight the same silent way.
  `test/cors.test.ts` holds the regression case (it registers both layers and fails if the
  preflight under `/api/copilotkit/**` stops answering 204), and `fleet_reconcile` now asserts the
  same preflight from outside the cluster so the next regression fails CI instead of a browser.
- **The kagent root's line-numbered `deploy.yml` cites pointed at the wrong lines, and CI caught it.**
  Collapsing `gke_reconcile`'s three triplicated bounds blocks into one `read_bounds` function grew
  `.github/workflows/deploy.yml` by 17 lines from line 1212 down, so every hardcoded cite below that
  point moved with it — and `deploy/gcp/kagent-infra.test.js`'s drift test, which exists to catch
  exactly that, failed on `deploy.yml:1393-1396`. Renumbered the two windows that test pins
  (1393-1396 → 1410-1413, 1447-1460 → 1464-1477) and every prose cite naming them
  (`terraform-kagent/APPLY.md`, `README.md`, `outputs.tf`, `variables.tf`,
  `docs/KAGENT_LOCAL_TO_GKE.md`, and the `deploy.yml` operator summary itself), plus
  `versions.tf`'s 1402-1413 → 1419-1430 and `outputs.tf`'s 2706-2707 → 2723-2724 — each new number
  taken from a verbatim match of the old window's text, not from the +17 arithmetic. Also removed a
  line cite in `substrate-pool-bounds.test.js` that had never pointed at the step it described.

### Added

- **`fleet-local/scripts/onboard-sample-tenant.sh`** creates a sample tenant end to end and then
  proves it answers. The SPA wizard already runs the same 10-step DAG, but nothing re-ran it after a
  cluster rebuild, and a green run is not the same claim as a working harness: a tenant whose
  ModelConfig points at a dead upstream has ten `done` rows and a failing first chat. So the script
  preflights the workloads the tenant is about to depend on, mints a session cookie with the
  cluster's own `FLEET_SESSION_SECRET` (the `app.fleet.dev` front is oauth2-proxy OIDC, which a script
  cannot sit through), creates the org, drives `POST /onboard` while polling the durable step rows,
  and verifies each system's own view — WorkerPool, tenant Secret, kagent `Agent` Ready, LiteLLM team,
  Flexprice customer, BFF project row — with the load-bearing one being a `mock-gpt` chat **spent with
  the tenant's LiteLLM key**, which must come back as `mock reply` from the `llm-mock` Deployment.
  `--status <orgId>` is the read-only half (step table plus the same verify block, off the rows), and
  two things it asserts were the reason the checks existed: `kubectl exec` has no `-e`, so the fleet
  database is reached by resolving the `FLEET_DATABASE_URL` host through its ExternalName hop to a pod
  that has `psql`, and every Flexprice `/v1` read needs `X-Environment-ID` alongside `x-api-key`
  (`clients/flexprice.ts:5-6`) or it answers 403 *Invalid or inaccessible environment* for a customer
  the `flexprice` step just created.
- **The shared tenant is cluster infrastructure Terraform can own, and the SPA knows whether this
  cluster has one.** Creating an organisation without a dedicated worker pool runs it in
  `tenant-common` on `pool-common`/`sa-common`. On fleet-local those objects come from
  `scripts/setup/s07b-shared-tenant.sh`; on GKE there is no such step to run from a browser, so the
  create route told an operator to run a laptop script and there was nothing else to run. Now
  `deploy/gcp/terraform-substrate-gke/shared_tenant.tf` provisions the namespace (with the
  `ate.dev/api-access` gate label), the ServiceAccount and the WorkerPool, all gated behind
  `shared_tenancy_enabled` (default false) and a `precondition` on `shared_tenant_worker_image`, and
  it deliberately does NOT declare the credential-provider's ConfigMap — `ate-setup` installs it and
  a re-install resets it to `policies: []`, so a Terraform owner would collide on the field manager
  or wipe fleet's grants. `kagent_rbac.tf` merges the shared namespace into its grant spaces, so
  publishing needs no extra CI argument, and `onboarding/sharedTenant.ts` is the single read-only
  probe the create route, the onboarding step and `GET /api/me` (`capabilities.sharedTenant`) all
  consult: the answer names whoever owns the objects on THIS deployment, and on the configmap
  backend the step appends the shared namespace's own gate entry, because nothing else does. The SPA
  disables the dedicated-pool toggle and shows the reason when shared mode is unavailable, instead
  of offering a mode whose POST answers 409. A shared-mode org remains a **capacity** decision, not a
  security boundary: the publisher Role is namespace-wide and the credential Secret names are fixed,
  so two orgs in one namespace overwrite each other's credential — dedicated pools are the isolated
  path. `deploy/gcp/shared-tenant-infra.test.js` pins the name agreement across names.ts,
  `shared_tenant.tf`, s07b, the kind manifests and the BFF configmap, the opt-in gating, the RBAC
  merge, and which backend each deployment reads the gate through.
- **The fleet app is published at `platform.archagentix.com/fleet/`.**
  Until now the fleet SPA (`fleet-local/apps/spa`) existed only inside the BFF image: the cloud
  front has no `SPA_ROOT` on purpose, so `GET https://fleet.archagentix.com/` answers 404, and
  the platform's Fleet tab is a management view with no create-organization form and no chat.
  `deploy-spa` now builds it with `FLEET_SPA_BASE=/fleet/` and stages it into `public/fleet`
  before the Hosting deploy.
  - **The staging is unconditional inside the job.** Firebase publishes the whole `public/` tree
    per deploy, so a run that skipped it would DELETE the live app rather than leave it alone;
    the `spa` filter decides whether the job runs, never whether `/fleet/` is staged.
  - **The runtime config is injected from `main.tsx`, never from a `<script>` tag.** Vite's HTML
    transform rewrites a root-absolute `src` against the base, so a tag would ask for
    `/fleet/config.js` — a file that does not exist — and the app would render "not configured"
    on a deployment that is configured. The build now fails if a dist ever does that.
  - **Sign-in is Firebase inside the SPA**, using the vendored SDK at `/vendor/firebase` and the
    gateway's `GET /api/auth/config`; the BFF still verifies the ID token itself. Every request
    goes through `transport.ts`, which reads the runtime globals per call and attaches a bearer
    only in the hosted mode — so the same source still runs at the origin root behind
    oauth2-proxy in kind, unchanged.
  - **The Langfuse link is a runtime global.** `Costs.tsx` hardcoded `http://localhost:3000`; it
    now reads `__FLEET_LANGFUSE_UI__` and omits the link when that is empty, which is the honest
    default while the GKE install stays ClusterIP-only.
  - **Only the Firebase path publishes it.** `deploy/gcp/deploy.sh` and `cloudbuild.yaml` still
    rsync `public/` to GCS without building the fleet app, so a GCS-served site has no `/fleet/`;
    they emit the same `config.js` line set with the value empty.

- **`deploy/gcp/terraform-fleet` now reconciles from CI — image build included.**
  This was the only GCP stack in the repo with no job: the generic `build` matrix pushed
  `fleet-bff` and nothing consumed it, so every change to the fleet control plane cost a laptop
  `terraform apply`, and `fleet-system/fleet-bff-env` existed only because a human ran a mirror
  script. The new `fleet_reconcile` job in `.github/workflows/deploy.yml` builds the image, plans,
  applies, mirrors the Secret and verifies the front. The decisions that keep it from becoming a
  second writer:
  - **The image is built here and nowhere else.** `push fleet-bff …` left the matrix, so a fleet
    change no longer drags in the app-root `terraform` job and a `proxy` rebuild it never needed.
  - **A root-only change plans against the digest the live Deployment already runs.** Rebuilding
    on every reconcile would roll the Deployment to a commit-SHA tag nobody pushed — the failure
    measured on the first manual apply of this root, where the plan moved to a SHA with zero
    images in Artifact Registry. `changes` therefore answers twice (`run_fleet`, `fleet_build`), and
    the second one is `false` for a root-only edit.
  - **A digest, never a tag.** The BFF is the one workload in the cluster holding cluster-admin, so
    "which bytes" must not be a question a mutable tag can answer differently after a re-push.
  - **The mirror reads its key → container map from the root's own output**
    (`fleet_bff_secret_sources`) rather than a copy that goes stale the day `secrets.tf` moves a
    credential, writes values through 0600 files in a 0700 temp dir (never `--from-literal`, which
    puts them in the process arguments), and fails closed when a container has no enabled version:
    this job never creates secret material. `FLEXPRICE_API_KEY` is extracted from the
    `litellm-fleet-secrets` blob with `jq -j`, because `-r` appends a newline and a trailing newline
    inside an API key is an invisible 401.
  - **Readiness is asserted after the mirror, not before.** `wait_for_rollout = false` means a
    first apply returns before the pod is Ready, and the mirror is what makes it schedulable at
    all; the front is then checked from outside (`/healthz`, the browser preflight's 204 + ACAO,
    and an unauthenticated `/api/orgs` still answering 401).
  - The plan-time filter covers `fleet-local/deploy/bff/configmap.yaml` because `main.tf` reads it
    with `file()` + `yamldecode` — a filter that missed it would leave the cluster on a model
    catalog nobody develops against, with a green run reporting nothing.
  `deploy/gcp/fleet-reconcile.test.js` (12 assertions) pins all of the above against the workflow
  text. The `changes` job grew by 65 lines above `gke_reconcile`, so the two windows
  `kagent-infra.test.js` pins (1413 → 1478, 1464 → 1529) and the seven prose cites naming them were
  renumbered; `observability-infra.test.js`'s `deploy_all` gate slice was re-bounded at the next
  gate, because it ran to the final echo and would now fail on the fleet gate's legitimate
  `$FORCE_ALL` read rather than on this plane's.

- **Per-project-key blocking in the wallet-block worker**
  `services/flexprice-litellm-sync`: a stop now blocks **every active key of every project team**
  of the org, not only the team row, and lifts the ones it authored on a recharge. The team block was
  already the thing that refuses a call (`/team/block` is read per request, and the measured gate E
  confirms a key minted *after* the block is refused too), so this is the requirement's own wording —
  "block all active project keys" — plus the console-level truth that a blocked org's key rows read
  as blocked. Attribution moved down with it: the same `fleet_block_reason=org_wallet_zero` marker
  now rides each key's metadata, so a key a human blocked for fraud survives a recharge exactly as a
  fraud-flagged team does, and `key_skipped_foreign` is what says so. Four measured facts about this
  LiteLLM build shaped the reads, each one a way to fail while reporting success: `/key/list`
  defaults to `size=10` (an un-paged sweep of an eleven-key project blocks ten and says nothing), it
  answers bare hash strings unless `return_full_object=true` (no `blocked`, no `metadata`, so no
  attribution), `/key/block` + `/key/unblock` accept the **hash** (refusal lands in ~355 ms, so no
  cache holds a block open), and `/key/update`'s `metadata` replaces the stored object wholesale —
  hence `writeKeyMarker` merges against a `/key/info` read, the same discipline as the team half, or
  it would erase the `fleet_org`/`fleet_project` pair the usage guardrail resolves an org from.
  Recovery needed a second index too: `/key/list?status=revoked` is a cross-team read of blocked keys
  carrying our marker, which is the only way to find a key whose *team* row has since been cleaned by
  hand — otherwise the team marker is the sole index, and a human editing that row strands the keys
  underneath it forever. Ordering, both directions, mirrors `blockTeam`: marker then block, unblock
  then clear. A failed `/key/list` costs the sweep and nothing else in the block direction (the team
  row is the guarantee), and authorizes **no** write in the recovery direction, because clearing the
  marker on top of an unreadable list is how a block loses its author. The tick report carries a
  separate `keys_*` counter family beside the team ones, `/admin/state` counts `blocked_keys`, and no
  key identifier reaches either channel except as an eight-character hash prefix — `keyRef` returns
  `sk-••••` rather than a credential, so the rule "the virtual key appears in no log and no
  client-facing response" survives a future caller mistake. 22 new unit tests (131 in the service,
  515 across `services/flexprice-litellm-sync` + `deploy/gcp`), probe gates D/E/F/G recorded as
  measured in `fleet-local/docs/TROUBLESHOOTING.md`, and the per-key fallback that `litellm.js`
  carried unwired behind "used only if gate E says so" is now the wired path.
- **Two defects the live run found that no unit test could** (`services/flexprice-litellm-sync`,
  same change). `litellm.teamInfo` selected the response on `res.team_id`, but this build answers
  `/team/info` with the WRAPPER `{team_id, team_info, keys, team_memberships}` — `team_id` is on both
  levels while `blocked` and `metadata` are only on the nested record, so every read-back reported a
  blocked team as live (`blocked: undefined`) and `writeMarker` built its merge from an empty metadata
  object, which on `/team/update` would have overwritten whatever the team's metadata held. Now the
  record that carries state wins, with the flat shape still accepted. Second: `orgs.id = $1` on a
  uuid column **errors** (`22P02`) rather than returning no rows, so a Flexprice customer whose
  `external_id` is not an org uuid — the spelling LiteLLM's own org guide models,
  `litellm-org:<uuid>` — turned every tick into `org_failed`, live on kind with two leftover
  experiment customers. `applyOrg` checks `db.isOrgUuid` before any query and reports
  `skipped_unknown / not_an_org_uuid`, matching the pin `POST /admin/sync/:org` has applied to
  caller-supplied ids since #504. Verified end to end on the deployed proxies: debit to −11.01 →
  `blocked: 1, keys_blocked: 8/8 seen`; a second tick with the team already blocked →
  `keys_no_change: 8` (the mint-after-block branch); top-up to 98.99 → `unblocked: 1, keys_unblocked: 8`
  with `fleet_org`/`fleet_project`/`fleet_harness` intact on every key row and `/admin/state` back to
  `blocked_keys: 0`.


## 2026-12-09

### Added

- **kagent on GKE, as its own Terraform root**:
  [`deploy/gcp/terraform-kagent/`](deploy/gcp/terraform-kagent/README.md). The consumer side of kagent
  existed everywhere except in the cluster: `terraform-substrate-gke/kagent_rbac.tf` provisioned the
  publish RBAC, `terraform-observability` scraped `kagent-ui` as a guest, and
  `docs/GCP_DEPLOY.md:453-533` wired six `KAGENT_*` inputs — while an explicit
  `--context gke_adlc-9e72f_asia-south1-a_substrate-multitenant` answered `helm list` with no kagent
  release and `kubectl get ns kagent` with NotFound. A plan of the whole cloud stack was green with
  the platform absent, because every one of those consumers holds a *hostname* or a *namespace name*,
  not a dependency. This root installs `kagent-crds` 1.0.1 then `kagent` 1.0.0 (the same chart and
  version `fleet-local/scripts/setup/s07-kagent.sh` runs, cross-pinned so the parity claim has a
  compiler behind it) onto `substrate-system-node-pool`, with the WorkerPool on
  `substrate-worker-pool` and no tolerations of its own. The database is **`shared-stores/fleet-postgres`**
  rather than substrate's bundled store: the local path needs a `pg_hba` line, a
  `podcertificate-controller` argument, and an additive NetworkPolicy — three objects the substrate
  installer owns and reverts on a rerun — so this root patches nothing in `ate-system` and instead
  creates its own database, roles and grants from a content-hashed bootstrap Job that must print
  `both DSNs verified` before the release is allowed to render. **Dark by default** (`kagent_enabled`
  false), auth `insecure`, **no front and no NetworkPolicy**, on the operator's decision that this
  platform is internal-only: `trusted-proxy` without fleet-local's oauth2-proxy and `:8083` policy is
  worse than `insecure`, because the controller parses the Bearer JWT without verifying its signature.
  `KAGENT_ENABLED`/`KAGENT_API_URL` therefore stay unset and the transport is a recorded open decision
  ([`APPLY.md`](deploy/gcp/terraform-kagent/APPLY.md) §7), not a gap this change closes. Reaches CI
  through a path-filtered `kagent_reconcile` job — `needs: litellm_reconcile` for the shared store, and
  never implied by a forced full deploy — and by the new
  [`deploy/gcp/kagent-infra.test.js`](deploy/gcp/kagent-infra.test.js), 30 file-text contracts covering
  the chart pins, the four-key credential container, the two Helm values sources, the namespace name
  across three roots, the eight CRDs the CI wait names, and the line-numbered cites in the other files.
  [`docs/KAGENT_LOCAL_TO_GKE.md`](docs/KAGENT_LOCAL_TO_GKE.md) is the parity record, the accepted-gap
  list (cluster-wide Secret read, one controller replica, no image staging), and the verification
  record — which says plainly that **this root has never been applied to a real cluster**: the evidence
  is `terraform init/validate/fmt`, a dark plan of `No changes.` and an enabled plan of `6 to add`.

- **Velero disaster-recovery Terraform root**
  `deploy/gcp/terraform-velero/`: the fleet's first mechanism that can restore
  **persistent volume data** rather than the manifests describing it. The four
  `deploy/gcp/*-cleanup.sh` runbooks write a `pg_dump` plus a `pv-inventory.json`
  of metadata and rely on `reclaimPolicy: Retain`; `dynamic-rwo` is
  `reclaimPolicy: Delete`, and the telemetry StatefulSets have no dump format at
  all, so a disk GKE deletes underneath them had no restore path. This root
  installs Velero 1.18.2 (chart 12.2.5, `velero-plugin-for-gcp:v1.14.5`) with
  **native Compute PD snapshots** — taken by the control plane, so they survive
  the nightly pool parking that `substrate-cluster-power.yml` performs, which is
  also why the node-agent DaemonSet is refused by both the values file and a
  precondition. Backups fire from an in-cluster weekly `Schedule`
  (`velero-weekly-full`, Fri 10:00 UTC, `ttl` 1440h, bucket lifecycle 75d),
  **not** from a `schedule:` stanza in `.github/`: the power workflow has already
  parked every node pool at each candidate cron hour and Velero does not backfill
  a missed window. Whole-cluster scope including cluster-scoped objects;
  `substrate-credentials` and the actor snapshot namespace are excluded, and
  metrics ride the telemetry plane's `fleet.dev/telemetry` selector with three
  `PrometheusRule` alerts. **Dark by default** — `velero_enabled` is false in the
  module, so a root that has never heard of this fleet plans nothing (the fleet
  itself turns it on with a repository variable; see *Changed*).
  Workload Identity only (no key file anywhere), `rbac.tf` replaces the chart's
  cluster-admin binding, and the bucket CMEK path ships off because
  `roles/cloudkms.admin` is held by no deployer identity. CI reaches it through a
  new path-filtered `velero_reconcile` job in
  `.github/workflows/deploy.yml` — which `deploy_all` deliberately does not imply,
  because this is the root whose apply changes what the cluster does on a timer.
  Pinned by the new `deploy/gcp/velero-infra.test.js`; the rendered
  values were validated against the chart itself with `helm template`.
  [`README.md`](deploy/gcp/terraform-velero/README.md) is the design record and
  [`APPLY.md`](deploy/gcp/terraform-velero/APPLY.md) the operator sequence; §5 and §6
  have both since been observed on the live plane (see *Changed*), and §6 rewrote
  itself against what it found.
- **Flexprice → LiteLLM enforcement service**
  `services/flexprice-litellm-sync/`: a dedicated, **stateless** workload that
  blocks every LiteLLM virtual key of an organisation whose Flexprice wallet is
  at zero, and restores them on recharge. It reconciles rather than reacts
  because the push design is unreachable here: Flexprice's `wallet.alert` needs a
  public HTTPS destination, fleet-local has none, and the deployed LiteLLM has
  `webhook.tenants: {}` with `svixConfig.enabled: false` (`flexprice_sync_tick`
  is a Scheduler-driven pull, not a receiver — T-27).
  **`/team/block` per project team** (`team_id` = `project_id`), not `/key/block`
  per key: LiteLLM enforces the team flag at auth (`auth_checks.py:1478`) so one
  write covers the project's whole key set, and it flips its own `blocked`
  boolean instead of writing `max_budget`, leaving the budget writer
  (`sync-budgets.sh`) as the single author of spend limits. Blocks carry the
  attribution marker `metadata.fleet_block_reason = org_wallet_zero` and
  **recovery reverses only marked teams**, so a manual suspension, a fraud block
  or an expired subscription is never lifted by a wallet going positive; the
  marker is written before the block and cleared after the unblock so a crash
  mid-pass leaves no false attribution. **Zero new tables or columns** — the
  wallet reads are Flexprice's (`real_time_credit_balance`), the team list is
  LiteLLM's own, and a shadow table would have been a third copy of a fact that
  goes stale in the one way that matters. Reads fail **open** (transport), the
  lifecycle fails **safe** (an org that can't be confirmed active keeps its
  block); a pass that cannot read writes nothing.
  Three deployment shapes, one default in each direction: `shadow` in
  fleet-local's ConfigMap, `shadow` in Terraform, `off` below both in
  `src/config.js`, and `enforce` is refused at plan time unless
  `flexprice_sync_probe_verified = true` — a human statement that gate C of
  `probe.js` (block → refused → unblock → restored) passed against *this*
  deployment. **No gate has been run against a real cluster yet**; every row in
  the T-27 table is `◻ unprobed`, so this change ships the mechanism dark. GKE is
  a Cloud Run **Job** only (`deploy/gcp/terraform/flexprice_sync_service.tf`) —
  a companion Service would be a second holder of `LITELLM_MASTER_KEY` behind a
  network edge for three operator routes, and `FLSYNC_ADMIN_TOKEN` is
  deliberately unmounted with nothing listening; its secret ids point at the
  fleet BFF's existing entries so rotation stays one edit (accessor grants, no
  containers created). CI reaches it through a new `resolve_optional_job`
  resolver, because `resolve_optional` describes a live *Service* and there is no
  Service here. Pinned by `deploy/gcp/flexprice-sync-env.test.js` (13 tests over
  the Terraform ↔ `src/config.js` ↔ manifest ↔ workflow env contract, since a
  misspelled name in this service degrades to an inert pass rather than an
  error) and 109 unit tests in the service.

- **Pre-call wallet gate at the LiteLLM edge**: `fleet-local/deploy/litellm/
  usage_guardrail.py` is the enforcement half of "an org that has run out of credit stops
  spending at the gateway rather than at invoice-finalize". It runs as
  `async_pre_call_hook` **second** in the callback chain — after `topic_guardrail`, so a
  topic-blocked call never pays for a wallet round trip, and before `flexprice_callback`, so
  a usage-blocked call stamps the same unbilled marker and is metered as nothing. The read is
  `GET <fleet-bff>/internal/usage-gate/<orgId>`, answered by the new
  `usageGateRoutes` plugin in `fleet-local/apps/control-plane/src/routes/internal.ts`, which
  resolves the org's FlexPrice customer, filters its INR prepaid wallet, and returns one of
  `available | exhausted | negative | unknown` — the four states
  `packages/shared-core/src/billing/gate.js` already speaks, never a fifth. It is read-only by
  construction: nothing on that path can debit a wallet. Bounded hard because it sits on the
  hot path of every model call (400 ms, one in-flight read per org, 5 s cache, 30 s staleness),
  and it fails **open** on a transport error while `exhausted`/`negative` always block, so a
  FlexPrice blip cannot halt the fleet and a confirmed-empty wallet is never negotiable.
  **Its own bearer, as a file**: `FLEET_USAGE_GATE_TOKEN` guards the route and
  `Secret/litellm-usage-gate` supplies it at `/var/run/fleet/usage-gate/token`, mounted
  `optional` — deliberately not `FLEET_PROVISIONER_TOKEN`, which also opens
  `/internal/cluster/exec` (kubectl, helm), and deliberately not an env var, because that pod
  runs model-generated code. `servesUsageGate` is a new role predicate rather than a reuse of
  `servesClusterApi`: the gate must answer on the role **both stacks actually deploy**
  (`all`), and the two capabilities have different owners — `role=all` still refuses
  cluster-exec. `USAGE_GUARDRAIL_ENABLED` ships `false` in `MODE: shadow` on both paths, with
  `scripts/50-bff-spa.sh` minting the token and `scripts/30-litellm.sh` copying it; the GKE
  bearer has no owner yet, which §6 of
  [`LITELLM_LOCAL_TO_GKE.md`](docs/LITELLM_LOCAL_TO_GKE.md) records with the exact path.
  163 Python tests (`test_usage_guardrail.py` and the drift gate), 10 gate tests in
  `usage-gate.test.ts`, the role matrix, and `node --test deploy/gcp/litellm-infra.test.js`.
- **`fleet-local/scripts/verify-usage-gate.sh`**, the read-back for that gate. Every failure mode
  in the chain is silent from the outside: an unrebuilt `fleet-bff` image reports Ready while
  serving no `/internal/usage-gate` route, a missing `Secret/litellm-usage-gate` mounts an empty
  directory while the pod reports Running, an unminted token answers 401, and `MODE: shadow` turns
  all three into "nothing blocked, everything green". So the script walks the chain in the order a
  request crosses it — callback ConfigMap, the file in the running pod, the rendered chain, the ten
  `USAGE_GUARDRAIL_*` flags, the bearer on both ends, the route, the decision record, the posture —
  and names the hop that is dark instead of asserting the last one. The route is dialed by a
  `python3` probe **exec'd inside the proxy pod** rather than curled from a laptop, because that is
  the path `async_pre_call_hook` takes: it asserts in-cluster DNS, the Service name, the port, the
  NetworkPolicy treatment, and the token *file* in one shot. Secret material never leaves the pod
  and never reaches a command line; the two halves of the bearer are compared by sha256 prefix.
  Read-only by construction (nothing applied, minted, or restarted), and it exits non-zero only on
  a FAIL — a fresh cluster where the gate is dark is a legitimate state, and a verifier that
  screams about the shipped posture trains people to ignore it. `ORG_UUID=<uuid>` upgrades the
  probe-org check into a real wallet verdict, `SHOW_LOG=1` echoes the gate's decision lines, and
  a non-`kind-*` `KUBE_CONTEXT` is refused: this developer box's `current-context` is a live GKE
  cluster.


### Changed

- **The backup plane is live and its backup is proven.** `VELERO_ENABLED=true`
  is set, `velero_reconcile` has applied the root, and both locations read
  `Available`. The APPLY.md §5 drill ran: `phase=Completed`,
  `volumeSnapshotsAttempted: 10`, `volumeSnapshotsCompleted: 10`, `failed: 0`,
  no validation errors or warnings — including `ate-system/data-postgres-0`, the
  `dynamic-rwo` PVC whose PV is `reclaimPolicy: Delete` and which
  `substrate-cleanup.sh` names as unrebuildable, plus the FlexPrice,
  `shared-stores` and telemetry stores. Deleting the backup reclaimed all 10
  compute snapshots and emptied the bucket, so the
  `ttl → DeleteBackupRequest → DeleteSnapshot` chain works and the 60-day
  retention is real. **§6's restore drill was still open at that merge**; it ran
  hours later and is the next bullet.

- **The restore drill ran, the data came back, and it said `velero restore` is not
  the restore path for this configuration.** A native snapshot of
  `ate-system/data-postgres-0` was cloned with
  `gcloud compute disks create --source-snapshot`, mounted through a `Retain`
  static PV, and started under the workload's own image: PostgreSQL 18 reported
  `Database cluster state: in production`, logged `automatic recovery in progress`,
  replayed `0/54AD9E0 → 0/54DB540` to `ready to accept connections`, and returned
  `atepg` with its 23 `substrate` tables and rows where the live database has rows.
  The live plane was untouched throughout. What failed first is in
  [`APPLY.md`](deploy/gcp/terraform-velero/APPLY.md) §6 because each failure reads
  as a broken backup and is not one: a namespace-mapped
  `velero restore --include-resources persistentvolumeclaims` reports
  `Phase: Completed, Items restored: 1` and produces a `Pending` claim bound by
  name to the **live** PV — while `features: ""` there is no `VolumeSnapshot` CR to
  clone from and the tarball's PV item still carries the live `volumeHandle`, so
  `velero restore` is a **fresh-cluster** operation here, never an in-place one;
  `data-source-type`/`data-source-uri` are rejected outright by
  `pd.csi.storage.gke.io` (`parameters contains invalid option`); the regional
  `SSD-TOTAL-GB` quota is already exhausted, so the drill disk must be
  `pd-standard`; `PGDATA` is nested at `<mount>/pgdata` and arrives `2770`, which
  PG 18 refuses; and the snapshot carries a `postmaster.pid` naming **PID 1**, so
  the restored server claims another postmaster is running until that stale file is
  deleted. Teardown re-proved the GC chain: the drill snapshot was reclaimed within
  ~10 s of `/velero backup delete` and the project's snapshot list went empty.

- **APPLY.md §2's credential reconciliation ran, and the exclusion list was the
  interesting half.** Reading `kubectl -n velero get schedule velero-weekly-full -o
  jsonpath=.spec.template.excludedNamespaces` returned
  `[kube-node-lease, substrate-snapshots, substrate-credentials]` — the release's own
  namespace was **not** excluded, so the weekly tarball was taking the plane's own
  BSL/VSL/Schedule objects, this root's Helm release Secret (which holds its rendered
  values) and `velero-repo-credentials`: the exact double-GC shape `namespaces.tf`
  calls unacceptable. That section's "outside the scope by construction" claim was
  wrong, and the invariant test asserted the wrong thing — it forbade
  `var.namespace` from the list as "drift". See *Fixed*.
  The namespace being protected came out clean, but not for the documented reason:
  `substrate-credentials` holds **no Secrets at all** today, no root in `deploy/gcp/`
  declares a `kubernetes_secret` (the only grep hit is an assertion that none is
  written), and the three names that ever appear there
  (`ghcr-pull-and-clone`, `openrouter-api-key`, `image-registry-creds`) are written at
  dispatch by `syncSubstrateSecrets` out of the settings service — derived copies,
  rebuilt on the next run. So the exclusion costs nothing. What §2 had wrong was the
  counterpart: it is a **Firestore** document
  (`organizations/{org_id}/secrets/vault`, via
  `services/settings/app/core/firestore.py`), not a Secret Manager mirror, and
  Firestore is not a Kubernetes object, so no Velero setting can back it up — and the
  `(default)` database reports
  `POINT_IN_TIME_RECOVERY_DISABLED`, `DELETE_PROTECTION_DISABLED`, 0 backups. The
  vault's seal is nominal on this plane too: `gcloud kms keyrings list` is empty in
  every location, so `kms_key_name` is unset and `get_kms()` falls back to
  `InMemoryKms`, whose `encrypt()` is base64 with a prefix. Both belong to `settings`,
  not to this root; §2 now records them because the backup's value depends on them.
- **The substrate control-plane workflow can now be told which data plane it installs,
  and reports which one is running.** Audit row (c) of the GKE-versus-kind parity review:
  measured on the two live clusters, `atenet-router` and `atenet-egress` each run **two**
  containers on GKE (`atenet:v1.0.0` + `envoy-dataplane:v1.0.0`) and **one** on
  fleet-local (`cr.agentgateway.dev/agentgateway:v1.7.0`, digest-pinned by the release's
  own manifests) — because fleet-local installs the substrate chart, whose default *is*
  the agentgateway dataplane, while `substrate-control-plane.yml` never passed
  `--atenet-dataplane` and so took upstream's `envoy`. That is not cosmetic: the
  agentgateway egress is where the actor's bootstrap `Authorization` header gets injected
  (fleet-local T-08), so a bootstrap stall on GKE was being chased against a dataplane the
  reference cluster never runs. `.github/workflows/substrate-control-plane.yml` now reads
  `SUBSTRATE_ATENET_DATAPLANE`, rejects any value that is neither `envoy` nor
  `agentgateway` in the settings step (not in YAML, so there is one fallback to keep
  aligned), passes the flag to `ate-setup` even at its default — the printed command is
  what an operator re-runs by hand — and stops requiring the `envoy-dataplane` image of a
  tag that never resolves it under agentgateway. Two preflight rows make the skew visible
  instead of asserted away: one reads the **live** container images out of the two
  atenet Deployments and fails on a split or on a cluster that no longer matches the
  request (only an install that re-deploys atenet moves the dataplane), and one compares
  the pinned revision against fleet-local's own `--version` in
  `fleet-local/scripts/setup/s06-substrate.sh`, which is a fact in this checkout rather
  than a guess. Both registries publish `v1.0.0` **and** `v1.0.1` for every release
  component, so the remaining half of parity is `gh variable set SUBSTRATE_VERSION --body
  v1.0.1` — an operator action, deliberately not taken here. Neither graph parses YAML, so
  `deploy/gcp/substrate-workflow-config.test.js` gained five rows holding the variable,
  the image list, both new checks, and the §5.2 procedure together;
  `docs/SUBSTRATE_INTEGRATION.md` carries the measured table and the cutover steps.

### Fixed

- **`scripts/60-flexprice-litellm-sync.sh` could not put the pod on a node, and the pod it did
  reach could not reach FlexPrice.** Both fail without a word about the cause, which is the failure
  direction this service was designed for. `fleet-local/deploy/flexprice-litellm-sync/deployment.yaml`
  set `runAsNonRoot: true` over an image whose runtime stage says `USER node` — a name, not a uid,
  so the kubelet cannot verify the claim and refuses the container with `CreateContainerConfigError`:
  no log line, just a `rollout status` timeout. It now pins `runAsUser: 1000` (what `node` is, and
  what every `COPY --chown=node:node` writes for). Second half:
  `fleet-local/deploy/networkpolicy/flexprice-litellm-sync.yaml` allowed egress to
  the Flexprice namespace on `:80`, which is `Service/flexprice-api`'s port, while its container
  listens on **8080** — and kindnet evaluates an egress match on the post-DNAT destination, so the
  request was dropped, not refused. Every tick then reported `flexprice_unreachable` with an
  `AbortError` at stage `candidates`, next to a Ready pod and a healthy-looking boot line, i.e.
  indistinguishable from a Flexprice outage. Both ports are named now. The `litellm` rule needed no
  change only because its Service port and container port are both 4000.
- **Six of the ten enforcement gates in `fleet-local/docs/TROUBLESHOOTING.md` were hypotheses after
  all**, including the two that decide whether `enforce` is safe to turn on at all. A wallet was
  driven to −25 INR through `POST /v1/wallets/:id/debit` on kind with the worker in `enforce`:
  `/team/block` and `/team/unblock` both answered (gate A, no T-04-style Enterprise 403), the same
  probe key went 401 `Team=… is blocked` → 200 across a block and a recovery (gate **C**, the hard
  stop), the `fleet_block_reason` marker survived write → read → delete (gate **D2**), and the
  alerts path resolves wallet → customer → org uuid (gates H, I, J). Measured cost: the
  `alert_logs` row lands ~100 s after the debit — with **zero rows in `alert_settings`**, and
  `wallets.alert_state` still reading `ok`, so that column is not a signal — then up to one
  `FLSYNC_TICK_SECONDS` before the write, so ~7 minutes worst case. Gates E, F and G are still
  unprobed, and they are the per-key half: the org's 9 key rows never changed `blocked`, because
  the refusal comes from LiteLLM's own team check.
- **The wallet gate shipped a bearer flag and no place to put the bearer.**
  `values-patch.yaml` repeated the ten `USAGE_GUARDRAIL_*` flags — the file's own header says
  `--reuse-values` never re-reads `values-base.yaml` — but not the `volumes`/`volumeMounts`
  entries, and Helm **replaces lists** on merge. So on kind the `Deployment` carried
  `USAGE_GUARDRAIL_API_TOKEN_FILE=/var/run/fleet/usage-gate/token` while the pod template's
  volumes stayed `litellm-config callbacks`: nothing was mounted at the path the hook reads, it
  sent no bearer, every gate answered 401, and `fail_mode=open` turned that into a fleet that
  looks gated and is not. Same class as the `environmentSecrets` comment in the file, caught by
  the cluster read-back rather than by review, because every existing test read the base. The
  patch now names both lists in full and
  `test_the_patch_repeats_every_list_the_base_declares` fails for any list the base declares and
  the patch omits.
- **The gate's bearer was minted with an invisible byte on the end.** `50-bff-spa.sh` wrote
  `openssl rand -hex 32 | base64 | tr -d '\n'`, and `tr` strips base64's own line wrapping *after*
  base64 has already encoded openssl's trailing newline — so `Secret/fleet-bff-env` held 65 bytes
  whose last was `\n` while the proxy's file held 64. The server hashed what it was given and
  refused: 401, `unknown`, open. The create branch was already correct by accident (`$()` drops
  the newline), so the two shapes of one secret disagreed depending on which branch a cluster
  took. The mint is now `printf '%s'` before `base64` in both branches, and `config.usageGateToken`
  is `.trim()`ed at the read — the value crosses a Secret, and `--from-file`, a console paste, or a
  hand-written manifest can each add whitespace the guardrail strips. Pinned by
  `usage-gate-token.test.ts` (a padded env value authenticates the stripped bearer; a
  whitespace-only one stays inert) and by a static check that no mint in step 50 pipes a
  generator into `base64` unquoted.
- **The credential sync said `ok` about work it could not do, and applied a grant object
  that does not exist.** Two halves of one path were fiction.
  `PUT /api/agent/substrate/secrets/sync` caught the `no applyManifest seam is wired` throw
  and answered `200 { ok: true, sync: { pending: true } }` — `pending` reads as queued, and
  nothing was ever queued, so an operator watching that response saw a sync in flight while
  the actor two steps later failed on an origin-side auth error that named neither the scope
  nor the Secret. The route now answers **`503 credential_sync_incomplete`** with the reason
  and the fingerprint-only state (`applied: false` stays honest in the other direction, and
  nothing in `public/js` or `e2e/` called the route, so no caller had to move). Second half:
  after applying the Secrets, `syncSubstrateSecrets` passed a fabricated
  `kind: 'CredentialProviderReadGrant'` to the applier — no such Kubernetes object exists, so
  a real k8s client rejects it and a kind-filtering one drops it, and either way the run
  reported a grant that was never made. The provider's actual gate is a
  `{ atespace, allowedNamespaces }` entry in the
  `k8s-credential-provider-namespace-policy` ConfigMap it mounts via
  `--namespace-policy-file` (fleet-local: the Helm value
  `credentialProvider.namespacePolicies`, merged by `clients/substratePolicy.ts`; GKE: the
  upstream `ate-setup`, where it is live as `policies: []`). That list is shared state every
  tenant would read-modify-write, so the module now **reports** it as `grant` with
  `grantApplied: false` and applies only through a new `grantCredentialRead` seam a caller that
  owns the merge can pass — and the applier is handed `Secret` objects and nothing else. Two
  consequences are written down rather than left to discovery: an applier must **merge** these
  Secrets (a verbatim apply deletes the data keys the manifest omits — the lesson already in
  `onboarding/steps/key.ts`), and because the Secret *names* are the upstream gateway's, the
  only isolation axis is the namespace, so the shared `substrate-credentials` default is a
  single-tenant namespace where two orgs would hand each other's credentials. Pinned by three
  new route tests in `agent.substrate.test.js`, four in `substrate-runner.test.js`, and a
  vocabulary test in `substrate-env.test.js` that ties the entry keys and the namespace default
  to the four places they are spelled. Contract text in
  [`docs/SUBSTRATE_INTEGRATION.md`](./docs/SUBSTRATE_INTEGRATION.md) §11.

- **The wallet gate's registration shipped without its imports**, so `main` did not
  compile. PR #510 added `if (servesUsageGate(config.role)) await app.register(usageGateRoutes)`
  to `fleet-local/apps/control-plane/src/server.ts` and imported neither symbol. The merge
  was green: `node --test` strips TypeScript instead of checking it, no test imports
  `server.ts` (it self-starts at module scope), and `fleet-local` is a separate npm workspace
  root — so the `npm ci` in the PR checks installs none of it. The first thing that compiled
  the file was the `build fleet-bff` Docker job, which runs on `push: main`. Two changes
  close it from both ends: `usage-gate.test.ts` now asserts the two import lines exist, and
  `Checks → Node unit tests` runs `npm ci --prefix fleet-local` plus
  `npm run build -w @fleet-local/control-plane`, as steps in the existing required job rather
  than a new one, because a new job is not a required check and would report a red light
  nobody has to answer.

- **The front's EnvoyProxy named its static address twice, and GKE spent nine minutes
  deciding which one to believe.** `substrate.tf`'s `envoyService` set
  `loadBalancerIP` (the address *value*) *and* `networking.gke.io/load-balancer-ip-addresses`
  (the address *name*) — a shape inherited from the public front, where the second field was
  the fix for the forwarding-rule 400 and nobody removed the first. On an in-place
  external→internal conversion that is the worst case for the L4 controller: it logs
  `MixedStaticIP — Found both .Spec.LoadBalancerIP and the address-name annotation; consider
  using annotation only`, then `DeletingLoadBalancer` →
  `UnexpectedlyRemovedFinalizer gke.networking.io/l4-ilb-v2` → `SyncLoadBalancerFailed 409
  OPERATION_CANCELED_BY_USER` on repeat, with the Gateway held at
  `Programmed=False / AddressNotAssigned` for ~9 minutes while the Envoy pod sat healthy and
  served nothing. The internal branch now renders **one** source — the NAME annotation — and
  the value field survives only on the public rollback branch, through
  `local.substrate_front_service_ip_field` (a whole line or nothing: `""` relies on
  envoy-gateway's `omitempty`, and `null` in a heredoc renders the literal word). Both renders
  were parsed as YAML to confirm, and `substrate-ingress-config.test.js` fails if the heredoc
  ever spells `loadBalancerIP` directly again.
- **The internal front's address is a different IAM permission, and the cutover found out
  halfway.** `substrateStaticIpAdmin` carried `compute.addresses.create` from the public-front
  days, and Compute does not treat that as authorizing an INTERNAL address: it gates it behind
  `compute.addresses.createInternal`. The first cutover apply therefore destroyed
  `substrate_ip` (11s, done) and then 403'd creating `substrate_ip_internal`, leaving the front
  with no reserved address at all — the worst position this change can be in, because
  `address_type` is immutable and the released IP is not recoverable. `deploy/gcp/bootstrap.sh`
  now lists both verbs (and its existing `--permissions` re-apply converges a role created
  before this landed), and the `substrate-control-plane` preflight's `static IP permission`
  check asks about the verb `substrate_front_internal` actually needs instead of always
  `compute.addresses.create` — it had reported PASS minutes before the 403. Both are now
  pinned by `substrate-internal-front.test.js` (15 tests: one for the grant list and the
  preflight, one that fails if `docs/GCP_CICD.md`'s permission literal drifts from the
  script), which is the only place this is assertible: `terraform validate` never calls the
  API, and the plan succeeded.
- **The velero preflight's snapshotter check had an expiry date.** The gate that replaced the
  VSL-`Available` demand grepped `kind=VolumeSnapshotter` out of `kubectl logs deploy/velero`, and it
  passed three runs — for the first few hours. velero registers plugins once, at process start; kubelet
  rotates the container log and `kubectl logs` returns only the newest file, which velero's per-item
  backup chatter fills in hours. Five hours after install `grep -c 'registering plugin'` was **0** on a
  plane whose `/velero plugin get` still listed `velero.io/gcp  VolumeSnapshotter`, so the check failed a
  healthy backup plane and — the identical shape as the VSL-phase bug — aborted *before* the proof backup
  it exists to take. The gate now reads the server's plugin registry over `exec`, which cannot rotate, and
  `APPLY.md` §4 says the rule out loud: a controller-written `.status` or a server RPC is a gate, a log
  tail is a timer.
- **The step after the preflight aborted on a Terraform output type.** `What is still the
  operator's job` read the plane's facts with `terraform output -raw excluded_namespaces`, and that
  output is a list — `-raw` accepts primitives only, so the run finished with `Error: Unsupported
  value for raw output … "excluded_namespaces" is tuple` **after** the proof backup had already
  completed and reclaimed 10/10 snapshots. A green proof in a red job reads as a failure of the plane,
  so the list now goes through `-json` + `jq join(" ")`, with the `velero_enabled = false` null
  handled too. The same line had a second bug visible in that log: `-raw` emits no trailing newline,
  so five piped `sed`s concatenated into one summary row
  (`schedule object = velero-weekly-fullbucket = gs://…`); each value now gets its own `echo`.
- **The preflight's proof backup could never be taken.** `/velero backup create … --label
  "fleet.dev/backup=preflight"` used a flag velero does not have (`--labels mapStringString` is the
  real one), so the CLI printed `An error occurred: unknown flag: --label` and `set -e` ended the step
  three seconds after the corrected VSL gate passed — leaving no `Backup` object and no compute
  snapshot, which is why the run reported failure while the plane stayed healthy. It survived three
  applies because every earlier run died upstream of it: a gate that cannot pass also hides everything
  after it, so the assertion that the step's commands are runnable has to reach the last line, not the
  first. `velero-infra.test.js` now pins `--labels` and forbids `--label` in both the job and APPLY.md.
- **The preflight demanded a status velero never writes.** Its location loop covered
  `volumesnapshotlocation` and failed the run when that object never read `Available` — but
  velero 1.18.2 starts 17 controllers and none reconciles a `VolumeSnapshotLocation`, so the CRD's
  single `status.phase` field is never written and `<none>` is the correct terminal state. The step's
  own `// "Pending"` fallback rendered that absence as a phase, and the error text blamed the
  Workload Identity pair of a plane that had just taken 10 compute snapshots through the same VSL
  (both live runs). The loop now polls the BSL alone, where `Available` really is an async
  validation, and checks the VSL for what is observable: the object exists, the server logged
  `kind=VolumeSnapshotter … name=velero.io/gcp` (the `/plugins` initContainer is the whole mechanism
  and a pod without it is still Ready), and every config key is inside the plugin's allowlist — the
  one failure mode that surfaces nowhere but a failed backup. Replacing it also exposed a second
  trap: under `set -o pipefail`, `kubectl logs | grep -q` exits **141** even on a match, because grep
  stops at the first line and kubectl dies on the SIGPIPE, so the log stream is captured once and
  matched off a here-string. `APPLY.md` §4 said "BOTH must read Available" and is corrected with it.
- **Velero was backing up its own namespace.** `local.excluded_namespaces`
  (`main.tf`) now includes `var.namespace`, because that list is the only mechanism:
  a `Backup` with no `includedNamespaces` takes every namespace except the ones named
  there, and nothing about the install removes the controller's own. Restoring a
  tarball that contains the live `BackupStorageLocation`, `VolumeSnapshotLocation` and
  `Schedule` puts a second copy of the schedule over the one driving the restore.
  `namespaces.tf`'s header now says the guarantee is a rule rather than a construction,
  and the test that used to forbid the entry ("a re-addition here is drift", from the
  same mistaken reading) requires it instead — a regex pin cannot substitute for
  reading the object off the cluster.
- **APPLY.md §2's own command leaked every credential it listed.** It read
  `custom-columns=…KEYS:.data`, and `.data` is the base64 of the values, not their
  names — so the runbook for "make sure no secret is unique to this namespace" wrote a
  copy of every secret to `/tmp/live.txt` while doing it. The command now selects
  `NAME` and `TYPE` only, and §2 cites `litellm-cleanup.sh`'s secretsPolicy (names and
  keys only; values never copied) as the rule it broke.
- **The Velero cron precondition aborted the plan instead of refusing it.**
  `velero.tf`'s window check read field index 2 as the hour, but in a 5-field
  cron field 3 (`[2]`) is day-of-month — a `*` for every legal value of
  `backup_cron` — so `tonumber("*")` errored mid-precondition and `terraform
  plan` died with `Invalid function argument` rather than the explanatory
  message. `terraform validate` cannot see this (preconditions evaluate at
  plan, not validate), and the offline suite parsed the hour correctly but only
  regex-pinned the day-of-week assertion. The condition now indexes field 1
  inside `try(…, -1)` so it is total for any input, and
  `velero-infra.test.js` pins the hour index and forbids the `can(tonumber(…))`
  shape it replaces. Caught by the first live plan-only run after #490 merged,
  against a recreated cluster — the sequence APPLY.md §3 exists for.
- **`*_plan_only` never stopped an apply, in four of the five GKE reconcile
  roots.** `deploy.yml` gated `Apply` on `if: inputs.X_plan_only != 'true'`,
  but GitHub evaluates that comparison by coercing both operands to numbers
  (`Number('true')` is `NaN`), so a `type: boolean` input of `true` is never
  equal to the string `'true'` and the gate is always open. The same run also
  showed the second half: the `Plan` steps in `flexprice`, `observability` and
  `velero` wrote `apply=` to `$GITHUB_OUTPUT` with **no `id:` on the step**, so
  the output was discarded and nothing could read it. `velero_reconcile` was
  dispatched with `velero_plan_only=true` and applied 11 resources — bucket,
  GSA, IAM, namespace, Helm release, Schedule. All four roots now carry
  `id: mode` and gate on `steps.mode.outputs.apply == 'true'`, which is the
  shape the substrate `gke_reconcile` job already used and the only one where
  the value is a real string. `velero-infra.test.js` refuses the
  string-comparison form for any root and requires each job to have both the
  `id: mode` step and the output gate.
- **The Velero preflight checked three things that could not be true.**
  (1) It read the `BackupStorageLocation`/`VolumeSnapshotLocation` phase once,
  immediately after apply — but the `workloadIdentityUser` binding is created by
  that same apply and GCP's IAM needs minutes to agree, so the first run failed
  a healthy plane with a 403 `iam.serviceAccounts.getAccessToken` that cleared
  itself in ~9 minutes; both checks now poll for 10. (2) It invoked the CLI as
  `exec deploy/velero -- velero …`, and the distroless server image keeps the
  binary at `/velero`, off `PATH`, so the proof backup could never be created at
  all. (3) Its snapshot-reclaim assertion used
  `gcloud compute snapshots list --filter="name~'<stamp>'"`, but the GCP plugin
  names a snapshot after the *disk* (`pvc-<uid>-<uuid>`) and records the backup
  name only in the description JSON — the filter matched nothing forever, so
  "snapshots were reclaimed" passed while blind. It now derives the list from the
  snapshot's **description tag** before deleting, fails loudly when the list is
  empty, and deletes through the CLI (which creates the `DeleteBackupRequest`)
  rather than `kubectl delete backup` (which leaves the snapshots and the
  tarball behind). APPLY.md §4–§6 carry the same corrections.
- **The first fix for that reclaim locator was itself unresolvable, and the drill
  caught it.** #494 replaced the name filter with a read of
  `status.volumeSnapshots` on the `Backup` object — a field this configuration never
  writes. With `snapshotsEnabled: true` and `features: ""` the plugin records only
  the *counts* (`volumeSnapshotsAttempted` / `volumeSnapshotsCompleted`), and the PV
  item inside the tarball names the live disk rather than the snapshot, so there is
  no in-cluster handle on the disks a backup produced. The description JSON is the
  only join that exists on both sides, and CI, APPLY.md §5 and the invariant test all
  now read it that way. `deploy/gcp/velero-infra.test.js` is 22 tests, the new ones
  pinning that join and each of §6's four traps. The lesson generalises the same way
  the `name~` one did: a reclaim assertion needs a locator, not a plausible field name.
- **The Velero proof backup could not be taken from CI once the plane
  converged.** Both `Preflight the plane` and `What is still the operator's
  job` were gated on `steps.plan.outputs.changed != '0'`, so after a successful
  install — the only moment the evidence is wanted — a clean plan skipped them
  unconditionally. They now also run when `velero_backup_preflight` is set.
- **The actor run route could never accept an actor.** `verifyActorJwt` required
  `sub` to start with `spiffe://<trustDomain>/`, with `trustDomain` defaulting to
  `cluster.local` — a value `SUBSTRATE_TRUST_DOMAIN` / `substrate_trust_domain` asked
  an operator to choose for a string no actor token ever carries. Upstream mints the
  subject as `actor/<atespace>/<name>`
  (`cmd/ateapi/internal/controlapi/actor.go:592`, identical at v1.0.0 and v1.0.1), and
  `cluster.local` is the domain of the **platform** Pod certificates
  (`installdefaults.AteletTrustDomain`, which is what
  `atenet-router --ingress-allowed-spiffe-ids` legitimately names); the actor
  *certificate* SAN domain is a third value (`internal/resources/spiffe.go` →
  `substrate-actor.local`). So every real token was a `401`, the row was unfalsifiable
  rather than strict, and the repo's own fixtures had encoded the fiction — 14 SPIFFE
  subjects in `substrate-actor.test.js` standing in for a shape production never
  produces. It is replaced by what the token actually says: `parseActorSubject`
  requires the actor kind with a non-empty atespace and name, and the route binds that
  atespace to the space the ActorTemplate was created for — so the check the retired
  row pretended to make (which tenant is calling) is now genuinely made, from the
  control plane's own words rather than the request body. Trust anchoring moves to
  `iss`: `SUBSTRATE_ACTOR_JWT_ISSUER` / `substrate_actor_jwt_issuer` (Terraform default
  `https://idp.ate-system.svc`, which both this fleet's clusters run today — measured
  from the live `ate-idp-server --issuer` arg on GKE and kind). Neither name has a
  code-side fallback any more, so the mount gate, `actorModeFault`, the ActorTemplate
  forwarding and the route's 503 all speak the issuer alongside the audience: an
  unset variable closes the route instead of accepting tokens from a control plane
  nobody chose. Actor mode is currently dark in the fleet (`gh variable list` has no
  `SUBSTRATE_ACTOR_MODE` / `SUBSTRATE_ACTOR_MEMBER`), so the rename ships with nothing
  to migrate. `substrate-runner.test.js` (37) and `substrate-actor.test.js` (21) pin
  the new grammar — including that the old SPIFFE shape and a sibling
  `worker-for-actor/…` subject are both refused — and each of the four new behaviours
  fails when its guard is removed.
- **A parked Substrate pool could be read back as running, in both the
  reconcile and the restore.** Audit row (e) of the substrate GKE-versus-kind
  parity review. GKE's JSON omits a zero-valued scalar, so a pool stopped with
  `--min-nodes 0 --max-nodes 0` answers
  `{"autoscaling":{"enabled":true,"locationPolicy":"BALANCED"}` with neither
  bound present, and three consumers each answered that gap with a number that
  should not have been there. `deploy.yml`'s `gke_reconcile` bounds step used
  `minNodeCount // .initialNodeCount // 0` (and `// 1` on the ceiling) — and
  `initialNodeCount` is the size a pool was *created* at: both
  `substrate-system-node-pool` and `substrate-worker-pool` report `1`, so a stop
  followed by any deploy re-planned the add-on node the stop had removed, and the
  tenant pool (created autoscaled, so no `initialNodeCount` at all) came home
  capped at **1 node instead of 8**. `substrate-cleanup.sh` wrote the same field
  straight into `pools.json`, so a parked pool recorded `null` bounds, which
  `substrate-recreate.sh` reads as "the snapshot did not say" and fills with its
  default — a stop, a cleanup and a restore **un-parked the pool**. And the
  restore read `.workerPool.name` / `.replicas` / `.workerImage` from a document
  whose jq only ever wrote `pools.{worker,primary,system}`: three reads with no
  writer, so every restore reproduced the baked `planner-pool` / `2` / pinned
  image instead of the pool that had been running. The bounds step is now one
  `read_bounds` function called three times (enabled autoscaler ⇒ an omitted
  bound is `0`; `initialNodeCount` is consulted only for a pool with no
  autoscaler, and that case prints a `::warning::` because this module always
  writes an autoscaling block); the snapshot writes `0` and keeps `null` for a
  genuinely unbounded pool; and the cleanup captures the `WorkerPool` CR into
  `pools.json` while the object still exists. Two more halves of the same row:
  `WORKER_IMAGE_TAG_DEFAULT` is composed from
  `${SUBSTRATE_IMAGE_REPO}/ateworker-gvisor:${SUBSTRATE_VERSION}` the way
  `substrate-control-plane.yml` composes the installer's image — the literal
  `v1.0.0` there was a second, frozen answer to "which version is this cluster
  on", so bumping `SUBSTRATE_VERSION` and restoring the pools produced a `v1.0.1`
  control plane supervising a `v1.0.0` ate worker with nothing printing the
  mismatch — with `substrate-nodepools.yml` now passing both variables into the
  job, and the recreate's `--with-primary` skip branch probing `gcloud describe`
  instead of asserting that a terraform apply would re-create the tenant pool
  (nothing runs on it: measured 2026-12-09 it has 0 nodes and 0 pods while the
  module still declares `primary_nodes` at 2/8). New
  `deploy/gcp/substrate-pool-bounds.test.js`, 20 tests, and the first test in
  this directory that **executes** rather than matching text: the bounds step is
  parsed out of `deploy.yml`, run against a `gcloud` shim over describe
  fixtures, and its `$GITHUB_OUTPUT` asserted, because `// .initialNodeCount // 0`
  is a perfectly legible chain that is wrong; the cleanup's pool filter and its
  `pools.json` assembly command are run the same way and all 28 of the restore's
  read paths are walked on the document that comes out. The rest of the file is
  the parity table (module `variables.tf` ⇒ restore defaults ⇒ power-workflow
  fallbacks, 12 rows) and the version/registry single-answer assertions.
  `docs/SUBSTRATE_INTEGRATION.md` §5.3 records the measured state, the elision
  rule, and the correction that this row's original claim (state-versus-API pool
  drift) was measured against a cluster that does not exist — the bounds were
  never divergent; the *reads* were.

### Changed

- **The Substrate ingress front is an internal L4 VIP, not a public IP.**
  `substrate_ingress_hostname` was served by a reserved **EXTERNAL** static address
  (`substrate-ip`), which made the actor data plane reachable from anywhere that could
  resolve the name — while the `ateapi` control-plane route sharing that front carried no
  caller authentication. Nothing outside the VPC dials either one. `substrate_front_internal`
  (default **true**) now reserves `substrate-ip-internal` instead —
  `SHARED_LOADBALANCER_VIP` carved at host 21 of the front's `/24`, never with
  `internal-load-balancer-allow-global-access` — and keeps the hostname, which the operator
  resolves to that VIP themselves: this root publishes no Cloud DNS record and creates no
  Cloud DNS zone for the front, on either branch. `address_type` is immutable, so
  the plan **releases** the public address rather than converting it; that makes the switch
  a cutover, and it is why the change ships with an interlock rather than a rehearsal.
  Two things go with the port-80 listener. The `Certificate` is **not created at all**:
  HTTP-01 has no reachable listener, and DNS-01 would need a Cloud DNS zone for cert-manager
  to write the challenge into, so the TLS Secret `substrate-server-external-tls` in
  `ate-system` is operator-owned and renewal is manual. (The Secret cert-manager issued today
  carries no `ownerReferences`, so destroying the `Certificate` leaves it serving until its own
  expiry rather than dropping the front on the apply.) And
  `local.acme_solver_parent_refs` drops
  `substrate-ingress`, because that list also feeds `letsencrypt-prod` and leaving a dead
  parent would have broken the **agentgateway** certificate instead. On the app side,
  `substrate_vpc_egress_enabled` puts all three `SUBSTRATE_URL` callers — orchestrator,
  provisioner, admin — on Direct VPC egress; the plan refuses it without a network and
  subnet rather than deploying a service that parks at `RUNNING`. The token-minting
  Role/RoleBinding are decoupled from `substrate_control_plane_public` (that flag gates one
  path-prefixed route; the Job mints through the other, so flipping it had been deleting a
  grant underneath a workload that still ran) and the flag itself **stays true** on this
  deployment: `Service api` is headless, serves TLS, and has no `BackendTLSPolicy`, so no
  in-cluster path exists to replace it with. CI threads
  `SUBSTRATE_FRONT_INTERNAL` / `_HOST` / `_DNS_TLS_READY` with no fallback,
  and the `substrate-control-plane` preflight reads the TLS Secret the interlock asserts —
  the one half of the manual prerequisite a cluster can actually answer. The steps no apply
  can satisfy — pointing the name at the VIP and supplying the certificate — are operator
  steps, guarded by `substrate_front_dns_tls_ready=false` by
  default. New `deploy/gcp/substrate-internal-front.test.js` (13 tests, including a heredoc
  `indent()` check that catches a mis-indented second annotation key `terraform validate`
  cannot see, and one that fails if any Cloud DNS resource or DNS-01 issuer returns);
  `docs/SUBSTRATE_INTERNAL_FRONT.md` is the as-built record of a design that
  assumed a service-account key, two applies, and one caller. **Not yet applied.**

## 2026-11-20

### Added

- **Workflow designer: explicit Save with database confirm.** The `#/workflows`
  toolbar gains a **Save** button that flushes the draft and waits for the
  gateway to accept the graph; the status chip now reads "Saved · in database"
  only after the server write settles. Auto-save stays as a device-local draft
  safety net.
- **Global component catalog endpoint** `GET /api/workflows/catalog`
  (`packages/shared-core/src/agent/global-catalog.js`): current rows of
  `go/harness/runtime-images.csv` plus the plugin/skill bundle catalogs. The
  designer's **Harness** dropdown is populated from it (cluster names first,
  then global runtime images), and the new **Plugins & skills** inspector
  section binds `kagentSpec.plugins`/`skills` from the catalog, pinned by
  digest.
- **Model family & model details populated from the served catalogs.** The
  family dropdown lists `registry/model-families.json` and the new **Model**
  dropdown the `llm-presets.json` presets that family claims (via its
  `providers`). Nodes persist `model`, which `renderAgentCrd` passes to the
  Agent CR template.
- **Publish pipeline tags packs with AgentCard types and mirrors them to
  Firestore.** `registry/agent-card-tags.json` records which agent card kinds
  surface each pack; `scripts/seed-plugin-catalog.js --store` merges the tags
  onto every mirrored record, and the `stamp` jobs of
  `build-plugin-images.yml` / `build-skill-images.yml` now run the mirror
  against Firestore (Workload Identity) right after the digest-stamp commit.

### Changed

- **Model families are a file the service reads, not a constant in code.**
  `packages/shared-core/src/agent/registry/model-families.json` is now the
  single source of truth for a family's id, label, icon, which `llm-presets`
  providers it claims and its order; `agent/model-families.js` loads it and
  `GET /api/workflows/catalog` serves it. The four duplicated arrays
  (`MODEL_FAMILIES` in `workflow/model.js` and its browser mirror,
  `PRESET_FAMILIES`, `MODEL_FAMILY_ICONS`) are deleted — adding or renaming a
  family is one JSON row and a deploy. `registry/model-families.test.js` gates
  the file: unique DNS-shaped ids, every preset provider claimed by exactly one
  family, icons that exist in `public/js/icons.js`. Validation stays permissive
  for an unknown-but-well-formed family id, so deleting a row never rewrites
  `modelFamily` out of the graphs that still use it, and a family marked
  `enabled: false` leaves new selections while still rendering its label on the
  nodes that hold it.
- **The designer opens with the catalog in hand.** `renderWorkflows` awaits the
  component catalog alongside the graph read, so the first canvas paint already
  labels a node's model family the way the registry does instead of showing the
  bare id until the next edit. Picking a family now also redraws the inspector,
  which is what fills the dependent Model dropdown, and a catalog read that
  fails says so beside the family field with a **Read the catalog again** button
  instead of quietly showing an empty list.

### Fixed

- **The Firestore pack mirror no longer hangs the publish job to a timeout.**
  The stamp jobs of `build-plugin-images.yml` / `build-skill-images.yml` printed
  `firestore plugins: 9 record(s), 9 changed` and then sat until the job's
  10-minute timeout cancelled the run: `write()` persists in the background and
  the store keeps `onSnapshot` listeners open, so nothing told the exiting
  process its handles were still alive. The Firestore backend now has
  `close()` — await the commits still in flight, drop the listeners, terminate
  the client — `store.closeStore()` exposes it and
  `scripts/seed-plugin-catalog.js --store` awaits it, so the mirror finishes in
  seconds and its writes are known-durable before the process leaves.

## 2026-11-18

### Removed

- **The code-docs pre-commit gate is gone.** `.githooks/pre-commit` (the
  drift check that regenerated `docs/code-graph/` and blocked commits) is
  deleted and `docs/code-graph/` is now gitignored — the map is local-only
  output of `npm run docs:code`. `.githooks/post-commit` still refreshes the
  local query indexes in the background.
- **The pipeline deploy stage is retired with the Cloud Run deployer.**
  `services/deployer` and `deploy/gcp/Dockerfile.deployer` are deleted, along
  with the `pipeline-deployer` Cloud Run service, its service account and IAM
  bindings, the deploy command/result Pub/Sub topics and subscriptions, the
  `pipeline_deployment_enabled` / `pipeline_deploy*_topic` Terraform variables,
  the deployer CI build steps and the per-tenant deployer provisioning. The
  durable pipeline now runs **plan → code → test** and closes the run as
  succeeded after test.
  - New runs that request the deploy stage are rejected at gateway admission
    and at orchestrator preflight with `410 pipeline_deploy_retired`; a legacy
    run that reaches the deploy transition is closed as succeeded without
    dispatching anything (`repository.retireDeployStage`).
  - **Release note:** terraform destroys the deployer service, its Pub/Sub
    channels and IAM on the next apply; any organization approval awaiting a
    deploy will simply close its run after test.

### Fixed

- **The substrate front binds its reserved static IP instead of sitting at
  `<pending>` forever.** The GKE L4 annotation
  `networking.gke.io/load-balancer-ip-addresses` was fed the address **value**,
  but GKE forwards that string into the forwarding rule's `address` field, which
  validates against an address-*name* regex — an IP literal is a 400, so the rule
  is never created. Envoy's data-plane Service
  (`envoy-gateway-system/envoy-ate-system-substrate-ingress-…`) stayed at
  `EXTERNAL-IP <pending>` with `Gateway Programmed=False / AddressNotAssigned`
  while DNS, the issued certificate and both data-plane pods all read healthy, so
  every signal this repo had ever checked said "up". The annotation now takes
  `google_compute_address.*.name` (and keeps the deprecated `loadBalancerIP` on
  `.address`, because the two fields want different forms of the same address);
  `agentgateway.tf` carried the same latent bug and is fixed with it, dark.
  Capacity was never the blocker — the `substrate-ip` address is EXTERNAL and
  `RESERVED` in `asia-south1` (unbound only because nothing could bind it), and
  the A record already points at it, so no DNS step is involved. New contract test
  `deploy/gcp/substrate-ingress-config.test.js` pins name-vs-value in both files.
- **The ateapi control-plane route points at a Service that exists.** The
  defaults were `substrate_ateapi_service = "ateapi"` and
  `substrate_ateapi_port = 8443`; `ate-setup` v1.0.0 creates `api` with `grpc`
  on 443 and `exchange` on 8445, and there is no 8443 in the namespace. So the
  published `substrate-ingress.…` hostname has never been able to carry the
  Control API — `ResolvedRefs=False / BackendNotFound` is the only condition
  that says so, and nothing checked it. Both defaults are corrected, with the
  Service name tied to the bearer audience (`api.ate-system.svc`) in the
  description and pinned across `substrate.tf`,
  `deploy/gcp/terraform/substrate_token.tf` and
  `.github/workflows/substrate-token-rotate.yml` by the same new test, because
  a third spelling would produce a token the cluster refuses.
  - **This fixes routing, not reachability.** The `api` backend serves TLS from
    `/run/servicedns.podcert.ate.dev/credential-bundle.pem`, and no
    `BackendTLSPolicy` exists in this repo, so the corrected route now resolves
    and then fails the cleartext dial — it does not hand out an unauthenticated
    control plane. The remaining gaps (podcert CA + `BackendTLSPolicy`, the
    anonymous `grpc-status` probe that must answer 16) are tracked in
    `docs/SUBSTRATE_STATUS.md` pending 2.
- **The orchestrator image contains `@software-factory/shared`, so it can boot.** #283
  retired the Cloud Run planner and absorbed its HTTP surface into
  `services/orchestrator/src/agent-surface.js`, mounted from `app.js`, and added
  `"@software-factory/shared": "*"` to `services/orchestrator/package.json` — but left
  `deploy/gcp/Dockerfile.orchestrator` packaging only `packages/shared-core/`.
  The image therefore built green and died at the first shared require
  (`Cannot find module '@software-factory/shared/agent/pipeline-stage-service'`,
  `agent-surface.js:15`), because `npm ci --workspace=…` never resolves local
  `require()`s and no test boots the image. Cloud Run marked the revision
  `HealthCheckContainerError`, and since Terraform was *creating*
  `pipeline-orchestrator` there was no earlier revision to fall back on: the
  service came up with no URL at all. The build now copies `packages/shared/`
  and selects `--workspace=@software-factory/shared` so the library's own dependencies
  install, not just its symlink.
  - **This is a deliberate change to the image's dependency surface, not an
    incident hotfix.** The old header claimed the orchestrator "must never
    acquire the heavy agent SDK dependency tree or provider credentials". The
    first half no longer holds — the agent surface lives here now, so the agent
    library ships with it. The half that matters is unchanged and is now
    enforced by the environment rather than by the file list: the orchestrator
    holds no provider credential, it sends the egress sentinel and the proxy
    sidecar / model gateway resolves the real key.
  - **Release note:** merging rebuilds the orchestrator (the `orchestrator`
    filter covers `deploy/gcp/Dockerfile.orchestrator`), and the resulting apply
    rolls the revision. Confirm with
    `gcloud run services describe pipeline-orchestrator --project <project> --region asia-south1 --format 'value(status.url)'`
    — an empty URL means it is still dead. The substrate control-plane variables
    are a separate question: with `SUBSTRATE_URL` pointing at an address that
    does not answer, a healthy orchestrator boots and then refuses every run.

- **The deploy workflow publishes the two FlexPrice key versions instead of only
  demanding them.** `flexprice-api-key-ingest` existed in Secret Manager with
  **zero versions**, and `billing_service.tf` binds both planes into the billing
  container unconditionally, so the run that got past #295 died in
  `Verify FlexPrice secret versions` — correctly, since the alternative was
  Cloud Run refusing the revision mid-apply after other resources had already
  changed. The two names are now converged by `seed_secret` in the staging step
  from the `FLEXPRICE_API_KEY_INGEST` / `FLEXPRICE_API_KEY_MONEY` repository
  secrets, like `CASHFREE_APP_ID` before them: an unset secret with no published
  version still fails closed (a minted-random third-party key is permanently
  invalid, so there is no `allow-random` here), an existing matching version is
  left alone, and the pre-apply check remains as the last gate for a version an
  operator published by hand or later disabled.
  - **Release note:** set `FLEXPRICE_API_KEY_INGEST` once
    (`gh secret set FLEXPRICE_API_KEY_INGEST`) with the ingest-plane key minted in
    the FlexPrice environment. The money plane already has an enabled version, so
    nothing changes for it.
- **`local.billing_flexprice_secrets` names the two FlexPrice secret containers
  instead of indexing them through state.** It read
  `google_secret_manager_secret.flexprice["flexprice-api-key-ingest"].secret_id`,
  and a resource reference outside a plan's target scope is answered from state.
  The containers are not in state — **#278 has never been applied**, because
  every deploy since then died in the secret-staging step — so the collection
  rendered as *object with no attributes* and `Deploy to GCP` failed with
  `Error: Invalid index` on `billing_service.tf:96-97` in both the targeted
  staging plan and the `-refresh-only` record of #278's billing `moved` blocks.
  That was a deadlock, not a guard: both calls run *before* the apply step that
  would create the containers. A secret name is a constant, so it is spelled as
  one — the value `secret_id` returns, byte-identical to what the revision
  carried, and the same short-name form the working Cashfree entries use.
  Ordering and management are untouched: `billing_flexprice_accessor` still
  iterates the real collection and both the billing service and the billing Job
  `depends_on` it, and the workflow still refuses to run until each key has an
  enabled version.
  - **Release note:** the plan output changes, so the next apply creates #278's
    whole outstanding set (the FlexPrice containers, the billing Job/scheduler
    rename, the schedulers and their IAM). That is the deployment #278 describes;
    review the plan before approving it.
- **The Deploy to GCP secret-staging step no longer plans the whole stack, and
  no longer applies at all.** It ran an un-targeted `terraform plan` with only
  six of the ~45 deploy variables, so every other variable fell back to its
  default: the job died on the email service's `email_public_app_url`
  precondition (skipping the real apply) and the log showed a phantom
  `Plan: 33 to add, 14 to change, 38 to destroy` — including a Firestore
  replace, the One Tap client-id secret and the `platform.archagentix.com`
  hosting domain. None of it was the deployment plan: the six repository
  variables involved all hold the correct values. The step is now a **targeted
  plan** of the six secret addresses, so a merge cannot mutate production from
  there; an operator applies. A `moved` block that has never been recorded — the
  billing Cloud Run Job / scheduler rename from #278, pending ever since because
  every deploy died in this step before reaching the apply — blocks even a
  targeted plan, so the step records it with `terraform apply -refresh-only`,
  the one apply that rewrites state addresses and cannot create, change or
  delete a resource, then retries the plan once. If that still fails, the step
  stops with the command an operator has to run.
- **Three production resources now refuse a destroy planned by a cleared repo
  variable** (`prevent_destroy`): `google_firestore_database.default` (an
  immutable `location_id` mismatch would drop the database from state),
  `google_secret_manager_secret.google_one_tap_client_id` and
  `google_firebase_hosting_custom_domain.default`. The `try(..., "dummy")`
  placeholder on the FlexPrice secret references is gone — it converted a
  plan-time error into a Cloud Run revision that mounts a nonexistent secret.
- **Release note:** a deliberate Firestore region move, One Tap shutdown or
  domain unmap now needs the lifecycle flag flipped or a `terraform state rm`
  first; the CI job cannot do it by leaving a repository variable empty.

## 2026-11-17

### Removed

- **Cloud Run agent harness retired — Agent Substrate is the only execution
  pattern.** `resolveAgentPattern()` no longer honors `agentPattern='cloudrun'`
  (legacy values coerce to `substrate`). The planner, coder and tester Cloud Run
  services are deleted along with their Dockerfiles, the coder-worker Cloud Run
  Job, their Pub/Sub topics, Artifact Registry repos, IAM bindings and CI build
  jobs. The planner's browser-facing surface (`/api/agent/*`, `/api/coder/*`,
  settings, projects, issues, roles, observability) moved to the orchestrator's
  agent surface (`services/orchestrator/src/agent-server.js`); the gateway now
  proxies everything there.
  - **Release note:** any environment still relying on `CODER_ROLE=worker` queue
    polling must have migrated to substrate before deploying this — the worker
    Job, `CODER_JOB_*`/`CODER_TOPIC`/`TESTER_IMAGE` wiring and the planner/coder
    queue pop/publish helpers are gone with no fallback.
  - `POST/GET /api/coder/monitor` is retired and answers
    `410 coder_monitor_retired`; the board's coder monitor loop was deleted.
- `deploy/gcp/Dockerfile.planner` → `Dockerfile.substrate-actor` (the actor
  image, `SUBSTRATE_ACTOR_MODE=true`, entry
  `services/orchestrator/src/substrate-actor-entry.js`); `Dockerfile.coder` and
  `Dockerfile.tester` deleted. `substrate_planner_image` still pins the actor
  image digest, now built from the actor Dockerfile.

### Changed

- Substrate control env placement: the **orchestrator** gets the full
  control-plane + actor-callback pair, the provisioner the control plane only,
  and the deployer and every other workload nothing. The `run.invoker` binding
  for the substrate actor identity moved from the planner to the orchestrator.
- Per-tenant provisioning no longer stands up `pl-`/`cc-`/`cw-`/`pt-` agent
  services; actors run in the shared substrate with per-tenant
  `SUBSTRATE_ORG_ID` / `SUBSTRATE_WORKER_POOL` (`naming.substrateActor`).

## 2026-08-11

A dependency-modernization pass: reviewed every workspace's dependencies and
executed the upgrades it surfaced, landing as focused PRs (numbers in
parentheses). Verified end-to-end on Node 22 — 698 unit tests, Firestore v8 +
Pub/Sub v6 against Docker emulators, and Cloud Run v4 / Scheduler v6 / Secret
Manager v7 / firebase-admin v14 read-only against real GCP.

### Changed

- **Node runtime baseline 20 → 22** (#94) — the latest Google Cloud SDK,
  `google-auth-library`, and `firebase-admin` majors all require Node ≥ 22.
  Raised `engines.node` across root + `@software-factory/shared` + every Node service,
  repinned the `deploy/gcp` Docker base images (`node:20-alpine` →
  `node:22-alpine`, multi-arch digest), CI runners, and the cloudbuild
  SPA-obfuscation step. The `adlc` CLI intentionally stays **Node 18+** (a
  standalone distributable that only bundles `shared/config`).
- **Google Cloud SDK + auth majors** (#96) — in `@software-factory/shared`:
  `@google-cloud/run` 1→4, `@google-cloud/pubsub` 4→6, `@google-cloud/scheduler`
  4→6, and `google-auth-library` 9→11. Also **declared `google-auth-library`
  explicitly** in gateway/proxy/provisioner, which had been requiring it as a
  phantom transitive dep (they were resolving an old v9 while shared used v11).
- **Firestore data layer** (#97) — `@google-cloud/firestore` 7→8
  (`@software-factory/shared`) and `firebase-admin` 13→14 (`@software-factory/gateway`), bumped
  together since `firebase-admin` bundles Firestore, so the tree carries a single
  Firestore major. No code changes (stable core Firestore + modular
  `firebase-admin/app`+`/auth` APIs).
- **In-range dependency refresh** (#94) — LangChain / deepagents / Anthropic
  Agent SDK / Codex SDK / Playwright moved to their latest caret-compatible
  versions (lockfile only). `langsmith` held at 0.7.x (capped by the `deepagents`
  peer dependency).
- **Lighthouse-focused frontend loading** — the Agent route now ships an
  inline-critical static LCP scaffold, hydrates it in place, and lazy-loads
  route-specific JavaScript and CSS. Firebase, Google One Tap, and network-backed
  locale discovery are deferred off the critical path; bodyless GETs no longer
  add `Content-Type` or trigger avoidable CORS preflights. Production obfuscation
  now defaults to the lighter preset, SPA cache headers were corrected, and
  unit/e2e coverage protects initial paint, lazy routing, and dynamic imports.
- **ADLC search and AI discovery** — expanded ADLC as Agentic Development Life
  Cycle in visible and structured content, added canonical/search/social
  metadata, valid `robots.txt` + `sitemap.xml`, and concise/full `llms.txt`
  resources with explicit OpenAI, Anthropic, Google, and Perplexity crawler
  policy. The Agent hero now includes an accessible compact launcher that opens
  each assistant and copies an authoritative, source-linked ADLC prompt.

### Fixed

- **`google-auth-library` v11 silently dropped the S2S OIDC token** (#96) — v10+
  returns a WHATWG `Headers` object from `getRequestHeaders()`, so
  `headers.Authorization` read `undefined` (the egress proxy would fail closed
  with 5xx; the gateway and provisioner would lose IAM auth to internal
  services). Read via `Headers.get()` with a plain-object fallback at the three
  S2S call sites (gateway `service-client.js`, proxy `secrets-client.js`,
  provisioner `index.js`).
- **`node --test <dir>` hung the CI unit-test job on Node 22** (#94) — Node 22
  runs a directory argument as an entry module instead of globbing test files, so
  `services/gateway/src` resolved to `index.js` and booted the gateway server,
  hanging the job indefinitely. Switched the command to explicit `*.test.js`
  globs.

### Removed

- **Unused `@google-cloud/secret-manager`** (#102) — declared in
  `@software-factory/shared` but never imported anywhere (secret resolution flows through
  the settings service + KMS-encrypted vault + egress proxy, not this client).
  Dropped it plus 3 orphaned transitives; zero code impact.

### Infrastructure & Deploy

- All five `deploy/gcp` Docker images now build on `node:22-alpine` (digest
  pinned); CI (`checks.yml`, `deploy.yml`) and `cloudbuild.yaml` run on Node 22.
  `engines.node >= 22` on all runtime workspaces; the `adlc` CLI release keeps
  its Node-20 runner and `--target=node18` bundle.

## 2026-08-10

### Added

- **Sign in with Microsoft** — an optional **Continue with Microsoft** button
  (`signInWithPopup(new OAuthProvider('microsoft.com'))`) alongside Google. Both
  providers federate into the same Firebase session, so the gateway/Python token
  verification is unchanged. Each provider is availability-gated by a flag in
  `/api/auth/config` (`AUTH_GOOGLE_ENABLED`, default on; `AUTH_MICROSOFT_ENABLED`,
  default off) with an optional `MICROSOFT_TENANT`/`AZURE_TENANT_ID`; when both are
  on the card shows Google first, Microsoft below. The Azure client secret stays
  in the Firebase console (never in env). See `docs/ACCESS_MODEL.md`.

## 2026-08-08

A large multi-part release: the organization/access model, a new agent harness,
a hierarchical settings service, a skills registry, an SSE refactor, and
supporting CI/infra. Delivered as focused PRs (numbers in parentheses).

### Added

- **Antigravity SDK harness** (#57) — a fourth agent harness alongside DeepAgent,
  OpenAI Codex SDK, and Anthropic Claude Agent SDK. Registered in
  `agent/runtimes.js` and backed by `@google/genai` (Gemini) — the `interactions`
  managed-agent API with a `generateContent` fallback (there is no npm
  `google-antigravity` package). Adds a matching `antigravity` LLM provider so
  the harness is not downgraded, and exposes it in the Settings + Workflows UI.
- **Hierarchical settings-policy service** (#60) — a new internal, IAM-gated
  FastAPI + Firestore microservice (`services/settings`) storing org → project →
  user **include/exclude** policy over four domains (Harness, Tools, Skills,
  Plugins). A cascade resolver enforces that excluding an item at a higher scope
  blocks it for every lower scope; a lower scope can only narrow. Reached through
  the gateway at `/api/settings-policy/*` (dual-token S2S; `/me` is auth-only).
  Ships a settings-policy UI.
- **Provider keys as per-scope settings** (#65) — `GEMINI_API_KEY` (and provider
  keys generally) can be configured per org/project/user as a **masked,
  write-only** value. Browser responses only reveal `{ set: bool }`; the
  plaintext is served solely over an IAM-gated internal endpoint that the gateway
  refuses to proxy. The Antigravity harness resolves its key from the effective
  settings, falling back to the `GEMINI_API_KEY` env/store.
- **Settings-policy enforcement at agent build** (#65) — `agent/framework.js` and
  `agent/runtimes.js` prune tools/skills and downgrade an excluded harness
  according to the resolved effective policy (fail-open when no scope is present,
  e.g. local single-user).
- **Three-tier access model** (#50) — anonymous read-only + basic RAG →
  authenticated org-less **personal projects** → organization member. Verified
  Firebase users are JIT-provisioned as org-less. Documented in
  `docs/ACCESS_MODEL.md`.
- **Google One Tap sign-in** (#50, #52) — Google Identity Services One Tap
  exchanged into a Firebase session via `signInWithCredential` (nonce-bound),
  with the popup as a fallback. The public OAuth client id is served via
  `/api/auth/config` and managed in Secret Manager by Terraform.
- **Organization management service** (#48) — the vendored FastAPI service ported
  from Postgres/SQLAlchemy to Firestore (Organizations → Projects → Tasks with
  RBAC), deployed as an internal, IAM-gated Cloud Run service behind the gateway.
- **Personal projects** (#50) — single-owner, org-less projects at
  `users/{uid}/projects/{id}`; adding collaborators requires creating an
  organization first.
- **Skills registry on GCS** (#56, #62) — versioned skill bundles + a manifest in
  a Terraform-created GCS bucket, a `publish-skills.yml` CI workflow, and a
  version-pinned install path (`SKILLS_ROOT`/`SKILLS_VERSION`) via a read-only
  gcsfuse mount so multiple versions coexist (mount currently gated off — see
  Known limitations).
- **RubricMiddleware** (#31) — a deepagents rubric completion-review contract
  applied uniformly across all four SDK harnesses (checklist + grade→revise loop;
  opt-in, fail-open).
- **Stacked PRs for dependent coder tasks** (#29) — a dependent coder task stacks
  its PR on an unmerged blocker branch and is auto-retargeted to `main` once the
  blocker merges (`stackLinks` store + `agent/stack-reconcile`).
- **CI Checks workflow** (#54, #55) — `.github/workflows/checks.yml` runs the Node
  unit tests, Playwright e2e, and the org + settings pytest suites on every PR and
  push to `main`. Added org/personal-project and full org-flow e2e specs.

### Changed

- **"Local Models" → "BYoM" (Bring Your Own Model)** (#59) — full rename and key
  migration (`localLlm*` → `byom*`; deployment tier `local` → `byom`), folding
  Hugging Face's hosted router into BYoM. Includes a backward-compatible store
  migration so existing data keeps working.
- **Frontend polling replaced by SSE** (#58) — a global workspace SSE channel now
  streams agent status / jobs / coder / gate updates; the three 5-second polling
  loops were removed (local display timers and one-shot seed loads retained).

### Fixed

- npm lockfile out of sync with the `@software-factory/cli` workspace, which broke every
  Docker image build (#51).
- org service `Dockerfile` ran `pip install .` before copying the source (#53).
- Terraform-managed seeding of `org-jwt-secret` and the One Tap client id (#52);
  the settings-service JWT secret is likewise auto-seeded via `random_password`.
- Skills gcsfuse mount gated off after it broke coder-control startup (#64).
- e2e stabilization: SSE isolation and rewrites of tests coupled to the removed
  polling (#61, #63); rubric/runtimes test parse fix (#31).

### Infrastructure & Deploy

- New internal Cloud Run services (org, settings) reached only through the gateway
  (Google OIDC S2S + IAM; no public invoker). Terraform-managed JWT secrets
  (auto-seeded via `random_password`, no manual step). Path-filtered CD so a merge
  rolls only what changed. Skills GCS bucket + least-privilege IAM created by
  Terraform.

### Known limitations / deferred

- **Skills gcsfuse mount** is gated off (`skills_mount_enabled = false`): mounting
  the read-only GCS volume under the gen2 execution environment fails
  coder-control's startup probe. Enabling it needs a validated coder-control
  gen2/fuse startup, an initially-published bucket version, and a
  `resolveSkillsSrc` empty-mount fallback. The bucket is created; services use the
  image's vendored skills meanwhile (no regression).
- **Gemini key + policy enforcement on the async Pub/Sub planner/coder path**:
  `ctx` is not yet populated there (those jobs run without a live user token, and
  pushing a plaintext key through Pub/Sub would be a secrets-in-transit
  regression). That path defaults to allow-all + `GEMINI_API_KEY` env fallback; a
  token-bearing/S2S act-as path activates it later.
