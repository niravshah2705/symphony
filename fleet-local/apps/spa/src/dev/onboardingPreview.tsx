// Dev-only harness: mounts the real Shell (org switcher, create-org form, tab strip) and the real
// Harness tab over fixture responses, so the onboarding surface can be driven — and its writes
// inspected — without a BFF, a cluster or a live onboarding machine.
//
//   /dev/onboarding-preview.html?role=owner|member&status=active|offboarding&shared=ready|missing
//     &options=ok|fail&preview=ok|slow|degraded|error&states=done|partial&saved=empty|restricted
//
// `fetch` is stubbed below the same /api paths src/api.ts calls, and every request is recorded on
// window.__fleetOnboard. The recording is the point: what this surface owes the cluster is the POST
// body it sends (the derived create ask, the whole-catalog `[]` signal, `render: 'manifests'`), and
// a page-side stub is the only way to read a body that never left the page.
//
// The manifest text is not invented: it follows apps/control-plane/src/onboarding/render-manifests.ts
// (preamble + the raw objects namespace.ts applies before helm) and onboarding/names.ts
// (dedicated-mode names for this org id), then the chart's per-row documents.

import { createRoot } from 'react-dom/client';
import { Shell } from '../components/Shell';
import {
  STEP_META,
  type CreateOptions,
  type OnboardCatalog,
  type OnboardingStepId,
  type Org,
  type OrgOnboardConfig,
  type OrgStatus,
  type SharedTenantStatus,
  type StepState,
  type States,
  type User,
} from '../types';
import '../theme/tokens.css';
import '../styles.css';

const params = new URLSearchParams(location.search);
const role = params.get('role') ?? 'owner';
const status = (params.get('status') ?? 'active') as OrgStatus;
const sharedReady = params.get('shared') !== 'missing';
const optionsDead = params.get('options') === 'fail';
const previewMode = params.get('preview') ?? 'ok';
const stepIds = STEP_META.map((s) => s.id);

const ORG_ID = '11112222-3333-4444-5555-666677778888';
const ORG_SLUG = '11112222';
const ORG_NAME = 'Acme Robotics';
const NAMESPACE = `tenant-${ORG_ID}`;

const ORG: Org = {
  id: ORG_ID,
  slug: ORG_SLUG,
  name: ORG_NAME,
  status,
  dedicated_pool: true,
  agent_ids: [],
  onboard_config: {},
  role,
  mode: 'dedicated',
};

const USER: User = { id: 'dev-user', email: 'nirav@archagentix.com', name: 'Nirav Shah' };

const SHARED: SharedTenantStatus = {
  available: sharedReady,
  missing: sharedReady ? [] : ['substrate credentialProvider'],
  owner: 'fleet-infra',
};

// Mirrors DEFAULT_MODEL_CATALOG + QODER_CATALOG_ENTRY: the mapping twins (qoder and qoder-a2ui)
// are why the create form derives a row instead of listing them.
const CATALOG: OnboardCatalog = {
  harnesses: [
    { id: 'mock', label: 'kagent', model: 'mock', runtime: 'kagent', experimental: false, surfaces: null, hitl: null, byokProviders: [] },
    { id: 'kagent-claude', label: 'kagent', model: 'claude-sonnet-4-5', runtime: 'kagent', experimental: false, surfaces: null, hitl: 'live', byokProviders: ['openrouter'] },
    { id: 'kagent-nemotron', label: 'kagent', model: 'nemotron-490b', runtime: 'kagent', experimental: true, surfaces: null, hitl: null, byokProviders: [] },
    { id: 'qoder', label: 'qoder', model: 'qwen3.8-flash', runtime: 'qoder', experimental: false, surfaces: null, hitl: 'live', byokProviders: ['qoder'] },
    { id: 'qoder-a2ui', label: 'qoder', model: 'qwen3.8-flash', runtime: 'qoder', experimental: false, surfaces: 'a2ui', hitl: 'live', byokProviders: ['qoder'] },
  ],
  plugins: [
    { id: 'web-fetch', label: 'Web fetch', note: 'mcp__web-fetch__fetch' },
    { id: 'a2ui-tools', label: 'A2UI surfaces', note: 'render_choices and friends' },
    { id: 'laya-decision', label: 'Laya decision hook', note: 'pre-tool decision gate' },
    { id: 'markitdown', label: 'Document conversion', note: 'mcp__markitdown__convert' },
    { id: 'claude-mem', label: 'claude-mem session memory', note: 'cross-session recall' },
  ],
  egressProfiles: [
    { id: 'default', label: 'Default — provider allowlist', note: 'Dials the model providers and nothing else.' },
    { id: 'restricted', label: 'Restricted — gateway only', note: 'No direct egress for BYO agents.' },
  ],
  modelConfigs: [
    { id: 'all', label: 'All models', note: 'Every row the catalog offers.' },
    { id: 'free', label: 'Free-tier models only', note: 'Billable rows excluded.' },
  ],
  systemPresets: [
    { id: 'default', label: 'Default coding prompt', text: 'You are an engineering agent working inside the tenant workspace.' },
    { id: 'a2ui', label: 'Surfaces-aware coding prompt', text: 'You are an engineering agent. Render a choice card before a layout decision.' },
    { id: 'planner', label: 'Plan-first coding prompt', text: 'You are an engineering agent. Write the plan before you write the diff.' },
  ],
  // `restricted` is the state a returning owner finds: a saved doc that already trims the catalog.
  saved: params.get('saved') === 'restricted' ? { agentIds: ['mock', 'kagent-claude', 'qoder'] } : {},
};

const CREATE_OPTIONS: CreateOptions = {
  rows: [
    { id: 'mock', label: 'kagent (mock)', model: 'mock', runtime: 'kagent', experimental: false, surfaces: null, hitl: null, decisionHook: false },
    { id: 'kagent-claude', label: 'kagent', model: 'claude-sonnet-4-5', runtime: 'kagent', experimental: false, surfaces: null, hitl: null, decisionHook: false },
    { id: 'kagent-claude-a2ui', label: 'kagent', model: 'claude-sonnet-4-5', runtime: 'kagent', experimental: false, surfaces: 'a2ui', hitl: 'live', decisionHook: true },
    { id: 'qoder', label: 'qoder', model: 'qwen3.8-flash', runtime: 'qoder', experimental: false, surfaces: null, hitl: 'live', decisionHook: false },
    { id: 'nemotron-preview', label: 'kagent', model: 'nemotron-490b', runtime: 'kagent', experimental: true, surfaces: null, hitl: null, decisionHook: false },
  ],
  features: [
    { id: 'a2ui', label: 'Surface cards (A2UI)', note: 'Adds the a2ui-tools MCP server.' },
    { id: 'hitl', label: 'Tool approvals', note: 'The harness pauses on gated calls.' },
    { id: 'decision', label: 'Decision hook', note: 'Routes each tool call through the decision agent.' },
    { id: 'memory', label: 'Session memory', note: 'Bound on every harness, so always offered.' },
  ],
};

// `tenant` + wired for openrouter, unset for qoder: the two readouts the BYOK block has to tell apart.
const CREDENTIALS = [
  { provider: 'qoder', source: 'none', wired: false },
  { provider: 'openrouter', source: 'tenant', wired: true, mode: 'pasted', mintable: true },
];

const VALUES_YAML = [
  'tenancy:',
  '  mode: dedicated',
  `  orgId: ${ORG_ID}`,
  'workerPool:',
  `  name: pool-${ORG_ID}`,
  '  replicas: 1',
  'agents:',
  '  - id: qoder-a2ui',
  '    runtime: qoder',
  '  - id: kagent-claude',
  '    runtime: kagent',
].join('\n');

const MANIFESTS = [
  '# fleet-local tenant manifests — rendered by the BFF, safe to `kubectl apply -f`.',
  `# org ${ORG_ID} (mode: dedicated, helm release: kagent)`,
  '#',
  `# BEFORE APPLYING: Secret "secrets-litellm" in namespace "${NAMESPACE}" must exist with`,
  '#   the keys these objects reference by name: `LITELLM_MASTER_KEY`, `sk-qoder`, `sk-openrouter`.',
  '#   The onboarding `key` step mints them; nothing here carries a value.',
  '# Apply through the Harness tab instead unless you are deliberately bypassing onboarding.',
  '---',
  'apiVersion: v1',
  'kind: Namespace',
  'metadata:',
  `  name: ${NAMESPACE}`,
  '  labels:',
  "    ate.dev/api-access: 'true'",
  `    kagent.io/tenancy: ${ORG_SLUG}`,
  `    fleet.local/org-id: ${ORG_ID}`,
  '---',
  'apiVersion: ate.dev/v1',
  'kind: WorkerPool',
  'metadata:',
  `  name: pool-${ORG_ID}`,
  `  namespace: ${NAMESPACE}`,
  'spec:',
  '  replicas: 1',
  '  sandboxClasses:',
  '    - name: gvisor',
  `  workerImage: ghcr.io/fleet-local/worker:0.9.4`,
  '---',
  'apiVersion: kagent.dev/v1alpha1',
  'kind: ModelConfig',
  'metadata:',
  '  name: model-qoder-a2ui',
  `  namespace: ${NAMESPACE}`,
  '---',
  'apiVersion: kagent.dev/v1alpha1',
  'kind: AgentTemplate',
  'metadata:',
  '  name: template-qoder-a2ui-coding',
  `  namespace: ${NAMESPACE}`,
  '---',
  'apiVersion: kagent.dev/v1alpha1',
  'kind: Agent',
  'metadata:',
  '  name: agent-qoder-a2ui-worker',
  `  namespace: ${NAMESPACE}`,
  'spec:',
  '  type: AIGateway',
  '  agentTemplateRef:',
  '    name: template-qoder-a2ui-coding',
  '---',
  'apiVersion: kagent.dev/v1alpha1',
  'kind: EgressPolicy',
  'metadata:',
  '  name: egress-default',
  `  namespace: ${NAMESPACE}`,
  '---',
  'apiVersion: kagent.dev/v1alpha1',
  'kind: RemoteMCPServer',
  'metadata:',
  '  name: mcp-a2ui-tools',
  `  namespace: ${NAMESPACE}`,
].join('\n');

function stepState(step: OnboardingStepId, done: boolean): StepState {
  return {
    step,
    status: done ? 'done' : 'pending',
    attempt: done ? 1 : 0,
    idempotencyKey: `dev-${step}`,
  };
}

function statesWith(done: OnboardingStepId[]): States {
  const out: States = {};
  for (const id of stepIds) out[id] = stepState(id, done.includes(id));
  return out;
}

// No `running` row: the wizard follows a live run over SSE the moment it sees one, and this fixture
// is about the writes, not the tail.
const STATES: States = statesWith(params.get('states') === 'partial' ? ['org', 'project'] : stepIds);

const RUN_EVENTS = [
  ...['namespace', 'agent', 'key', 'limits'].map((id) => event('step', stepState(id as OnboardingStepId, true))),
  event('done', { complete: true, states: statesWith(stepIds) }),
];

function event(name: string, payload: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function json(payload: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(payload), {
    status: init?.status ?? 200,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
}

function sse(chunks: string[]): Response {
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** The created row echoes what the form asked for, so the test can read the derived config back. */
function createdOrg(body: Record<string, unknown>): { org: Org; setupNotes?: string[] } {
  const setup = body.setup as { runtime?: string; model?: string; features?: string[] } | undefined;
  const notes =
    setup === undefined
      ? undefined
      : [`Derived ${setup.runtime} × ${setup.model} (${(setup.features ?? []).join(', ')}) → kagent-claude-a2ui.`];
  return {
    org: {
      ...ORG,
      id: '22222222-3333-4444-5555-666677778888',
      slug: '22222222',
      name: typeof body.name === 'string' ? body.name : ORG_NAME,
      dedicated_pool: body.dedicatedPool === true,
      onboard_config: (setup ?? {}) as OrgOnboardConfig,
    },
    ...(notes ? { setupNotes: notes } : {}),
  };
}

async function previewResponse(body: Record<string, unknown>): Promise<Response> {
  const base = {
    values: {},
    yaml: VALUES_YAML,
    release: 'kagent',
    namespace: NAMESPACE,
    mode: 'dedicated',
  };
  // Only the panel asks for manifests; a stale-apply check does not need the chart.
  if (previewMode === 'error' && body.render === 'manifests') {
    return json({ error: 'helm template failed: chart not found under vendor/substrate' }, { status: 500 });
  }
  if (previewMode === 'slow') await new Promise((resolve) => setTimeout(resolve, 900));
  if (previewMode === 'degraded') {
    return json({ ...base, manifests: null, degraded: 'helm is not on this host — the values document is what Apply ships.' });
  }
  return json({ ...base, manifests: body.render === 'manifests' ? MANIFESTS : null });
}

async function respond(path: string, method: string, body: unknown): Promise<Response> {
  if (method === 'POST' && path === '/api/orgs') return json(createdOrg(asRecord(body)));
  if (path === '/api/onboard/create-options') {
    return optionsDead ? json({ error: 'control plane unreachable' }, { status: 500 }) : json(CREATE_OPTIONS);
  }
  if (path.endsWith('/onboard/catalog')) return json(CATALOG);
  if (path.endsWith('/onboard/preview')) return previewResponse(asRecord(body));
  if (path.endsWith('/onboard/discover')) {
    return json({ models: ['claude-sonnet-4-5', 'qwen3.8-flash'], note: 'Read from the org-labelled Agent CRs.' });
  }
  if (path.endsWith('/onboard-config')) {
    const config = asRecord(body);
    return json({ config, agentIds: (config.agentIds as string[] | undefined) ?? [] });
  }
  if (path.endsWith('/secure-credential')) return json({ credentials: CREDENTIALS });
  if (path.endsWith('/status')) return json({ org: { ...ORG, status: 'disabled' } });
  if (path.endsWith('/onboard')) {
    return method === 'POST' ? sse(RUN_EVENTS) : json({ states: STATES });
  }
  if (path.endsWith('/sessions')) return json({ sessions: [] });
  if (path.endsWith('/projects')) return json({ projects: [] });
  return json({ error: `fixture has no route for ${path}` }, { status: 404 });
}

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

declare global {
  interface Window {
    __fleetOnboard?: { requests: Recorded[] };
  }
}

const requests: Recorded[] = [];
globalThis.window.__fleetOnboard = { requests };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(/^https?:\/\/[^/]+/, '');
  const parsed = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
  requests.push({ method: (init?.method ?? 'GET').toUpperCase(), path, body: parsed });
  return respond(path, init?.method ?? 'GET', parsed);
}) as typeof fetch;

createRoot(document.getElementById('root')!).render(
  <Shell
    user={USER}
    orgs={[ORG]}
    sharedTenant={SHARED}
    onRefresh={async () => undefined}
    onLogout={async () => undefined}
  />,
);
