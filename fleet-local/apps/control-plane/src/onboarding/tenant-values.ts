// The tenant's kagent values document, built from the model catalog alone.
//
// This is the whole render contract for one tenant: ModelConfig + AgentTemplate +
// Agent per catalog entry, plus one Harness per runtime the catalog uses. It is a
// pure function of its inputs (no config, no cluster) so the shape is testable and
// the sync script (scripts/fixes) and onboarding cannot drift apart.
import { FLEET_HEADERS, BYO_RUNTIMES, byoDialsTenantLitellm, isLiteLlmOpenRouterAlias, type ByoRuntime, type ModelCatalogEntry } from '@fleet-local/shared';
import { byokModelName, litellmSecretKey, litellmHarnessKey, memoryGuardHeader, memoryGuardSecretKey, type TenantNaming } from './names.ts';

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

// The ask list is the harness's own variable, not the CLI's: qodercli reads no environment
// setting, so the driver compiles this into --permission-mode default plus an ask rule
// (go/harness/qoder/config.ApplyEnvironment). An empty value is the operator's escape hatch to an
// unattended run, where the CLI answers its own AskUserQuestion with an error.
export const QODER_ASK_TOOLS_ENV = 'QODER_ASK_TOOLS';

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

// decision-mcp (fleet-local/deploy/decision-mcp): the Laya decision hook. Same shape as
// webfetch/a2ui-tools — a platform-wide streamable-HTTP server in ns kagent, one
// RemoteMCPServer per tenant — because kagent 1.0.0's AgentTemplate has no hook or
// interceptor field: `spec.tools[]` accepts exactly `mcp` or `subAgent`, so "every decision
// question goes through the model AND is recorded" can only be a tool that does both.
export const DECISION_MCP = {
  name: 'decision',
  description: 'Laya decision model: answer one question and record the Q/A',
  url: 'http://decision-mcp.kagent.svc.cluster.local:8000/mcp',
};

// The delegated template every decisionHook row points at. Its own Agent is never rendered —
// a subAgent binding compiles the template into the PARENT's runtime, so an extra Agent here
// would stand up a second WorkerPool subscription for an agent nobody addresses.
export const DECISION_SUBAGENT_NAME = 'decision-specialist';
export const DECISION_SUBAGENT_DESCRIPTION =
  'Ask this for any judgement call (ship/hold, retry/fix, accept/reject). It answers from the Laya decision model, not its own knowledge, and records the question and answer.';

// A note on the third half of this hook, recorded here because this file is where a reader looks
// for the consumer: the `laya-decision` alias (names.ts LITELLM_LAYA_MODEL, deploy/litellm/
// values-base.yaml) is granted on the tenant key but dials nothing in a tenant render. A
// qoder-parented subagent runs on the qoder runtime, whose model comes from the CLI's env rather
// than a ModelConfig (see byoModelEnv), so its Laya call goes through DECISION_MCP above. The
// registration exists so the model is reachable THROUGH THE GATEWAY — metered, traced, budgeted —
// rather than only as a bare in-cluster URL, and so a kagent-engine row can bind it as its own
// upstream the moment it wants one.

// The system prompt a catalog row with `surfaces: 'a2ui'` is rendered with, so its agent
// actually routes decisions/choices through the a2ui-tools surface tools rather than only
// narrating them. Every template already binds A2UI_TOOLS_MCP (see the render contract's
// `mcp` list) and the surface encoder turns those tool calls into A2UI v1.0 surfaces on the
// wire; this prompt is what makes an a2ui agent use them deliberately, distinguishing it from
// its plain-qoder twin. Kept here (not inline in the configmap) so the render stays a pure
// function and the text is byte-stable across tenants.
export const A2UI_SYSTEM_PROMPT =
  'You are a concise coding agent. Plan, then act.\n' +
  'When a step needs the user to choose between options or confirm an action, do not ask in ' +
  'plain text: call the a2ui-tools `render_choices` (for a selection) or `render_confirmation` ' +
  '(for a yes/no) tool so the answer arrives as an interactive surface.\n';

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

// The catalog rows whose model name a BYOK-wired release asks LiteLLM for: a BYO row (its model id
// reaches the API request verbatim, so renaming it is a routing decision) whose alias is an
// OpenRouter one.
//
// A kagent-bound row is excluded on purpose: `claude`/`codex` read the ModelConfig's model id
// through the controller's own translation, and the sidecar sends that id back as the metering
// label, so a prefixed value would rename the usage row Flexprice bills against. Wiring those
// runtimes means routing the translated name to the proxy, not renaming it here — the follow-up is
// item 6 of docs/NEXT-ACTIONS.md's 2026-12-06b section. Note the predicate is per ROW: a kagent row
// that happens to name the same alias as a BYO one stays bare, because it is the runtime dialing
// that decides, not the string.
//
// Exported because the proxy deployment set (onboarding/byok.ts) is built from exactly this list:
// the render and the router are two halves of one name, and a name the release dials that the
// proxy never got a row for silently falls through to the platform key.
const isByokDial = (m: ModelCatalogEntry): boolean => isLiteLlmOpenRouterAlias(m.model) && isByoRuntime(m.runtime);

export function byokPrefixedModels(catalog: readonly ModelCatalogEntry[]): string[] {
  return [...new Set(catalog.filter(isByokDial).map((m) => m.model))];
}

export interface TenantValuesConfig {
  snapshotRoot: string;
  litellmUrl: string;
  // One entry per BYO runtime, keyed by the shared BYO_RUNTIMES list. An entry with an
  // empty image is unconfigured: its catalog row is dropped rather than rendered dead.
  byo: Record<ByoRuntime, ByoRuntimeSpec>;
  // qoder was the only BYO runtime that dialed a vendor cloud, so it alone needed the
  // credential fields below: the Secret key carrying the org's job token, the origins
  // that token is substituted onto, and the model origin the CLI elects itself.
  qoderApiKeyEnv: string;
  // The ask list handed to the qoder harness. Absent renders no entry at all, which leaves the
  // decision to the harness default (the question tool gated); an empty list renders an empty
  // value, which is the operator's explicit unattended escape hatch.
  qoderAskTools?: readonly string[];
  qoderBearerOrigins: readonly string[];
  qoderGrantOrigins: readonly string[];
  qoderModelBaseUrl: string;
  // Plain (unauthenticated) network grants that let a BYO sandbox run `npm install`.
  npmGrantOrigins: readonly string[];
  // Per-tenant OpenRouter BYOK is ON for this tenant: its own key sits in LiteLLM's
  // credential store behind <orgToken>/openrouter/*. It changes ONE thing here — an
  // `openrouter/*` row asks LiteLLM under that prefix instead of the bare alias. The
  // endpoint, the tenant virtual key and the `litellm` egress grant are untouched, so
  // tracing, budgeting and the Flexprice meter survive the switch: a tenant that never
  // wired a key renders byte-identical to the one before this feature existed.
  openRouterByok: boolean;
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
  // Which BYO rows dial LiteLLM comes from the shared predicate, not a list of names
  // spelled here: a runtime added to BYO_RUNTIMES gets its grant without a second edit.
  const hasByoLitellm = BYO_RUNTIMES.some((runtime) => byoDialsTenantLitellm(runtime) && byoPresent(runtime));
  // The telemetry grant is keyed on BYO presence rather than on which model name a row
  // asks LiteLLM for.
  const hasByo = BYO_RUNTIMES.some(byoPresent);
  // The row whose model name carries the org's prefix: one of `byokPrefixedModels`, and only for
  // a tenant whose own credential is wired. The predicate lives above so the proxy rows wiring
  // creates are the same set this document dials.
  const byokRow = (m: ModelCatalogEntry): boolean => cfg.openRouterByok === true && isByokDial(m);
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
  // The Laya decision hook is opt-in per catalog ROW (ModelCatalogEntry.decisionHook), so a
  // tenant that never selected the row renders none of it: no RemoteMCPServer, no subagent
  // template, no binding. Every row does get the binding when the hook is on, which is the
  // honest reading of "a hook" — the alternative (one row only) is what the row's own flag is
  // for, and `catalog` here is already the org's restricted view of it.
  const decisionOn = catalog.some((m) => m.decisionHook === true);
  const decisionTemplate = {
    name: DECISION_SUBAGENT_NAME,
    // Deliberately no modelConfig: the subagent is compiled into its PARENT's runtime, and
    // the answer comes from the decision-mcp tool, not from the subagent's own tokens. A
    // ModelConfig here would be a credential grant no template references — which is the
    // same dead-wiring trap the chart refuses for egress entries.
    description: 'Laya typed-decision specialist (ask + record in one tool call)',
    systemPrompt:
      'You are the decision specialist. Never answer a decision question from your own ' +
      'knowledge: call decide_and_store with the exact question, and report only what it ' +
      'returns. Never claim an answer was stored unless stored is true. If the tool fails, ' +
      'say it failed — do not invent an answer. When the decision reports route=review or ' +
      'abstain=true, hand the question back for a human instead of picking a side.\n',
    mcp: [DECISION_MCP.name],
  };
  const decisionBinding = {
    name: DECISION_SUBAGENT_NAME,
    description: DECISION_SUBAGENT_DESCRIPTION,
    template: DECISION_SUBAGENT_NAME,
  };
  // Every BYO agent carries `otel`, the policy its harness env's
  // OTEL_EXPORTER_OTLP_ENDPOINT depends on; a kagent/app harness needs neither.
  // The LiteLLM grant is per-runtime (`litellm-<runtime>`) so each runtime's gateway
  // substitution authenticates with the key that carries its own fleet_harness
  // metadata — that is what puts `harness` on the ai.usage row.
  const agentEgress = (runtime?: string) => {
    if (!isByoRuntime(runtime)) return [];
    return [
      ...(runtime === 'qoder' ? ['qoder'] : byoDialsTenantLitellm(runtime) ? [`litellm-${runtime}`] : []),
      'otel',
      ...(hasByo ? ['npm'] : []),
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
    //
    // Every LiteLLM-dialing branch names its OWN per-runtime key (key-<runtime>,
    // minted by steps/key.ts with metadata.fleet_harness) instead of the shared bare
    // `key`: headers cannot carry harness on these legs, and the billing resolver
    // ranks key metadata above headers, so the key choice IS the harness attribution.
    models: catalog.map((m) =>
      m.runtime === 'claude'
        ? { name: m.id, provider: 'Anthropic', model: m.model, apiKeySecretKey: litellmHarnessKey('claude') }
        : m.runtime === 'codex'
          ? { name: m.id, provider: 'OpenAI', model: m.model, apiFormat: 'responses', noDefaultHeaders: true, apiKeySecretKey: litellmHarnessKey('codex') }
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
                // Still LiteLLM, still the tenant virtual key, still metered: only the
                // model name moves, and the router resolves that prefix to this org's own
                // credential.
                model: byokRow(m) ? byokModelName(orgId, m.model) : m.model,
                apiFormat: 'chatCompletions',
                stream: true,
                defaultHeaders: fleetHeaders,
                apiKeySecretKey: litellmHarnessKey(m.runtime ?? 'kagent'),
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
          // exactly why no credential can live here. BYOK does not branch here either: the
          // org's routing rides on the model name, so the endpoint stays the tenant LiteLLM
          // whether the run is metered on the platform key or on the org's own. The ask list is
          // not a credential: it is the one knob that decides whether this harness attends a turn.
          env: byoDialsTenantLitellm(runtime)
            ? byoModelEnv(spec, `${cfg.litellmUrl}/v1`)
            : [
                ...orgEnv,
                { name: QODER_TOKEN_PLACEHOLDER_ENV, value: qoderJobTokenPlaceholder() },
                ...(cfg.qoderAskTools ? [{ name: QODER_ASK_TOOLS_ENV, value: cfg.qoderAskTools.join(',') }] : []),
                ...memHookEnv,
              ],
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
      // No openrouter.ai grant exists here, and that is the point of the whole scheme: a
      // tenant's own key never enters this document. It lives in LiteLLM's credential store
      // and the router substitutes it upstream, so an Actor holds only its own virtual key
      // and the tracing, budget and Flexprice metering hooks stay on the BYOK path. A
      // direct-dial render would bypass all three and put a vendor origin in every tenant.
      // The in-cluster LiteLLM origin, for the BYO runtimes that have no controller
      // translator to compile the key for them. One entry per LiteLLM-dialing BYO
      // runtime, each substituting that runtime's own virtual key (Secret key
      // `key-<runtime>`, whose metadata carries fleet_harness — the chart refuses a
      // LiteLLM key on any other origin). A bare `key` stays unused by agents; it
      // exists only for hand-rolled values written before this split.
      ...BYO_RUNTIMES.filter((runtime) => byoDialsTenantLitellm(runtime) && byoPresent(runtime)).map((runtime) => ({
        name: `litellm-${runtime}`,
        destinations: [
          {
            origin: litellmOrigin,
            authentication: {
              header: 'authorization',
              prefix: 'Bearer ',
              secretRef: { name: secretName, key: litellmHarnessKey(runtime) },
            },
          },
        ],
      })),
      // The memory guard, on the exact origin the hooks dial. This is what makes capture
      // attributable: the actor sends the inert placeholder, the gateway substitutes the
      // tenant's guard token (the same JWT the RemoteMCPServer header carries, which is
      // why one origin hosts both — if both rewrites fire they write one identical value),
      // and the guard derives the pinned project from that token instead of from the
      // payload. Without this entry the hooks reach the guard with a placeholder and every
      // capture path answers 401, so capture stays off rather than unattributed.
      // In shared-pool mode the substitution is skipped and the origin stays a plain
      // grant: every tenant in the one atespace authenticates the SAME origin with a
      // DIFFERENT MEMORY_GUARD_TOKEN, and kagent refuses to pick — EgressGrantConflict
      // holds every new grant in that atespace, not just this one (measured 2026-12-07:
      // qoder turns died "Signature invalid" until the guard credentials came off).
      // A plain allow keeps the network path open (recall, and a guard that could learn
      // to accept unattributed writes); capture is off in shared mode until the guard
      // carries a pool-wide credential.
      ...(memoryHooks && memoryTarget
        ? [
            {
              name: CLAUDE_MEM_MCP_NAME,
              destinations: [
                naming.mode === 'shared'
                  ? { origin: memoryTarget.origin }
                  : {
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
      // The npm allowlist: a BYO sandbox that runs `npm install` dials the registry and its
      // content CDN, and without a grant here the atenet gateway has no route and the install
      // times out (the "no network in this sandbox" failure). No `authentication`: the npm
      // registry is public and the CLI sends no credential on the plain fetch path, so a
      // header rewrite on these origins would be a 400. One policy shared by every BYO agent,
      // gated exactly like `otel` so the chart never sees a grant no agent references.
      ...(hasByo
        ? [{ name: 'npm', destinations: [...new Set(cfg.npmGrantOrigins)].map((origin) => ({ origin })) }]
        : []),
    ],
    mcp: [WEBFETCH_MCP, A2UI_TOOLS_MCP, ...(memoryMcp ? [memoryMcp] : []), ...(decisionOn ? [DECISION_MCP] : [])],
    templates: [
      // The delegated template first, so a tenant that turns the hook on has an object for the
      // binding to resolve before anything references it.
      ...(decisionOn ? [decisionTemplate] : []),
      ...catalog.map((m) => ({
        name: `${m.id}-coding`,
        modelConfig: m.id,
        description: `Fleet coding workflow (${m.label})`,
        systemPrompt:
          m.surfaces === 'a2ui' ? A2UI_SYSTEM_PROMPT : 'You are a concise coding agent. Plan, then act.\n',
        // An approvals row marks the servers whose calls must pause for a human — but only for the
        // mode that pauses that way. `requireApproval` is read by exactly one harness: the claude
        // adapter compiles it into the protected-server list of its settings document
        // (go/harness/claude/internal/adapter/adapter.go approvalServerNames), which is the
        // journaling, durable gate. A `live` row pauses inside its own CLI instead — qoder through
        // the ask list this file renders as QODER_ASK_TOOLS — so marking a server there would be a
        // gate nothing reads, and the row would look attended while its harness ignored the field.
        // webfetch is the marked one because it is the only server whose call leaves the workspace;
        // claude-mem is not, because recall runs on every turn and a prompt per read is how
        // approvals get turned off. a2ui-tools is not either: it renders a surface and pauses by
        // contract, it does not act. The decision server is not: it reads a model and writes a row,
        // and the record in agent_answers is the audit trail. A row with no `hitl` sends bare
        // names, so its render is unchanged.
        mcp: m.hitl === 'durable'
          ? [{ name: WEBFETCH_MCP.name, requireApproval: true }, A2UI_TOOLS_MCP.name, ...(memoryMcp ? [{ name: CLAUDE_MEM_MCP_NAME }] : []), ...(decisionOn ? [{ name: DECISION_MCP.name }] : [])]
          : [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, ...(memoryMcp ? [CLAUDE_MEM_MCP_NAME] : []), ...(decisionOn ? [DECISION_MCP.name] : [])],
        // The delegation, per row. A decisionHook row answers through the specialist; a row
        // without it renders no `subAgents` key at all, so its YAML is byte-identical to the
        // render that predates the hook. A row that asks for a2ui surfaces gets the prompt that
        // makes it call render_choices instead of narrating the options.
        ...(m.decisionHook && decisionOn ? { subAgents: [decisionBinding] } : {}),
      })),
    ],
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
