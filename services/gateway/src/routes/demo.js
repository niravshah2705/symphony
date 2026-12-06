'use strict';

/**
 * Guest demo routes — the anonymous run + the demo-only cost tab.
 *
 * Mounted in index.js BEFORE the authenticated /api/agent catch-all. Two exact
 * paths, both boundary-checked here rather than by permission domain:
 *
 *  - POST /api/demo/run — anonymous only (a signed-in caller gets 403 and is
 *    pushed to the real workspace). The body carries a bare `choiceId` and
 *    nothing else: the prompt is built server-side from the fixed table in
 *    packages/shared-core/src/workflow/demo-choices.js, so no client text ever
 *    reaches the agent. The run executes ONLY the games descriptor against
 *    ONLY the demo repo, on the orchestrator's fixed 'demo' attribution.
 *  - GET /api/demo/cost — the demo org's own metered rows and nothing else.
 *    The org filter on listUsageRecords is the security boundary; the SPA
 *    hiding the rest is UX.
 *
 * The in-process limiter (sliding window per IP + one concurrent run per IP)
 * is diluted across gateway instances; DEMO_BUDGET_CREDITS on the usage store
 * is the authoritative cap. Denials are structured-log lines so they are
 * observable, like the egress decision records.
 */

const { CONFIG } = require('@software-factory/shared-core/config');
const log = require('@software-factory/shared-core/logger');
const store = require('@software-factory/shared-core/store');
const { asyncHandler } = require('@software-factory/shared-core/util');
const { GAMES_CHOICES, resolveDemoChoice, DEMO_ORG_ID } = require('@software-factory/shared-core/workflow/demo-choices');
const { createProxy } = require('../proxy');

const WINDOW_MS = 60 * 60 * 1000;
const MAX_RUNS_PER_WINDOW = 5;

// addUsageRecord persists createdAt as an ISO string, so numeric coercion
// would NaN every row out of the window.
function createdAtMs(record) {
  const value = record && record.createdAt;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function createDemoRoutes({
  agentUrl = CONFIG.SERVICES.agentUrl,
  windowMs = WINDOW_MS,
  maxRuns = MAX_RUNS_PER_WINDOW,
  now = () => Date.now(),
} = {}) {
  const limiter = new Map();
  const inFlight = new Map();

  /** Drop expired timestamps first so the map cannot grow with visitor count. */
  function prune(now) {
    for (const [key, hits] of limiter) {
      const fresh = hits.filter((t) => now - t < windowMs);
      if (fresh.length) limiter.set(key, fresh);
      else limiter.delete(key);
    }
  }

  function release(key) {
    if ((inFlight.get(key) || 0) <= 1) inFlight.delete(key);
    else inFlight.set(key, inFlight.get(key) - 1);
  }

  const run = asyncHandler(async (req, res) => {
    if (req.auth && req.auth.authenticated) {
      log.info('demo_run_denied', { decision: 'demo_signed_in', ip: req.ip });
      return res.status(403).set('Cache-Control', 'no-store').json({
        error: 'The guest demo is for signed-out visitors. Run your own agents from the workspace.',
        code: 'demo_signed_in',
      });
    }
    const key = String(req.ip || 'unknown');
    const at = now();
    prune(at);
    if ((inFlight.get(key) || 0) >= 1) {
      log.info('demo_run_denied', { decision: 'demo_busy', ip: key });
      return res.status(429).set('Cache-Control', 'no-store').set('Retry-After', '60').json({
        error: 'One demo run at a time per visitor — wait for the current one to finish.',
        code: 'demo_busy',
      });
    }
    const hits = limiter.get(key) || [];
    if (hits.length >= maxRuns) {
      const retryMs = windowMs - (at - hits[0]);
      log.info('demo_run_denied', { decision: 'demo_rate_limited', ip: key });
      return res.status(429).set('Cache-Control', 'no-store').set('Retry-After', String(Math.ceil(retryMs / 1000))).json({
        error: `The guest demo allows ${maxRuns} runs per hour. Try again later, or sign in for the full workspace.`,
        code: 'demo_rate_limited',
      });
    }
    // Body is {choiceId} and nothing else — even if a client posts a prompt,
    // this route never reads it. Unknown ids resolve to the default choice.
    const resolved = resolveDemoChoice(req.body && req.body.choiceId);
    hits.push(at);
    limiter.set(key, hits);
    inFlight.set(key, (inFlight.get(key) || 0) + 1);
    res.once('finish', () => release(key));
    res.once('close', () => release(key));
    const previewUrl = CONFIG.DEMO.previewBase ? `${CONFIG.DEMO.previewBase.replace(/\/$/, '')}/${resolved.id}` : '';
    // Rewrite to the orchestrator's fixed-attribution demo route; the S2S
    // plumbing (internal token / OIDC, request context) is the proxy's, shared
    // with every other gateway→agent call.
    const proxy = createProxy(agentUrl, { rewrite: { from: '/api/demo/run', to: '/api/agent/demo/run' } });
    req.body = { choice: resolved.id, previewUrl };
    log.info('demo_run_accepted', { decision: 'demo_run', choice: resolved.id, ip: key });
    return proxy(req, res);
  });

  const cost = asyncHandler(async (req, res) => {
    const windowDays = CONFIG.DEMO.budgetWindowDays;
    const since = Date.now() - windowDays * 24 * 60 * 60 * 1000;
    const records = (store.listUsageRecords({ orgId: DEMO_ORG_ID }) || [])
      .filter((r) => createdAtMs(r) >= since);
    const totals = { inputTokens: 0, outputTokens: 0, credits: 0 };
    for (const r of records) {
      totals.inputTokens += Number((r.usage && r.usage.inputTokens) || 0);
      totals.outputTokens += Number((r.usage && r.usage.outputTokens) || 0);
      totals.credits += Number(r.costTokenCredits || 0);
    }
    // Only demo-org rows, newest first, bounded — the org filter above is the
    // boundary; the cap keeps the public answer small.
    const perRun = records
      .slice()
      .sort((a, b) => createdAtMs(b) - createdAtMs(a))
      .slice(0, 50)
      .map((r) => ({
        createdAt: r.createdAt,
        model: r.model || 'unknown',
        inputTokens: Number((r.usage && r.usage.inputTokens) || 0),
        outputTokens: Number((r.usage && r.usage.outputTokens) || 0),
        credits: Number(r.costTokenCredits || 0),
      }));
    return res.status(200).set('Cache-Control', 'no-store').json({
      namespace: DEMO_ORG_ID,
      runs: records.length,
      windowDays,
      budgetCredits: CONFIG.DEMO.budgetCredits || null,
      choices: GAMES_CHOICES.map((c) => c.id),
      totals,
      perRun,
    });
  });

  return { run, cost };
}

module.exports = { createDemoRoutes };
