// The End User License Agreement verdict, and what it does to the shell.
//
// `services/gateway/src/eula.js` keeps a signed-in caller who has not accepted the
// current EULA at exactly the anonymous surface (`PUBLIC_PERMISSIONS`) and answers
// anything above it with 403 EULA_REQUIRED. Declining is therefore not a way out:
// the session stays signed in and stays read-only, which is what these helpers
// describe — and the reason the prompt returns on every login rather than being
// dismissed to storage. A dismissal the server does not honor would be a lie.

import { shouldShowGuestBanner } from './guest-banner.mjs';

export const EULA_REQUIRED_CODE = 'EULA_REQUIRED';
export const EULA_REQUIRED_EVENT = 'software-factory:eula-required';

/** A signed-in session the server still holds behind the terms. */
export function isEulaBlocked(session = {}) {
  return Boolean(session.enabled)
    && Boolean(session.authenticated)
    && session.eula?.accepted === false;
}

/** Which permanent toolbar notice this session gets, or none.
 *
 * One host, two different situations: an anonymous visitor is tenant-less and
 * needs to sign in, a terms-blocked user is signed in and needs to accept. The
 * terms variant wins because it names the action that unblocks the account, and
 * it is not dismissible — the server never stops requiring it. */
export function shellNoticeVariant(session = {}) {
  if (isEulaBlocked(session)) return 'terms';
  if (shouldShowGuestBanner(session)) return 'guest';
  return '';
}

/** The version the caller must accept; the server's answer wins over the build default. */
export function requiredEulaVersion(session = {}, fallback = '') {
  return String(session?.eula?.version || fallback || '');
}

/** A 403 body the SPA can only interpret as "the terms came between you and that action". */
export function isEulaRequiredPayload(payload) {
  return Boolean(payload) && typeof payload === 'object' && payload.code === EULA_REQUIRED_CODE;
}

/** Whether the blocking prompt should open for this session.
 *
 * `declined` is in-memory for the session, not storage: after an explicit "not
 * now" the toolbar keeps the CTA and the mid-action 403 re-opens the modal, but a
 * passive navigation does not nag. A fresh login resets it because the module
 * reloads with the page. */
export function shouldOpenEulaModal(session = {}, { declined = false } = {}) {
  return isEulaBlocked(session) && !declined;
}

/** Verdict carried by `identity.eula`; absent on an older gateway, where the
 * per-route 403 still enforces the gate and the SPA must not invent a block. */
export function eulaVerdict(identity = {}) {
  const eula = identity && identity.eula;
  if (!eula || typeof eula !== 'object') return null;
  return { accepted: Boolean(eula.accepted), version: String(eula.version || ''), status: eula.status || null };
}
