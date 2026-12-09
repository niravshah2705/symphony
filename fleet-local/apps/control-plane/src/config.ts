// Runtime configuration. Every credential arrives via environment (mounted from
// k8s Secrets in deploy/bff); nothing secret is baked into the repo. Defaults
// point at the in-cluster service DNS of the kind cluster `flexprice-local`.

import { BYO_RUNTIMES, byoDialsTenantLitellm, DIGEST_PIN, parseModelCatalog, withByoCatalog, withClaudeHitlCatalog, type ByoRuntime } from '@fleet-local/shared';
import { MAX_MODEL_ID_LENGTH, SHARED_NAMESPACE } from './onboarding/names.ts';
import type { ByoRuntimeSpec } from './onboarding/tenant-values.ts';
import { parseRole, parseSweepMode } from './roles.ts';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

function opt(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

// A BYO runtime image reference, refused unless it is digest-pinned: the kagent Harness
// CRD rejects a tag, and it does so at apply time, after onboarding has mutated the tenant.
function byoImage(env: string): string {
  const image = opt(env, '');
  if (image && !DIGEST_PIN.test(image)) {
    throw new Error(`${env} must be pinned by @sha256 digest — the kagent Harness CRD rejects tags`);
  }
  return image;
}

// One entry per BYO runtime, in BYO_RUNTIMES order. Iterating the shared list is the
// point: a runtime added there arrives configured here, whereas the previous per-runtime
// literals meant a new catalog row could exist with no image env to bind it to, and the
// omission only surfaced as a picker row that never rendered an agent.
//
// Empty image ⇒ no harness/agent is rendered for that runtime anywhere, so a deployment
// without the digest-pinned image cannot produce a dead agent.
const byoRuntimes = {} as Record<ByoRuntime, ByoRuntimeSpec>;
for (const runtime of BYO_RUNTIMES) {
  const upper = runtime.toUpperCase();
  const image = byoImage(`${upper}_RUNTIME_IMAGE`);
  // Every published runtime image puts its adapter at /usr/local/bin/<runtime>-runtime
  // (the ENTRYPOINT of go/harness/<runtime>/Dockerfile), so the default is derived.
  byoRuntimes[runtime] = {
    image,
    command: opt(`${upper}_ADAPTER_COMMAND`, `/usr/local/bin/${runtime}-runtime`),
    // The env names the pinned CLI reads for the model endpoint. A runtime that dials a
    // vendor cloud has none: qoder builds its own request to api.qoder.sh, so naming an
    // env it never consults would claim a credential path that does not exist. For the
    // LiteLLM-dialing runtimes these default to the OpenAI convention, and each pair is
    // unverified until a turn settles through that image — a name the CLI ignores fails
    // as an auth error from the vendor, not as a render error.
    modelKeyEnv: byoDialsTenantLitellm(runtime) ? opt(`${upper}_MODEL_KEY_ENV`, 'OPENAI_API_KEY') : '',
    modelBaseUrlEnv: byoDialsTenantLitellm(runtime) ? opt(`${upper}_MODEL_BASE_URL_ENV`, 'OPENAI_BASE_URL') : '',
  };
}

// The catalog only needs the image half of that table: withByoCatalog appends a row for a
// runtime whose image is set and skips the rest.
const byoImages = Object.fromEntries(BYO_RUNTIMES.map((runtime) => [runtime, byoRuntimes[runtime].image])) as Record<
  ByoRuntime,
  string
>;

// `custom-claude` is an opt-in Harness: this repo's claude-runtime image, newer than the one
// the kagent release ships. Empty — the default — renders no such Harness, so no Agent can
// bind it. The approvals row does not need it: it rides the release's own `claude` Harness,
// which carries the same pending-turn journal.
//
// The version coupling is why this stays an operator decision instead of a repin. The
// controller writes `expected_claude_version` into the bootstrap descriptor and the runtime
// exits at boot unless the Claude CLI inside the image equals it — a failure that looks
// nothing like a version error from outside, because the actor never serves /readyz and the
// Agent simply loops in ActorTemplateRetrying. kagent 1.0.0 pins 2.1.285 while
// go/harness/runtime-images.csv publishes 2.1.334, so a published digest only boots next to
// the kagent release it was built against.
const customClaudeImage = opt('CUSTOM_CLAUDE_IMAGE', '');

// A pause that expires instantly would answer a human's question before anybody read it, and
// one that never expires strands the task; so a value that is not a positive number means
// "the default", never "the number you typed". The sweep's denial and the card's countdown
// both read this one clamp, which is what keeps them the same instant.
const DEFAULT_HITL_TIMEOUT_MINUTES = 15;
const clampHitlTimeout = (raw: string): number => {
  const minutes = Number(raw);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_HITL_TIMEOUT_MINUTES;
};

// claude-mem is one switch (the URL) and it must not be half-on: the URL points at the
// guard sidecar, which answers 401 to anything it cannot verify. This process only mints
// the tokens that guard accepts, so a key that does not match the memory pod's never shows
// an error here — it looks exactly like an empty memory store, because both the harness-side
// recall tools and the hooks' capture fail closed. Refuse to boot instead.
const claudeMemUrl = opt('CLAUDE_MEM_URL', '');
const claudeMemGuardSecret = opt('CLAUDE_MEM_GUARD_SECRET', '');
if (claudeMemUrl && claudeMemGuardSecret.length < 32) {
  throw new Error('CLAUDE_MEM_GUARD_SECRET (at least 32 characters) is required when CLAUDE_MEM_URL is set — it is the key the claude-mem guard verifies caller tokens with');
}

export const config = {
  port: Number(opt('PORT', '8080')),
  host: opt('HOST', '0.0.0.0'),
  publicOrigin: opt('PUBLIC_ORIGIN', 'https://app.fleet.dev'),
  spaRoot: opt('SPA_ROOT', ''),

  // Which of the three shapes this process is (see roles.ts). `all` is today's behaviour,
  // so an unset variable leaves a running deployment byte-identical to before.
  role: parseRole(opt('FLEET_ROLE', 'all')),
  // The in-cluster provisioner an `edge` delegates helm/kubectl to. Both default empty
  // because only role=edge reads them, and it refuses to boot without them (bottom of this
  // file) — discovering a missing delegate halfway through a tenant onboarding leaves a
  // half-rendered release behind.
  provisionerUrl: opt('FLEET_PROVISIONER_URL', ''),
  provisionerToken: opt('FLEET_PROVISIONER_TOKEN', ''),
  // The wallet-allowance route's own bearer, read by the LiteLLM usage guardrail on every
  // model call. It is a DIFFERENT secret on purpose: FLEET_PROVISIONER_TOKEN also opens
  // /internal/cluster/exec, which runs kubectl and helm, and the caller here is a pod that
  // model-generated code can reach — reusing it would hand every agent in the fleet the
  // cluster-admin verbs that token carries. Empty is a valid, inert state: the route then
  // refuses every caller rather than falling back to the provisioner token.
  usageGateToken: opt('FLEET_USAGE_GATE_TOKEN', ''),
  // A delegated call must outlast the `kubectl wait --timeout` it carries, or the edge
  // aborts a helm upgrade that the provisioner goes on to succeed at — which is worse than
  // a failure, because the release exists and the onboarding step reports that it does not.
  provisionerTimeoutMs: Number(opt('FLEET_PROVISIONER_TIMEOUT_MS', '300000')),

  // fleet_control lives on the shared flexprice postgres (db created in P0).
  databaseUrl: req('FLEET_DATABASE_URL'),

  // Google ID-token verification (the Web client reused from the frontend).
  googleClientId: req('GOOGLE_CLIENT_ID'),
  googleIssuer: 'https://accounts.google.com',
  // The GCP/Firebase project whose ID tokens the edge ALSO accepts. The platform
  // workspace (platform.archagentix.com) authenticates via Firebase and sends
  // `Authorization: Bearer <firebase id token>`; a hosted edge surfaced as a platform
  // page must accept it, not only a raw Google ID token. Empty keeps the whole Firebase
  // verification path dead code, so role=all / kind is byte-identical to before.
  // It is an STS project id (issuer https://securetoken.google.com/<id>, audience <id>),
  // never the Firebase web config — hence FLEET_AUTH_PROJECT_ID, not a FIREBASE_* name.
  authProjectId: opt('FLEET_AUTH_PROJECT_ID', ''),
  // Browser origins allowed to call this API cross-origin (the platform page dialing the
  // edge on *.run.app). Empty ⇒ strictly same-origin, exactly as before: no CORS layer.
  // This is a PUBLIC audience list, not a credential, so it is a plain env like
  // googleClientId rather than a mounted Secret.
  allowedOrigins: splitList(opt('FLEET_ALLOWED_ORIGINS', '')),
  sessionSecret: req('FLEET_SESSION_SECRET'),
  sessionCookie: '_fleet_sess',
  sessionTtlSeconds: 60 * 60 * 12,

  // claude-mem (fleet-local only): the in-cluster memory service. Empty disables the whole
  // feature — the tenant chart renders no claude-mem RemoteMCPServer and no capture env or
  // egress grant — so an unset flag leaves the render byte-identical to before. When set, it
  // is the streamable-HTTP MCP endpoint of the claude-mem GUARD (see
  // deploy/claude-mem/claude-mem.yaml), including the /mcp path, e.g.
  // http://claude-mem.claude-mem.svc.cluster.local:3124/mcp — the guard port, never
  // supergateway's 3123. Its HOST:PORT is also what the hook env is derived from, so one URL
  // serves recall and capture and one key authenticates both.
  claudeMemUrl,
  // Per-project memory scoping. One org's memory must never surface in another's,
  // so the claude-mem project key is namespaced by the tenant's own ids.
  claudeMemProjectPrefix: opt('CLAUDE_MEM_PROJECT_PREFIX', 'fleet'),
  // HS256 key for the guard sidecar in front of that URL (deploy/claude-mem/guard.mjs).
  // claude-mem takes `project` from the CALLER, so this key is what converts the
  // project prefix from a convention into a server-side rule: the guard derives the
  // pinned project from a verified token and rewrites the argument, so neither a
  // harness nor a prompt can opt out. Same value as the memory pod's Secret.
  claudeMemGuardSecret,
  claudeMemGuardIssuer: opt('CLAUDE_MEM_GUARD_ISSUER', 'fleet-local-claude-mem'),
  claudeMemGuardAudience: opt('CLAUDE_MEM_GUARD_AUDIENCE', 'claude-mem-mcp'),
  // Tenant binding token lifetime. The value is baked into the tenant Secret and
  // presented by the egress gateway on every MCP call and every hook delivery, so it must
  // outlive a run, not a turn; re-running onboarding or scripts/fixes/t26 re-mints it. When
  // it lapses, the harness-side memory tools and the claude-mem hooks both fail closed.
  claudeMemTenantTokenTtlSeconds: Number(opt('CLAUDE_MEM_TENANT_TOKEN_TTL_SECONDS', '31536000')),

  // kagent controller (trusted-proxy auth; NetworkPolicy on :8083 is load-bearing).
  kagentControllerUrl: opt('KAGENT_CONTROLLER_URL', 'http://kagent-controller.kagent.svc.cluster.local:8083'),

  // LiteLLM admin + model gateway.
  litellmUrl: opt('LITELLM_URL', 'http://litellm.litellm.svc.cluster.local:4000'),
  litellmMasterKey: req('LITELLM_MASTER_KEY'),

  // Flexprice billing API.
  flexpriceApiUrl: opt('FLEXPRICE_API_URL', 'http://flexprice-api.flexprice.svc.cluster.local'),
  flexpriceApiKey: req('FLEXPRICE_API_KEY'),
  flexpriceEnvironmentId: opt('FLEXPRICE_ENVIRONMENT_ID', ''),
  // The plan is resolved BY NAME on every onboarding (onboarding/steps/plan.ts); the
  // per-database plan id is minted by Flexprice, so no boot-config id is read any more —
  // FLEXPRICE_PLAN_ID in the ConfigMap now only serves scripts/fixes. Keep the default
  // byte-identical to deploy/flexprice/prices-plan.json .plan.name (pinned by a test).
  flexpricePlanName: opt('FLEXPRICE_PLAN_NAME', 'Software Factory Usage - Payg'),

  // Langfuse (unexposed; reached in-cluster).
  langfuseHost: opt('LANGFUSE_HOST', 'http://langfuse-web.langfuse.svc.cluster.local:3000'),
  langfusePublicKey: opt('LANGFUSE_PUBLIC_KEY', 'pk-lf-fleet-local'),
  langfuseSecretKey: req('LANGFUSE_SECRET_KEY'),

  // Observability.
  otlpEndpoint: opt('OTEL_EXPORTER_OTLP_ENDPOINT', 'http://opentelemetry-collector.otel-system.svc.cluster.local:4318'),
  prometheusUrl: opt('PROMETHEUS_URL', 'http://prometheus.otel-system.svc.cluster.local:9090'),

  // Onboarding / tenant defaults.
  substrateNamespace: opt('SUBSTRATE_NAMESPACE', 'ate-system'),
  // The namespace + WorkerPool that cluster setup provisions for every org created
  // without a dedicated pool (scripts/setup/s07b-shared-tenant.sh). The control plane
  // reads it to verify and to name objects; it never creates or deletes it.
  sharedNamespace: opt('FLEET_SHARED_NAMESPACE', SHARED_NAMESPACE),
  substrateChart: opt('SUBSTRATE_CHART', 'oci://ghcr.io/kagent-dev/substrate/helm/substrate'),
  substrateVersion: opt('SUBSTRATE_VERSION', '1.0.1'),
  workerImage: opt('WORKER_IMAGE', 'ghcr.io/kagent-dev/substrate/ateworker-gvisor:v1.0.0'),
  snapshotRoot: opt('SNAPSHOT_ROOT', 's3://ate-snapshots'),
  tenantChartPath: opt('TENANT_CHART_PATH', '/charts/kagent-tenant'),
  // The `custom-claude` Harness runs the claude adapter on a fleet-published
  // claude-runtime image instead of the release-bundled one. Pinned by @sha256
  // digest: the Harness CRD rejects tag references (see kagent-tenant validation).
  customClaudeImage,
  // The opening wallet grant. A top-up number reaches the Flexprice wallet, never a
  // LiteLLM `max_budget`, and the wallet is INR: 1 credit = ₹1, so ₹50 of opening
  // credit is the number it has always been. The old name said `Usd` while granting
  // rupees, which is how a currency step gets "fixed" into it later.
  defaultOrgTopupCredits: Number(opt('DEFAULT_ORG_TOPUP_CREDITS', '50')),
  // LiteLLM compares `spend` to `max_budget` numerically, and `spend` accrues AFTER
  // `litellm_settings.cost_margin_config` (`proxy/spend_tracking/spend_tracking_utils.py:851`),
  // so on a margin-configured gateway both are credits (1 credit = ₹1). 2,000 credits is
  // where the old `$20` cap bit: list price × 100 is exactly what the gateway now counts.
  // Carrying the `20` across unchanged would cap a project at ₹20 — 100× too early, and it
  // would fail as a 429 that looks like a model error.
  defaultProjectBudgetCredits: Number(opt('DEFAULT_PROJECT_BUDGET_CREDITS', '2000')),
  // A duration LiteLLM parses (`30d` = reset every 30 days), not money: the name stays
  // unitless on purpose so nobody reads it as a budget figure.
  budgetDuration: opt('DEFAULT_BUDGET_DURATION', '30d'),
  sweeperIntervalSeconds: Number(opt('SWEEPER_INTERVAL_SECONDS', '60')),
  // Where the three sweeps live. `interval` (the default) keeps them as timers in this process,
  // which is right for one instance; `job` moves them to Cloud Run Jobs started by Scheduler, and
  // this process starts none. The switch is derived from a single Terraform variable — the
  // schedule map — so interval and job cannot both be on, and an unset name here means today's
  // behaviour rather than a silent mode change on a redeploy.
  sweepMode: parseSweepMode(opt('FLEET_SWEEP_MODE', 'interval')),
  // P6 model catalog (id/label/litellm model per chat-selectable model).
  // Each BYO runtime appends itself only when its runtime image is configured.
  byo: byoRuntimes,
  // Env name (and tenant Secret key) carrying the org's Qoder token, which the
  // EgressPolicy substitutes into the Authorization header on each call. It is a
  // name we author, not a qodercli built-in; it is NOT the LiteLLM virtual key.
  // Under the job-token design below it holds the DERIVED `jt-...` token.
  qoderApiKeyEnv: opt('QODER_API_KEY_ENV', 'QODER_API_KEY'),
  // The tools an attended qoder turn parks for a person, in the CLI's own permission-rule shape.
  // This is QODER_ASK_TOOLS as the harness reads it (go/harness/qoder/config.ApplyEnvironment);
  // the harness default is the question tool alone, and naming a list here is how an operator adds
  // Bash or Write without rebuilding the image. An empty value is the escape hatch back to an
  // unattended run, where AskUserQuestion errors instead of waiting.
  qoderAskTools: splitList(opt('QODER_ASK_TOOLS', 'AskUserQuestion')),
  // Qoder authenticates a request two ways at once, and only one of them is a
  // header. The personal access token (`pt-...`) travels in the JSON *body* of
  // POST /api/v1/jobToken/exchange; the returned job token (`jt-...`, 24h) travels
  // as `Authorization: Bearer jt-...`. kagent substitutes headers only, so the
  // exchange runs here — outside the Actor — and the tenant Secret carries the
  // derived token. Verified against the pinned 1.1.92 bundle: with
  // QODER_JOB_TOKEN set to an inert placeholder and the gateway swapping in a real
  // jt, a model turn completes; with a bogus jt, /api/v1/userinfo returns
  // TOKEN_EXPIRE and the turn aborts.
  qoderPatSecretKey: opt('QODER_PAT_SECRET_KEY', 'QODER_PAT'),
  qoderRefreshSecretKey: opt('QODER_REFRESH_SECRET_KEY', 'QODER_REFRESH_TOKEN'),
  // Where the exchange lives, and the origins that carry a `Bearer jt-...`: the API
  // host (userinfo) plus the control host (region/endpoint election, metrics).
  qoderAuthBaseUrl: opt('QODER_AUTH_BASE_URL', 'https://openapi.qoder.sh'),
  qoderBearerOrigins: splitList(
    opt('QODER_BEARER_ORIGINS', 'https://openapi.qoder.sh,https://center.qoder.sh'),
  ),
  // The model host the CLI elects at runtime (api1|api2|api3.qoder.sh) authenticates
  // with a locally-built `Bearer COSY.<envelope>` derived from the userinfo the
  // substituted jt returns, so it needs a plain network grant, never a credential.
  qoderGrantOrigins: splitList(opt('QODER_GRANT_ORIGINS', 'https://*.qoder.sh,https://*.qoder.com')),
  qoderModelBaseUrl: opt('QODER_MODEL_BASE_URL', 'https://api.qoder.sh'),
  // Package installs from the agent sandbox. These are plain network grants, never a
  // credential: the npm registry is public and kagent rewrites headers only, so there is
  // nothing to substitute. registry.npmjs.org serves the metadata, cdn.npmjs.org the
  // tarballs, nodejs.org the node headers node-gyp compiles against. Exact origins (not a
  // wildcard) keep the surface to the three hosts a real install actually dials.
  npmGrantOrigins: splitList(
    opt('NPM_GRANT_ORIGINS', 'https://registry.npmjs.org,https://cdn.npmjs.org,https://nodejs.org'),
  ),
  // Rotate the jt inside its last skew window so a turn never starts on an
  // expired token; the interval only has to be well under the 24h lifetime.
  qoderTokenSkewSeconds: Number(opt('QODER_TOKEN_SKEW_SECONDS', '21600')),
  qoderTokenIntervalSeconds: Number(opt('QODER_TOKEN_INTERVAL_SECONDS', '300')),
  // Secure-token collection (app.fleet.dev → secrets.archagentix.com). The drop
  // box writes AES-256-GCM ciphertext to a Firestore collection in the platform's
  // GCP project; the control plane reads + burns that single share with ADC and
  // decrypts it in-process (the key travels only in the pop-up's postMessage, never
  // through a form field or the DB). Empty project ⇒ collection is disabled.
  secretsFirestoreProject: opt('SECRETS_FIRESTORE_PROJECT', opt('GOOGLE_CLOUD_PROJECT', '')),
  secretsShareCollection: opt('SECRETS_SHARE_COLLECTION', 'secret_shares'),
  // The Secret key Qoder's PAT occupies in the per-org tenant Secret — the long-lived secret
  // the rotation loop exchanges into QODER_API_KEY. OpenRouter has no entry here: its
  // per-tenant key lives in the LiteLLM proxy's credential store (see below), and the one
  // legacy Secret key some tenants still hold is migrated by scripts/fixes/t36-openrouter-byok.sh.
  qoderCredentialSecretKey: opt('QODER_PAT_SECRET_KEY', 'QODER_PAT'),
  // --- per-tenant OpenRouter credentials, resolved INSIDE LiteLLM ---
  // Each org gets one OpenRouter workspace and one inference key minted into it, stored in
  // LiteLLM's own encrypted credential store (never a k8s Secret) and referenced by an
  // org-prefixed deployment `<orgToken>/openrouter/*`. Verified live 2026-12-06 by
  // deploy/litellm/scripts/byok-probe.py: the prefix is what isolates, because the router's
  // pattern match is anchored — the platform `openrouter/*` can never see an org-prefixed
  // request — while `set_deployment_model_name` strips that prefix before the upstream call.
  // Team scoping was the alternative and is Enterprise-gated on this build.
  //
  // The management key is read from this Secret at mint/revoke time and from nowhere else. It
  // must stay out of the proxy's environmentSecrets: the runtime provisioner clones every
  // container, so a key mounted on the proxy is a key any model-generated code can read.
  openRouterManagementSecretName: opt('OPENROUTER_MANAGEMENT_SECRET_NAME', 'litellm-fleet-admin'),
  openRouterManagementSecretKey: opt('OPENROUTER_MANAGEMENT_SECRET_KEY', 'OPENROUTER_MANAGEMENT_KEY'),
  openRouterApiBaseUrl: opt('OPENROUTER_API_BASE_URL', 'https://openrouter.ai/api/v1'),
  // Optional ceiling on each minted workspace key, in USD. Off by default on purpose: the
  // enforcement point for "this org spent too much" is the LiteLLM team/key budget plus the
  // Flexprice wallet, and a third ledger that can disagree with them is a support ticket, not
  // a safeguard. Set it only as a backstop for a key that escapes the platform.
  openRouterKeyLimitUsd: opt('OPENROUTER_KEY_LIMIT_USD', ''),
  openRouterKeyLimitReset: opt('OPENROUTER_KEY_LIMIT_RESET', 'monthly'),
  // The platform "common tenant" Secret an org falls back to when it carries no
  // BYOK value. Read-only here (status only) — the LiteLLM gateway already dials
  // OpenRouter with this Secret's OPENROUTER_API_KEY, so it is the effective source.
  platformSecretName: opt('PLATFORM_SECRET_NAME', 'litellm-fleet-secrets'),
  platformSecretNamespace: opt('PLATFORM_SECRET_NAMESPACE', 'litellm'),
  modelCatalog: withClaudeHitlCatalog(withByoCatalog(parseModelCatalog(process.env.FLEET_MODELS), byoImages)),
  // How long a paused turn waits for a human before the platform answers for them.
  // A tab that closes on an approval prompt would otherwise strand the task forever:
  // the harness has a parked journal entry, the session row sits in 'awaiting_input'
  // holding the org's offboarding gate, and nobody is left to click. Expiry is always a
  // DENIAL — answering on a human's behalf with an approval would be exactly the
  // unattended execution the pause exists to prevent.
  hitlTimeoutMinutes: clampHitlTimeout(opt('FLEET_HITL_TIMEOUT_MIN', String(DEFAULT_HITL_TIMEOUT_MINUTES))),
} as const;

// A model id longer than this cannot be rendered as a shared-mode template name
// (`template-<id>-coding-<token>` exceeds Kubernetes' 63-character names), so every org
// on the cluster would fail at the agent step. Refusing at boot keeps the failure out of
// onboarding, where a rollback would have to delete a Secret and a release.
for (const model of config.modelCatalog) {
  if (model.id.length > MAX_MODEL_ID_LENGTH) {
    throw new Error(
      `model catalog id "${model.id}" is ${model.id.length} characters; the maximum is ${MAX_MODEL_ID_LENGTH} ` +
        `so that "${model.id}" fits a shared-mode tenant name`,
    );
  }
}

// An edge with no delegate is a BFF that creates an org row and then cannot render it. Boot
// refusal is the only honest failure: without it the first helm call throws mid-onboarding,
// after the namespace and the tenant Secret already exist.
if (config.role === 'edge' && (!config.provisionerUrl || config.provisionerToken.length < 32)) {
  throw new Error(
    'role=edge needs FLEET_PROVISIONER_URL and FLEET_PROVISIONER_TOKEN (at least 32 characters) — ' +
      'without a delegate every cluster mutation fails halfway through onboarding, after the namespace exists',
  );
}
// A delegated wait shorter than the kubectl --timeout it forwards is a step that reports
// failure on work that then succeeds, so the floor is checked rather than assumed.
if (config.role === 'edge' && config.provisionerTimeoutMs <= 150_000) {
  throw new Error(`FLEET_PROVISIONER_TIMEOUT_MS must exceed 150000 — waitForGone waits up to ${120_000}s by default`);
}
// The Firebase project id is interpolated into the jwtVerify issuer and audience, so it must be
// a DNS-safe project id — an attacker-influenced value would otherwise forge the issuer string.
if (config.authProjectId && !/^[a-z0-9-]{6,30}$/.test(config.authProjectId)) {
  throw new Error('FLEET_AUTH_PROJECT_ID must match ^[a-z0-9-]{6,30}$ — it is interpolated into the Firebase token issuer and audience');
}

export type Config = typeof config;