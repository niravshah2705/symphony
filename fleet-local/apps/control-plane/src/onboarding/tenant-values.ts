// The tenant's kagent values document, built from the model catalog alone.
//
// This is the whole render contract for one tenant: ModelConfig + AgentTemplate +
// Agent per catalog entry, plus one Harness per runtime the catalog uses. It is a
// pure function of its inputs (no config, no cluster) so the shape is testable and
// the sync script (scripts/fixes) and onboarding cannot drift apart.
import { DIGEST_PIN, FLEET_HEADERS, type ByoRuntime, type ModelCatalogEntry } from '@fleet-local/shared';
import { litellmSecretKey, orgNamespace, tenantId, workerPoolName } from './names.ts';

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

// P7: claude-harness release for the installed controller contract; the Harness
// CRD rejects tag references, so this is pinned to the manifest-list digest.
export const CLAUDE_HARNESS_IMAGE =
  'ghcr.io/kagent-dev/kagent/claude-harness@sha256:bfbb526739439af92cea2282553500a3863dc66fad30838c68d57b6865e55fe4';

const OTEL_ENV = [
  { name: 'OTEL_PROPAGATORS', value: 'tracecontext,baggage' },
  { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: ACTOR_OTLP },
];

// spec.env OTEL_RESOURCE_ATTRIBUTES is merged with the controller's own values,
// so every harness can carry the org attribute.
const fleetOrgAttr = (orgId: string) => ({ name: 'OTEL_RESOURCE_ATTRIBUTES', value: `fleet.org_id=${orgId}` });

/** The env every harness in the tenant carries. Exported because the bundle
 *  apply step merges into a live values document and must produce the identical
 *  list rather than a second copy of it. */
export const orgEnvironment = (orgId: string) => [...OTEL_ENV, fleetOrgAttr(orgId)];

/**
 * One built bundle, as the render needs it. `type`, `runtime` and `adapter` come from
 * BUNDLE_BASES at the call site rather than being derived here: this module is a
 * pure function of its inputs and must not gain a dependency on the runtime table,
 * which would make the sync script and onboarding able to disagree silently.
 */
export interface BundleHarnessValue {
  name: string;
  type: 'claude' | 'codex' | 'byo';
  /** The `runtime` column of go/harness/runtime-images.csv, not the chart engine: two
   *  runtimes share `byo` and they do not dial the same place, which is what `egress`
   *  needs to know. See bundleEgressGrant. */
  runtime: string;
  image: string;
  adapter?: string;
  /** The model this bundle's agent talks to; defaults to the catalog's first entry. */
  model?: string;
}

/**
 * The model route a bundle's worker needs, or none.
 *
 * A `claude`/`codex` bundle keeps its native engine, so kagent's translator compiles
 * the model route and the agent needs no grant — the same reason the catalog's
 * claude/codex workers carry none. A `byo` bundle has no translator (docs/RUNTIME_IMAGES.md,
 * and #376's deepagent/deepseek mounts), so the model call only reaches its endpoint
 * if the Agent names the policy that substitutes the tenant's key at the gateway:
 * Qoder dials Qoder, everything else dials the in-cluster LiteLLM. Without this the
 * render still succeeds — the failure is `EgressPolicyNotFound` on the Agent, at the
 * first chat turn.
 */
export const bundleEgressGrant = (b: BundleHarnessValue): 'qoder' | 'litellm' | undefined =>
  b.type !== 'byo' ? undefined : b.runtime === 'qoder' ? 'qoder' : 'litellm';

/** What a worker actually names: the model route plus `otel`, the telemetry hop every
 *  BYO harness advertises through its env (#377). Both writers must agree, because the
 *  chart refuses a missing reference and an orphan one alike. */
export const bundleEgressGrants = (b: BundleHarnessValue): string[] => {
  const model = bundleEgressGrant(b);
  return model ? [model, 'otel'] : [];
};

export interface TenantValuesConfig {
  snapshotRoot: string;
  litellmUrl: string;
  qoderRuntimeImage: string;
  qoderAdapterCommand: string;
  qoderApiKeyEnv: string;
  qoderBearerOrigins: readonly string[];
  qoderGrantOrigins: readonly string[];
  qoderModelBaseUrl: string;
  customClaudeImage: string;
  deepagentRuntimeImage: string;
  deepagentAdapterCommand: string;
  deepagentModelKeyEnv: string;
  deepagentModelBaseUrlEnv: string;
  deepseekRuntimeImage: string;
  deepseekAdapterCommand: string;
  deepseekModelKeyEnv: string;
  deepseekModelBaseUrlEnv: string;
}

export interface TenantValuesInput {
  orgId: string;
  orgSlug: string;
  projectId: string;
  secretName: string;
  catalog: readonly ModelCatalogEntry[];
  cfg: TenantValuesConfig;
  /** Owner-built plugin bundles, appended after the catalog harnesses. */
  bundles?: readonly BundleHarnessValue[];
}

// Each BYO runtime owns a Harness named after it; every other runtime (and the
// default) binds the platform-managed `app` Harness.
export const harnessName = (runtime?: string) =>
  runtime === 'claude'
    ? 'claude'
    : runtime === 'codex'
      ? 'codex'
      : runtime === 'qoder'
        ? 'qoder'
        : runtime === 'deepagent'
          ? 'deepagent'
          : runtime === 'deepseek'
            ? 'deepseek'
            : 'app';

/** What the Qoder EgressPolicy needs: the origins, and the Secret key holding the job token. */
export interface QoderEgressSource {
  qoderApiKeyEnv: string;
  qoderBearerOrigins: readonly string[];
  qoderGrantOrigins: readonly string[];
}

/**
 * The Qoder policy. Which origins those are was measured, not guessed: capture of one
 * successful 1.1.92 turn shows `Bearer jt-...` on openapi.qoder.sh (userinfo) and
 * center.qoder.sh (region/endpoint election, metrics), while the model call on the
 * elected api*.qoder.sh carries a locally-built `Bearer COSY.<envelope>` derived from
 * that userinfo — so the model hosts need a plain grant, and authenticating them would
 * substitute over a signature and break it.
 *
 * kagent refuses `authentication` on a wildcard origin ("authentication requires an
 * exact HTTP(S) origin"), which is why the grant list stays wildcard-only.
 */
export const qoderEgressPolicy = (secretName: string, src: QoderEgressSource) => ({
  name: 'qoder',
  destinations: [
    ...[...new Set(src.qoderBearerOrigins)].map((origin) => ({
      origin,
      authentication: {
        header: 'authorization',
        prefix: 'Bearer ',
        secretRef: { name: secretName, key: src.qoderApiKeyEnv },
      },
    })),
    ...src.qoderGrantOrigins
      .filter((origin) => !src.qoderBearerOrigins.includes(origin))
      .map((origin) => ({ origin })),
  ],
});

/**
 * The in-cluster LiteLLM policy, for the BYO runtimes that have no controller
 * translator to compile the key for them. This is the tenant's own virtual key
 * (Secret key "key"), and it is substituted on exactly the origin it belongs to: the
 * chart refuses Secret key "key" on any other destination. An EgressPolicy destination
 * is an origin with no path, while the ModelConfig baseUrl carries /v1, so URL.origin
 * is what the CRD pattern accepts.
 */
export const litellmEgressPolicy = (secretName: string, key: string, litellmUrl: string) => ({
  name: 'litellm',
  destinations: [
    {
      origin: new URL(litellmUrl).origin,
      authentication: {
        header: 'authorization',
        prefix: 'Bearer ',
        secretRef: { name: secretName, key },
      },
    },
  ],
});

/**
 * The telemetry hop a BYO Actor reports to. Granted explicitly rather than resting on
 * the substrate's pod-network allowance (docs/TROUBLESHOOTING.md T-16.4): every BYO
 * harness advertises OTEL_EXPORTER_OTLP_ENDPOINT through its env, so the dependency is
 * named where it is created. One policy for every BYO agent, because the chart refuses
 * an egress entry no agent references. No `authentication`: the collector takes no
 * credential, and a header rewrite on a path that sends none is a 400.
 */
export const otelEgressPolicy = () => ({ name: 'otel', destinations: [{ origin: ACTOR_OTLP }] });

export function buildTenantValues(input: TenantValuesInput) {
  const { orgId, orgSlug, projectId, secretName, cfg } = input;
  const ns = orgNamespace(orgSlug);
  const id = tenantId(orgSlug);
  const fleetHeaders = { [FLEET_HEADERS.orgId]: orgId, [FLEET_HEADERS.projectId]: projectId };
  // A BYO entry with no image to render is dropped wholesale: an Agent bound to a
  // Harness that does not exist would fail the chart's referential check with a
  // message that does not name the missing image.
  const byoImages: Record<ByoRuntime, string> = {
    qoder: cfg.qoderRuntimeImage,
    deepagent: cfg.deepagentRuntimeImage,
    deepseek: cfg.deepseekRuntimeImage,
  };
  const catalog = input.catalog.filter(
    (m) => !m.runtime || !(m.runtime in byoImages) || byoImages[m.runtime as ByoRuntime] !== '',
  );
  const hasClaude = catalog.some((m) => m.runtime === 'claude');
  const hasCodex = catalog.some((m) => m.runtime === 'codex');
  const hasQoder = catalog.some((m) => m.runtime === 'qoder');
  const hasDeepagent = catalog.some((m) => m.runtime === 'deepagent');
  const hasDeepseek = catalog.some((m) => m.runtime === 'deepseek');
  const orgEnv = [...OTEL_ENV, fleetOrgAttr(orgId)];
  // The OpenAI-compatible BYO runtimes (deepagent, deepseek) reach the model through
  // the tenant's LiteLLM like the kagent runtime does. Harness spec.env has no
  // valueFrom, so the Actor is handed the inert key and the EgressPolicy below
  // substitutes the tenant's virtual key on the LiteLLM origin at the gateway.
  const byoLitellmEnv = (keyEnv: string, baseUrlEnv: string) => [
    ...orgEnv,
    { name: keyEnv, value: EGRESS_KEY_PLACEHOLDER },
    { name: baseUrlEnv, value: `${cfg.litellmUrl}/v1` },
  ];
  // A policy exists exactly when some agent names it: the chart fails a release whose
  // agent references a missing policy AND one that carries a policy no agent uses, so
  // widening these gates has to follow the same set the agents get below.
  const bundleGrants = new Set(
    renderable(input.bundles ?? [])
      .map(bundleEgressGrant)
      .filter((g): g is 'qoder' | 'litellm' => g !== undefined),
  );
  const hasByoLitellm = hasDeepagent || hasDeepseek || bundleGrants.has('litellm');
  const needsQoderPolicy = hasQoder || bundleGrants.has('qoder');
  // Every BYO worker names `otel` too (bundleEgressGrants), and a BYO worker exists
  // exactly when one of the two model gates is open — so the same condition.
  const needsOtel = needsQoderPolicy || hasByoLitellm;

  return {
    namespace: ns,
    tenant: { id, snapshotRoot: `${cfg.snapshotRoot}/${id}` },
    workerPool: { name: workerPoolName(orgSlug) },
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
      // image, rendered in every tenant namespace as <tenant>-harness-custom-claude
      // so an Agent can harnessRef it locally. Empty image disables it; the chart
      // rejects an unpinned one.
      ...(cfg.customClaudeImage ? [{ name: 'custom-claude', type: 'claude', image: cfg.customClaudeImage, env: orgEnv }] : []),
      ...(hasQoder
        ? [
            {
              name: 'qoder',
              type: 'byo',
              image: cfg.qoderRuntimeImage,
              command: [cfg.qoderAdapterCommand],
              // The CLI needs *a* credential to put in its Authorization header and to
              // build its request signing from; the EgressPolicy replaces that header
              // at the gateway with the tenant's live job token, so this value stays
              // inert. Harness spec.env has no valueFrom, which is exactly why no
              // credential can live here.
              env: [...orgEnv, { name: QODER_TOKEN_PLACEHOLDER_ENV, value: qoderJobTokenPlaceholder() }],
            },
          ]
        : []),
      // deepagent-runtime on a byo Harness: there is no spec.deepagent CRD key and no
      // controller translator, so the ADK bootstrap document is what the image reads
      // (go/harness/deepagent/config.Load). Same shape for deepseek below.
      ...(hasDeepagent
        ? [
            {
              name: 'deepagent',
              type: 'byo',
              image: cfg.deepagentRuntimeImage,
              command: [cfg.deepagentAdapterCommand],
              env: byoLitellmEnv(cfg.deepagentModelKeyEnv, cfg.deepagentModelBaseUrlEnv),
            },
          ]
        : []),
      ...(hasDeepseek
        ? [
            {
              name: 'deepseek',
              type: 'byo',
              image: cfg.deepseekRuntimeImage,
              command: [cfg.deepseekAdapterCommand],
              env: byoLitellmEnv(cfg.deepseekModelKeyEnv, cfg.deepseekModelBaseUrlEnv),
            },
          ]
        : []),
      // Owner-built bundle images last: they are the only entries here whose image
      // came from a build this tenant asked for, so a collision with a catalog
      // harness name is impossible by the `bundle-` prefix, not by ordering.
      ...bundleHarnesses(input.bundles ?? [], orgEnv),
    ],
    // EgressPolicy objects: the outward origins an Agent may reach, and — on the
    // origins that carry a bearer credential — the Secret key the gateway substitutes
    // on every call. This is the only place a tenant credential is named for a BYO
    // runtime, and it is named as a reference, so the value never reaches the Actor.
    egress: [
      ...(needsQoderPolicy ? [qoderEgressPolicy(secretName, cfg)] : []),
      ...(hasByoLitellm ? [litellmEgressPolicy(secretName, litellmSecretKey, cfg.litellmUrl)] : []),
      ...(needsOtel ? [otelEgressPolicy()] : []),
    ],
    mcp: [WEBFETCH_MCP],
    templates: [
      ...catalogTemplates(catalog),
      ...bundleTemplates(input.bundles ?? [], catalog.map((m) => m.id)),
    ],
    agents: [
      ...catalogAgents(catalog),
      ...bundleAgents(input.bundles ?? [], catalog.map((m) => m.id)),
    ],
    commonLabels: { 'fleet.local/org-id': orgId, 'fleet.local/project-id': projectId },
  };
}

/**
 * A built bundle as one Harness entry. Two rules, both learned from the objects
 * above: an image that is not digest-pinned is dropped rather than rendered —
 * the CRD rejects a tag, and it does so after the release has been mutated — and
 * a `byo` harness must carry its adapter command, which the chart requires and
 * the claude/codex engines forbid. A `byo` entry with no adapter is a caller bug
 * rather than a configuration choice, so it throws instead of disappearing.
 */
export function bundleHarnessValue(b: BundleHarnessValue, orgEnv: { name: string; value: string }[]) {
  if (b.type === 'byo' && !b.adapter) throw new Error(`bundle ${b.name}: a byo harness needs its adapter command`);
  return {
    name: b.name,
    type: b.type,
    image: b.image,
    ...(b.type === 'byo' ? { command: [b.adapter!] } : {}),
    // A qoder-base bundle needs the same inert envelope the catalog's qoder Harness
    // carries: qodercli refuses to run when QODER_JOB_TOKEN is absent, and it must not
    // be handed a live token, which would freeze into the ActorTemplate and never
    // rotate. The EgressPolicy above substitutes the real job token per call.
    env: bundleEgressGrant(b) === 'qoder' ? [...orgEnv, { name: QODER_TOKEN_PLACEHOLDER_ENV, value: qoderJobTokenPlaceholder() }] : orgEnv,
  };
}

const renderable = (bundles: readonly BundleHarnessValue[]): BundleHarnessValue[] =>
  bundles.filter((b) => DIGEST_PIN.test(b.image));

export const bundleHarnesses = (
  bundles: readonly BundleHarnessValue[],
  orgEnv: { name: string; value: string }[],
) => renderable(bundles).map((b) => bundleHarnessValue(b, orgEnv));

// The bundle agent exists so an owner can chat a turn against the image they just
// built; it is the only way `verify` in the wizard means anything beyond "the
// cluster can pull this ref". It is labelled experimental in its description
// because the chart has no experimental flag to render — nothing in the CR would
// change if one were set here.
export const bundleTemplates = (bundles: readonly BundleHarnessValue[], modelIds: readonly string[]) => {
  const fallback = modelIds[0];
  if (!fallback) return [];
  return renderable(bundles).map((b) => ({
    name: `${b.name}-coding`,
    // A bundle may name its own model; one that this document does not carry would
    // fail the chart's referential check, so it falls back rather than throwing.
    modelConfig: b.model && modelIds.includes(b.model) ? b.model : fallback,
    description: `Plugin bundle on ${b.name} (experimental)`,
    systemPrompt: 'You are a concise coding agent. Plan, then act.\n',
    mcp: [WEBFETCH_MCP.name],
  }));
};

export const bundleAgents = (bundles: readonly BundleHarnessValue[], modelIds: readonly string[]) => {
  if (!modelIds[0]) return [];
  return renderable(bundles).map((b) => {
    const egress = bundleEgressGrants(b);
    return {
      name: `${b.name}-worker`,
      template: `${b.name}-coding`,
      harness: b.name,
      ...(egress.length ? { egress } : {}),
    };
  });
};

/**
 * Add or replace the bundle objects on a values document that already exists — the
 * read-modify-write `apply` step performs on the live release. Every bundle entry
 * is keyed by the `bundle-` name prefix, so a re-apply converges onto the stored
 * builds instead of accumulating a second copy of a runtime, and a bundle whose
 * build row was removed disappears from the release on the next apply.
 *
 * The model id comes from the document's own `models` list rather than the caller's
 * config, because the release is the thing being kept coherent: a template that
 * names a model the release does not have fails the chart's referential check.
 *
 * `egress` is reconciled the same way, because the chart checks it in both
 * directions: an agent naming a policy that is not there fails, and a policy no
 * agent names fails too. So the entry list is rebuilt from what the merged agents
 * actually reference — a bundle that moved off a BYO base stops carrying the grant,
 * and one that moved onto it gains the policy. `qoder` cannot be derived from the
 * release (its origins are config, not rendered anywhere in the values), so a
 * document that needs it and lacks it throws rather than rendering an Agent that
 * reports EgressPolicyNotFound at the first chat turn; `litellm` rides on the
 * release's own `litellm` section, which the chart requires anyway, and `otel` on a
 * constant.
 */
export function mergeTenantBundles(
  values: Record<string, unknown>,
  bundles: readonly BundleHarnessValue[],
  orgId: string,
  qoder?: QoderEgressSource,
) {
  const named = <T extends { name?: string }>(key: string) =>
    Array.isArray(values[key]) ? (values[key] as T[]) : [];
  const kept = <T extends { name?: string }>(key: string) =>
    named<T>(key).filter((entry) => !String(entry.name ?? '').startsWith('bundle-'));
  const modelIds = named<{ name: string }>('models').map((m) => String(m.name));
  const harnesses = [...kept('harnesses'), ...bundleHarnesses(bundles, orgEnvironment(orgId))];
  const agents = [...kept<{ name: string; egress?: string[] }>('agents'), ...bundleAgents(bundles, modelIds)];
  const wanted = new Set(agents.flatMap((a) => a.egress ?? []));
  const litellm = (values.litellm ?? {}) as { apiKeySecret?: string; apiKeySecretKey?: string; baseUrl?: string };

  const existing = named<{ name: string }>('egress').filter((p) => wanted.has(String(p.name ?? '')));
  const have = new Set(existing.map((p) => String(p.name)));
  const secretName = litellm.apiKeySecret ?? '';
  if (wanted.has('litellm') && !have.has('litellm')) {
    if (!secretName || !litellm.baseUrl) throw new Error('a bundle needs the litellm EgressPolicy but this release names no litellm section to build it from');
    existing.push(litellmEgressPolicy(secretName, litellm.apiKeySecretKey ?? litellmSecretKey, litellm.baseUrl));
  }
  if (wanted.has('qoder') && !have.has('qoder')) {
    if (!secretName || !qoder) throw new Error('a bundle needs the qoder EgressPolicy but this release has none and no Qoder origins were passed to build it from');
    existing.push(qoderEgressPolicy(secretName, qoder));
  }
  // `otel` needs neither: the collector origin is a constant of this module, not a
  // config input or a release field, so it is always rebuildable.
  if (wanted.has('otel') && !have.has('otel')) existing.push(otelEgressPolicy());

  return {
    ...values,
    harnesses,
    templates: [...kept('templates'), ...bundleTemplates(bundles, modelIds)],
    agents,
    egress: existing,
  };
}

const catalogTemplates = (catalog: readonly ModelCatalogEntry[]) =>
  catalog.map((m) => ({
    name: `${m.id}-coding`,
    modelConfig: m.id,
    description: `Fleet coding workflow (${m.label})`,
    systemPrompt: 'You are a concise coding agent. Plan, then act.\n',
    mcp: [WEBFETCH_MCP.name],
  }));

const catalogAgents = (catalog: readonly ModelCatalogEntry[]) =>
  catalog.map((m) => ({
    name: `${m.id}-worker`,
    template: `${m.id}-coding`,
    harness: harnessName(m.runtime),
    // The Qoder endpoint is a third-party origin, so it is granted explicitly
    // rather than inferred. A BYO deepagent/deepseek run needs the grant too: it
    // dials the in-cluster LiteLLM that the kagent/codex/claude translators reach
    // through a ModelConfig they compile, and no translator exists for a BYO image.
    // Every BYO agent also carries `otel`, the policy its harness env's
    // OTEL_EXPORTER_OTLP_ENDPOINT depends on; a kagent/app harness needs neither.
    ...(m.runtime === 'qoder' ? { egress: ['qoder', 'otel'] } : {}),
    ...(m.runtime === 'deepagent' || m.runtime === 'deepseek' ? { egress: ['litellm', 'otel'] } : {}),
  }));

export type TenantValues = ReturnType<typeof buildTenantValues>;
