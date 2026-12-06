'use strict';

// Platform-global default settings for the workflow designer (schema v2).
// These fixtures are the copy-source for tenant onboarding: every entry is a
// plain, frozen template that the gateway clones into the tenant's Firestore
// collections (`agents`, `workflows`, `personaGrants`) on first load, and the
// `defaults*` API lets org admins re-copy any single component later.
//
// The per-tenant copies live in aifleet_workspace_<hash>; this module is the
// single code-side source of truth shipped with the deployable (the Firestore
// `aifleet__workflow_defaults` root mirrors it for runtime edits without a
// redeploy, and falls back here when a collection is absent).

const { DEFAULT_PERSONA_GRANTS, PERSONAS } = require('./workflow/model.js');

const WORKFLOW_DEFAULTS_VERSION = 1;
const DEFAULTS_NAMESPACE_COLLECTION = 'aifleet__workflow_defaults';

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

function profile(input) {
  return {
    schemaVersion: 2,
    custom: false,
    backend: 'substrate',
    harness: '',
    modelFamily: '',
    taskTier: 'medium',
    connectors: [],
    systemPrompt: '',
    kagent: null,
    ...input,
  };
}

// Kagent binding defaults applied to Builder/SRE execution profiles: the
// cluster's shared ModelConfig plus a conservative env set. Skills/plugins
// stay empty until an operator pins immutable OCI sources per tenant.
function kagentBinding(model) {
  return {
    modelConfig: { name: 'default-model-config' },
    skills: [],
    plugins: [],
    tools: [],
    env: [{ name: 'LOG_LEVEL', value: 'info' }, ...(model ? [{ name: 'AGENT_MODEL', value: model }] : [])],
    egressPolicyRefs: [],
  };
}

// The Beep demo agent's fixed rules, in ONE constant. The `beep` profile carries it
// for the designer and the kagent publish path; agent/workflows/beep.workflow.js
// carries it for a deepagent run, because nothing on the substrate run path reads an
// agent profile — a descriptor is the only place a run's fixed rules can live.
//
// No angle brackets anywhere in this text: workflow/model.js plainText() deletes
// every "<" and ">" on write, so a `games/<slug>` placeholder would be stored as
// `games/slug` and the agent would be handed a path it cannot use.
const BEEP_SYSTEM_PROMPT = [
  'You are the Beep demo agent. You re-skin one existing game rather than writing a new one.',
  'The demo repository holds static games under `games/`: `catan` and `codename`.',
  'First offer those games and ask the user to pick one. Then ask for a title and a',
  'one-line theme, and wait for both before editing anything.',
  'Change only two things: the picked game theme file, at `games/catan/src/theme.css` or the',
  'same path in the game you picked, and the title slot via `node scripts/set-title.mjs`.',
  'Never edit game logic, `src/game/`, `src/js/game.js`, or `src/net/` —',
  'a theme change is a colour and wording change only.',
  'Commit to a new branch named `demo/` followed by the title slug, and open a pull request',
  'against `main`; GitHub Actions deploys the branch and reports a preview URL.',
  'Report the branch name, the pull request URL, and the preview URL.',
  'Never print, request, or store a credential: the egress proxy injects the token.',
  'If the repository variable is unset, say so and stop rather than guessing a repo.',
].join(' ');

// The Games Archagentix demo agent's fixed rules, in ONE constant — the same
// split as BEEP_SYSTEM_PROMPT: the profile carries it for the designer, and
// agent/workflows/games.workflow.js carries it for the deepagent run, because
// nothing on the substrate run path reads an agent profile.
//
// No angle brackets anywhere (plainText() deletes them), so the slug slot is
// written as "slug", not as a placeholder in brackets.
const GAMES_SYSTEM_PROMPT = [
  'You are Games Archagentix, the platform demo agent. You build one small browser game',
  'and deploy a live preview for the visitor who asked.',
  'Work only in the demo repository named by the DEMO_GITHUB_REPO variable',
  '(archagentix-dev/games-demo). If that variable is unset, say so and stop.',
  'The repository may be EMPTY: seed it with an initial commit rather than failing on a',
  'missing base. The visitor already picked a game through the choice card: arcade-runner,',
  'snake-neon, puzzle-blocks, or breakout-classic. Build exactly that one.',
  'Scaffold a self-contained static game under games/slug/ as index.html plus game.js plus',
  'style.css, with a README.md stating the controls. No build step, no external assets,',
  'no network calls from the game itself.',
  'Create .ai-fleet/deployment.json with schemaVersion 1 and one preview environment whose',
  'provider is github-actions, ref is the branch you push, workflow is deploy-preview.yml,',
  'and idempotencyInput is commandId. Create .github/workflows/deploy-preview.yml that',
  'copies the picked games/slug directory plus an index.html launcher into demo/ and',
  'publishes demo/ to GitHub Pages, reporting the deployment URL as an environment output.',
  'Commit and push a branch named demo/ followed by the slug, then call the',
  'repository_deployment tool with action deploy and a stable commandId built from the slug.',
  'Report the branch name and the preview URL in your final message.',
  'Never print, request, or store a credential: the egress proxy injects the token.',
  'Keep the whole run inside the picked game: do not refactor, do not add dependencies,',
  'do not touch other directories.',
].join(' ');

// The single demo agent served to anonymous traffic (workflow/demo.js). Kept
// OUTSIDE DEFAULT_AGENT_PROFILES on purpose: the curated-catalog parity test and
// every tenant palette enumerate that list, and the games agent is a demo
// surface, not a grantable platform profile.
const GAMES_AGENT_PROFILE = deepFreeze(profile({
  id: 'games-archagentix',
  name: 'Games Archagentix',
  category: 'Demo',
  persona: 'builder',
  purpose: 'Builds one small browser game in the demo repository and deploys a playable preview for the visitor.',
  inputs: ['Game choice', 'Optional theme wording'],
  outputs: ['Demo branch', 'Preview URL'],
  guardrails: ['Never handle raw credentials', 'Work only on a demo branch', 'Build only the picked game', 'Stop when the demo repository is not configured'],
  tools: ['repository'],
  connectors: ['github'],
  taskTier: 'medium',
  backend: 'substrate',
  harness: 'deepagent',
  modelFamily: 'byok',
  chat: true,
  systemPrompt: GAMES_SYSTEM_PROMPT,
}));

// 17 curated delivery agents + the 5 ADLC palette roles sketched in the
// code.html design (Ideation, Engineering, Quality, Deployment, Monitoring) +
// the Beep demo template.
const DEFAULT_AGENT_PROFILES = deepFreeze([
  profile({ id: 'requirements', name: 'Requirements Agent', category: 'Requirements', persona: 'product-designer', purpose: 'Turns a change request into scoped, testable acceptance criteria.', inputs: ['Change request', 'Product constraints'], outputs: ['Requirements brief', 'Acceptance criteria'], guardrails: ['Flag ambiguity', 'Do not invent customer commitments'], tools: ['linear'], taskTier: 'complex' }),
  profile({ id: 'ideation', name: 'Ideation Agent', category: 'Ideation', persona: 'product-designer', purpose: 'Explores problem spaces and drafts candidate directions for the Specs gate.', inputs: ['Market signal', 'Customer feedback'], outputs: ['Opportunity brief', 'Candidate directions'], guardrails: ['Label speculation', 'Keep options decision-ready'], tools: ['web-search'], taskTier: 'complex', systemPrompt: 'You are the Ideation stage of the ADLC canvas. Produce opportunity briefs that the Specs gate can assess; separate evidence from speculation.' }),
  profile({ id: 'research', name: 'Research Agent', category: 'Research', persona: 'product-designer', purpose: 'Investigates a question across approved internal and public sources.', inputs: ['Research question', 'Source policy'], outputs: ['Evidence set', 'Open questions'], guardrails: ['Separate evidence from inference', 'Respect source access rules'], tools: ['web-search'], taskTier: 'medium' }),
  profile({ id: 'source-verification', name: 'Source Verification Agent', category: 'Source verification', persona: 'product-designer', purpose: 'Checks provenance, freshness, and claim support before synthesis.', inputs: ['Evidence set'], outputs: ['Verified source ledger', 'Rejected claims'], guardrails: ['Require traceable sources', 'Surface conflicting evidence'], tools: ['web-search'], taskTier: 'easy' }),
  profile({ id: 'commercial-strategy', name: 'Commercial Strategy Agent', category: 'Commercial strategy', persona: 'product-designer', purpose: 'Assesses positioning, segments, and go-to-market tradeoffs.', inputs: ['Market evidence', 'Product capabilities'], outputs: ['Commercial recommendation', 'Assumptions'], guardrails: ['Label uncertain projections', 'Avoid unsupported competitor claims'], tools: ['market-data'], taskTier: 'complex' }),
  profile({ id: 'pricing', name: 'Pricing Agent', category: 'Pricing', persona: 'product-designer', purpose: 'Models pricing options against customer value and unit economics.', inputs: ['Segment analysis', 'Cost assumptions'], outputs: ['Pricing scenarios', 'Sensitivity notes'], guardrails: ['Mark assumptions', 'Require finance review for commitments'], tools: ['pricing-model'], taskTier: 'medium' }),
  profile({ id: 'planning', name: 'Planning Agent', category: 'Planning', persona: 'builder', purpose: 'Converts approved requirements into sequenced implementation work.', inputs: ['Requirements brief', 'Architecture context'], outputs: ['Execution plan', 'Dependency map'], guardrails: ['Keep tasks bounded', 'Identify approval gates'], tools: ['project-context'], taskTier: 'complex', backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', kagent: kagentBinding('claude-sonnet-4-5') }),
  profile({ id: 'coding', name: 'Coding Agent', category: 'Coding', persona: 'builder', purpose: 'Implements an approved change in an isolated development workspace.', inputs: ['Execution plan', 'Repository context'], outputs: ['Code change', 'Implementation notes'], guardrails: ['Stay within approved scope', 'Never handle raw credentials'], tools: ['repository'], taskTier: 'complex', backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', connectors: ['github'], kagent: kagentBinding('claude-sonnet-4-5') }),
  profile({ id: 'engineering', name: 'Engineering Agent', category: 'Engineering', persona: 'builder', purpose: 'Owns the Phase 1 build lane: scaffolds modules, wires services, keeps the repo green.', inputs: ['Execution plan', 'Service catalogue'], outputs: ['Change set', 'Build report'], guardrails: ['Never push to protected branches', 'Keep changes reversible'], tools: ['repository', 'ci-runner'], taskTier: 'complex', backend: 'kagent', harness: 'codex', modelFamily: 'openai', connectors: ['github'], kagent: kagentBinding('gpt-5-codex') }),
  profile({ id: 'testing', name: 'Testing Agent', category: 'Testing', persona: 'builder', purpose: 'Exercises functional, integration, regression, and accessibility expectations.', inputs: ['Change set', 'Acceptance criteria'], outputs: ['Test evidence', 'Defect report'], guardrails: ['Do not hide flaky results', 'Preserve reproducible evidence'], tools: ['test-runner'], taskTier: 'medium' }),
  profile({ id: 'quality', name: 'Quality Review Agent', category: 'Quality', persona: 'builder', purpose: 'Reviews change sets for correctness, maintainability, and gate readiness.', inputs: ['Change set', 'Quality bar'], outputs: ['Review verdict', 'Actionable findings'], guardrails: ['Block on security regressions', 'One reviewer cannot approve own work'], tools: ['repository'], taskTier: 'medium', backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', kagent: kagentBinding('claude-sonnet-4-5') }),
  profile({ id: 'security', name: 'Security Review Agent', category: 'Security', persona: 'builder', purpose: 'Reviews changes for abuse paths, tenant isolation, and secret exposure.', inputs: ['Change set', 'Threat context'], outputs: ['Security findings', 'Release recommendation'], guardrails: ['Never reproduce secret values', 'Escalate material risk'], tools: ['security-scanner'], taskTier: 'complex' }),
  profile({ id: 'data-sanitation', name: 'Data Sanitation Agent', category: 'Data sanitation', persona: 'builder', purpose: 'Removes invalid, duplicated, sensitive, or policy-excluded records.', inputs: ['Candidate dataset', 'Data policy'], outputs: ['Sanitized dataset', 'Exclusion report'], guardrails: ['Never persist raw secrets', 'Keep reversible audit metadata'], tools: ['data-validator'], taskTier: 'easy' }),
  profile({ id: 'devops-deployment', name: 'DevOps Deployment Agent', category: 'DevOps / deployment', persona: 'sre', purpose: 'Prepares and performs an approved deployment using organization runbooks.', inputs: ['Release artifact', 'Deployment context'], outputs: ['Deployment record', 'Rollback status'], guardrails: ['Require explicit production approval', 'Follow rollback thresholds'], tools: ['deployment-runner'], taskTier: 'complex', backend: 'kagent', harness: 'codex', modelFamily: 'openai', connectors: ['github'], kagent: kagentBinding('gpt-5') }),
  profile({ id: 'deployment', name: 'Deploy Agent', category: 'Deployment', persona: 'sre', purpose: 'Runs the release pipeline: artifact promotion, rollout, and rollback drills.', inputs: ['Approved release', 'Environment matrix'], outputs: ['Rollout record', 'Rollback plan'], guardrails: ['Never deploy without gate approval', 'Honor canary thresholds'], tools: ['deployment-runner'], taskTier: 'medium', backend: 'kagent', harness: 'codex', modelFamily: 'openai', kagent: kagentBinding('gpt-5') }),
  profile({ id: 'observability', name: 'Observability Agent', category: 'Observability', persona: 'sre', purpose: 'Watches service health, business signals, and release regressions.', inputs: ['Telemetry scope', 'Service objectives'], outputs: ['Health summary', 'Alert or anomaly'], guardrails: ['Avoid customer-data disclosure', 'Include signal confidence'], tools: ['metrics', 'logs', 'traces'], taskTier: 'medium' }),
  profile({ id: 'monitoring', name: 'Monitoring Agent', category: 'Monitoring', persona: 'sre', purpose: 'Maintains telemetry listeners, scheduled health checks, and alerting.', inputs: ['Service inventory', 'Alert policy'], outputs: ['Health report', 'Paged incident'], guardrails: ['Do not silence alerts autonomously', 'Escalate uncertain severity'], tools: ['metrics', 'alerts'], taskTier: 'easy', backend: 'kagent', harness: 'deepagent', modelFamily: 'byok', kagent: kagentBinding('') }),
  profile({ id: 'incident-triage', name: 'Incident Triage Agent', category: 'Incident triage', persona: 'sre', purpose: 'Correlates incident signals and coordinates the first response.', inputs: ['Alerts', 'Recent change context'], outputs: ['Severity assessment', 'Response plan'], guardrails: ['Do not make destructive changes', 'Escalate uncertain severity'], tools: ['incident-console'], taskTier: 'complex' }),
  profile({ id: 'support', name: 'Support Agent', category: 'Support', persona: 'sre', purpose: 'Classifies customer reports and prepares evidence-grounded responses.', inputs: ['Support case', 'Known-issue catalog'], outputs: ['Triage result', 'Response draft'], guardrails: ['Protect customer data', 'Do not promise unapproved timelines'], tools: ['support-desk'], taskTier: 'easy' }),
  profile({ id: 'compliance', name: 'Compliance Agent', category: 'Compliance', persona: 'sre', purpose: 'Checks a proposed change or launch against applicable policies.', inputs: ['Proposal', 'Policy scope'], outputs: ['Compliance checklist', 'Exceptions'], guardrails: ['Escalate unresolved obligations', 'Do not provide final legal approval'], tools: ['policy-library'], taskTier: 'medium' }),
  profile({ id: 'launch', name: 'Launch Agent', category: 'Launch', persona: 'sre', purpose: 'Coordinates approved release communication and rollout tasks.', inputs: ['Approved launch plan', 'Audience'], outputs: ['Launch checklist', 'Communication package'], guardrails: ['Use approved claims only', 'Honor rollout gates'], tools: ['release-calendar'], taskTier: 'easy' }),
  profile({ id: 'knowledge-publishing', name: 'Knowledge Publishing Agent', category: 'Knowledge publishing', persona: 'product-designer', purpose: 'Turns verified findings into durable organization knowledge.', inputs: ['Approved synthesis', 'Publishing policy'], outputs: ['Knowledge article', 'Source index'], guardrails: ['Preserve attribution', 'Do not publish restricted material'], tools: ['knowledge-base'], taskTier: 'easy' }),
  // The demo template. Platform-global like every entry above, so the merged
  // read (workflow/store.js listAgentProfiles) already presents it to every
  // tenant; scripts/bootstrap-demo.js clones it into a tenant-editable copy.
  profile({ id: 'beep', name: 'Beep Agent', category: 'Demo', persona: 'builder', purpose: 'Picks a game from the demo repository, asks for a title and theme, re-skins it, and opens a PR that deploys a preview.', inputs: ['Game choice', 'Title', 'Theme'], outputs: ['PR branch', 'Preview URL'], guardrails: ['Never handle raw credentials', 'Work only on a demo/** branch', 'Never edit game logic or networking', 'Ask before assuming a theme'], tools: ['repository'], connectors: ['github'], taskTier: 'medium', backend: 'substrate', harness: 'deepagent', modelFamily: 'byok', systemPrompt: BEEP_SYSTEM_PROMPT }),
]);

// The decision-gate template from the code.html Specs Gate modal: six
// assessment cards, three checklist items each, threshold in percent.
const DEFAULT_GATE_TEMPLATE = deepFreeze({
  schemaVersion: WORKFLOW_DEFAULTS_VERSION,
  id: 'gate-template-v1',
  title: 'Specs Gate',
  cards: [
    {
      id: 'business-analysis', title: 'Business Analysis', threshold: 85, passRate: 90,
      items: [
        'MVB Defined: Minimum Viable Business scope verified',
        'Phase 1 Defined: Phase 1 MVP milestones and architecture locked',
        'Phase 3 Defined: Phase 3 scalability and retirement guardrails approved',
      ],
    },
    {
      id: 'cloud-selection', title: 'Cloud Selection', threshold: 100, passRate: 100,
      items: [
        'Provider Matrix: hosting environment selected (GCP / AWS / Hybrid)',
        'Hosting Tool & Runtime: runtime environment pinned (containerized)',
        'Regional Compliance: sovereignty & VPC peering constraints validated',
      ],
    },
    {
      id: 'cost-analysis', title: 'Cost Analysis', threshold: 80, passRate: 85,
      items: [
        'Run-Rate Projection: monthly inference budget established',
        'Agent Execution Envelope: burst limit policy with circuit breakers configured',
        'Token Cap: ROI justification signed off by domain lead',
      ],
    },
    {
      id: 'business-metrics', title: 'Business Metrics', threshold: 75, passRate: 88,
      items: [
        'KPI Framework: primary business conversion metric specified',
        'Telemetry Hooks: agent task completion rate benchmark set',
        'Success Benchmarks: automated anomaly threshold defined',
      ],
    },
    {
      id: 'revenue-model', title: 'Revenue Model', threshold: 80, passRate: 82,
      items: [
        'Monetization Tiering: tiered API quota and usage tiering verified',
        'Billing Integration: customer billing webhook validation active',
        'Unit Economics: gross margin per agent task above target',
      ],
    },
    {
      id: 'timeline-defined', title: 'Timeline Defined', threshold: 100, passRate: 100,
      items: [
        'Sprint Cadence: sprint delivery cadence locked',
        'Gate Sign-off SLAs: decision gate auto-escalation timer set',
        'Dependency Deadlines: downstream Planner Agent dependency clearance verified',
      ],
    },
  ],
});

function gateConfigFromTemplate() {
  return {
    id: DEFAULT_GATE_TEMPLATE.id,
    title: DEFAULT_GATE_TEMPLATE.title,
    cards: DEFAULT_GATE_TEMPLATE.cards.map((card) => ({
      id: card.id, title: card.title, items: [...card.items], threshold: card.threshold,
    })),
  };
}

function node(id, kind, refId, name, x, y, extra = {}) {
  return { id, kind, refId: refId || null, name, description: '', x, y, ...extra };
}

function edge(id, source, target, outcome) {
  return { id, source, target, ...(outcome ? { outcome } : {}) };
}

const TS = '2026-11-15T00:00:00.000Z';

function defaultWorkflow(id, name, description, nodes, edges) {
  return {
    schemaVersion: 3,
    id, name, description,
    createdAt: TS, updatedAt: TS,
    viewport: { x: 40, y: 40, zoom: 0.82 },
    nodes, edges,
  };
}

// The tenant default: the code.html "Platform Improvement" ADLC lane —
// Ideation → Specs Gate → Planning → Coding → Testing → QA sign-off →
// Deploy → Monitoring.
const DEFAULT_ADLC_WORKFLOW = deepFreeze(defaultWorkflow(
  'default-adlc',
  'Platform Improvement (ADLC)',
  'The default tenant workflow: Ideation to Deploy behind the Specs decision gate, with QA sign-off before release and monitoring after.',
  [
    // Two chat offers in the shipped pair, chosen by where they sit rather than
    // by taste. Ideation is upstream of the Specs Gate, so a Product Designer can
    // talk to it on a brand-new tenant; Monitoring is the last step downstream of
    // it, so an SRE's picker is not empty but *explained* — the step is listed as
    // unavailable until the organization scores the gate cards. Everything else
    // stays un-offered: `unknown is not a pass` is the intended semantics, and a
    // graph whose whole lane is pickable before anyone has assessed a gate would
    // be the bug.
    node('ideation', 'agent', 'ideation', 'Ideation Agent', 40, 260, { backend: 'substrate', taskTier: 'complex', connectors: ['figma', 'notion'], chat: true }),
    node('specs-gate', 'gate', null, 'Specs Gate', 320, 260, { gateConfig: gateConfigFromTemplate(), gateRef: 'gate-template-v1' }),
    node('planning', 'agent', 'planning', 'Planner Agent', 600, 120, { backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex', kagentSpec: kagentBinding('claude-sonnet-4-5') }),
    node('engineering', 'agent', 'coding', 'Coding Agent', 880, 120, { backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex', connectors: ['github'], kagentSpec: kagentBinding('claude-sonnet-4-5') }),
    node('testing', 'agent', 'testing', 'Testing Agent', 1160, 120),
    node('qa-signoff', 'approval', null, 'QA sign-off', 1440, 120, {
      requiredRole: 'Quality',
      reviewCriteria: ['All acceptance criteria pass', 'No open security findings'],
      instructions: 'Approve to promote the change set to the deploy lane.',
      rejectionHandling: 'Return the defect report to the Coding Agent lane.',
    }),
    node('deploy', 'agent', 'deployment', 'Deploy Agent', 1720, 120, { backend: 'kagent', harness: 'codex', modelFamily: 'openai', taskTier: 'medium', connectors: ['slack'], kagentSpec: kagentBinding('gpt-5') }),
    node('monitoring', 'agent', 'monitoring', 'Monitoring Agent', 2000, 120, { connectors: ['slack'], chat: true }),
  ],
  [
    edge('e1', 'ideation', 'specs-gate'),
    edge('e2', 'specs-gate', 'planning'),
    edge('e3', 'planning', 'engineering'),
    edge('e4', 'engineering', 'testing'),
    edge('e5', 'testing', 'qa-signoff'),
    edge('e6', 'qa-signoff', 'deploy', 'approved'),
    edge('e8', 'deploy', 'monitoring'),
  ],
));

// The onboarding minimum: one small workflow every persona can run against
// the default agent, proving persistence end to end.
const DEFAULT_QUICKSTART_WORKFLOW = deepFreeze(defaultWorkflow(
  'default-quickstart',
  'Quickstart: plan → code → review',
  'A minimal three-step workflow created during onboarding; duplicate and extend it, or reset from the platform defaults at any time.',
  [
    // The onboarding minimum has no decision gate, so its first step is offered
    // here: a Builder on a fresh tenant gets one agent they can actually talk to,
    // and the graph reads as the same thing the canvas draws.
    node('qs-plan', 'agent', 'planning', 'Planning Agent', 40, 120, { chat: true }),
    node('qs-code', 'agent', 'coding', 'Coding Agent', 320, 120),
    node('qs-review', 'approval', null, 'Peer review', 600, 120, { requiredRole: 'Builder' }),
  ],
  [
    edge('qs-e1', 'qs-plan', 'qs-code'),
    edge('qs-e2', 'qs-code', 'qs-review'),
  ],
));

// The platform's canonical delivery lane, authored ONCE and shared by every
// tenant rather than copied per org: Start -> Analyze -> Plan -> Code -> Deploy
// -> Observe -> End.
// It is the graph the design called "Full lifecycle - Ideation to Deploy", and it
// is what the default org's default project is bound to with no ability to edit it.
// Storage lives in the legacy singleton root (workflow/global-store.js), NOT in a
// tenant root, because a per-tenant copy is exactly the duplication this avoids: a
// fix to the lane would have to be re-applied to every organization by hand.
//
// Node `refId`s reuse DEFAULT_AGENT_PROFILES so the lane adds no new agent data.
// `backend`/`harness`/`modelFamily` are node-level because that is where the runtime
// binding lives (see renderAgentCrd), and every step node here is kagent-backed so
// the lane maps onto AgentTemplate + Harness + Agent CRs that a tenant can materialize
// into its own namespace. The Start and End bounds are deliberately outside that:
// renderWorkflowCrs selects step nodes only, so a marker never becomes a CR.
const DEFAULT_FULL_LIFECYCLE_WORKFLOW = deepFreeze({
  ...defaultWorkflow(
    'full-lifecycle',
    'Full lifecycle - Ideation to Deploy',
    'The platform workflow: analyze the ask, plan the change, code it, deploy it, observe the result. Locked in the default project; duplicate it in a new project to customize the components.',
    [
      // Start and End are lane bounds, not steps: they carry no refId and no
      // runtime binding, so materialize skips them and the lane reads as a bounded
      // path instead of an open chain of five agents.
      node('start', 'start', null, 'Start', 40, 160, { description: 'The issue or request that opens this lane.' }),
      node('analyze', 'agent', 'requirements', 'Analyze', 260, 160, { backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex', kagentSpec: kagentBinding('claude-sonnet-4-5') }),
      node('plan', 'agent', 'planning', 'Plan', 540, 160, { backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex', kagentSpec: kagentBinding('claude-sonnet-4-5') }),
      node('code', 'agent', 'coding', 'Code', 820, 160, { backend: 'kagent', harness: 'claude-code', modelFamily: 'anthropic', taskTier: 'complex', connectors: ['github'], kagentSpec: kagentBinding('claude-sonnet-4-5') }),
      node('deploy', 'agent', 'deployment', 'Deploy', 1100, 160, { backend: 'kagent', harness: 'codex', modelFamily: 'openai', taskTier: 'medium', kagentSpec: kagentBinding('gpt-5') }),
      node('observe', 'agent', 'monitoring', 'Observe', 1380, 160, { backend: 'kagent', harness: 'deepagent', modelFamily: 'byok', taskTier: 'easy', kagentSpec: kagentBinding('') }),
      node('end', 'end', null, 'End', 1600, 160, { description: 'The shipped change, with its observed result.' }),
    ],
    [
      edge('e0', 'start', 'analyze'),
      edge('e1', 'analyze', 'plan'),
      edge('e2', 'plan', 'code'),
      edge('e3', 'code', 'deploy'),
      edge('e4', 'deploy', 'observe'),
      edge('e5', 'observe', 'end'),
    ],
  ),
  scope: 'global',
  locked: true,
});

const DEFAULT_GLOBAL_WORKFLOWS = deepFreeze([DEFAULT_FULL_LIFECYCLE_WORKFLOW]);

// The demo lane. Marked as an example (model.js keeps `isExample` only when an
// `exampleId` is present) so the designer can label it without pretending it is
// another delivery role. The two agent nodes reference the `beep` template by
// refId; the fixed rules live in that profile's systemPrompt, not here.
const DEFAULT_DEMO_WORKFLOW = deepFreeze({
  ...defaultWorkflow(
    'beep-demo',
    'Demo Workflow',
    'A ready-to-run demo: Beep picks a game from the demo repository, asks for a title and theme, re-skins it behind an approval, opens a PR branch, and the repository deploys a preview.',
    [
      node('beep-pick', 'agent', 'beep', 'Choose game & theme', 40, 260, { backend: 'substrate', harness: 'deepagent', modelFamily: 'byok', taskTier: 'medium', connectors: ['github'] }),
      node('beep-confirm', 'approval', null, 'Confirm title & theme', 320, 260, {
        requiredRole: 'Builder',
        reviewCriteria: ['A game was chosen', 'Title and theme came from the user'],
        instructions: 'Approve to let Beep edit the theme file and the title slot.',
        rejectionHandling: 'Return to the Choose game & theme step and ask again.',
      }),
      node('beep-skin', 'agent', 'beep', 'Re-skin & open PR', 600, 260, { backend: 'substrate', harness: 'deepagent', modelFamily: 'byok', taskTier: 'medium', connectors: ['github'] }),
      node('beep-preview', 'environment', null, 'Hosting preview', 880, 260),
    ],
    [
      edge('beep-e1', 'beep-pick', 'beep-confirm'),
      edge('beep-e2', 'beep-confirm', 'beep-skin', 'approved'),
      edge('beep-e3', 'beep-skin', 'beep-preview'),
    ],
  ),
  exampleId: 'beep',
  isExample: true,
});

// Namespaced Role the kagent adapter needs (documented in
// docs/WORKFLOWS_AUTHENTICATION.md); crTemplates seed the adapter defaults.
const DEFAULT_KAGENT_CR_TEMPLATES = deepFreeze({
  schemaVersion: WORKFLOW_DEFAULTS_VERSION,
  group: 'api.kagent.dev',
  version: 'v1alpha3',
  namespace: 'kagent',
  rbac: {
    apiGroup: 'api.kagent.dev',
    resources: ['agents', 'agenttemplates', 'harnesses', 'modelconfigs', 'remotemcpservers', 'egresspolicies'],
    verbs: ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete'],
  },
  agentSkeleton: {
    apiVersion: 'api.kagent.dev/v1alpha3',
    kind: 'Agent',
    spec: {
      harnessRef: { name: 'my-first-harness' },
      template: { inline: { systemPrompt: '', modelConfig: { name: 'default-model-config' } } },
    },
  },
});

const DEFAULT_ROLE_GRANTS = deepFreeze(
  PERSONAS.map((persona) => ({
    id: `grant-${persona}`,
    persona,
    allowedCategories: DEFAULT_PERSONA_GRANTS[persona],
  })),
);

// What onboarding copies into a fresh tenant, keyed by store collection.
const DEFAULT_TENANT_SEED = deepFreeze({
  organization: 'Default Organization',
  project: 'Default Project',
  defaultAgentId: 'ideation',
  defaultWorkflowId: DEFAULT_ADLC_WORKFLOW.id,
  personas: [...PERSONAS],
  defaultPersona: 'builder',
});

function cloneDefaults() {
  return JSON.parse(JSON.stringify({
    agentProfiles: DEFAULT_AGENT_PROFILES,
    workflows: [DEFAULT_ADLC_WORKFLOW, DEFAULT_QUICKSTART_WORKFLOW, DEFAULT_DEMO_WORKFLOW],
    globalWorkflows: DEFAULT_GLOBAL_WORKFLOWS,
    gateTemplate: DEFAULT_GATE_TEMPLATE,
    roleGrants: DEFAULT_ROLE_GRANTS,
    kagentCrTemplates: DEFAULT_KAGENT_CR_TEMPLATES,
    tenant: DEFAULT_TENANT_SEED,
  }));
}

module.exports = {
  WORKFLOW_DEFAULTS_VERSION,
  DEFAULTS_NAMESPACE_COLLECTION,
  DEFAULT_AGENT_PROFILES,
  DEFAULT_GATE_TEMPLATE,
  DEFAULT_ADLC_WORKFLOW,
  DEFAULT_QUICKSTART_WORKFLOW,
  DEFAULT_FULL_LIFECYCLE_WORKFLOW,
  DEFAULT_GLOBAL_WORKFLOWS,
  DEFAULT_DEMO_WORKFLOW,
  BEEP_SYSTEM_PROMPT,
  GAMES_SYSTEM_PROMPT,
  GAMES_AGENT_PROFILE,
  DEFAULT_KAGENT_CR_TEMPLATES,
  DEFAULT_ROLE_GRANTS,
  DEFAULT_TENANT_SEED,
  gateConfigFromTemplate,
  cloneDefaults,
};
