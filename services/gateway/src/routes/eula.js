'use strict';

const express = require('express');
const { CONFIG } = require('@software-factory/shared-core/config');
const { recordEulaDecision } = require('@software-factory/shared-core/store');
const { requireAuthenticated } = require('../auth');
const { eulaUserKey, resolveEulaStatus } = require('../eula');

/**
 * End User License Agreement acceptance API.
 *   GET  /api/eula  — the caller's current acceptance status (public: an
 *                     anonymous visitor simply sees `accepted:false`).
 *   POST /api/eula  — record the caller's decision ({ decision }).
 *                     Authenticated only; the key is derived server-side from the
 *                     verified identity, so the body can only carry the decision.
 * Acceptance is a precondition for the rest of the workspace: see ../eula.js
 * `createEulaGateMiddleware`, mounted in index.js right after authentication.
 */
const router = express.Router();

const DECISIONS = new Set(['accepted', 'rejected']);

router.get('/', (req, res) => {
  // Reuse the per-request verdict the gate middleware already resolved.
  const status = req.eula || resolveEulaStatus(req);
  res.set('Cache-Control', 'no-store').json({
    version: status.version,
    status: status.status,
    acceptedVersion: status.acceptedVersion,
    accepted: status.accepted,
    via: status.via,
    at: status.at,
  });
});

// `allowEulaUnaccepted` is required: this is the call that clears the gate, so it
// must not be denied by the gate itself. The body carries only the decision —
// the record key comes from the verified identity, so nobody can accept on behalf
// of another user.
router.post('/', requireAuthenticated({ allowEulaUnaccepted: true }), (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const decision = typeof body.decision === 'string' ? body.decision : '';
  if (!DECISIONS.has(decision)) {
    return res.status(400).json({ error: 'decision must be "accepted" or "rejected".' });
  }
  // A token that named no user has no record to write: an empty key would file this
  // caller's acceptance in a shared bucket another identity could then present.
  const key = eulaUserKey(req);
  if (!key) {
    return res.status(403).set('Cache-Control', 'no-store').json({
      error: 'This sign-in has no stable user id to record the decision against. Sign in again and retry.',
      code: 'EULA_IDENTITY_UNAVAILABLE',
    });
  }
  const record = recordEulaDecision(key, { status: decision, version: CONFIG.EULA_VERSION, via: 'user' });
  return res.set('Cache-Control', 'no-store').status(200).json({
    version: CONFIG.EULA_VERSION,
    status: record.status,
    accepted: decision === 'accepted',
    via: record.via,
    at: record.at,
  });
});

module.exports = router;
