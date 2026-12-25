export interface User {
  id: string;
  email: string;
  name: string | null;
}

// Mirrors OrgStatus in apps/control-plane/src/lifecycle.ts. `deleted` never
// reaches the SPA as a selected org: the teardown removes membership, so the row
// drops out of /api/me.
export type OrgStatus = 'active' | 'disabled' | 'offboarding' | 'deleted';

/** Mirrors TenantMode in apps/control-plane/src/onboarding/names.ts: where the org's
 *  objects live, and therefore whether its actor compute is shared with other orgs. */
export type TenantMode = 'legacy' | 'shared' | 'dedicated';

/** Mirrors SharedTenantStatus in apps/control-plane/src/onboarding/sharedTenant.ts, which
 *  /api/me reports so the create form offers shared mode only where the cluster has it — and
 *  names whoever provisions it when it does not, instead of a command no browser can run. */
export interface SharedTenantStatus {
  available: boolean;
  missing: string[];
  owner: string;
}

// Mirrors OrgOnboardConfig in packages/shared/src/index.ts (the fleet-local shared
// workspace package). Everything is optional: an absent field means "render today's
// document", and the whole config {} is byte-identical to the pre-feature tenant values.
export type EgressProfile = 'default' | 'restricted';

export interface OrgOnboardConfig {
  agentIds?: string[];
  pluginIds?: string[];
  egressProfile?: EgressProfile;
  modelConfigId?: string;
  systemMessage?: string;
  /** UI-only: preset id the textarea was filled from, '' for custom. */
  systemMessagePreset?: string;
  /** UI-only: BYOK intent; the keys travel the secure-credential flow. */
  byokProviders?: string[];
}

/** One row of GET /onboard/catalog: a harness×model pair from the org's selection. */
export interface OnboardHarness {
  id: string;
  label: string;
  model: string;
  runtime: string;
  experimental: boolean;
  surfaces: string | null;
  hitl: string | null;
  byokProviders: string[];
}

export interface OnboardCatalog {
  harnesses: OnboardHarness[];
  plugins: { id: string; label: string; note: string }[];
  egressProfiles: { id: EgressProfile; label: string; note: string }[];
  modelConfigs: { id: string; label: string; note: string }[];
  systemPresets: { id: string; label: string; text: string }[];
  saved: OrgOnboardConfig;
}

// --- create-time harness setup (one harness × plugins × prompt → derived row) ---
//
// Mirrors HarnessSetupAnswer in packages/shared: the server derives the catalog row, and
// the answer carries the same fields the Harness tab writes, so what the form created is
// what the tab would have saved. A2UI and the decision hook are pluginIds entries here,
// not their own question; `hitl` stays separate because it is a runner promise rather
// than a server the tenant can dial.

export interface HarnessSetupAnswer {
  runtime: string;
  model: string;
  pluginIds: string[];
  hitl?: boolean;
  systemMessage?: string;
}

/** One catalog row from GET /api/onboard/create-options. */
export interface CreateOptionRow {
  id: string;
  label: string;
  model: string;
  runtime: string;
  experimental: boolean;
  surfaces: string | null;
  hitl: string | null;
  decisionHook: boolean;
}

/** The New-org form's data: the live catalog, and the same plugin and preset objects the
 *  Harness tab's catalog returns, so the two forms cannot disagree about what an id means.
 *  `defaultPluginIds` is which boxes start ticked — the server's answer, because a tick is
 *  also a catalog-row requirement and only the derivation knows that. */
export interface CreateOptions {
  rows: CreateOptionRow[];
  plugins: { id: string; label: string; note: string }[];
  systemPresets: { id: string; label: string; text: string }[];
  defaultPluginIds?: string[];
}

export interface OrgRow {
  id: string;
  /** The uuid id. It differs only for orgs created before uuid slugs, whose names the
   *  platform still carries. Never typeable, so never used as a confirmation word. */
  slug: string;
  name: string;
  status: OrgStatus;
  dedicated_pool: boolean;
  /** The create-time agent selection: a restriction on the catalog, so an empty list
   *  means every row the cluster offers — including rows added after this org was made. */
  agent_ids: string[];
  onboard_config: OrgOnboardConfig;
}

export interface Org extends OrgRow {
  /** The caller's own role, which is why the lifecycle controls can be hidden
   *  rather than left to fail with a 403. Only the list endpoints carry it. */
  role: string;
  mode: TenantMode;
}

export interface Project {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  agent_name: string | null;
  agent_namespace: string | null;
}

export interface ModelOption {
  id: string;
  label: string;
  model: string;
  default: boolean;
  /** Which kind of pause this row can produce; absent means the run never asks.
   *  Mirrors ModelCatalogEntry.hitl in packages/shared/src/index.ts. */
  hitl?: 'durable' | 'live';
  /** Tokens the ctx-fill readout divides by; absent means the catalog never said. */
  contextWindow?: number;
}

/** Mirrors ThreadMessage in apps/control-plane/src/agui/history.ts: one replayed
 *  line of a conversation, rebuilt from kagent's task journal on a resume. */
export interface ThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: { name?: string; mimeType?: string }[];
  toolCalls?: { id: string; name: string; done: boolean; args?: string; result?: string }[];
}

/** Mirrors ThreadTranscript: the replay plus whether the journal could answer at
 *  all — false means "earlier messages are no longer available", not "empty chat". */
export interface ThreadTranscript {
  messages: ThreadMessage[];
  journalAvailable: boolean;
}

/** Mirrors WorkspaceCapabilities in apps/control-plane/src/agui/capabilities.ts. */
export interface WorkspaceCapabilities {
  skills: { name: string; description?: string }[];
  plugins: { name: string; description?: string }[];
  mcpServers: { name: string; description?: string }[];
  counts: { skills: number; plugins: number; mcpServers: number };
}

/**
 * The Context Inspector payload, mirroring apps/control-plane/src/context/payload.ts.
 *
 * Every number here is `number | null` on purpose, and the null is the point: it means the harness
 * never reported the figure, whereas 0 means the model spent nothing. A field typed as plain `number`
 * would let the panel print a confident zero for a runtime we collect nothing from. `source` says
 * how a token figure was obtained — measured by the provider, split out of the system message the
 * run actually sent, estimated from the code that builds the prompt, or absent.
 */
export type ContextSource = 'provider' | 'segmented' | 'static' | 'absent';
export type ContextTable = 'session' | 'setup';

export interface ContextCategory {
  id: string;
  label: string;
  table: ContextTable;
  tokens: number | null;
  share: number | null;
  source: ContextSource;
}

export interface ContextTurn {
  ordinal: number;
  addedTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}

export interface ContextStatic {
  toolCount: number | null;
  mcpToolCount: number | null;
  skillCount: number | null;
  /** On disk, not injected: the injected slice is the `Skills` tile, and the gap is the point. */
  skillOnDiskTokens: number | null;
}

export type ContextRunReason = 'collected' | 'not-instrumented' | 'unreadable' | 'derived-from-children';

export interface ContextRun {
  traceId: string;
  rootId: string | null;
  name: string | null;
  startedAt: string | null;
  harness: string | null;
  runtime: string | null;
  agent: string | null;
  pattern: string | null;
  projectId: string | null;
  userId: string | null;
  model: string | null;
  hasReport: boolean;
  reason: ContextRunReason;
  version: number | null;
  /** Every derived figure is derived: the panel says so rather than implying a tokenizer. */
  estimated: boolean;
  charsPerToken: number | null;
  usedTokens: number | null;
  contextWindow: number | null;
  usagePct: number | null;
  cacheHitRate: number | null;
  categories: ContextCategory[];
  turns: ContextTurn[];
  truncated: boolean;
  droppedLeadingTurns: number;
  counts: Record<string, number>;
  static: ContextStatic | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** The report block when there is one, else the shape of what exists — for `Raw` and the export. */
  raw: unknown;
}

export interface ContextBar extends ContextTurn {
  key: string;
  runIndex: number;
  traceId: string;
}

export type ContextPayloadReason = 'collected' | 'no-traces' | 'unattributed' | 'not-instrumented' | 'unreadable';

export interface ContextReport {
  sessionId: string;
  available: boolean;
  reason: ContextPayloadReason;
  generatedAt: string;
  window: { from: string | null; to: string | null };
  ceilings: { maxRoots: number; maxBars: number; truncatedRuns: boolean };
  /** The newest run — the header describes this one's window. */
  current: ContextRun | null;
  /** Oldest first, so a second turn appends a bar instead of re-sorting the chart. */
  runs: ContextRun[];
  bars: ContextBar[];
  session: {
    runs: number;
    turns: number;
    models: string[];
    harnesses: string[];
    firstAt: string | null;
    lastAt: string | null;
    usedTokens: number | null;
    contextWindow: number | null;
    usagePct: number | null;
    cacheHitRate: number | null;
    peakTotalTokens: number | null;
    costUsd: number | null;
  };
  /** Which halves the BFF could read at all — the difference between an empty tile and a dashed one. */
  collected: {
    window: boolean;
    cache: boolean;
    categories: boolean;
    turns: boolean;
    cost: boolean;
  };
}

/** Mirrors PendingInterrupt in apps/control-plane/src/agui/pending.ts: what this
 *  conversation is paused on, read from the task rather than from anything stored. */
export interface PendingInterrupt {
  /** The paused A2A task — the same handle a resume names. */
  id: string;
  reason: string;
  message?: string;
  expiresAt?: string;
  metadata?: { hitl?: Record<string, unknown> };
}

// Mirrors Outcome in apps/control-plane/src/a2a/contract.ts and the sessions
// table's outcome column. The BFF guards any value it does not recognise, so a
// drift here degrades to "unknown outcome" rather than a bad render.
export type SessionOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'rejected'
  | 'upstream_error'
  | 'client_abort'
  | 'no_events'
  | 'awaiting_input';

export interface Session {
  id: string;
  org_id: string;
  project_id: string;
  user_id: string;
  agent_name: string;
  agent_namespace: string;
  model?: string | null;
  kagent_session_id: string | null;
  kagent_task_id: string | null;
  // The AG-UI thread handle the browser minted for this conversation. It is what
  // the run endpoint resolves a session by, and what "resume" has to send back —
  // kagent's own context id is not something the browser may name.
  thread_id: string | null;
  status: string;
  tier: string;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
  metered_at: string | null;
  // What the turn was, and why: 'closed' alone cannot tell a completed answer
  // from a run the platform broke, which is how "(no output)" happened.
  outcome: SessionOutcome | null;
  close_reason: string | null;
  // meter_seconds is the conversation's measured agent time; billed_seconds is
  // how much of it has been invoiced. duration_seconds stays the wall clock.
  meter_seconds: number | null;
  billed_seconds: number | null;
  awaiting_since: string | null;
  turn: number;
  metered_seconds: number | null;
  metered_outcome: SessionOutcome | null;
}

export type OnboardingStepId =
  | 'org'
  | 'namespace'
  | 'project'
  | 'plan'
  | 'flexprice'
  | 'key'
  | 'workflow'
  | 'agent'
  | 'attach'
  | 'limits';

export type StepStatus = 'pending' | 'running' | 'done' | 'failed';

export interface StepState<S extends string = OnboardingStepId> {
  step: S;
  status: StepStatus;
  attempt: number;
  idempotencyKey: string;
  result?: Record<string, unknown>;
  error?: string;
}

export type States = Partial<Record<OnboardingStepId, StepState>>;

// Mirrors OFFBOARDING_STEPS in packages/shared/src/index.ts. The ids are the
// teardown's own; the table is separate from onboarding_runs on purpose, so a
// teardown never renders as onboarding progress.
export type OffboardingStepId =
  | 'release'
  | 'detach'
  | 'key'
  | 'workspace'
  | 'team'
  | 'namespace'
  | 'substrate'
  | 'flexprice'
  | 'access';

export type OffboardStates = Partial<Record<OffboardingStepId, StepState<OffboardingStepId>>>;

export interface Window {
  startTime: string;
  endTime: string;
}

export interface Breakdown {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Token credits — the ledger unit (100 token credits = 1 credit = ₹1). Not USD. */
  credits: number;
}

export interface CostRow extends Breakdown {
  orgId: string;
  projectId?: string;
  userId?: string;
  actorSeconds: number;
}

export interface OrgCosts {
  orgId: string;
  window: Window;
  totals: Breakdown & { actorSeconds: number };
  byProject: Record<string, Breakdown>;
  byUser: Record<string, Breakdown>;
  rows: CostRow[];
}

// The gateway's own spend ledger. NOT an independent number any more: LiteLLM accrues
// `spend` from the same marked-up `response_cost` the billing event reads
// (spend_tracking/spend_tracking_utils.py:851), so these figures are CREDITS (100 = ₹1) for
// any window after `cost_margin_config` was deployed, and USD for the history before it.
// A window that straddles that line is mixed-unit, which is why the costs page no longer
// renders it beside the Flexprice column.
export interface LitellmCrossCheck {
  globalDaily: { date: string; spend: number }[];
  teamSpend: Record<string, number>;
}

export interface PromSample {
  metric: Record<string, string>;
  value: number;
}

export interface ReconciledCosts {
  orgId: string;
  window: Window;
  flexprice: OrgCosts;
  litellm: LitellmCrossCheck;
  prometheus: PromSample[];
  walletBalance?: unknown;
}

export interface LangfuseTrace {
  id: string;
  sessionId?: string;
  userId?: string;
  name?: string;
  timestamp?: string;
  totalCost?: number;
  latency?: number;
}

// Diagram order (#) and human labels for the wizard. Execution order is the DAG
// the BFF runs; this is just presentation.
export interface StepMeta<S extends string> {
  id: S;
  diagram: number;
  label: string;
}

export const STEP_META: StepMeta<OnboardingStepId>[] = [
  { id: 'org', diagram: 1, label: 'Default organisation' },
  { id: 'project', diagram: 2, label: 'Default project' },
  { id: 'workflow', diagram: 3, label: 'Copy coding workflow' },
  { id: 'attach', diagram: 4, label: 'Attach agent to project' },
  { id: 'plan', diagram: 10, label: 'Flexprice plan (global)' },
  { id: 'flexprice', diagram: 5, label: 'Flexprice customer + wallet' },
  { id: 'namespace', diagram: 6, label: 'Substrate namespace' },
  { id: 'agent', diagram: 7, label: 'Create Agent' },
  { id: 'key', diagram: 8, label: 'LiteLLM virtual key' },
  { id: 'limits', diagram: 9, label: 'Org + project limits' },
];

// Teardown order, with the onboarding step (#) each one reverses. `key` precedes
// `namespace` because the raw virtual key exists only inside that namespace's
// Secret, and `flexprice` comes after all compute has stopped so the accrued
// usage is invoiced rather than lost.
export const OFFBOARD_META: StepMeta<OffboardingStepId>[] = [
  { id: 'release', diagram: 3, label: 'Remove the tenant release' },
  { id: 'detach', diagram: 4, label: 'Detach agents from projects' },
  { id: 'key', diagram: 8, label: 'Delete the LiteLLM virtual key' },
  { id: 'workspace', diagram: 6, label: 'Delete the worker pool' },
  { id: 'team', diagram: 2, label: 'Delete the LiteLLM team' },
  { id: 'namespace', diagram: 6, label: 'Delete the tenant namespace' },
  { id: 'substrate', diagram: 6, label: 'Drop the substrate namespace policy' },
  { id: 'flexprice', diagram: 5, label: 'Cancel the Flexprice subscription' },
  { id: 'access', diagram: 1, label: 'Remove members and mark deleted' },
];