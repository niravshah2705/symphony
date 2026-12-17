export * from './a2a.ts';
export * from './agui.ts';

// `userId` is the member UUID, `userEmail` the login. They were one field while only the
// cost page read it; a billing event needs a stable id for attribution and an email is
// neither stable nor a key, so the UUID keeps the `user_id` name and the email moves out.
export const FLEET_HEADERS = {
  orgId: 'x-fleet-org-id',
  projectId: 'x-fleet-project-id',
  userId: 'x-fleet-user-id',
  userEmail: 'x-fleet-user-email',
  harnessId: 'x-fleet-harness-id',
  sessionId: 'x-fleet-session-id',
} as const;

// kagent's own session header (internal/channel/models.go stamps `x-session-id`). The
// callback reads it as a fallback so a kagent-routed run still carries a session even
// though kagent does not carry our fleet baggage.
export const KAGENT_SESSION_HEADER = 'x-session-id' as const;

export const AUTH_HEADERS = {
  email: 'x-auth-request-email',
  user: 'x-auth-request-user',
  preferredUsername: 'x-auth-request-preferred-username',
  authorization: 'authorization',
} as const;

export const STRIPPED_CLIENT_HEADERS = [
  'x-auth-request-email',
  'x-auth-request-user',
  'x-auth-request-preferred-username',
  'x-auth-request-access-token',
  'x-forwarded-user',
  'x-forwarded-email',
  'x-forwarded-groups',
  'x-forwarded-preferred-username',
  'x-fleet-org-id',
  'x-fleet-project-id',
  'x-fleet-user-id',
  'x-fleet-user-email',
  'x-fleet-harness-id',
  'x-fleet-session-id',
  'x-user-id',
  'x-agent-name',
] as const;

export const BAGGAGE_KEYS = {
  orgId: 'fleet_org_id',
  projectId: 'fleet_project_id',
  userId: 'fleet_user_id',
  userEmail: 'fleet_user_email',
  harnessId: 'fleet_harness_id',
  conversationId: 'gen_ai.conversation.id',
} as const;

// The tag vocabulary that routes spend to a billable meter. `mcp` is kept rather than
// renamed to `tool` because the live meters filter on `tag_planning`/`tag_skill`/`tag_mcp`
// (seeded by an earlier `deploy/flexprice/meters.json`; the tag meters now live on only the
// Flexprice database, retired from the plan seed) and a rename orphans them mid-release;
// `tool` and `plugin` are added beside it. Tag meters are NON-ADDITIVE — `tagged=true`
// matches any non-empty tag list, so one call lands in every tag meter it belongs to.
export const BILLABLE_TAGS = ['planning', 'skill', 'mcp', 'tool', 'plugin'] as const;

export const MODELS = {
  mock: 'mock-gpt',
  claude: 'claude-sonnet-4',
} as const;

// P6: the chat model is configuration. FLEET_MODELS (BFF configmap) holds a JSON
// array of these entries; MODELS remains the fallback for the two originals.
export type HarnessRuntime =
  | 'kagent'
  | 'claude'
  | 'codex'
  | 'qoder'
  | 'deepagent'
  | 'deepseek'
  | 'opencode'
  | 'gemini';

// The runtimes that have no kagent CRD key, so they reach the cluster as a `byo`
// Harness running a fleet-published image. Each one needs its own image to be
// configured before its catalog entry is offered.
export type ByoRuntime = Extract<
  HarnessRuntime,
  'qoder' | 'deepagent' | 'deepseek' | 'opencode' | 'gemini'
>;

export const HARNESS_RUNTIMES: readonly HarnessRuntime[] = [
  'kagent',
  'claude',
  'codex',
  'qoder',
  'deepagent',
  'deepseek',
  'opencode',
  'gemini',
];

// How a runtime asks a human, and therefore what the answer is allowed to promise.
// 'durable' means the harness journals the pending request, so a resume after a reload —
// or one landing on a replacement pod after an actor restart — answers the call that
// is actually outstanding. 'live' means the question only exists inside the CLI
// process that asked it: refresh or restart abandons the turn. The mode reaches the
// model picker as a promise about the agent, so the two must not read the same — see
// apps/spa/src/pauseNote.ts.
export type HitlMode = 'durable' | 'live';

export const HITL_MODES: readonly HitlMode[] = ['durable', 'live'];

// Which harnesses can honor each kind of pause. `claude` and `codex` journal a parked turn, so a
// resume answers the call that is outstanding: they read the protected-server list out of their
// own MCP binding (adapter.approvalServerNames), which makes a marked row there a gate. `qoder`
// parks inside the CLI process: the compiler renders QODER_ASK_TOOLS into its harness env
// (apps/control-plane/src/onboarding/tenant-values.ts) and the driver answers over stdin, so the
// row may promise a pause but not one that survives a reload. On every other `byo` door nothing
// compiles an ask list into the bundle, so a marked row there runs `--auto`/`yolo` while the picker
// promises it asks — a config error, not a degraded mode, and it is rejected where the row is
// written.
export const HITL_CAPABLE_RUNTIMES: Record<HitlMode, readonly HarnessRuntime[]> = {
  durable: ['claude', 'codex'],
  live: ['qoder'],
};

export interface ModelCatalogEntry {
  id: string;
  label: string;
  model: string;
  default?: boolean;
  // P7: which Harness compiles this agent. 'claude' routes through an
  // Anthropic-provider ModelConfig (egress-injected x-api-key) on the
  // claude-harness image; 'codex' stays on the OpenAI provider but requires
  // apiFormat responses and rejects defaultHeaders; 'kagent' (default) keeps
  // the OpenAI wire + headers. 'qoder' compiles a kagent `byo` Harness running
  // the published qoder-runtime image, dialing Qoder directly with the org's own
  // token (Secret key QODER_API_KEY) substituted per call by an EgressPolicy.
  // 'deepagent', 'deepseek', 'opencode' and 'gemini' are
  // also `byo` Harnesses on their published images, but they are OpenAI-compatible
  // CLIs: like 'kagent' they dial the tenant's LiteLLM, with the virtual key
  // substituted per call by an EgressPolicy instead of compiled by a controller
  // translator.
  runtime?: HarnessRuntime;
  // The Harness this row's Agent binds, overriding what `runtime` implies. A row
  // needs it when the runtime has more than one image: claude compiles against both
  // the release claude-harness and the fleet-published claude-runtime, and only the
  // latter carries the pending-turn machinery. Name, not type — see
  // `harnesses[]` in apps/control-plane/src/onboarding/tenant-values.ts.
  harness?: string;
  // Present when the harness image behind this row can pause a turn on a human, and
  // which of the two kinds of pause it is. Absent means the run never asks: it
  // auto-approves every tool call, which is what every byo row but qoder ships today.
  hitl?: HitlMode;
  // An experimental entry is rendered for the tenant but is never waited on
  // during onboarding and is hidden from the chat picker until it is proven.
  experimental?: boolean;
  // A row whose agent is instructed to render its choices and confirmations as
  // interactive A2UI v1.0 surfaces (the a2ui-tools `render_choices` /
  // `render_confirmation` tools) instead of inline text. It drives the template
  // systemPrompt in onboarding/tenant-values.ts only — the a2ui-tools MCP binding
  // and the surface encoder (agui/encode.ts) are already generic across every row,
  // so this is the prompt that makes an a2ui agent behave differently from its plain
  // qoder twin, not a separate transport.
  surfaces?: 'a2ui';
  // The model's context window in tokens. Absent means unknown, and the UI then
  // shows token counts without a percentage; present is what turns the per-turn
  // usage event into the ctx-fill readout.
  contextWindow?: number;
  // This row's AgentTemplate delegates judgement calls to the fleet's Laya decision
  // subagent: the render adds one shared subagent template bound to the decision-mcp
  // tool, which asks Laya and records the question/answer in the same call. Absent (every
  // row that predates the hook) renders no delegation at all, so an unrelated tenant's
  // release stays byte-identical.
  decisionHook?: boolean;
}

export const DEFAULT_MODEL_CATALOG: readonly ModelCatalogEntry[] = [
  { id: 'mock', label: 'Mock GPT (offline)', model: 'mock-gpt', default: true },
  { id: 'claude', label: 'Claude Sonnet 4.6', model: 'claude-sonnet-4' },
  {
    id: 'nemotron',
    label: 'Nemotron 3 Ultra 550B (free)',
    model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  },
  {
    id: 'nemotron-claude',
    label: 'Nemotron 550B (Claude Code runtime)',
    model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
    runtime: 'claude',
  },
  {
    id: 'nemotron-codex',
    label: 'Nemotron 550B (Codex runtime)',
    model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
    runtime: 'codex',
  },
];

export function parseModelCatalog(json: string | undefined): ModelCatalogEntry[] {
  if (!json) return [...DEFAULT_MODEL_CATALOG];
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('FLEET_MODELS must be a non-empty JSON array');
  const out = parsed as ModelCatalogEntry[];
  for (const m of out) {
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(m.id ?? '') || !m.model || !m.label) {
      throw new Error(`FLEET_MODELS entry invalid: ${JSON.stringify(m)}`);
    }
    if (m.runtime !== undefined && !HARNESS_RUNTIMES.includes(m.runtime)) {
      throw new Error(`FLEET_MODELS entry runtime must be ${HARNESS_RUNTIMES.join('|')}: ${JSON.stringify(m)}`);
    }
    if (m.experimental !== undefined && typeof m.experimental !== 'boolean') {
      throw new Error(`FLEET_MODELS entry experimental must be a boolean: ${JSON.stringify(m)}`);
    }
    if (m.surfaces !== undefined && m.surfaces !== 'a2ui') {
      throw new Error(`FLEET_MODELS entry surfaces must be 'a2ui': ${JSON.stringify(m)}`);
    }
    // Read with `=== true` on the render side, so a stray string here would otherwise be a
    // row that claims the hook and silently gets none.
    if (m.decisionHook !== undefined && typeof m.decisionHook !== 'boolean') {
      throw new Error(`FLEET_MODELS entry decisionHook must be a boolean: ${JSON.stringify(m)}`);
    }
    if (m.contextWindow !== undefined && (!Number.isInteger(m.contextWindow) || m.contextWindow <= 0)) {
      throw new Error(`FLEET_MODELS entry contextWindow must be a positive integer: ${JSON.stringify(m)}`);
    }
    if (m.hitl !== undefined && !HITL_MODES.includes(m.hitl)) {
      throw new Error(`FLEET_MODELS entry hitl must be ${HITL_MODES.join('|')}: ${JSON.stringify(m)}`);
    }
    if (m.hitl !== undefined && !HITL_CAPABLE_RUNTIMES[m.hitl].includes(m.runtime ?? 'kagent')) {
      throw new Error(
        `FLEET_MODELS entry declares hitl: '${m.hitl}' on runtime ${JSON.stringify(m.runtime ?? 'kagent')}, which cannot pause that way: ` +
          `only ${HITL_CAPABLE_RUNTIMES[m.hitl].join(' and ')} can. Drop "hitl" or move the row. ${JSON.stringify(m)}`,
      );
    }
    // A harness is a Kubernetes object name, and the chart's referential check is what
    // catches a wrong one — after onboarding has already mutated the tenant. Same shape
    // the id above is held to, so the two never disagree about what is legal.
    if (m.harness !== undefined && !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(m.harness)) {
      throw new Error(`FLEET_MODELS entry harness must be a lowercase dashed name: ${JSON.stringify(m)}`);
    }
  }
  if (!out.some((m) => m.default)) out[0] = { ...out[0]!, default: true };
  return out;
}

// The BYO entries are opt-in: each is only appended to the catalog when the BFF
// is configured with that runtime's digest-pinned image (config.<runtime>RuntimeImage),
// so a deployment without the image never renders a dead agent.
export const QODER_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'qoder',
  label: 'Qwen3.8 Flash (Qoder runtime)',
  // A Qoder-native model id, not a LiteLLM alias: the qoder agent dials Qoder's own
  // endpoint, so nothing here is resolved against the LiteLLM model list.
  model: 'qwen3.8-flash',
  runtime: 'qoder',
  // Live, not durable: the qoder park is the CLI process itself, so an AskUserQuestion
  // waits while the actor holds it and is gone after a restart. See driver/ask.go.
  hitl: 'live',
};

// `experimental` is what stops onboarding from waiting on an agent that may never
// go Ready and keeps it out of the chat picker, so a row carries it until a turn
// returns through it in-cluster.
//
// deepagent has: one settled on the shared tenant against the digest pinned in
// `deploy/bff/configmap.yaml`, which is the row's only gate.
//
// deepseek has a second one, and it is the image rather than the turn. A build whose
// argv stops at `--profile headless` boots, streams, and ends in MISSING_CREDENTIAL
// for the provider route that profile ships with — `deepseek-official`, never the
// tenant's LiteLLM origin, so no EgressPolicy substitution is ever addressed. Only the
// profile patch this branch's driver passes puts the gateway in front of the CLI, so the
// row cannot be proven until a build carrying it is published.
export const DEEPAGENT_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'deepagent',
  label: 'Nemotron 550B (DeepAgent runtime)',
  model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  runtime: 'deepagent',
};

export const DEEPSEEK_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'deepseek',
  label: 'Nemotron 550B (DeepSeek runtime)',
  model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  runtime: 'deepseek',
  experimental: true,
};

// The two that follow are the remaining published runtime images. They are BYO in
// the same shape as deepagent/deepseek — an OpenAI-compatible CLI dialing the
// tenant's LiteLLM with an inert key the EgressPolicy replaces — and opencode is the
// third to settle a turn: its Go config decodes the ADK bundle
// (`go/harness/opencode/config`), and the digest pinned in `deploy/bff/configmap.yaml`
// is the rebuild that carries it. A tenant's `message:stream` turn came back COMPLETED
// with this row's own Nemotron id answering, which was the whole gate.
//
// gemini carries `experimental` — rendered, never waited on, absent from the chat
// picker — until a turn returns through it.
export const OPENCODE_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'opencode',
  label: 'Nemotron 550B (OpenCode runtime)',
  model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  runtime: 'opencode',
};

export const GEMINI_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'gemini',
  label: 'Nemotron 550B (Gemini CLI runtime)',
  model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  runtime: 'gemini',
  experimental: true,
};

export const BYO_CATALOG_ENTRIES: Readonly<Record<ByoRuntime, ModelCatalogEntry>> = {
  qoder: QODER_CATALOG_ENTRY,
  deepagent: DEEPAGENT_CATALOG_ENTRY,
  deepseek: DEEPSEEK_CATALOG_ENTRY,
  opencode: OPENCODE_CATALOG_ENTRY,
  gemini: GEMINI_CATALOG_ENTRY,
};

// Append order is stable so two deployments rendering the same images produce
// byte-identical values documents.
export const BYO_RUNTIMES: readonly ByoRuntime[] = [
  'qoder',
  'deepagent',
  'deepseek',
  'opencode',
  'gemini',
];

// Whether a BYO runtime dials the tenant's LiteLLM. Every one of them does except
// qoder, which dials Qoder's own endpoint with a minted job token — so this is the
// single source for "needs the litellm EgressPolicy" rather than a per-runtime list
// the renderer has to remember to extend.
export function byoDialsTenantLitellm(runtime: ByoRuntime): boolean {
  return runtime !== 'qoder';
}

// The LiteLLM router's provider-prefix form for OpenRouter (deploy/litellm's
// `openrouter/*` passthrough deployment). It is LiteLLM's routing instruction, not part
// of what the vendor accepts, and it is the marker of the rows a per-tenant key can
// route: an org-prefixed BYOK name is only ever `<orgToken>/` in front of one of these.
export const LITELLM_OPENROUTER_PREFIX = 'openrouter/';

export function isLiteLlmOpenRouterAlias(model: string): boolean {
  return model.startsWith(LITELLM_OPENROUTER_PREFIX) && model.length > LITELLM_OPENROUTER_PREFIX.length;
}

// The runtimes that authenticate to the tenant's LiteLLM, so each needs its own
// virtual key carrying `fleet_harness` metadata. Not byoDialsTenantLitellm: kagent,
// claude and codex dial LiteLLM through their ModelConfig without being BYO. Qoder is
// the only exclusion — its leg authenticates to qoder.sh, never LiteLLM.
// A row with no runtime is the kagent translation (tenant-values `runtime ?? 'kagent'`).
export function litellmKeyedRuntimes(catalog: readonly { runtime?: HarnessRuntime }[]): HarnessRuntime[] {
  const present = new Set(catalog.map((m) => m.runtime ?? 'kagent'));
  return HARNESS_RUNTIMES.filter((r) => r !== 'qoder' && present.has(r));
}

// DigestPin is what the kagent Harness CRD demands of workload.image: a tag is
// rejected at apply time, after onboarding has already mutated the tenant.
export const DIGEST_PIN = /@sha256:[a-f0-9]{64}$/;

// withByoCatalog appends each BYO entry only when the deployment has that
// runtime's image to render. An explicit row for that runtime in FLEET_MODELS
// wins, so an operator can override the label/model/policy.
export function withByoCatalog(
  catalog: ModelCatalogEntry[],
  images: Partial<Record<ByoRuntime, string>>,
): ModelCatalogEntry[] {
  let out = catalog;
  for (const runtime of BYO_RUNTIMES) {
    if (!images[runtime] || out.some((m) => m.runtime === runtime)) continue;
    out = [...out, { ...BYO_CATALOG_ENTRIES[runtime] }];
  }
  return out;
}

// The one row that can pause a turn today. It binds the release's own `claude` Harness, which
// is what the installed kagent controller runs: that harness image carries the pending-turn
// journal (`claude-pending`, `deferred_tool_use`, `requireApproval` in its binary) and its
// Claude CLI equals the `expected_claude_version` the controller writes into the bootstrap
// descriptor.
//
// `custom-claude` — this repo's claude-runtime image, newer than the release — is therefore
// NOT the harness this row can use. The controller's bootstrap wins over the image's own
// pin, and a CLI that does not equal it makes the runtime exit at boot: the actor never
// serves /readyz and the Agent loops in ActorTemplateRetrying. Bind this row to
// `custom-claude` (an explicit FLEET_MODELS row) only on a cluster whose kagent pins the
// same Claude release the image installs.
//
// `hitl: 'durable'` is the journal claim, not a UI claim: the park survives a killed actor
// because the request lives in `<durable>/adapter/claude-pending.json`, and the resume
// replays `claude --resume <sessionID>`.
export const CLAUDE_HITL_CATALOG_ENTRY: ModelCatalogEntry = {
  id: 'claude-hitl',
  label: 'Nemotron 550B (Claude runtime, approvals on)',
  model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
  runtime: 'claude',
  hitl: 'durable',
};

// Appends the approvals row unless FLEET_MODELS already carries that id — an explicit row
// still wins, so an operator can relabel it, retire it, or move it onto `custom-claude`.
// It needs no image gate: the row rides the `claude` Harness the renderer emits for the row
// itself. What it does need is a kagent release whose claude harness carries the pending-turn
// journal; on an older one the row renders and every turn answers without ever pausing.
export function withClaudeHitlCatalog(catalog: ModelCatalogEntry[]): ModelCatalogEntry[] {
  if (catalog.some((m) => m.id === CLAUDE_HITL_CATALOG_ENTRY.id)) return catalog;
  return [...catalog, { ...CLAUDE_HITL_CATALOG_ENTRY }];
}

// The catalog one org was provisioned from. `ids` is a restriction and not a
// snapshot: empty means the whole catalog, so an org created before a runtime
// existed still receives it, and a create that ticked everything stores nothing.
// Order always comes from `catalog`, never from the submitted selection, so the
// render contract is identical for two orgs that selected the same rows differently.
export function selectCatalog(
  catalog: readonly ModelCatalogEntry[],
  ids: readonly string[],
): ModelCatalogEntry[] {
  if (ids.length === 0) return [...catalog];
  const picked = catalog.filter((m) => ids.includes(m.id));
  // An org with no rows has no Agent for `attach` to bind and no model to offer in
  // the picker, which is a worse failure than provisioning a row it declined. So a
  // selection that matches nothing — every id retired from the catalog, or a hand
  // written row — falls back to the whole catalog instead of returning [].
  return picked.length > 0 ? picked : [...catalog];
}

// Validate a create-time selection against the live catalog: dedupe, keep the ids
// the deployment actually has, report the rest so the route can name both halves
// in its 400. A fixed UI list against a configurable catalog drifts silently
// otherwise, and the silent version is an org missing an agent the operator ticked.
export function normalizeAgentSelection(
  submitted: readonly string[],
  catalog: readonly ModelCatalogEntry[],
): { ids: string[]; unknown: string[] } {
  const known = new Set(catalog.map((m) => m.id));
  const ids: string[] = [];
  const unknown: string[] = [];
  for (const value of submitted) {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || ids.includes(id)) continue;
    if (known.has(id)) ids.push(id);
    else unknown.push(id);
  }
  // Full coverage is stored as empty rather than as the id list, so a row added to
  // the catalog later reaches an org that asked for everything.
  return { ids: ids.length === known.size ? [] : ids, unknown };
}

export function encodeBaggage(entries: Record<string, string | undefined>): string {
  return Object.entries(entries)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join(',');
}

export function decodeBaggage(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const member of header.split(',')) {
    const eq = member.indexOf('=');
    if (eq <= 0) continue;
    const key = member.slice(0, eq).trim();
    const raw = member.slice(eq + 1).trim();
    if (!key || !raw) continue;
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

// The one place the fleet identity channel is built. Every producer of a billable run
// must stamp through here, because the billing event's attribution is exactly these
// fields: an org/project that arrives only from the virtual key's metadata is per-tenant
// by construction, while user/harness/session have no key-side fallback at all, so a
// caller that skips this helper bills an unattributable run.
//
// Baggage is the propagation channel (it survives into the actor when
// OTEL_PROPAGATORS=tracecontext,baggage); the x-fleet-* headers are the static fallback
// for the hops that drop it. Both are written from the same object so they cannot
// disagree. The header VALUES replace whatever a client sent, and every name here is in
// STRIPPED_CLIENT_HEADERS, so a browser cannot forge attribution on the proxy paths that
// forward raw headers.
export interface FleetIdentityFields {
  orgId?: string;
  projectId?: string;
  userId?: string;
  userEmail?: string;
  harnessId?: string;
  sessionId?: string;
}

export function fleetIdentityHeaders(id: FleetIdentityFields): Record<string, string> {
  const session = id.sessionId ?? '';
  const pairs: Record<string, string | undefined> = {
    [FLEET_HEADERS.orgId]: id.orgId,
    [FLEET_HEADERS.projectId]: id.projectId,
    [FLEET_HEADERS.userId]: id.userId,
    [FLEET_HEADERS.userEmail]: id.userEmail,
    [FLEET_HEADERS.harnessId]: id.harnessId,
    [FLEET_HEADERS.sessionId]: session,
  };
  // Empty means "this hop does not know", not "the identity is empty" — sending the
  // header blank would let a later hop's value be overwritten by nothing.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(pairs)) {
    if (value) headers[name] = value;
  }
  const bag = encodeBaggage({
    [BAGGAGE_KEYS.orgId]: id.orgId,
    [BAGGAGE_KEYS.projectId]: id.projectId,
    [BAGGAGE_KEYS.userId]: id.userId,
    [BAGGAGE_KEYS.userEmail]: id.userEmail,
    [BAGGAGE_KEYS.harnessId]: id.harnessId,
    [BAGGAGE_KEYS.conversationId]: session,
  });
  if (bag) headers.baggage = bag;
  return headers;
}

// One canonical UUID per org/project across every system and environment: no prefixes.
export function customerId(orgUuid: string): string {
  return orgUuid;
}

export function actorComputeEventId(orgUuid: string, sessionId: string): string {
  return `ev:${orgUuid}:${sessionId}:actor-compute`;
}

export const ONBOARDING_STEPS = [
  { id: 'org', diagram: 1, deps: [] },
  { id: 'namespace', diagram: 6, deps: ['org'] },
  { id: 'project', diagram: 2, deps: ['org'] },
  // The billing plan is a GLOBAL Flexprice object shared by every org: resolved by name
  // first, created once if missing, so a fresh environment reuses it instead of chasing
  // the per-database plan id the BFF used to read from boot config.
  { id: 'plan', diagram: 10, deps: ['org'] },
  { id: 'flexprice', diagram: 5, deps: ['org', 'plan'] },
  { id: 'key', diagram: 8, deps: ['org', 'project'] },
  { id: 'workflow', diagram: 3, deps: ['namespace', 'key'] },
  { id: 'agent', diagram: 7, deps: ['workflow'] },
  { id: 'attach', diagram: 4, deps: ['project', 'agent'] },
  { id: 'limits', diagram: 9, deps: ['flexprice', 'key'] },
] as const;

// The onboarding DAG run backwards: one teardown step per create step, so nothing
// provisioned is left behind. Order is not decoration —
//   key before namespace: the raw LiteLLM virtual key exists only in that Secret,
//     so deleting the namespace first orphans a key that can still spend;
//   workspace (WorkerPool) before namespace: namespace deletion alone can leave
//     atelet-managed gVisor sandboxes running;
//   flexprice last-but-one: cancelling the subscription invoices the open usage
//     period, which must happen after the compute has actually stopped;
//   access dead last: an incomplete teardown must not hide the org from the owner
//     who has to retry it.
export const OFFBOARDING_STEPS = [
  { id: 'release', diagram: 3, deps: [] },
  { id: 'detach', diagram: 4, deps: ['release'] },
  { id: 'key', diagram: 8, deps: ['release'] },
  { id: 'workspace', diagram: 6, deps: ['release'] },
  { id: 'team', diagram: 2, deps: ['key'] },
  { id: 'namespace', diagram: 6, deps: ['workspace', 'key'] },
  { id: 'substrate', diagram: 6, deps: ['namespace'] },
  { id: 'flexprice', diagram: 5, deps: ['team'] },
  { id: 'access', diagram: 1, deps: ['substrate', 'flexprice'] },
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number]['id'];
export type OffboardingStepId = (typeof OFFBOARDING_STEPS)[number]['id'];
export type StepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StepState<S extends string = OnboardingStepId> {
  step: S;
  status: StepStatus;
  attempt: number;
  idempotencyKey: string;
  result?: Record<string, unknown>;
  error?: string;
}

export interface StepDef<S extends string> {
  readonly id: S;
  readonly deps: readonly S[];
}

export function stepDef(id: OnboardingStepId | OffboardingStepId) {
  const def = [...ONBOARDING_STEPS, ...OFFBOARDING_STEPS].find((s) => s.id === id);
  if (!def) throw new Error(`unknown step: ${id}`);
  return def;
}

// Selectable = not yet done, not in flight, and every dependency already done.
// A failed dependency blocks its dependents; an independent sibling still runs.
export function runnableSteps<S extends string>(
  steps: readonly StepDef<S>[],
  states: Partial<Record<S, StepState<S>>>,
): S[] {
  return steps
    .filter((def) => {
      const own = states[def.id];
      if (own && (own.status === 'done' || own.status === 'running')) return false;
      return def.deps.every((dep) => states[dep]?.status === 'done');
    })
    .map((def) => def.id);
}

export function nextRunnableSteps(
  states: Partial<Record<OnboardingStepId, StepState<OnboardingStepId>>>,
): OnboardingStepId[] {
  return runnableSteps(ONBOARDING_STEPS, states);
}

export function nextRunnableOffboardSteps(
  states: Partial<Record<OffboardingStepId, StepState<OffboardingStepId>>>,
): OffboardingStepId[] {
  return runnableSteps(OFFBOARDING_STEPS, states);
}

export interface CostRow {
  orgId: string;
  projectId?: string;
  userId?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Token credits, the ledger unit: 100 token credits = 1 credit = ₹1. Never USD. */
  credits: number;
  actorSeconds: number;
}