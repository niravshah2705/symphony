'use strict';

const crypto = require('crypto');
const express = require('express');
const { loadConfig, configErrors, isReady } = require('./config');
const db = require('./db');
const litellm = require('./litellm');
const log = require('./log');
const reconcile = require('./reconcile');
const flexprice = require('./flexprice');

// The HTTP surface is operator-facing only: there is no inbound vendor webhook here. That is a
// consequence of the Flexprice build, not a preference — the EE wallet-alert worker terminates at
// an alert_logs row (internal/ee/service/wallet_balance_alert.go -> LogAlert) with webhook.tenants
// empty and GET /v1/webhooks answering 404, so there is nothing to sign and nothing to receive.
// Adding a receiver later means the vendor guide's whole security preamble comes with it: verify
// the svix signature, reject unsigned requests before processing, and never trust the body's own
// claim of which wallet crossed zero.
//
// Everything here is reachable only with FLSYNC_ADMIN_TOKEN, and the checks are the control
// plane's, for the control plane's reasons (fleet-local/apps/control-plane/src/routes/usage-gate.ts:26-40):
// hash both sides before timingSafeEqual, because comparing lengths leaks the token length; and an
// UNSET token refuses rather than falling back to anything, because a fallback would silently
// widen whatever credential it landed on.

function tokenAccepted(config, header) {
  if (!config.adminToken) return false;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = crypto.createHash('sha256').update(header.slice(7)).digest();
  const expected = crypto.createHash('sha256').update(config.adminToken).digest();
  return crypto.timingSafeEqual(presented, expected);
}

// The org id doubles as the Flexprice external customer id, since customerId() is the identity
// function. Pinning the shape rejects a `litellm-org:<uuid>` spelling outright rather than
// forwarding it into a lookup that 404s and reports forever as "balance unknown". The same
// predicate guards the alert-derived ids inside the reconcile (src/db.js:ORG_ID), because there a
// non-uuid does not 404 — it errors the query.
const ORG_ID = db.ORG_ID;

function createApp(options = {}) {
  const config = options.config || loadConfig();
  const runner = options.runTick || reconcile.runTick;
  const sync = options.syncOrg || reconcile.syncOrg;
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  const guard = (req, res, next) => {
    if (tokenAccepted(config, req.get('authorization'))) return next();
    // No body, no echo of the presented value: this is the route that can block a tenant's model
    // access, and its logs are read by whoever is debugging why a block happened.
    return res.status(config.adminToken ? 401 : 503).json({
      error: config.adminToken ? 'unauthorized' : 'admin_token_unconfigured',
    });
  };

  app.get('/healthz', (req, res) => res.json({ status: 'ok', mode: config.mode, detect: config.detect }));

  // Readiness reports the NAMES of what is missing, never the values — configErrors exists so a
  // boot can say `litellm_master_key` instead of printing the key it could not find.
  app.get('/readyz', (req, res) => {
    const errors = configErrors(config);
    if (errors.length) return res.status(503).json({ status: 'not_ready', errors });
    return res.json({ status: 'ready', mode: config.mode, detect: config.detect });
  });

  app.post('/admin/tick', guard, async (req, res) => {
    if (!isReady(config)) return res.status(503).json({ error: 'not_ready', missing: configErrors(config) });
    // One tick at a time, and the advisory lock is what enforces it ACROSS processes; within this
    // process a second concurrent request must not even open a second pool client, hence the
    // in-flight flag. A 409 is honest here: "a pass is running" is the answer, not an error.
    if (app.locals.ticking) return res.status(409).json({ error: 'tick_in_progress' });
    app.locals.ticking = true;
    try {
      const report = await runner(config);
      return res.json(report);
    } finally {
      app.locals.ticking = false;
    }
  });

  app.post('/admin/sync/:orgId', guard, async (req, res) => {
    const orgId = String(req.params.orgId || '');
    if (!ORG_ID.test(orgId)) return res.status(400).json({ error: 'invalid_org_id' });
    if (!isReady(config)) return res.status(503).json({ error: 'not_ready', missing: configErrors(config) });
    try {
      return res.json(await sync(config, orgId));
    } catch (err) {
      log.error({ event: 'sync_failed', org: orgId, err });
      return res.status(502).json({ error: 'sync_failed', ...safeError(err) });
    }
  });

  // The operator's question after any tick is "what is blocked right now, and on whose authority".
  // Answering it from LiteLLM's rows plus a live wallet read — rather than from a table this service
  // does not have — is the same statelessness the reconcile runs on, exposed as a GET. Read-only:
  // nothing here writes, so nothing here can be mistaken for a repair.
  app.get('/admin/state', guard, async (req, res) => {
    try {
      const rows = await litellm.listTeams(config);
      const ours = rows.filter((t) => litellm.isOurBlock(t)).map((t) => String(t.team_id || t.teamId));
      const orgByTeam = await db.orgIdsForTeams(options.pool || db.poolFor(config), ours);
      const teams = ours.map((teamId) => ({ team: teamId, org: orgByTeam.get(teamId) || null }));
      const orgIds = [...new Set(teams.map((t) => t.org).filter(Boolean))];
      const verdicts = await Promise.all(orgIds.map(async (orgId) => {
        const v = await flexprice.verdict(config, orgId);
        return { org: orgId, state: v.state, balance: v.balance, why: v.why };
      }));
      // A block now has two levels, so the operator's question has two answers. Counted, never
      // listed: a key identifier has no business in a response body, and the marker is what makes
      // each of these rows attributable to this service. `null` is "could not ask", not "none".
      const markedKeys = await litellm.listMarkedKeys(config).catch(() => null);
      return res.json({
        mode: config.mode,
        detect: config.detect,
        blocked_teams: teams,
        wallets: verdicts,
        blocked_keys: markedKeys === null ? null : markedKeys.length,
        // Teams blocked by someone else: this service neither counts nor touches them, and saying
        // so in the payload is what lets an operator tell "sync is working" from "nothing is mine".
        foreign_blocked: rows.filter((t) => litellm.isBlocked(t) && !litellm.isOurBlock(t)).length,
      });
    } catch (err) {
      log.error({ event: 'state_failed', err });
      return res.status(502).json({ error: 'state_unavailable', ...safeError(err) });
    }
  });

  return app;
}

// describeError's vocabulary, and nothing else: reason/status/path. A fetch failure's message
// carries the response body, which is upstream text this service does not control.
function safeError(err) {
  const info = err && (err.status || err.code) ? { status: err.status, code: err.code } : {};
  return { reason: err && err.name === 'HttpError' ? 'upstream' : 'failed', ...info };
}

module.exports = { createApp, tokenAccepted, ORG_ID, safeError };
