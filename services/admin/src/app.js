'use strict';

const express = require('express');
const log = require('@software-factory/shared-core/logger');
const { createAdminAuth, parseAllowlist } = require('./auth');
const { createCorsMiddleware } = require('./cors');
const { createS2s } = require('./s2s');
const { createOrgsRouter } = require('./orgs');
const { createUsersRouter } = require('./users');
const { createActorsRouter, createActorCounter, listActorsForAtespace } = require('./actors');
const { createRechargeReader } = require('./recharge');
const { createKeysRouter } = require('./keys');

/**
 * The admin console API (admin.archagentix.com backend).
 *
 * Public surface: /healthz (probes) and /api/admin/config (the non-secret
 * Firebase web bootstrap the static UI signs in with — the same values
 * local.common_env already injects into every service). Everything under
 * /api/admin/* is behind the fail-closed allowlist middleware; upstream
 * credentials (INTERNAL_API_TOKEN, provider keys) never cross this boundary
 * toward the browser, and the key-rotation route only ever answers masked
 * status.
 *
 * createAdminApp takes its whole effect set as options so unit tests wire
 * fakes instead of the live S2S/Firebase/substrate clients.
 */

function publicFirebaseConfig(env) {
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  const apiKey = String(env.FIREBASE_API_KEY || '').trim();
  if (!projectId || !apiKey) return null;
  return {
    apiKey,
    authDomain: String(env.FIREBASE_AUTH_DOMAIN || '').trim() || `${projectId}.firebaseapp.com`,
    projectId,
  };
}

function createAdminApp(options = {}) {
  const env = options.env || process.env;
  const app = express();
  app.disable('x-powered-by');

  app.use(createCorsMiddleware(options.corsOrigins || parseAllowlist(env.ADMIN_UI_ORIGIN)));
  app.use(express.json({ limit: '64kb' }));

  app.get('/healthz', (_req, res) => res.json({ status: 'ok', service: 'admin' }));
  app.get('/api/admin/config', (_req, res) => {
    const firebase = publicFirebaseConfig(env);
    res.set('Cache-Control', 'no-store').json({
      mode: firebase ? 'firebase' : 'unconfigured',
      firebase,
      allowlistConfigured: (options.allowedEmails || parseAllowlist(env.ADMIN_ALLOWED_EMAILS)).length > 0,
    });
  });

  app.use('/api/admin', createAdminAuth({
    env,
    allowedEmails: options.allowedEmails,
    projectId: options.projectId,
    verify: options.verifyIdToken,
  }));

  const s2s = options.s2s || createS2s({ env });
  const urls = options.urls || {
    orgUrl: env.ORG_URL || '',
    settingsUrl: env.SETTINGS_URL || '',
    billingUrl: env.BILLING_URL || '',
  };
  const deps = { s2s, env, ...urls };

  // One org roster read shared by the orgs panel and the actor fan-out.
  const fetchOrgs = options.listOrganizations || require('./orgs').fetchOrganizations;

  app.use('/api/admin/organizations', createOrgsRouter({
    ...deps,
    getRecharge: options.getRecharge || createRechargeReader(deps),
  }));

  const getAuthClient = options.getAuth || (() => {
    const { initializeApp, getApps } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    if (!getApps().length) initializeApp({ projectId: env.FIREBASE_PROJECT_ID || undefined });
    return getAuth();
  });
  app.use('/api/admin/users', createUsersRouter({ getAuth: getAuthClient }));

  const countActors = options.countActors || createActorCounter({
    listActors: options.listActors || listActorsForAtespace,
    resolveUrl: options.resolveSubstrateUrl || (async () => {
      const substrate = require('@software-factory/shared-core/agent/substrate');
      return substrate.resolveSubstrateUrl('');
    }),
    resolveToken: options.resolveSubstrateToken || (async () => {
      const substrate = require('@software-factory/shared-core/agent/substrate');
      return substrate.resolveSubstrateApiToken({});
    }),
  });
  app.use('/api/admin/actors', createActorsRouter({
    countActors,
    listOrgs: options.listOrgs || (() => fetchOrgs(deps)),
  }));

  app.use('/api/admin/keys', createKeysRouter(deps));

  app.use('/api/admin', (_req, res) => res.status(404).json({ error: 'Not found.' }));

  // Central JSON error mapper (same contract as the billing app): handlers put
  // the surfaced status/code on the error; nothing else leaks a stack.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = Number(err && err.status) || 500;
    if (status >= 500) {
      log.error(`admin request failed: ${err && err.message ? err.message : err}`, {
        code: err && err.code ? err.code : null,
        path: req.path,
      });
    }
    res
      .status(status)
      .set('Cache-Control', 'no-store')
      .json({ error: status >= 500 ? 'Admin request failed' : err.message, code: err && err.code ? err.code : 'internal_error' });
  });

  return app;
}

module.exports = { createAdminApp, publicFirebaseConfig };
