// The tenant's kagent values document, built from the model catalog alone.
//
// This is the whole render contract for one tenant: ModelConfig + AgentTemplate +
// Agent per catalog entry, plus one Harness per runtime the catalog uses. It is a
// pure function of its inputs (no config, no cluster) so the shape is testable and
// the sync script (scripts/fixes) and onboarding cannot drift apart.
import { FLEET_HEADERS, BYO_RUNTIMES, byoDialsTenantLitellm, isLiteLlmOpenRouterAlias, openRouterModelId, type ByoRuntime, type ModelCatalogEntry } from '@fleet-local/shared';
import { litellmSecretKey, memoryGuardHeader, memoryGuardSecretKey, type TenantNaming } from './names.ts';

// OTLP/HTTP, not gRPC: the runtime's exporter POSTs `<endpoint>/v1/traces`, and the
// collector's 4317 leg is the gRPC listener, so an export there never lands. 4318 is
// the collector's HTTP listener.
//
// The name is the FQDN. CoreDNS serves the cluster.local zone only, so
// opentelemetry-collector.otel-system.svc resolves purely because a pod's
// /etc/resolv.conf appends cluster.local as a search domain — and an Actor asks its
// own resolver, which appends nothing, so the short form is NXDOMAIN even when the
// EgressPolicy grants it.
export const ACTOR_OTLP = 'http://opentelemetry-collector.otel-system.svc.cluster.local:4318';

// The value a BYO runtime is handed in place of a real credential. Harness
// spec.env has no valueFrom, so the only way a key reaches the Actor without
// becoming plaintext in the release is for the CLI to send this inert value and
// for kagent's EgressPolicy to rewrite the header at the gateway.
export const EGRESS_KEY_PLACEHOLDER = 'kagent-egress-placeholder';

// The name of the tenant's own OpenRouter grant. Exported because a mid-life rewire
// (onboarding/rewire.ts) identifies the flipped objects by the policy their Agents bind, and
// re-spelling the string there is how a render and a rewire drift apart on which name the
// credential travels under.
export const OPENROUTER_EGRESS = 'openrouter';

// What the qodercli inside the Actor is given: a job-token envelope whose token is
// inert. Verified against the published 1.1.92 bundle —
// QODER_JOB_TOKEN is parsed and handed straight to loginWithJobToken, which skips
// /api/v1/jobToken/exchange entirely (the PAT that endpoint wants travels in a JSON
// body, and kagent substitutes headers only). The CLI then sends this value as
// `Authorization: Bearer <value>` on the origins the EgressPolicy authenticates, and
// refuses to run if it is absent ("Not logged in"). expireTime is a far-future
// constant: the CLI's own expiry check must never trigger a refresh it cannot do.
export const QODER_TOKEN_PLACEHOLDER_ENV = 'QODER_JOB_TOKEN';
export const QODER_TOKEN_PLACEHOLDER = EGRESS_KEY_PLACEHOLDER;
export const qoderJobTokenPlaceholder = (token = QODER_TOKEN_PLACEHOLDER) =>
  JSON.stringify({ token, expireTime: 4102444800 });

// P9: the shared web-fetch MCP server (deploy/webfetch) — streamable-HTTP is
// the only MCP protocol all harnesses speak, and the tenant renders a
// same-namespace RemoteMCPServer pointing at it, bound on every template.
export const WEBFETCH_MCP = {
  name: 'webfetch',
  description: 'Web page fetch (public internet only)',
  url: 'http://webfetch.kagent.svc.cluster.local:8087/mcp',
};

// a2ui-tools (fleet-local/deploy/a2ui-tools): the shared A2UI v1.0 surface
// generator — webfetch's shape again (streamable-HTTP, same-namespace CR bound on
// every template) because a plugin's mcp.json binds only on the kagent engine,
// while these two tools must reach codex and claude too.
export const A2UI_TOOLS_MCP = {
  name: 'a2ui-tools',
  description: 'A2UI v1.0 interactive choice and confirmation surfaces',
  url: 'http://a2ui-tools.kagent.svc.cluster.local:8000/mcp',
};

// P7: claude-harness release for the installed controller contract; the Harness
// CRD rejects tag references, so this is pinned to the manifest-list digest.
export const CLAUDE_HARNESS_IMAGE =
  'ghcr.io/kagent-dev/kagent/claude-harness@sha256:bfbb526739439af92cea2282553500a3863dc66fad30838c68d57b6865e55fe4';

// claude-mem (fleet-local): the shared memory MCP server (deploy/claude-mem), bound
// on EVERY template exactly like webfetch — streamable-HTTP is the only MCP
// transport all harnesses speak. An agent can then recall/save memory mid-session
// (search / timeline / get_observations / save_memory) on any runtime. The URL is
// operator-supplied (CLAUDE_MEM_URL) so it tracks the service, not a hardcoded host;
// an empty URL renders no server. The name is fixed because it is the RemoteMCPServer
// CR identity and the template binding key.
export const CLAUDE_MEM_MCP_NAME = 'claude-mem';

const OTEL_ENV = [
  { name: 'OTEL_PROPAGATORS', value: 'tracecontext,baggage' },
  { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: ACTOR_OTLP },
];

// spec.env OTEL_RESOURCE_ATTRIBUTES is merged with the controller's own values,
// so every harness can carry the org attribute.
const fleetOrgAttr = (orgId: string) => ({ name: 'OTEL_RESOURCE_ATTRIBUTES', value: `fleet.org_id=${orgId}` });

// What one BYO runtime needs from the deployment to render: the image the byo Harness
// runs, the adapter binary inside it, and the env names its CLI reads for the model
// endpoint. The two env names are empty for a runtime that dials a vendor cloud (qoder),
// because there is no such variable in its request path.
export interface ByoRuntimeSpec {
  image: string;
  command: string;
  modelKeyEnv: string;
  modelBaseUrlEnv: string;
}

// A catalog row's runtime is a BYO one, so it owns a Harness of its own name rather than
// binding the platform-managed `app` Harness.
const isByoRuntime = (runtime: string | undefined): runtime is ByoRuntime =>
  runtime !== undefined && (BYO_RUNTIMES as readonly string[]).includes(runtime);

export interface TenantValuesConfig {
  snapshotRoot: string;
  litellmUrl: string;
  // One entry per BYO runtime, keyed by the shared BYO_RUNTIMES list. An entry with an
  // empty image is unconfigured: its catalog row is dropped rather than rendered dead.
  byo: Record<ByoRuntime, ByoRuntimeSpec>;
  // qoder was the only BYO runtime that dialed a vendor cloud, so it alone needed the
  // credential fields below: the Secret key carrying the org's job token, the origins
  // that token is substituted onto, and the model origin the CLI elects itself.
  // OpenRouter BYOK (the next block) is the same shape applied to the rows that are
  // `openrouter/*` LiteLLM aliases.
  qoderApiKeyEnv: string;
  qoderBearerOrigins: readonly string[];
  qoderGrantOrigins: readonly string[];
  qoderModelBaseUrl: string;
  // Per-tenant OpenRouter BYOK. Empty base URL = the feature is off and the render is
  // byte-identical to the pre-BYOK one (the claudeMemUrl rule below).
  openRouterModelBaseUrl: string;
  // The Secret KEY NAME holding the org's own key — a reference only; the renderer never
  // sees or sends a value.
  openRouterApiKeyEnv: string;
  // The caller's read of `naming.secret`: does THIS tenant actually hold a key? A render
  // may not name a Secret key it has not established exists, because the chart would then
  // create an EgressPolicy that substitutes an empty Authorization header, and nothing
  // downstream would say which Secret key was missing.
  tenantOpenRouterKey: boolean;
  customClaudeImage: string;
  // Full streamable-HTTP MCP endpoint of the claude-mem service (…/mcp). Empty =
  // the feature is off and no claude-mem RemoteMCPServer or template binding is
  // rendered, so an unset CLAUDE_MEM_URL leaves every tenant release unchanged.
  claudeMemUrl: string;
}

export interface TenantValuesInput {
  orgId: string;
  /** Every name this document needs, from onboarding/names.ts — never re-derived here. */
  naming: TenantNaming;
  projectId: string;
  catalog: readonly ModelCatalogEntry[];
  cfg: TenantValuesConfig;
}

// What a runtime image's claude-mem hooks need in order to post capture at the guard as
// if it were their worker. Names are upstream's (src/shared/worker-utils.ts,
// hook-spool-remote.ts at the pinned tag): HOST+PORT build the request URL,
// AUTOSTART=false stops a spawned worker, HOOK_SPOOL_TRANSPORT=http is what selects the
// remote ingest path for a plain-http in-cluster host, and INGEST_TOKEN is the
// `Authorization: Bearer` the client sends on it — the inert one here, rewritten to the
// tenant's guard token by the EgressPolicy below.
export const memoryHookEnv = (target: { host: string; port: string }) => [
  { name: 'CLAUDE_MEM_WORKER_HOST', value: target.host },
  { name: 'CLAUDE_MEM_WORKER_PORT', value: target.port },
  { name: 'CLAUDE_MEM_WORKER_AUTOSTART', value: 'false' },
  { name: 'CLAUDE_MEM_HOOK_SPOOL_TRANSPORT', value: 'http' },
  { name: 'CLAUDE_MEM_WORKER_INGEST_TOKEN', value: EGRESS_KEY_PLACEHOLDER },
  // The client's outbox lives OUTSIDE DurableDir. `go/harness/README.md` is explicit that
  // DurableDir (/data) contents survive Actor replacement and enter snapshots, and a pending
  // hook-spool file is generated delivery state carrying prompt and tool content — exactly what
  // must not be baked into a snapshot. /tmp is the same ephemeral root the adapters already use
  // for scratch (`EphemeralDir: "/tmp/qoder-runtime"`), and a lost outbox costs one unrecalled
  // turn, which is the trade the hooks are designed around.
  { name: 'CLAUDE_MEM_DATA_DIR', value: '/tmp/claude-mem' },
];

// The guard address, from the same URL the MCP binding carries: an EgressPolicy
// destination is an origin (no path), and the hook client dials host + port, so all
// three are read off one operator input rather than configured twice. A URL that will
// not parse yields no target, so a typo disables capture instead of poisoning the render.
export function memoryWorkerTarget(url: string): { host: string; port: string; origin: string } | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return { host: parsed.hostname, port, origin: `${parsed.protocol}//${parsed.hostname}:${port}` };
  } catch {
    return undefined;
  }
}

// Each BYO runtime owns a Harness named after it; claude and codex own the ones the
// controller ships; everything else (and the default) binds the platform-managed `app`.
export const harnessName = (runtime?: string) =>
  runtime === 'claude'
    ? 'claude'
    : runtime === 'codex'
      ? 'codex'
      : isByoRuntime(runtime)
        ? runtime
        : 'app';

// The BYO runtimes whose rows dial openrouter.ai with the tenant's own key. Only BYO
// harnesses may flip: a kagent-bound row reaches its key through the controller's own
// ModelConfig translation with no EgressPolicy in between — which is why a non-BYO Agent
// renders with no egressPolicyRefs at all — so pointing one at a vendor key would place
// that key in an Actor container env. BYO is the shape where the env value stays inert and
// the gateway substitutes it, proven live by qoder.
//
// One runtime is one Harness and therefore one model base URL in its env, while ModelConfig
// is per row: a runtime mixing alias and non-alias rows cannot split that endpoint, so it
// flips only when every row it carries is a `openrouter/*` alias.
function openRouterFlips(catalog: readonly ModelCatalogEntry[], cfg: TenantValuesConfig): Set<ByoRuntime> {
  const openRouterOn = cfg.openRouterModelBaseUrl !== '' && cfg.tenantOpenRouterKey;
  const rows = catalog.filter((m) => !isByoRuntime(m.runtime) || cfg.byo[m.runtime].image !== '');
  return new Set<ByoRuntime>(
    BYO_RUNTIMES.filter(
      (runtime) =>
        openRouterOn &&
        byoDialsTenantLitellm(runtime) &&
        rows.some((m) => m.runtime === runtime) &&
        rows.every((m) => m.runtime !== runtime || isLiteLlmOpenRouterAlias(m.model)),
    ),
  );
}

// A row can name the Harness its Agent binds instead of taking what its runtime implies.
// The one that exists is `custom-claude`: this repo's claude-runtime image, newer than the
// release's. It is an override, not a requirement — the release `claude` Harness ships the
// same journal (`claude-pending`, `requireApproval`, `deferred_tool_use` are in its
// kagent-claude binary) — and it is only bootable when its Claude CLI equals the
// `expected_claude_version` the controller writes into the bootstrap. Keep this in sync with
// the `harnesses` list below: a name that is never rendered makes an Agent whose Harness
// reference the chart rejects.
const boundHarness = (m: { runtime?: string; harness?: string }) => m.harness ?? harnessName(m.runtime);

export function buildTenantValues(input: TenantValuesInput) {
  const { orgId, projectId, naming, cfg } = input;
  const secretName = naming.secret;
  const fleetHeaders = { [FLEET_HEADERS.orgId]: orgId, [FLEET_HEADERS.projectId]: projectId };
  // A BYO entry with no image to render is dropped wholesale: an Agent bound to a
  // Harness that does not exist would fail the chart's referential check with a
  // message that does not name the missing image. A row that names a Harness directly
  // is held to the same gate — `custom-claude` only exists when the image is pinned.
  const catalog = input.catalog.filter(
    (m) =>
      (!isByoRuntime(m.runtime) || cfg.byo[m.runtime].image !== '') &&
      (m.harness !== 'custom-claude' || cfg.customClaudeImage !== ''),
  );
  const hasClaude = catalog.some((m) => boundHarness(m) === 'claude');
  const hasCodex = catalog.some((m) => boundHarness(m) === 'codex');
  // A row survives the image filter only when it is present, so this is the catalog's
  // own view of which BYO harnesses this tenant gets.
  const byoPresent = (runtime: ByoRuntime) => catalog.some((m) => m.runtime === runtime);
  const hasQoder = byoPresent('qoder');
  const orgEnv = [...OTEL_ENV, fleetOrgAttr(orgId)];
  // The OpenAI-compatible BYO runtimes reach the model through one base URL that the
  // CLI reads from env — never from the ModelConfig. Harness spec.env has no valueFrom,
  // so the Actor is handed the inert key and the EgressPolicy below substitutes the
  // tenant's real credential on whichever origin this row dials.
  const byoModelEnv = (spec: ByoRuntimeSpec, modelBaseUrl: string) => [
    ...orgEnv,
    { name: spec.modelKeyEnv, value: EGRESS_KEY_PLACEHOLDER },
    { name: spec.modelBaseUrlEnv, value: modelBaseUrl },
  ];
  // An EgressPolicy destination is an origin with no path, while the ModelConfig
  // baseUrl carries /v1; URL.origin is what the CRD pattern accepts.
  const litellmOrigin = new URL(cfg.litellmUrl).origin;
  // --- per-tenant OpenRouter BYOK -------------------------------------------------
  // A row dials openrouter.ai directly only when the switch is on, THIS tenant holds
  // its own key, and the row is a `openrouter/*` LiteLLM alias.
  const openRouterOn = cfg.openRouterModelBaseUrl !== '' && cfg.tenantOpenRouterKey;
  const byoFlips = openRouterFlips(catalog, cfg);
  const dialsOpenRouter = (m: ModelCatalogEntry): boolean => {
    if (!isLiteLlmOpenRouterAlias(m.model) || !isByoRuntime(m.runtime)) return false;
    return byoFlips.has(m.runtime);
  };
  const openRouterOrigin = openRouterOn ? new URL(cfg.openRouterModelBaseUrl).origin : '';
  // Which BYO rows dial LiteLLM comes from the shared predicate, not a list of names
  // spelled here: a runtime added to BYO_RUNTIMES gets its grant without a second edit.
  // A flipped runtime must drop out of it: its Agent no longer binds the `litellm`
  // policy, and the chart refuses an egress entry no Agent references.
  const hasByoLitellm = BYO_RUNTIMES.some(
    (runtime) => byoDialsTenantLitellm(runtime) && byoPresent(runtime) && !byoFlips.has(runtime),
  );
  // A flipped BYO harness still advertises OTEL_EXPORTER_OTLP_ENDPOINT through orgEnv,
  // so the telemetry grant is keyed on BYO presence rather than on which endpoint its
  // model call dials.
  const hasByo = BYO_RUNTIMES.some(byoPresent);
  // claude-mem is opt-in via the URL, so a disabled deployment renders nothing. The
  // header is the tenant's guard token: RemoteMCPServer.headersFrom with a Secret
  // reference, so the CR carries a name/key and never the value, and the guard derives
  // the caller's pinned project from it instead of trusting args.project.
  const memoryMcp = cfg.claudeMemUrl
    ? {
        name: CLAUDE_MEM_MCP_NAME,
        description: 'claude-mem session memory (recall + save)',
        url: cfg.claudeMemUrl,
        headersFrom: [{ name: memoryGuardHeader, valueFrom: { type: 'Secret', name: secretName, key: memoryGuardSecretKey } }],
      }
    : undefined;
  // Capture is the runtime image's own conversation with the guard: its lifecycle hooks
  // post /api/sessions/init and /api/spool/ingest, so the actor is given the guard's
  // address (the same service the MCP binding dials) plus one credential the gateway can
  // rewrite. Only the runtimes whose image carries the hook bundles get either; the rest
  // bind the MCP for recall and never write. An unparseable URL yields no target, so
  // capture is off rather than pointed somewhere unknown.
  const memoryTarget = memoryWorkerTarget(cfg.claudeMemUrl);
  const memHookEnv = memoryTarget ? memoryHookEnv(memoryTarget) : [];
  // qoder is the only image that carries the hook client today (go/harness/qoder/Dockerfile).
  // deepseek is deliberately excluded even though it is BYO-on-node like qoder: `dsh` has no
  // registered hooks file, so the env would name a guard nobody dials and the grant would
  // substitute a bearer on an origin no request reaches — a credential path with no caller is
  // surface, not capability. Add it back when a dsh turn is bridged to the lifecycle events.
  const memoryHooks = Boolean(memoryTarget) && hasQoder;
  // Every BYO agent carries `otel`, the policy its harness env's
  // OTEL_EXPORTER_OTLP_ENDPOINT depends on; a kagent/app harness needs neither.
  const agentEgress = (runtime?: string) => {
    if (!isByoRuntime(runtime)) return [];
    return [
      ...(runtime === 'qoder'
        ? ['qoder']
        : byoFlips.has(runtime)
          ? [OPENROUTER_EGRESS]
          : byoDialsTenantLitellm(runtime)
            ? ['litellm']
            : []),
      'otel',
      ...(memoryHooks && runtime === 'qoder' ? [CLAUDE_MEM_MCP_NAME] : []),
    ];
  };

  return {
    namespace: naming.namespace,
    // The chart composes every object name as <namePrefix><kind>-<name><nameSuffix>, so
    // both decorations are sent explicitly in every mode: a shared-mode install must not
    // fall back to the legacy `<tenant.id>-` prefix, and a dedicated-mode one must not
    // inherit a token. tenant.id stays the label value and the snapshot segment.
    tenant: {
      id: naming.tenantId,
      namePrefix: naming.namePrefix,
      nameSuffix: naming.nameSuffix,
      snapshotRoot: naming.snapshotRoot(cfg.snapshotRoot),
    },
    workerPool: { name: naming.workerPool },
    litellm: {
      baseUrl: `${cfg.litellmUrl}/v1`,
      anthropicBaseUrl: cfg.litellmUrl,
      apiKeySecret: secretName,
      apiKeySecretKey: litellmSecretKey,
    },
    // runtime:"claude" → Anthropic-provider ModelConfig (baseUrl + Secret-referenced
    // key injected as x-api-key by the egress gateway; the adapter owns every
    // ANTHROPIC_* env var and rejects defaultHeaders, so fleet attribution rides
    // on the key). runtime:"codex" → OpenAI provider with apiFormat responses and
    // NO defaultHeaders (codex rejects them); the adapter compiles
    // OPENAI_API_KEY/CODEX_HOME/AWS_* from the ModelConfig, so those names stay out
    // of Harness env. runtime:"qoder" → the Qoder endpoint itself, not LiteLLM: the
    // baseUrl is kagent's own network config for that origin, and the credential the
    // gateway substitutes on each call is the tenant Secret key named below.
    models: catalog.map((m) =>
      m.runtime === 'claude'
        ? { name: m.id, provider: 'Anthropic', model: m.model }
        : m.runtime === 'codex'
          ? { name: m.id, provider: 'OpenAI', model: m.model, apiFormat: 'responses', noDefaultHeaders: true }
          : m.runtime === 'qoder'
            ? {
                name: m.id,
                provider: 'OpenAI',
                model: m.model,
                apiFormat: 'chatCompletions',
                stream: true,
                defaultHeaders: fleetHeaders,
                // Direct to Qoder, not through LiteLLM. The runtime elects its own
                // model host (api1|api2|api3.qoder.sh) from Qoder's region endpoint
                // API, so this baseUrl is kagent's network config for the API origin;
                // the credential the gateway substitutes lives on the egress
                // destinations below, and it never enters the Actor.
                baseUrl: cfg.qoderModelBaseUrl,
                apiKeySecret: secretName,
                apiKeySecretKey: cfg.qoderApiKeyEnv,
              }
            : dialsOpenRouter(m)
              ? {
                  name: m.id,
                  provider: 'OpenAI',
                  // OpenRouter's own model id: `openrouter/` is LiteLLM's routing prefix
                  // (its passthrough deployment), not part of what openrouter.ai accepts.
                  model: openRouterModelId(m.model),
                  apiFormat: 'chatCompletions',
                  stream: true,
                  defaultHeaders: fleetHeaders,
                  // Direct to OpenRouter, not through LiteLLM — the same shape as the
                  // qoder row above. The org's own account pays for these calls, so the
                  // gateway's flexprice callback emits no ai.usage for them; actor
                  // compute is still metered by the BFF sweeper. The credential lives on
                  // the egress destination below and never enters the Actor.
                  baseUrl: cfg.openRouterModelBaseUrl,
                  apiKeySecret: secretName,
                  apiKeySecretKey: cfg.openRouterApiKeyEnv,
                }
            : {
                name: m.id,
                provider: 'OpenAI',
                model: m.model,
                apiFormat: 'chatCompletions',
                stream: true,
                defaultHeaders: fleetHeaders,
              },
    ),
    harnesses: [
      { name: 'app', type: 'kagent', env: orgEnv },
      ...(hasClaude ? [{ name: 'claude', type: 'claude', image: CLAUDE_HARNESS_IMAGE, env: orgEnv }] : []),
      // Empty image = the codex-harness shipped with the installed kagent release.
      ...(hasCodex ? [{ name: 'codex', type: 'codex', env: orgEnv }] : []),
      // custom-claude: the claude adapter on the fleet-published claude-runtime
      // image, rendered in this tenant's namespace as the composed
      // <namePrefix>harness-custom-claude<nameSuffix> so an Agent can harnessRef it
      // locally. Empty image disables it; the chart rejects an unpinned one.
      ...(cfg.customClaudeImage ? [{ name: 'custom-claude', type: 'claude', image: cfg.customClaudeImage, env: orgEnv }] : []),
      // One Harness per BYO runtime the tenant has, in BYO_RUNTIMES order: there is no
      // spec.<runtime> CRD key and no controller translator for these, so the ADK bootstrap
      // document is what the image reads (go/harness/<runtime>/config.Load) and the model
      // credential only ever exists at the gateway. The order is stable so two deployments
      // with the same images render byte-identical documents.
      ...BYO_RUNTIMES.filter(byoPresent).map((runtime) => {
        const spec = cfg.byo[runtime];
        return {
          name: runtime,
          type: 'byo',
          image: spec.image,
          command: [spec.command],
          // qoder dials a vendor cloud with a job-token envelope, so it is on its own
          // branch below; every other BYO runtime sends a plain bearer the gateway can
          // rewrite in place. The CLI needs *a* credential to sign its request with and
          // the EgressPolicy replaces that header at the gateway with the tenant's live
          // key, so this value stays inert. Harness spec.env has no valueFrom, which is
          // exactly why no credential can live here. A flipped runtime sends that same
          // placeholder to OpenRouter instead of LiteLLM: the branch is chosen by which
          // origin the env names, never by which key the gateway substitutes.
          env: byoDialsTenantLitellm(runtime)
            ? byoModelEnv(spec, byoFlips.has(runtime) ? cfg.openRouterModelBaseUrl : `${cfg.litellmUrl}/v1`)
            : [...orgEnv, { name: QODER_TOKEN_PLACEHOLDER_ENV, value: qoderJobTokenPlaceholder() }, ...memHookEnv],
        };
      }),
    ],
    // EgressPolicy objects: the outward origins an Agent may reach, and — on the
    // origins that carry a bearer credential — the Secret key the gateway substitutes
    // on every call. This is the only place a tenant credential is named for a BYO
    // runtime, and it is named as a reference, so the value never reaches the Actor.
    //
    // Which origins those are was measured, not guessed: capture of one successful
    // 1.1.92 turn shows `Bearer jt-...` on openapi.qoder.sh (userinfo) and
    // center.qoder.sh (region/endpoint election, metrics), while the model call on the
    // elected api*.qoder.sh carries a locally-built `Bearer COSY.<envelope>` derived
    // from that userinfo — so the model hosts need a plain grant, and authenticating
    // them would substitute over a signature and break it.
    //
    // kagent refuses `authentication` on a wildcard origin ("authentication requires an
    // exact HTTP(S) origin"), which is why the grant list stays wildcard-only.
    egress: [
      ...(hasQoder
        ? [
            {
              name: 'qoder',
              destinations: [
                ...[...new Set(cfg.qoderBearerOrigins)].map((origin) => ({
                  origin,
                  authentication: {
                    header: 'authorization',
                    prefix: 'Bearer ',
                    secretRef: { name: secretName, key: cfg.qoderApiKeyEnv },
                  },
                })),
                ...cfg.qoderGrantOrigins.filter((origin) => !cfg.qoderBearerOrigins.includes(origin)).map((origin) => ({ origin })),
              ],
            },
          ]
        : []),
      // The tenant's own OpenRouter origin, for the BYO runtimes whose rows are
      // `openrouter/*` LiteLLM aliases. This is the reader the stored BYOK credential
      // never had: nothing else in the render, or in LiteLLM, consults that key, so
      // before this entry a pasted key was write-only. Guarded on a caller-confirmed
      // key (never a name the Secret does not carry) AND on at least one Agent binding
      // it, because the chart refuses an unreferenced egress entry.
      ...(byoFlips.size > 0
        ? [
            {
              name: OPENROUTER_EGRESS,
              destinations: [
                {
                  origin: openRouterOrigin,
                  authentication: {
                    header: 'authorization',
                    prefix: 'Bearer ',
                    secretRef: { name: secretName, key: cfg.openRouterApiKeyEnv },
                  },
                },
              ],
            },
          ]
        : []),
      // The in-cluster LiteLLM origin, for the BYO runtimes that have no controller
      // translator to compile the key for them. This is the tenant's own virtual key
      // (Secret key "key"), and it is substituted on exactly the origin it belongs to:
      // the chart refuses Secret key "key" on any other destination.
      ...(hasByoLitellm
        ? [
            {
              name: 'litellm',
              destinations: [
                {
                  origin: litellmOrigin,
                  authentication: {
                    header: 'authorization',
                    prefix: 'Bearer ',
                    secretRef: { name: secretName, key: litellmSecretKey },
                  },
                },
              ],
            },
          ]
        : []),
      // The memory guard, on the exact origin the hooks dial. This is what makes capture
      // attributable: the actor sends the inert placeholder, the gateway substitutes the
      // tenant's guard token (the same JWT the RemoteMCPServer header carries, which is
      // why one origin hosts both — if both rewrites fire they write one identical value),
      // and the guard derives the pinned project from that token instead of from the
      // payload. Without this entry the hooks reach the guard with a placeholder and every
      // capture path answers 401, so capture stays off rather than unattributed.
      ...(memoryHooks && memoryTarget
        ? [
            {
              name: CLAUDE_MEM_MCP_NAME,
              destinations: [
                {
                  origin: memoryTarget.origin,
                  authentication: {
                    header: memoryGuardHeader,
                    prefix: 'Bearer ',
                    secretRef: { name: secretName, key: memoryGuardSecretKey },
                  },
                },
              ],
            },
          ]
        : []),
      // The telemetry hop is granted explicitly instead of resting on the substrate's
      // pod-network allowance (docs/TROUBLESHOOTING.md T-16.4): every BYO harness
      // advertises OTEL_EXPORTER_OTLP_ENDPOINT unconditionally through orgEnv, so the
      // dependency is named where it is created. One policy shared by every BYO agent,
      // because the chart refuses an egress entry no agent references. No
      // `authentication`: the collector takes no credential, and a header rewrite on a
      // path that sends none is a 400.
      ...(hasByo ? [{ name: 'otel', destinations: [{ origin: ACTOR_OTLP }] }] : []),
    ],
    mcp: [WEBFETCH_MCP, A2UI_TOOLS_MCP, ...(memoryMcp ? [memoryMcp] : [])],
    templates: catalog.map((m) => ({
      name: `${m.id}-coding`,
      modelConfig: m.id,
      description: `Fleet coding workflow (${m.label})`,
      systemPrompt: 'You are a concise coding agent. Plan, then act.\n',
      // An approvals row marks the servers whose calls must pause for a human. Today the
      // mechanism is this field alone: a harness reads it as the protected-server list
      // (go/harness/claude/internal/adapter/adapter.go approvalServerNames), so a row
      // that asks but marks nothing would never ask. webfetch is the marked one because
      // it is the only server whose call leaves the workspace; claude-mem is not, because
      // recall runs on every turn and a prompt per read is how approvals get turned off.
      // a2ui-tools is not either: it renders a surface and pauses by contract, it does not
      // act. A row with no `hitl` sends bare names, so its render is unchanged.
      mcp: m.hitl
        ? [{ name: WEBFETCH_MCP.name, requireApproval: true }, A2UI_TOOLS_MCP.name, ...(memoryMcp ? [{ name: CLAUDE_MEM_MCP_NAME }] : [])]
        : [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, ...(memoryMcp ? [CLAUDE_MEM_MCP_NAME] : [])],
    })),
    agents: catalog.map((m) => ({
      name: `${m.id}-worker`,
      template: `${m.id}-coding`,
      harness: boundHarness(m),
      // The egress policies an agent needs, in one place (see agentEgress above): the
      // Qoder endpoint is a third-party origin so it is granted explicitly rather than
      // inferred; a BYO deepagent/deepseek run needs the LiteLLM grant too, because no
      // controller translator compiles the key for a BYO image; and a runtime image that
      // carries claude-mem hooks needs the guard grant, or its capture posts a placeholder
      // the guard cannot attribute. A kagent/app harness needs none of them.
      ...(agentEgress(m.runtime).length ? { egress: agentEgress(m.runtime) } : {}),
    })),
    commonLabels: { 'fleet.local/org-id': orgId, 'fleet.local/project-id': projectId },
  };
}

export type TenantValues = ReturnType<typeof buildTenantValues>;
