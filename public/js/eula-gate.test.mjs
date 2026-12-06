import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EULA_REQUIRED_CODE,
  eulaVerdict,
  isEulaBlocked,
  isEulaRequiredPayload,
  requiredEulaVersion,
  shouldOpenEulaModal,
  shellNoticeVariant,
} from './eula-gate.mjs';

const BLOCKED = { enabled: true, authenticated: true, eula: { accepted: false, version: '2.0.0' } };
const ACCEPTED = { enabled: true, authenticated: true, eula: { accepted: true, version: '2.0.0' } };

test('a session is terms-blocked only when the server says so', () => {
  assert.equal(isEulaBlocked(BLOCKED), true);
  assert.equal(isEulaBlocked(ACCEPTED), false);
  assert.equal(isEulaBlocked({ enabled: true, authenticated: false }), false,
    'an anonymous visitor was never asked to accept anything');
  assert.equal(isEulaBlocked({ enabled: false, authenticated: true, eula: { accepted: false } }), false,
    'the local profile has no login to gate');
  assert.equal(isEulaBlocked({ enabled: true, authenticated: true }), false,
    'an older gateway that reports no verdict must not invent a block');
  assert.equal(isEulaBlocked(), false);
  // An explicit rejection and a missing decision look identical from the shell.
  assert.equal(isEulaBlocked({ ...BLOCKED, eula: { accepted: false, status: 'rejected' } }), true);
});

test('the toolbar shows the terms notice to a blocked session and the guest notice to a visitor', () => {
  assert.equal(shellNoticeVariant(BLOCKED), 'terms');
  assert.equal(shellNoticeVariant({ enabled: true, authenticated: false }), 'guest');
  assert.equal(shellNoticeVariant(ACCEPTED), '');
  assert.equal(shellNoticeVariant({ enabled: false, authenticated: false }), '');
  assert.equal(shellNoticeVariant({}), '');
});

test('a blocked session that also lacks an organization still reads as terms-blocked', () => {
  // app.js must not bounce this caller into the org picker: the gateway answers
  // /api/org/me/context with 403 for them, so there is no org to select yet.
  const both = { ...BLOCKED, organizations: [] };
  assert.equal(isEulaBlocked(both), true);
  assert.equal(shellNoticeVariant(both), 'terms');
});

test('the required version is the server verdict, with the build value only as a fallback', () => {
  assert.equal(requiredEulaVersion(BLOCKED), '2.0.0');
  assert.equal(requiredEulaVersion({ eula: {} }, '2.0.0'), '2.0.0');
  assert.equal(requiredEulaVersion({}, ''), '');
  assert.equal(requiredEulaVersion(), '');
});

test('only the gateway code identifies a terms failure, and never a 401 shape', () => {
  assert.equal(isEulaRequiredPayload({ code: EULA_REQUIRED_CODE }), true);
  assert.equal(isEulaRequiredPayload({ code: 'EULA_REQUIRED', version: '2.0.0' }), true);
  assert.equal(isEulaRequiredPayload({ code: 'authentication_required' }), false);
  assert.equal(isEulaRequiredPayload({ code: 'access_denied' }), false);
  assert.equal(isEulaRequiredPayload({ error: 'EULA_REQUIRED' }), false,
    'a message that merely mentions the code is not the code');
  assert.equal(isEulaRequiredPayload(null), false);
  assert.equal(isEulaRequiredPayload('EULA_REQUIRED'), false);
});

test('the modal opens for a blocked session until it is declined for the visit', () => {
  assert.equal(shouldOpenEulaModal(BLOCKED), true);
  assert.equal(shouldOpenEulaModal(BLOCKED, { declined: true }), false,
    'an explicit "not now" leaves the toolbar notice, not a second modal per navigation');
  assert.equal(shouldOpenEulaModal(ACCEPTED, { declined: true }), false);
  assert.equal(shouldOpenEulaModal({}, { declined: false }), false);
});

test('eulaVerdict reads the identity payload defensively', () => {
  assert.deepEqual(eulaVerdict({ eula: { accepted: false, version: '2.0.0', status: 'rejected' } }),
    { accepted: false, version: '2.0.0', status: 'rejected' });
  assert.deepEqual(eulaVerdict({ eula: { accepted: true, version: '2.0.0' } }),
    { accepted: true, version: '2.0.0', status: null });
  assert.equal(eulaVerdict({}), null, 'no verdict is not a rejection');
  assert.equal(eulaVerdict({ eula: null }), null);
  assert.equal(eulaVerdict({ eula: 'accepted' }), null);
  assert.equal(eulaVerdict(), null);
});
