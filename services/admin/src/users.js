'use strict';

const express = require('express');
const { asyncHandler } = require('@software-factory/shared-core/util');
const { adminAudit, httpError } = require('./auth');

/**
 * Firebase Auth user control — the platform's first listUsers/disable surface.
 *
 * The auth client (firebase-admin getAuth) is injected, so this module is
 * pure glue: page-token pagination, a minimal projection (no provider tokens
 * or password hashes ever leave here), and a self-lockout guard — disabling the
 * signed-in admin's own uid would strand the console with no way back in.
 *
 * The org service's own users collection stays out of this panel: the disable
 * that stops someone from signing in is the Firebase flag; the org rows are
 * membership data the tenant owns.
 */

const PAGE_SIZE = 200;

function toAdminUser(user) {
  return {
    uid: String(user.uid || ''),
    email: String(user.email || ''),
    emailVerified: Boolean(user.emailVerified),
    displayName: String(user.displayName || ''),
    photoURL: String(user.photoURL || ''),
    disabled: Boolean(user.disabled),
    providers: (user.providerData || []).map((p) => String(p.providerId || '')).filter(Boolean),
    createdAt: (user.userMetadata && user.userMetadata.creationTime) || null,
    lastSignIn: (user.userMetadata && user.userMetadata.lastSignInTime) || null,
  };
}

async function listUsersPage(auth, { pageToken } = {}) {
  const resp = await auth.listUsers({ maxResults: PAGE_SIZE, pageToken: pageToken || undefined });
  return {
    users: (resp.users || []).map(toAdminUser),
    nextPageToken: resp.pageToken || null,
  };
}

async function setUserDisabled(auth, { uid, disabled, actorUid }) {
  const target = String(uid || '').trim();
  if (!target || target.length > 128) throw httpError(400, 'Malformed user id');
  if (disabled && actorUid && target === actorUid) {
    throw httpError(403, 'You cannot disable your own account from the console you are signed into', 'self_disable_refused');
  }
  await auth.updateUser(target, { disabled: Boolean(disabled) });
  return { uid: target, disabled: Boolean(disabled) };
}

function createUsersRouter(deps) {
  const router = express.Router();
  const getAuthClient = deps.getAuth;
  const audit = deps.audit || adminAudit;

  router.get('/', asyncHandler(async (req, res) => {
    const pageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken : undefined;
    const view = await listUsersPage(getAuthClient(), { pageToken });
    res.set('Cache-Control', 'no-store').json(view);
  }));

  for (const [verb, disabled] of [['disable', true], ['enable', false]]) {
    router.post(`/:uid/${verb}`, asyncHandler(async (req, res) => {
      const result = await setUserDisabled(getAuthClient(), {
        uid: req.params.uid,
        disabled,
        actorUid: req.admin ? req.admin.uid : '',
      });
      audit(req, `user:${verb}`, result.uid);
      res.set('Cache-Control', 'no-store').json(result);
    }));
  }

  return router;
}

module.exports = { createUsersRouter, listUsersPage, setUserDisabled, toAdminUser };
