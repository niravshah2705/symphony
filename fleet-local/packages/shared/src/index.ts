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

// The MCP servers the LiteLLM gateway fronts (ARC-74 D), by the name the proxy knows them under.
//
// These are NOT the RemoteMCPServer CR names: an MCP server name may not contain `-`, because
// MCP_TOOL_PREFIX_SEPARATOR defaults to `-` and LiteLLM rejects a name holding it, so the gateway
// says `a2ui` and `markitdown` where the CR says `a2ui-tools` and `markitdown-mcp`. The pairing
// lives on the four constants below (each carries its `gatewayName` next to the render shape), and
// fleet-local/deploy/litellm/test_litellm_values.py fails if the two sides ever disagree about the
// set or about the address behind a name — a grant naming a server the values file does not declare
// resolves to nothing, silently, with the tools/list call still answering.
//
// Only credential-free in-cluster servers may join this list. A credentialed one belongs in the
// proxy's own encrypted credential store (the BYOK pattern in clients/litellm.ts), never in the
// ConfigMap that every model call's pod can read — AGENTS.md §3, "never a fifth place for a key".
export const GATEWAY_MCP_SERVERS = ['webfetch', 'a2ui', 'decision', 'markitdown'] as const;
export type GatewayMcpServer = (typeof GATEWAY_MCP_SERVERS)[number];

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
  // This row's agent reaches the listed MCP servers THROUGH THE GATEWAY instead of dialling each pod
  // directly (ARC-74 D). One RemoteMCPServer is rendered per eligible runtime at
  // `<litellm>/mcp`, and this row's template binds THAT server in place of the direct servers it
  // covers — binding both would show the model every schema twice, which is the cost this is meant
  // to remove, not an addition to it. The minted key carries `object_permission.mcp_servers` +
  // `mcp_tool_search_enabled`, so tools/list answers with the four virtual tools
  // (`mcp_tool_search`, `mcp_tool_call`, `agent_search`, `skill_search`) instead of the catalog.
  //
  // Two constraints the render cannot enforce on its own, checked here instead:
  //
  // 1. Only a runtime that already has an EgressPolicy destination on the LiteLLM origin may opt in
  //    (`runtimeGrantsLiteLlmEgress`). The gateway front is an HTTP hop like the model call, so a
  //    row whose runtime has no grant there would render a server that answers nothing — the same
  //    dead-wiring trap the chart refuses for an egress entry no agent references.
  // 2. The grant lives on the KEY, and the key is per RUNTIME, so every row of one runtime must
  //    declare the same set. Two rows of the same runtime disagreeing would give both agents the
  //    union, which means row A's agent could call a server row A never opted into.
  //
  // Absent (every row that predates this) grants nothing and renders nothing, so an unrelated
  // tenant's release and key stay byte-identical. The names are gateway names — see
  // GATEWAY_MCP_SERVERS — not the CR names.
  mcpViaGateway?: readonly string[];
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
    // A name the proxy does not have is not a typo that fails closed: the grant is accepted, the
    // server answers nothing, and the agent loses the tool with no error anywhere. Same shape the
    // values file's own keys are held to (no `-`) — that is what a non-member here would become.
    if (m.mcpViaGateway !== undefined) {
      if (!Array.isArray(m.mcpViaGateway) || m.mcpViaGateway.some((s) => typeof s !== 'string')) {
        throw new Error(`FLEET_MODELS entry mcpViaGateway must be an array of server names: ${JSON.stringify(m)}`);
      }
      const unknown = m.mcpViaGateway.filter((s) => !GATEWAY_MCP_SERVERS.includes(s as GatewayMcpServer));
      if (unknown.length > 0) {
        throw new Error(
          `FLEET_MODELS entry mcpViaGateway names ${unknown.join(', ')}, which the gateway does not front ` +
            `(one of ${GATEWAY_MCP_SERVERS.join(', ')} — gateway names, not RemoteMCPServer CR names): ${JSON.stringify(m)}`,
        );
      }
      // Checked here rather than at render time because the render cannot fail loudly: it would
      // simply omit the binding, and the operator would read a healthy release with no MCP tools.
      if (m.mcpViaGateway.length > 0 && !runtimeGrantsLiteLlmEgress(m.runtime ?? 'kagent')) {
        throw new Error(
          `FLEET_MODELS entry mcpViaGateway requires a runtime that already dials the tenant's LiteLLM ` +
            `through an EgressPolicy grant; ${JSON.stringify(m.runtime ?? 'kagent')} has none, so the gateway ` +
            `MCP server would be unreachable from this agent. Drop "mcpViaGateway" or move the row: ${JSON.stringify(m)}`,
        );
      }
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
  // The MCP grant is a property of the virtual key, and the key is minted per RUNTIME
  // (`key-<runtime>`), so two rows on one runtime necessarily share one server list. Refuse the
  // disagreement at parse time: rendering the union silently would hand row A's agent a server
  // only row B opted into, and the audit trail would show a grant nobody asked for.
  const grantByRuntime = new Map<string, string>();
  for (const m of out) {
    if (!m.mcpViaGateway?.length) continue;
    const runtime = m.runtime ?? 'kagent';
    const key = [...m.mcpViaGateway].sort().join(',');
    const prior = grantByRuntime.get(runtime);
    if (prior !== undefined && prior !== key) {
      throw new Error(
        `FLEET_MODELS rows on runtime ${runtime} disagree about mcpViaGateway (${prior} vs ${key}). ` +
          `One virtual key serves every row of a runtime, so the gateway grant must be identical across them.`,
      );
    }
    grantByRuntime.set(runtime, key);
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

// Which runtimes can be given a gateway-MCP binding at all: the ones whose Agent already carries an
// EgressPolicy destination on the LiteLLM origin with a Bearer the gateway substitutes
// (`litellm-<runtime>` in onboarding/tenant-values.ts). A row on any other runtime would render an
// MCP server its Actor cannot authenticate to, and an unreachable MCP server is not an error — it
// is an empty tools/list that reads as "this agent has no tools".
//
// The predicate is ONE author with the egress list on purpose: adding a LiteLLM-dialing runtime to
// BYO_RUNTIMES gets both the grant and the eligibility, and taking one away gets neither.
export function runtimeGrantsLiteLlmEgress(runtime: string | undefined): boolean {
  return (
    runtime !== undefined &&
    (BYO_RUNTIMES as readonly string[]).includes(runtime) &&
    byoDialsTenantLitellm(runtime as ByoRuntime)
  );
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

// ---------------------------------------------------------------------------
// Create-time harness setup: ask runtime + model + plugins (+ hitl + system
// prompt), DERIVE the row.
//
// The catalog deliberately carries several mappings per harness (qoder, qoder-a2ui,
// qoder-a2ui-mcp and qoder-decision differ only in a row-level flag; one Nemotron model
// spans four rows). A person creating a tenant knows which harness they want and which
// MCP servers the agent should be able to dial — not which mapping row id encodes it —
// so the create form asks {runtime, model, pluginIds, hitl, systemMessage} and this
// helper collapses that to one catalog row. The answer lands in the SAME
// OrgOnboardConfig the Harness tab reads and writes (agentIds / pluginIds /
// systemMessage), so what the form created is byte-identical to what the tab would have
// saved, and the tab is the fine-tuning surface afterwards rather than a second opinion.
//
// A2UI and the decision hook are NOT their own questions any more. Both are
// PLUGIN_CATALOG entries whose binding is the whole feature, so a checkbox per view of
// one truth is what made the old form read as two lists of nearly the same items.
// Selecting the plugin asks for the row; `hitl` stays a tick because it is a runner
// promise, not a server the tenant can dial.

/**
 * The org/create contract version, reported by `/healthz` and echoed in the body of an
 * unmatched `/api` route. A bundle from one plane and a control plane from the other used to
 * answer with bare `{"error":"not found"}`; now the 404 names this number, so comparing the two
 * (`curl -s …/healthz` against what the error said) is one lookup rather than a git bisect. The
 * SPA does not need to hold a copy: a number in its own bundle would be a second thing to keep
 * in sync, which is the bug. Bump by one whenever the create-options payload or the
 * `POST /api/orgs` body changes shape.
 */
export const FLEET_API_VERSION = 2;

/** Row-level flags the create answer implies. Derived from pluginIds / hitl, never asked. */
export type RowFeature = 'a2ui' | 'decision' | 'hitl';

export interface HarnessSetupAnswer {
  runtime: HarnessRuntime;
  /** Exact ModelCatalogEntry.model string. */
  model: string;
  /** PLUGIN_CATALOG ids to bind. a2ui-tools and decision also demand a row that carries them. */
  pluginIds: string[];
  /** Ask for a row whose harness can pause a turn for human approval. */
  hitl?: boolean;
  /** Literal system prompt for the coding templates. Absent = the platform default. */
  systemMessage?: string;
}

export interface DerivedSelection {
  rowId: string;
  config: OrgOnboardConfig;
  /** Dropped/adjusted features and twin-collision warnings, for the UI to display. */
  notes: string[];
}

// Which plugin turns a row-level requirement on. Read at call time rather than in a
// module-level table, because the MCP constants are declared below with the rest of the
// plugin catalog and a top-level `const` would be a TDZ reference at import time.
function rowFeaturePluginId(feature: Exclude<RowFeature, 'hitl'>): string {
  return feature === 'a2ui' ? A2UI_TOOLS_MCP.name : DECISION_MCP.name;
}

const ROW_FEATURE_PREDICATE: Record<RowFeature, (m: ModelCatalogEntry) => boolean> = {
  a2ui: (m) => m.surfaces === 'a2ui',
  decision: (m) => m.decisionHook === true,
  hitl: (m) => m.hitl !== undefined,
};

// Keep-order when a combination no row covers: a2ui changes the agent's behavioral
// contract with the user, decision is an additive server, hitl is a runner promise the
// deployment may simply not make. Requirements are therefore dropped from the tail.
const ROW_FEATURES_BY_KEEP_PRIORITY: readonly RowFeature[] = ['a2ui', 'decision', 'hitl'];

function unmetFeatureNote(runtime: HarnessRuntime, model: string, feature: RowFeature): string {
  switch (feature) {
    case 'a2ui':
      return `no ${runtime} row for ${model} renders A2UI surfaces — the agent will narrate its choices in plain text; fine-tune on the Harness tab.`;
    case 'decision':
      return `no ${runtime} row for ${model} carries the Laya decision hook — it was dropped.`;
    case 'hitl':
      return `no ${runtime} row for ${model} can pause for approvals — the agent auto-approves tool calls.`;
  }
}

// Deterministic twin tie-break (qoder-a2ui vs qoder-a2ui-mcp are flag-identical):
// settled before experimental, fewer unrequested row flags before more, then the
// shortest id — `-a2ui` before `-a2ui-mcp`, i.e. the A2A twin: the `-mcp` row is the
// hand-applied transport variant, not the supported default (deploy/bff/configmap.yaml).
function pickDerivedRow(rows: readonly ModelCatalogEntry[], wanted: readonly RowFeature[]): ModelCatalogEntry {
  const score = (m: ModelCatalogEntry): number =>
    (m.experimental === true ? 1000 : 0) + ROW_FEATURES_BY_KEEP_PRIORITY.filter((f) => ROW_FEATURE_PREDICATE[f](m) && !wanted.includes(f)).length;
  return [...rows].sort(
    (a, b) =>
      score(a) - score(b) ||
      a.id.split('-').length - b.id.split('-').length ||
      a.id.length - b.id.length ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )[0]!;
}

// The answer's pluginIds in catalog order, deduped. Ordering matters because this list is
// written into orgs.onboard_config and compared byte-for-byte by the render tests and by
// the SPA's dirty check; a picker that preserves click order would report "unsaved changes"
// on a freshly created org.
function canonicalPluginIds(ids: readonly string[]): string[] {
  const picked = new Set(ids);
  return PLUGIN_CATALOG.filter((p) => picked.has(p.id)).map((p) => p.id);
}

// The plugin ticks a New-org form starts on, computed here so the picker's defaults and the
// derivation cannot drift apart. Both row-requiring plugins are OFF and claude-mem is OFF:
// a pre-tick would silently demand a catalog row the operator did not ask for (qoder-a2ui,
// whose objects a hand-applied example may already own) or promise a server that only exists
// on a deployment carrying CLAUDE_MEM_URL. A checkbox starts on what every harness can bind
// without changing which row the tenant runs.
export function defaultSetupPluginIds(): string[] {
  const rowRequiring = new Set<string>([A2UI_TOOLS_MCP.name, DECISION_MCP.name, CLAUDE_MEM_MCP_NAME]);
  return PLUGIN_CATALOG.filter((p) => !rowRequiring.has(p.id)).map((p) => p.id);
}

export function deriveCatalogSelection(
  catalog: readonly ModelCatalogEntry[],
  answer: HarnessSetupAnswer,
): DerivedSelection {
  if (!HARNESS_RUNTIMES.includes(answer.runtime)) {
    throw new Error(`unknown runtime "${answer.runtime}" — the fleet offers ${HARNESS_RUNTIMES.join(', ')}`);
  }
  if (typeof answer.model !== 'string' || answer.model.trim() === '') throw new Error('setup.model is required');
  if (!Array.isArray(answer.pluginIds)) throw new Error('setup.pluginIds must be a list');
  const known = PLUGIN_CATALOG.map((p) => p.id);
  for (const id of answer.pluginIds) {
    if (typeof id !== 'string' || !known.includes(id)) {
      throw new Error(`unknown plugin "${id}" — the fleet offers ${known.join(', ')}`);
    }
  }
  const pluginIds = canonicalPluginIds(answer.pluginIds);
  const asked = (f: RowFeature): boolean => (f === 'hitl' ? answer.hitl === true : pluginIds.includes(rowFeaturePluginId(f)));

  const model = answer.model.trim();
  const candidates = catalog.filter((m) => (m.runtime ?? 'kagent') === answer.runtime && m.model === model);
  if (candidates.length === 0) {
    const offered = [...new Set(catalog.map((m) => `${m.runtime ?? 'kagent'} × ${m.model}`))].join(', ');
    throw new Error(`this cluster has no ${answer.runtime} row for model ${model} — it offers ${offered}`);
  }

  const wanted = ROW_FEATURES_BY_KEEP_PRIORITY.filter(asked);
  const notes: string[] = [];
  let chosen: ModelCatalogEntry | undefined;
  for (let kept = wanted.length; ; kept--) {
    const required = wanted.slice(0, kept);
    const covering = candidates.filter((m) => required.every((f) => ROW_FEATURE_PREDICATE[f](m)));
    if (covering.length > 0) {
      chosen = pickDerivedRow(covering, wanted);
      // Note what the row this tenant actually gets cannot do, not what the search prefix gave
      // up. The two differ whenever a row satisfies a feature the shrinking loop had stopped
      // requiring: `claude-hitl` is reached at kept=0 (no claude row renders A2UI), so the old
      // `wanted.slice(kept)` also declared it unable to pause — about a row whose hitl is
      // durable. That is the create dialog describing an Agent it did not build.
      for (const unmet of wanted.filter((f) => !ROW_FEATURE_PREDICATE[f](chosen!))) {
        notes.push(unmetFeatureNote(answer.runtime, model, unmet));
      }
      break;
    }
  }

  if (chosen.surfaces === 'a2ui') {
    const twin = candidates.find(
      (m) => m.id !== chosen!.id && m.surfaces === chosen!.surfaces && m.decisionHook === chosen!.decisionHook && m.hitl === chosen!.hitl,
    );
    if (twin) {
      notes.push(
        `derived ${chosen.id}; the cluster may also carry a hand-applied ${twin.id} variant — delete those example agents before onboarding or their Agent names collide.`,
      );
    }
  }

  // A plugin tick that no row honors is still a plugin the tenant asked for: the binding
  // survives, only the row-level promise was dropped (the note above says which).
  //
  // Everything on stores the field ABSENT, exactly like HarnessConfigForm.togglePlugin.
  // `pluginIds: [all five]` and `undefined` render the same today, but the absent form is
  // what keeps a plugin added to the catalog later reaching an org that asked for
  // everything — and it is what makes "create with all plugins" and "save from the tab"
  // the same document rather than two spellings of it.
  const config: OrgOnboardConfig = { agentIds: [chosen.id] };
  if (pluginIds.length !== PLUGIN_CATALOG.length) config.pluginIds = pluginIds;
  // Likewise the default preset is the renderer's own default: pinning its bytes into the
  // org would outlive the wording. resolveOnboardConfig's rule (whitespace = absent) is
  // applied here too, so an empty textarea cannot create a template with no instruction.
  const systemMessage = typeof answer.systemMessage === 'string' ? answer.systemMessage : '';
  if (systemMessage.trim() !== '' && systemMessage !== SYSTEM_MESSAGE_PRESETS[0]?.text) {
    if (systemMessage.length > 4000) throw new Error('setup.systemMessage is too long (4000 character limit)');
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(systemMessage)) {
      throw new Error('setup.systemMessage must not contain control characters');
    }
    config.systemMessage = systemMessage;
  }
  return { rowId: chosen.id, config, notes };
}

// ---------------------------------------------------------------------------
// Per-org onboarding configuration (the extended wizard + the Harness tab).
//
// Every field is optional and an absent field means "render exactly what the
// renderer renders with no config at all", so `{}` — and every org row predating
// this feature — reproduces today's values document byte-for-byte. The renderer
// (apps/control-plane/src/onboarding/tenant-values.ts) applies these as
// undefined-guarded overrides; the SPA reads the same catalogs below so the
// dropdowns and the render can never disagree about what an id means.
export interface OrgOnboardConfig {
  /** Catalog row ids (harness × model pairs) to render. Empty/absent = the whole
   *  catalog, the same restriction semantics as orgs.agent_ids. */
  agentIds?: string[];
  /** Which entries of PLUGIN_CATALOG bind on the tenant's templates. Absent =
   *  every plugin the deployment already renders. */
  pluginIds?: string[];
  /** Outbound grants for BYO agents. Absent = 'default'. */
  egressProfile?: EgressProfile;
  /** Which model class the org runs on (MODEL_CONFIG_OPTIONS). Absent = 'all'. */
  modelConfigId?: string;
  /** Literal replacement for the coding templates' systemPrompt. */
  systemMessage?: string;
  /** UI-only: which preset the textarea was filled from ('' = custom). Never
   *  read by the renderer — systemMessage carries the truth. */
  systemMessagePreset?: string;
  /** UI-only: providers the org declared BYOK intent for. The keys themselves
   *  travel the secure-credential flow, never this config. */
  byokProviders?: string[];
}

// The MCP servers a tenant can opt into. The static entries carry their exact
// render shape (moved out of tenant-values.ts verbatim — the values here ARE the
// committed render contract); claude-mem carries no `mcp` shape because its URL
// is operator-supplied (CLAUDE_MEM_URL) and its binding needs a Secret header.
// One shared streamable-HTTP MCP server, seen from both sides of ARC-74 D. `name`, `description`,
// `url` and the optional `timeout` ARE the RemoteMCPServer render; `gatewayName` is the same
// Service's identity under LiteLLM's `mcp_servers`. It is a declared field rather than a string
// someone remembers, because a frontable server that omits it is a grant nobody can dial.
export interface SharedMcpServer {
  name: string;
  gatewayName: GatewayMcpServer;
  description: string;
  url: string;
  timeout?: string;
}

export const WEBFETCH_MCP: SharedMcpServer = {
  name: 'webfetch',
  gatewayName: 'webfetch',
  description: 'Web page fetch (public internet only)',
  url: 'http://webfetch.kagent.svc.cluster.local:8087/mcp',
};

export const A2UI_TOOLS_MCP: SharedMcpServer = {
  name: 'a2ui-tools',
  gatewayName: 'a2ui',
  description: 'A2UI v1.0 interactive choice and confirmation surfaces',
  url: 'http://a2ui-tools.kagent.svc.cluster.local:8000/mcp',
};

// markitdown-mcp (fleet-local/deploy/markitdown-mcp): document -> Markdown. Our own hardened
// wrapper, not upstream's `markitdown-mcp` package — that one hands the URI to a
// redirect-following fetch that validates no address, which on an unauthenticated shared pod
// is an SSRF primitive (server.py's module docstring holds the detail).
//
// Two departures from the constants above. It carries a `timeout`, because the chart's 30s
// default (deploy/charts/kagent-tenant/templates/remotemcpserver.yaml) is a web-fetch budget
// and pdfminer plus magika on a 300-page PDF is not a web fetch — and `PluginEntry.mcp` has no
// timeout field, which is why its PLUGIN_CATALOG row omits `mcp:` the way claude-mem's does
// and the gate below reads this object's shape off the constant, not off the row.
//
// It is also the ONLY registered server that no `templates[].mcp` binds. A conversion drops a
// whole public document into context, so a workflow opts a template in rather than every agent
// inheriting the tool; declining the plugin drops the RemoteMCPServer as it does for the rest.
//
// The name equals the URL's first DNS label on purpose. go/harness/qoder/config/config.go
// derives a BYO runtime's MCP server name from that label, and a mismatch is a silent failure.
export const MARKITDOWN_MCP: SharedMcpServer = {
  name: 'markitdown-mcp',
  gatewayName: 'markitdown',
  description: 'Document to Markdown (public http(s) URLs only; refuses file:, data:, private hosts)',
  url: 'http://markitdown-mcp.kagent.svc.cluster.local:8089/mcp',
  timeout: '120s',
};

export const DECISION_MCP: SharedMcpServer = {
  name: 'decision',
  gatewayName: 'decision',
  description: 'Laya decision model: answer one question and record the Q/A',
  url: 'http://decision-mcp.kagent.svc.cluster.local:8000/mcp',
};

// The frontable set, in ONE list, so the render (tenant-values.ts `gatewayNameToCr`) and the key
// grant (names.ts `litellmMcpGrant`) narrow against the same table instead of each keeping its own
// copy of the gatewayName ↔ pluginId pairing. claude-mem is absent on purpose: it is
// operator-URL-supplied and carries a Secret header, so it is not one of GATEWAY_MCP_SERVERS.
export const SHARED_MCP_SERVERS: readonly SharedMcpServer[] = [
  WEBFETCH_MCP,
  A2UI_TOOLS_MCP,
  MARKITDOWN_MCP,
  DECISION_MCP,
];

export const CLAUDE_MEM_MCP_NAME = 'claude-mem';

export const DECISION_SUBAGENT_NAME = 'decision-specialist';
export const DECISION_SUBAGENT_DESCRIPTION =
  'Ask this for any judgement call (ship/hold, retry/fix, accept/reject). It answers from the Laya decision model, not its own knowledge, and records the question and answer.';

// The system prompt a catalog row with `surfaces: 'a2ui'` renders with, and the
// plain default every other row gets. Both are here because the preset dropdown
// and the render must show the same bytes.
export const DEFAULT_CODING_SYSTEM_PROMPT = 'You are a concise coding agent. Plan, then act.\n';

export const A2UI_SYSTEM_PROMPT =
  DEFAULT_CODING_SYSTEM_PROMPT +
  'When a step needs the user to choose between options or confirm an action, do not ask in ' +
  'plain text: call the a2ui-tools `render_choices` (for a selection) or `render_confirmation` ' +
  '(for a yes/no) tool so the answer arrives as an interactive surface.\n';

export interface PluginEntry {
  /** Same string as the RemoteMCPServer name and the template binding key. */
  id: string;
  label: string;
  note: string;
  mcp?: { name: string; description: string; url: string };
}

export const PLUGIN_CATALOG: readonly PluginEntry[] = [
  {
    id: WEBFETCH_MCP.name,
    label: 'Web fetch',
    note: 'Shared streamable-HTTP fetch server (public internet only). The durable-approval rows pause on this tool before it leaves the workspace.',
    mcp: WEBFETCH_MCP,
  },
  {
    id: A2UI_TOOLS_MCP.name,
    label: 'A2UI surfaces',
    note: 'render_choices / render_confirmation tools for every harness. Turning it off while an a2ui row is selected leaves that row narrating its options in plain text.',
    mcp: A2UI_TOOLS_MCP,
  },
  {
    id: DECISION_MCP.name,
    label: 'Laya decision hook',
    note: 'The decision subagent for rows marked decisionHook: one tool call answers the judgement question and records the Q/A. No decisionHook row selected means the server renders nothing regardless.',
    mcp: DECISION_MCP,
  },
  {
    // No `mcp:` field, so this row gates the server and nothing else — the render takes the
    // shape from MARKITDOWN_MCP above, which also carries the timeout PluginEntry.mcp cannot.
    id: MARKITDOWN_MCP.name,
    label: 'Document conversion',
    note: 'One convert_to_markdown tool for public http(s) documents (pdf/docx/pptx/xlsx/html/zip). Registered when on, but bound on opt-in only: no template inherits it, so a workflow node has to ask for it by name. Declining it removes the server agents can call to pull a whole document into context.',
  },
  {
    id: CLAUDE_MEM_MCP_NAME,
    label: 'claude-mem session memory',
    note: 'Recall/save memory mid-session, plus capture from the qoder runtime hooks. Only renders when the deployment carries CLAUDE_MEM_URL; declining it here leaves the tenant memory-less on a deployment that has it.',
  },
];

export type EgressProfile = 'default' | 'restricted';

export const EGRESS_PROFILES: readonly { id: EgressProfile; label: string; note: string }[] = [
  {
    id: 'default',
    label: 'Default (platform)',
    note: 'What every tenant has today: the OTel collector grant, and the npm registry allowlist so a BYO sandbox can install packages mid-turn.',
  },
  {
    id: 'restricted',
    label: 'Restricted (no package installs)',
    note: 'Drops the npm registry grants: a BYO sandbox runs offline against what its image ships. The telemetry grant stays — billing attribution depends on it.',
  },
];

export interface ModelConfigOption {
  id: string;
  label: string;
  note: string;
}

export const MODEL_CONFIG_OPTIONS: readonly ModelConfigOption[] = [
  { id: 'all', label: 'All models (platform default)', note: 'Every catalog row the org was given, whatever it costs the platform.' },
  {
    id: 'free',
    label: 'Free tier only',
    note: 'Rows dialing the :free OpenRouter aliases plus the offline mock — no per-token spend on the platform key.',
  },
  {
    id: 'paid',
    label: 'Paid models only',
    note: 'The complement of the free tier: Claude Sonnet, Qoder, and any alias without the :free suffix.',
  },
];

export function isFreeTierModelRow(m: ModelCatalogEntry): boolean {
  return m.id === 'mock' || m.model === MODELS.mock || m.model.endsWith(':free');
}

// Filters the org's catalog rows by model class. A filter that matches nothing
// falls back to the whole catalog — the same philosophy as selectCatalog: an
// empty render has no agent to attach and no model to offer, which is a worse
// failure than keeping a row the class excludes.
export function applyModelConfig(
  catalog: readonly ModelCatalogEntry[],
  id: string | undefined,
): ModelCatalogEntry[] {
  if (!id || id === 'all') return [...catalog];
  const keep = (m: ModelCatalogEntry): boolean =>
    id === 'free' ? isFreeTierModelRow(m) : id === 'paid' ? !isFreeTierModelRow(m) : true;
  const picked = catalog.filter(keep);
  return picked.length > 0 ? picked : [...catalog];
}

export interface SystemMessagePreset {
  id: string;
  label: string;
  text: string;
}

export const SYSTEM_MESSAGE_PRESETS: readonly SystemMessagePreset[] = [
  { id: 'default', label: 'Concise coding agent (platform default)', text: DEFAULT_CODING_SYSTEM_PROMPT },
  { id: 'a2ui', label: 'Concise + A2UI surfaces', text: A2UI_SYSTEM_PROMPT },
  {
    id: 'planner',
    label: 'Plan-first reviewer',
    text:
      'You are a methodical coding agent. Draft a short plan before touching files, run the ' +
      'narrowest check that proves each step, and end every task with what changed and what ' +
      'was verified.\n',
  },
];

// The providers the fleet collects BYOK keys for. qoder's lives in the tenant
// Secret (rotated job tokens); openrouter's lives in the LiteLLM credential
// store. Keys never travel through OrgOnboardConfig — only the declared intent.
export const BYOK_PROVIDERS = ['qoder', 'openrouter'] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

// Which BYOK providers a set of catalog rows can actually use: qoder for the
// qoder-runtime rows (their leg dials qoder.sh with the org's own token),
// openrouter for BYO rows whose alias is an OpenRouter one (the org key rides
// the `<orgToken>/` prefix through the tenant LiteLLM). A kagent/claude/codex row
// is excluded on purpose — per-tenant BYOK is not wired for those runtimes.
export function byokProvidersForRows(rows: readonly ModelCatalogEntry[]): ByokProvider[] {
  const out: ByokProvider[] = [];
  if (rows.some((m) => m.runtime === 'qoder')) out.push('qoder');
  if (
    rows.some(
      (m) =>
        m.runtime !== undefined &&
        (BYO_RUNTIMES as readonly string[]).includes(m.runtime) &&
        isLiteLlmOpenRouterAlias(m.model),
    )
  ) {
    out.push('openrouter');
  }
  return out;
}

// Strict allowlist validator for a submitted config. Anything malformed or an id
// this file's catalogs do not carry throws — the route turns the message into one
// loud 400 rather than persisting a config the renderer would silently ignore.
// (agentIds is shape-validated only: the live catalog is deployment configuration,
// so the route matches those against config.modelCatalog itself.)
export function resolveOnboardConfig(raw: unknown): OrgOnboardConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be an object');
  const o = raw as Record<string, unknown>;
  const out: OrgOnboardConfig = {};

  const idList = (field: string, known?: readonly string[]): string[] => {
    const value = o[field];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`config.${field} must be a list of ids`);
    const ids: string[] = [];
    for (const item of value as unknown[]) {
      if (typeof item !== 'string') throw new Error(`config.${field} must be a list of strings`);
      const id = item.trim();
      if (!id || ids.includes(id)) continue;
      if (known && !known.includes(id)) {
        throw new Error(`config.${field}: "${id}" is not one of ${known.join(', ')}`);
      }
      ids.push(id);
    }
    return ids;
  };

  if (o.agentIds !== undefined) {
    const ids = idList('agentIds');
    for (const id of ids) {
      if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(id)) throw new Error(`config.agentIds: "${id}" is not a catalog id`);
    }
    out.agentIds = ids;
  }
  if (o.pluginIds !== undefined) out.pluginIds = idList('pluginIds', PLUGIN_CATALOG.map((p) => p.id));
  if (o.byokProviders !== undefined) out.byokProviders = idList('byokProviders', BYOK_PROVIDERS);
  if (o.egressProfile !== undefined) {
    const p = typeof o.egressProfile === 'string' ? o.egressProfile.trim() : '';
    if (!EGRESS_PROFILES.some((e) => e.id === p)) {
      throw new Error(`config.egressProfile must be one of ${EGRESS_PROFILES.map((e) => e.id).join(', ')}`);
    }
    out.egressProfile = p as EgressProfile;
  }
  if (o.modelConfigId !== undefined) {
    const id = typeof o.modelConfigId === 'string' ? o.modelConfigId.trim() : '';
    if (!MODEL_CONFIG_OPTIONS.some((m) => m.id === id)) {
      throw new Error(`config.modelConfigId must be one of ${MODEL_CONFIG_OPTIONS.map((m) => m.id).join(', ')}`);
    }
    out.modelConfigId = id;
  }
  if (o.systemMessagePreset !== undefined) {
    const id = typeof o.systemMessagePreset === 'string' ? o.systemMessagePreset.trim() : '\u0000';
    if (id !== '' && !SYSTEM_MESSAGE_PRESETS.some((p) => p.id === id)) {
      throw new Error(`config.systemMessagePreset must be one of ${SYSTEM_MESSAGE_PRESETS.map((p) => p.id).join(', ')} or ""`);
    }
    out.systemMessagePreset = id;
  }
  if (o.systemMessage !== undefined) {
    if (typeof o.systemMessage !== 'string') throw new Error('config.systemMessage must be a string');
    // Whitespace-only means "no override", stored as absent: an empty
    // systemPrompt renders a template with no instruction at all.
    if (o.systemMessage.trim() !== '') {
      if (o.systemMessage.length > 4000) throw new Error('config.systemMessage is too long (4000 character limit)');
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(o.systemMessage)) {
        throw new Error('config.systemMessage must not contain control characters');
      }
      out.systemMessage = o.systemMessage;
    }
  }
  return out;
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