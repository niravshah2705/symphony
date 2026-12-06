'use strict';

const express = require('express');
const { asyncHandler } = require('@software-factory/shared-core/util');
const { adminAudit, httpError } = require('./auth');

/**
 * Managed-key rotation orchestration (OpenRouter, platform-managed only).
 *
 * This module NEVER stores, caches, or echoes a credential: it forwards the
 * pasted value to the settings service — the single secret source — over the
 * internal S2S rotate route, and returns only the masked status
 * (version name, creation time, last4) that route answers with. The
 * compare-and-swap token (`expectedVersionName`) is passed through so a stale
 * admin tab cannot clobber a fresher rotation; the settings side answers 409
 * and that status is surfaced verbatim.
 *
 * LiteLLM rotation is deliberately absent: no platform-managed LiteLLM key
 * exists in this deployment (`litellmApiKey` is per-org, operator-minted), and
 * the fleet LiteLLM gateway mode was retired 2026-12. The panel renders the
 * deferred state from `GET /api/admin/keys` instead of pretending a target.
 */

const OPENROUTER_STATUS_PATH = '/api/v1/internal/s2s/managed-secrets/openrouter/status';
const OPENROUTER_ROTATE_PATH = '/api/v1/internal/s2s/managed-secrets/openrouter';

const LITELLM_DEFERRED = Object.freeze({
  provider: 'litellm',
  rotation: 'deferred',
  note: 'No platform-managed LiteLLM key exists in this deployment; per-org virtual keys are operator-minted. Rotation is intentionally not wired here.',
});

async function getOpenrouterStatus(deps) {
  const resp = await deps.s2s(deps.settingsUrl, OPENROUTER_STATUS_PATH);
  if (resp.status !== 200 || !resp.data) {
    throw httpError(502, `Settings service returned ${resp.status} for the key status`, 'upstream_error');
  }
  return resp.data;
}

async function rotateOpenrouter(deps, { value, expectedVersionName }) {
  const key = String(value || '').trim();
  if (key.length < 8 || key.length > 4096 || /[\r\n\0]/.test(key)) {
    throw httpError(400, 'The key value is not a plausible single-line credential');
  }
  const body = { value: key };
  const expected = String(expectedVersionName || '').trim();
  if (expected) body.expectedVersionName = expected;
  const resp = await deps.s2s(deps.settingsUrl, OPENROUTER_ROTATE_PATH, {
    method: 'PUT',
    body,
  });
  if (resp.status === 409) {
    throw httpError(409, 'The platform key changed since this page read it; reload the status and retry', 'rotation_conflict');
  }
  if (resp.status !== 200 || !resp.data) {
    throw httpError(502, `Settings service returned ${resp.status} for the rotation`, 'upstream_error');
  }
  return resp.data;
}

function createKeysRouter(deps) {
  const router = express.Router();

  router.get('/', asyncHandler(async (_req, res) => {
    // The roster is cheap to compose; the OpenRouter status degrades to an
    // explicit error shape rather than failing the whole panel.
    let openrouter = null;
    let openrouterError = null;
    try {
      openrouter = await getOpenrouterStatus(deps);
    } catch (err) {
      openrouterError = { code: err.code || 'upstream_error' };
    }
    res.set('Cache-Control', 'no-store').json({ openrouter, openrouterError, litellm: LITELLM_DEFERRED });
  }));

  router.post('/openrouter/rotate', asyncHandler(async (req, res) => {
    const status = await rotateOpenrouter(deps, {
      value: req.body && req.body.value,
      expectedVersionName: req.body && req.body.expectedVersionName,
    });
    // Audit the event, never the material: target names the provider only.
    adminAudit(req, 'key:rotate', 'openrouter');
    res.set('Cache-Control', 'no-store').json(status);
  }));

  return router;
}

module.exports = { createKeysRouter, getOpenrouterStatus, rotateOpenrouter, OPENROUTER_STATUS_PATH, OPENROUTER_ROTATE_PATH };
