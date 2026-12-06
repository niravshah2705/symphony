#!/usr/bin/env node
// Demo bootstrap: default namespace + default worker + the demo agents and
// workflows (beep for the signed-in operator, Games Archagentix for the guest
// demo), prepared for one tenant. Idempotent, `--dry-run` honest, and it never
// writes or prints a credential.
//
// The three things this stands up, and why each is shaped the way it is:
//   - namespace  = the Substrate ATESPACE. One nameable space per tenant is the
//     isolation boundary (provisioning/naming.js:atespace), so this reports the
//     name the planner will dispatch into rather than inventing one.
//   - worker     = the WorkerPool CR. Its NAME is the contract: ate-controller
//     stamps ate.dev/worker-pool=<name> on the pods and the planner sends that as
//     workerSelector, so a pool named anything else leaves every actor Pending
//     (deploy/gcp/substrate-recreate.sh:280-283). Step 3 asserts the name instead
//     of defaulting it.
//   - agent      = `beep-demo`, a per-tenant COPY of the platform `beep` template.
//     Copying (rather than sharing) is deliberate: the cross-tenant access model
//     is unresolved, and nothing here may let one tenant read another's data.

'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const wfStore = require('@software-factory/shared-core/workflow/store');
const model = require('@software-factory/shared-core/workflow/model');
const { runWithWorkspaceContext } = require('@software-factory/shared-core/store/workspace-context');
const { DEFAULT_AGENT_PROFILES, DEFAULT_DEMO_WORKFLOW, BEEP_SYSTEM_PROMPT, GAMES_AGENT_PROFILE, GAMES_SYSTEM_PROMPT } = require('@software-factory/shared-core/workflow-defaults');
const wfCards = require('@software-factory/shared-core/workflow/cards');
const { gamesDemoCard, demoGraph } = require('@software-factory/shared-core/workflow/demo');
const { resolveSubstrateAtespace, resolveSubstrateWorkerPool } = require('@software-factory/shared-core/agent/substrate');
const { CONFIG } = require('@software-factory/shared-core/config');

const PREFIX = '[demo-bootstrap]';
const TEMPLATE_ID = 'beep';
const DEMO_AGENT_ID = 'beep-demo';
const DEMO_AGENT_NAME = 'Agent as a Demo Agent';
const DEMO_WORKFLOW_ID = DEFAULT_DEMO_WORKFLOW.id;
// The guest demo pair: Games Archagentix runs for anonymous visitors, but its
// profile, descriptor, and graph are bootstrapped like beep's so `--check`
// catches the same class of drift (profile prompt != descriptor prompt).
const GAMES_TEMPLATE_ID = 'games';
const GAMES_DEMO_AGENT_ID = 'games-archagentix';
const GAMES_DEMO_WORKFLOW_ID = 'games-demo';
// The GKE namespace the worker pods run in; matches substrate-recreate.sh's own
// default so the two scripts cannot stand up pools in different places.
const WORKER_NAMESPACE_ENV = 'POOL_NS';
const GITHUB_TOKEN_KEY = 'githubToken';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const CHECK = args.includes('--check');
const VERBOSE = args.includes('--verbose');

function log(msg) { process.stdout.write(`${msg}\n`); }
function step(n, msg) { log(`\n${PREFIX} ${n}. ${msg}`); }
function detail(msg) { if (VERBOSE) log(`${PREFIX}   ${msg}`); }

/** One shell command, reported the same way whether or not it actually ran. */
function sh(bin, argv, opts = {}) {
  if (DRY && !opts.always) {
    log(`${PREFIX}   [dry-run] ${bin} ${argv.join(' ')}`);
    return { status: 0, stdout: '', stderr: '', skipped: true };
  }
  const res = spawnSync(bin, argv, { encoding: 'utf8', cwd: REPO_ROOT, input: opts.input });
  if (VERBOSE && res.stdout) process.stdout.write(res.stdout);
  return res;
}

function tenantOrgId(env = process.env) {
  return String(env.FLEET_ORG_ID || env.AIFLEET_ORG_ID || '').trim() || null;
}

function resolveOrg(argv = args, env = process.env) {
  const flag = argv.findIndex((a) => a === '--org');
  const explicit = flag >= 0 ? String(argv[flag + 1] || '').trim() : '';
  if (flag >= 0 && !explicit) throw new Error('--org needs a value');
  return explicit || tenantOrgId(env);
}

/**
 * The demo agent record: the platform template's own fields, re-homed under the
 * tenant-visible id and name. `custom` is what marks it as tenant-owned, so it is
 * deletable by the tenant and is not mistaken for a platform default
 * (workflow/store.js:232-247 refuses to delete those).
 */
function demoAgentRecord(template) {
  return {
    ...template,
    id: DEMO_AGENT_ID,
    name: DEMO_AGENT_NAME,
    custom: true,
  };
}

/**
 * Did the stored agent stop matching the template?
 *
 * Compared field by field rather than by document, because `upsertAgentProfile`
 * rebuilds the record through its own whitelist (store.js:197-223) and drops
 * anything it does not know — a whole-document compare would report drift on every
 * run for keys that were never meant to persist. These are the keys the demo
 * actually depends on; the write refreshes the rest.
 */
function agentDrift(stored, desired) {
  if (!stored) return true;
  const watched = ['name', 'category', 'persona', 'purpose', 'harness', 'backend', 'taskTier', 'systemPrompt', 'tools', 'connectors', 'inputs', 'outputs', 'guardrails'];
  for (const key of watched) {
    const a = JSON.stringify(stored[key] ?? null);
    const b = JSON.stringify(normalizeExpected(stored, key, desired[key]));
    if (a !== b) return true;
  }
  return false;
}

/**
 * The stored value is already store-normalized, so compare against the same
 * treatment the write would give: plainText caps and the persona/backend/taskTier
 * guards (store.js:199-216). Anything the store would coerce is coerced here so a
 * legal template value is not mistaken for drift.
 */
function normalizeExpected(stored, key, value) {
  if (key === 'persona') return model.PERSONAS.includes(value) ? value : stored.persona;
  if (key === 'backend') return model.WORKFLOW_NODE_BACKENDS.includes(value) ? value : 'substrate';
  if (key === 'taskTier') return model.TASK_TIERS.includes(value) ? value : 'medium';
  if (Array.isArray(value)) return value.slice(0, key === 'guardrails' || key === 'inputs' || key === 'outputs' ? 20 : 40);
  return value;
}

function stripVolatile(record) {
  const { updatedAt: _u, updatedBy: _b, revision: _r, createdAt: _c, ...rest } = record || {};
  return rest;
}

// ------------------------------------------------------------------ the steps

function stepNamespace(report) {
  step(1, 'Default namespace (Substrate atespace)');
  let atespace;
  try {
    atespace = resolveSubstrateAtespace({ organizationId: report.orgId || undefined });
  } catch (err) {
    report.fail(`atespace unresolved: ${err.message}`);
    return null;
  }
  log(`${PREFIX}   atespace: ${atespace}`);

  // SUBSTRATE_ALLOWED_ATESPACES is deliberately empty in code (substrate.js:43-45):
  // a hardcoded permissive list is what once made an unbound org routable into
  // another tenant's space. So this VERIFIES the deployment declared the name and
  // never widens the list itself.
  const allowed = CONFIG.SUBSTRATE.allowedAtespaces || [];
  if (allowed.length && !allowed.includes(atespace)) {
    report.fail(`${atespace} is not in SUBSTRATE_ALLOWED_ATESPACES (${allowed.join(', ')}) — runs will be refused`);
  } else if (!allowed.length) {
    detail('SUBSTRATE_ALLOWED_ATESPACES is empty; the deployment must pin this tenant to one space');
  } else {
    log(`${PREFIX}   allowed by SUBSTRATE_ALLOWED_ATESPACES: unchanged`);
  }

  if (!CONFIG.SUBSTRATE.url) {
    log(`${PREFIX}   SUBSTRATE_URL unset — skipping the kubectl namespace apply (nothing to schedule onto)`);
    report.skipped('substrate namespace apply');
    return atespace;
  }
  const ns = process.env[WORKER_NAMESPACE_ENV] || 'substrate-workers';
  const res = sh('kubectl', ['create', 'namespace', ns, '--dry-run=client', '-o', 'yaml']);
  if (res.skipped) return atespace;
  if (res.status !== 0) {
    report.fail(`namespace ${ns}: ${res.stderr || res.status}`);
    return atespace;
  }
  const applied = sh('kubectl', ['apply', '-f', '-'], { input: res.stdout });
  log(`${PREFIX}   namespace ${ns}: ${applied.status === 0 ? (CHECK ? 'exists' : 'applied') : 'failed'}`);
  return atespace;
}

function stepWorker(report) {
  step(2, 'Default worker (WorkerPool)');
  const pool = resolveSubstrateWorkerPool();
  const expected = String(process.env.SUBSTRATE_WORKER_POOL || '').trim().toLowerCase();
  // Silently falling back to planner-pool when the operator asked for another name
  // is the exact silent-Pending failure this whole script exists to avoid.
  if (expected && expected !== pool) {
    report.fail(`SUBSTRATE_WORKER_POOL=${expected} resolved to "${pool}" — the pool name must match what the planner sends as workerSelector`);
  }
  log(`${PREFIX}   worker pool: ${pool}`);
  if (!CONFIG.SUBSTRATE.url) {
    report.skipped('workerpool apply');
    return pool;
  }
  const ns = process.env[WORKER_NAMESPACE_ENV] || 'substrate-workers';
  const existing = sh('kubectl', ['-n', ns, 'get', 'workerpool.ate.dev', pool, '-o', 'name'], { always: true });
  if (existing.status === 0) {
    log(`${PREFIX}   WorkerPool ${ns}/${pool}: unchanged (left as is — replicas/image are the operator's)`);
    return pool;
  }
  const manifest = [
    'apiVersion: ate.dev/v1',
    'kind: WorkerPool',
    'metadata:',
    `  name: ${pool}`,
    `  namespace: ${ns}`,
    'spec:',
    `  replicas: ${process.env.WP_REPLICAS || 2}`,
    `  workerImage: ${process.env.WP_IMAGE || ''}`,
    '  sandboxClasses:',
    '  - name: gvisor',
    '  template:',
    '    nodeSelector:',
    `      cloud.google.com/gke-nodepool: ${process.env.WORKER_NAME || 'workers'}`,
    '    resources:',
    '      requests: { cpu: 500m, memory: 1Gi }',
    '      limits: { cpu: "2", memory: 4Gi }',
    '',
  ].join('\n');
  if (!process.env.WP_IMAGE) {
    report.fail('WP_IMAGE is unset — refusing to apply a WorkerPool with no worker image');
    return pool;
  }
  const applied = sh('kubectl', ['apply', '-f', '-'], { input: manifest });
  log(`${PREFIX}   WorkerPool ${ns}/${pool}: ${applied.status === 0 ? 'created' : `failed (${applied.stderr || applied.status})`}`);
  if (applied.status !== 0) report.fail('WorkerPool apply failed');
  return pool;
}

function stepTemplate(report) {
  step(3, 'Beep template (platform default)');
  const template = DEFAULT_AGENT_PROFILES.find((p) => p.id === TEMPLATE_ID);
  if (!template) {
    report.fail(`the "${TEMPLATE_ID}" template is missing from workflow-defaults.js`);
    return null;
  }
  if (template.harness !== 'deepagent') {
    report.fail(`the demo template must run on the deepagent harness, found "${template.harness}"`);
  }
  if (!template.systemPrompt || template.systemPrompt !== BEEP_SYSTEM_PROMPT) {
    report.fail('the demo template has drifted from BEEP_SYSTEM_PROMPT');
  }
  // The descriptor is what actually fixes the runtime rules; if it drifted from the
  // profile, the designer would show one set of rules and the run would obey another.
  try {
    const { loadWorkflow } = require('@software-factory/shared/agent/framework');
    const wf = loadWorkflow(TEMPLATE_ID);
    if (wf.systemPrompt({}) !== BEEP_SYSTEM_PROMPT) report.fail('beep.workflow.js prompt differs from the profile prompt');
    // The guest demo pair: the profile is display, the descriptor is what a run
    // obeys — a divergence means the anonymous card describes rules the agent
    // never applies.
    if (GAMES_AGENT_PROFILE.harness !== 'deepagent') {
      report.fail(`the games demo profile must run on the deepagent harness, found "${GAMES_AGENT_PROFILE.harness}"`);
    }
    if (!GAMES_AGENT_PROFILE.systemPrompt || GAMES_AGENT_PROFILE.systemPrompt !== GAMES_SYSTEM_PROMPT) {
      report.fail('the games profile has drifted from GAMES_SYSTEM_PROMPT');
    }
    const gamesWf = loadWorkflow(GAMES_TEMPLATE_ID);
    if (gamesWf.systemPrompt({}) !== GAMES_SYSTEM_PROMPT) report.fail('games.workflow.js prompt differs from the profile prompt');
  } catch (err) {
    report.fail(`demo workflow descriptor did not load: ${err.message}`);
  }
  const listed = wfStore.listAgentProfiles().some((p) => p.id === TEMPLATE_ID);
  log(`${PREFIX}   "${TEMPLATE_ID}" in the merged profile read: ${listed ? 'ok' : 'MISSING'}`);
  if (!listed) report.fail('the platform template is not visible to this tenant');
  log(`${PREFIX}   template: unchanged (ships in code; no storage write)`);
  return template;
}

function stepDemoAgent(report, template) {
  step(4, 'Demo agent instances');
  if (template) {
    const desired = demoAgentRecord(template);
    const current = wfStore.getAgentProfile(DEMO_AGENT_ID);
    if (!agentDrift(current, desired)) {
      log(`${PREFIX}   ${DEMO_AGENT_NAME}: unchanged`);
    } else if (current && CHECK) {
      report.fail(`${DEMO_AGENT_ID} exists and differs from the template (run without --check to update it)`);
    } else if (DRY) {
      log(`${PREFIX}   ${DEMO_AGENT_NAME}: would ${current ? 'update' : 'create'}`);
    } else {
      const result = wfStore.upsertAgentProfile(desired, { actor: 'demo-bootstrap' });
      if (result.error) report.fail(`agent profile: ${result.error}`);
      else log(`${PREFIX}   ${DEMO_AGENT_NAME}: ${current ? 'updated' : 'created'}`);
    }
  } else {
    report.skipped('beep-demo (no platform template visible)');
  }
  // The games clone is independent of the beep template: the guest demo must
  // stand up even where the tenant has no beep template stored. The anonymous
  // run itself needs neither this record nor the graph (the run path reads the
  // descriptor), but a tenant that wants to inspect or extend the games lane
  // gets the same starting point beep gets.
  const gamesDesired = { ...GAMES_AGENT_PROFILE, id: GAMES_DEMO_AGENT_ID, custom: true };
  const gamesCurrent = wfStore.getAgentProfile(GAMES_DEMO_AGENT_ID);
  if (!agentDrift(gamesCurrent, gamesDesired)) {
    log(`${PREFIX}   ${gamesDesired.name}: unchanged`);
  } else if (gamesCurrent && CHECK) {
    report.fail(`${GAMES_DEMO_AGENT_ID} exists and differs from the shipped profile (run without --check to update it)`);
  } else if (DRY) {
    log(`${PREFIX}   ${gamesDesired.name}: would ${gamesCurrent ? 'update' : 'create'}`);
  } else {
    const gamesResult = wfStore.upsertAgentProfile(gamesDesired, { actor: 'demo-bootstrap' });
    if (gamesResult.error) report.fail(`games agent profile: ${gamesResult.error}`);
    else log(`${PREFIX}   ${gamesDesired.name}: ${gamesCurrent ? 'updated' : 'created'}`);
  }
}

function stepDemoWorkflow(report) {
  step(5, 'Demo Workflow');
  const current = wfStore.getWorkflow(DEMO_WORKFLOW_ID);
  if (!current) {
    if (CHECK) { report.fail(`${DEMO_WORKFLOW_ID} is absent`); return; }
    if (DRY) { log(`${PREFIX}   ${DEFAULT_DEMO_WORKFLOW.name}: would create`); return; }
    const result = wfStore.putWorkflow({ ...DEFAULT_DEMO_WORKFLOW }, { expectedRevision: 0, actor: 'demo-bootstrap' });
    if (result.error) report.fail(`workflow: ${result.error}`);
    else log(`${PREFIX}   ${DEFAULT_DEMO_WORKFLOW.name}: created`);
    return;
  }
  // A hand-edited graph is the operator's work, not this script's to overwrite.
  // Compare through the store's own validator: putWorkflow persists
  // `validateWorkflowGraphV2(input).workflow`, so the raw default constant is not
  // what a stored graph looks like and a direct compare would always read as drift.
  const desired = model.validateWorkflowGraphV2(DEFAULT_DEMO_WORKFLOW).workflow;
  const drifted = JSON.stringify(stripVolatile(current)) !== JSON.stringify(stripVolatile(desired));
  log(`${PREFIX}   ${DEFAULT_DEMO_WORKFLOW.name}: ${drifted ? 'drift (local edits kept — not overwritten)' : 'unchanged'}`);
  if (drifted) report.drift(`"${DEFAULT_DEMO_WORKFLOW.name}" differs from the platform default; the stored graph wins`);
}

function stepGamesWorkflow(report) {
  step('5b', 'Games demo Workflow');
  // The guest games lane: the same one-node graph the anonymous surface renders
  // (workflow/demo.js), stored under the id the card points at. Built from the
  // card so the bootstrap graph and the public projection cannot drift.
  const gamesWorkflow = { ...demoGraph(wfCards.cardGraph(gamesDemoCard())), id: GAMES_DEMO_WORKFLOW_ID };
  const gamesCurrent = wfStore.getWorkflow(GAMES_DEMO_WORKFLOW_ID);
  if (!gamesCurrent) {
    if (CHECK) { report.fail(`${GAMES_DEMO_WORKFLOW_ID} is absent`); return; }
    if (DRY) { log(`${PREFIX}   ${gamesWorkflow.name}: would create`); return; }
    const result = wfStore.putWorkflow(gamesWorkflow, { expectedRevision: 0, actor: 'demo-bootstrap' });
    if (result.error) report.fail(`games workflow: ${result.error}`);
    else log(`${PREFIX}   ${gamesWorkflow.name}: created`);
    return;
  }
  const gamesDesired = model.validateWorkflowGraphV2(gamesWorkflow).workflow;
  const gamesDrifted = JSON.stringify(stripVolatile(gamesCurrent)) !== JSON.stringify(stripVolatile(gamesDesired));
  log(`${PREFIX}   ${gamesWorkflow.name}: ${gamesDrifted ? 'drift (local edits kept — not overwritten)' : 'unchanged'}`);
  if (gamesDrifted) report.drift(`"${GAMES_DEMO_WORKFLOW_ID}" differs from the shipped games card; the stored graph wins`);
}

function stepPreflight(report) {
  step(6, 'Preflight: what a run needs to actually work');
  const repo = CONFIG.DEMO.repo;
  if (repo) log(`${PREFIX}   DEMO_GITHUB_REPO=${repo}`);
  else report.fail('DEMO_GITHUB_REPO is unset — the demo agent stops rather than guess a repository');

  // The agent workspace's Repository tab follows the durable pipeline run, and
  // only the orchestrator path creates one. Default OFF is the rollback path for
  // existing deployments, so name the consequence rather than leaving it hidden.
  if (CONFIG.PIPELINE.orchestratorEnabled) {
    log(`${PREFIX}   PIPELINE_ORCHESTRATOR_ENABLED=true — the Repository tab will follow this run`);
  } else {
    report.skipped('PIPELINE_ORCHESTRATOR_ENABLED=false — runs take the legacy queue path, so the Repository tab shows "No run for this thread"');
  }

  // The token lives in the org vault only (services/settings routes_secrets.py); an
  // agent container or this script must never hold one. So this checks presence via
  // the settings service and reports the route to fix it — it cannot and will not
  // write the value.
  const settingsUrl = CONFIG.SERVICES.settingsUrl || '';
  if (!settingsUrl) {
    report.skipped(`${GITHUB_TOKEN_KEY} presence (SETTINGS_URL unset) — set it in the org vault via PUT /api/v1/settings/org/secrets`);
    return;
  }
  const res = sh('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `${settingsUrl.replace(/\/$/, '')}/health`], { always: true });
  if (res.status === 0 && res.stdout === '200') {
    log(`${PREFIX}   settings service reachable; ${GITHUB_TOKEN_KEY} must already be in the org vault (this script never writes a token)`);
  } else {
    report.skipped(`${GITHUB_TOKEN_KEY} presence — settings service not reachable at ${settingsUrl}`);
  }
}

// ---------------------------------------------------------------------- main

function main() {
  const report = {
    orgId: null,
    problems: [],
    warnings: [],
    skippedList: [],
    fail(msg) { this.problems.push(msg); log(`${PREFIX}   !! ${msg}`); },
    drift(msg) { this.warnings.push(msg); log(`${PREFIX}   ~ ${msg}`); },
    skipped(msg) { this.skippedList.push(msg); log(`${PREFIX}   - ${msg}`); },
  };

  log(`${PREFIX} ${CHECK ? 'checking' : DRY ? 'dry run (nothing written)' : 'bootstrapping'}`);

  step(0, 'Target');
  let orgId;
  try {
    orgId = resolveOrg();
  } catch (err) {
    log(`${PREFIX}   !! ${err.message}`);
    process.exitCode = 1;
    return;
  }
  report.orgId = orgId;
  if (orgId) log(`${PREFIX}   organization: ${orgId}`);
  else log(`${PREFIX}   organization: none (local single-workspace install — using the default store scope)`);

  const body = () => {
    stepNamespace(report);
    stepWorker(report);
    const template = stepTemplate(report);
    stepDemoAgent(report, template);
    stepDemoWorkflow(report);
    stepGamesWorkflow(report);
    stepPreflight(report);
  };
  try {
    if (orgId) runWithWorkspaceContext({ organizationId: orgId }, body);
    else body();
  } catch (err) {
    // A pin that disagrees with --org refuses by design (workspace-context.js); the
    // fix is the operator's env, so say so instead of working around it.
    report.fail(err.message);
  }

  step(7, 'Summary');
  log(`${PREFIX}   agent=${DEMO_AGENT_ID}+${GAMES_DEMO_AGENT_ID} workflow=${DEMO_WORKFLOW_ID}+${GAMES_DEMO_WORKFLOW_ID} template=${TEMPLATE_ID}+${GAMES_TEMPLATE_ID}`);
  if (report.skippedList.length) log(`${PREFIX}   skipped: ${report.skippedList.join('; ')}`);
  if (report.warnings.length) log(`${PREFIX}   drift: ${report.warnings.length}`);
  if (report.problems.length) {
    log(`${PREFIX}   ${report.problems.length} prerequisite(s) unmet:`);
    report.problems.forEach((p, i) => log(`${PREFIX}     ${i + 1}. ${p}`));
    process.exitCode = 1;
    return;
  }
  log(`${PREFIX}   ready: sign in, open the Agent workspace, pick "${DEMO_AGENT_NAME}", run "${DEFAULT_DEMO_WORKFLOW.name}".`);
}

if (require.main === module) main();

module.exports = {
  resolveOrg,
  tenantOrgId,
  demoAgentRecord,
  agentDrift,
  DEMO_AGENT_ID,
  DEMO_AGENT_NAME,
  DEMO_WORKFLOW_ID,
  TEMPLATE_ID,
  GAMES_DEMO_AGENT_ID,
  GAMES_DEMO_WORKFLOW_ID,
  GAMES_TEMPLATE_ID,
};
