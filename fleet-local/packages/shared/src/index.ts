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
// (fleet-local/deploy/flexprice/meters.json) and a rename orphans them mid-release; `tool`
// and `plugin` are added beside it. Tag meters are NON-ADDITIVE — `tagged=true` matches any
// non-empty tag list, so one call lands in every tag meter it belongs to.
export const BILLABLE_TAGS = ['planning', 'skill', 'mcp', 'tool', 'plugin'] as const;

export const MODELS = {
  mock: 'mock-gpt',
  claude: 'claude-sonnet-4',
} as const;

// P6: the chat model is configuration. FLEET_MODELS (BFF configmap) holds a JSON
// array of these entries; MODELS remains the fallback for the two originals.
export type HarnessRuntime = 'kagent' | 'claude' | 'codex' | 'qoder' | 'deepagent' | 'deepseek';

// The runtimes that have no kagent CRD key, so they reach the cluster as a `byo`
// Harness running a fleet-published image. Each one needs its own image to be
// configured before its catalog entry is offered.
export type ByoRuntime = Extract<HarnessRuntime, 'qoder' | 'deepagent' | 'deepseek'>;

export const HARNESS_RUNTIMES: readonly HarnessRuntime[] = [
  'kagent',
  'claude',
  'codex',
  'qoder',
  'deepagent',
  'deepseek',
];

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
  // 'deepagent' and 'deepseek' are also `byo` Harnesses on their published
  // images, but they are OpenAI-compatible CLIs: like 'kagent' they dial the
  // tenant's LiteLLM, with the virtual key substituted per call by an
  // EgressPolicy instead of compiled by a controller translator.
  runtime?: HarnessRuntime;
  // An experimental entry is rendered for the tenant but is never waited on
  // during onboarding and is hidden from the chat picker until it is proven.
  experimental?: boolean;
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
  label: 'DeepSeek Chat (DeepSeek runtime)',
  model: 'openrouter/deepseek/deepseek-chat',
  runtime: 'deepseek',
  experimental: true,
};

export const BYO_CATALOG_ENTRIES: Readonly<Record<ByoRuntime, ModelCatalogEntry>> = {
  qoder: QODER_CATALOG_ENTRY,
  deepagent: DEEPAGENT_CATALOG_ENTRY,
  deepseek: DEEPSEEK_CATALOG_ENTRY,
};

// Append order is stable so two deployments rendering the same images produce
// byte-identical values documents.
export const BYO_RUNTIMES: readonly ByoRuntime[] = ['qoder', 'deepagent', 'deepseek'];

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
  { id: 'flexprice', diagram: 5, deps: ['org'] },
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