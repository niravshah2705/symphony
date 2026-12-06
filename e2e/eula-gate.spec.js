'use strict';

const { test, expect } = require('@playwright/test');

// The first-login terms gate, exercised as the user meets it.
//
// The server half is unit-tested (services/gateway/src/eula.test.js, auth.test.js);
// what only a browser can prove is the sequence: the prompt appears before any
// tenant call is made, Escape cannot answer it, declining leaves a signed-in
// read-only session with a permanent way back in, and accepting unlocks on reload.

function json(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

const FIREBASE_AUTH_STUB = `
  const user = { uid: 'firebase|max', displayName: 'Max Operator', email: 'max@example.com', photoURL: '', getIdToken: async () => 'browser-access-token' };
  export const browserLocalPersistence = {};
  export const browserPopupRedirectResolver = {};
  export function initializeAuth(_app, options) {
    if (options.persistence !== browserLocalPersistence) throw new Error('unexpected eager auth initialization');
    return { currentUser: user };
  }
  export function onAuthStateChanged(_auth, cb) { Promise.resolve().then(() => cb(user)); return () => {}; }
  export class GoogleAuthProvider { setCustomParameters() {} }
  export class OAuthProvider { constructor(id) { this.providerId = id; } setCustomParameters() {} }
  export async function signInWithPopup() { return { user }; }
  export async function signOut() {}
`;

const TERMS_MARKDOWN = '# End User License Agreement\n\n**Version:** 2.0.0\n\n## 1. Acceptance of this Agreement\n\nThis Agreement is binding between you and the Licensor.\n';

/**
 * A signed-in session whose acceptance is controlled by the test. `accepted`
 * starts false so the boot lands on the prompt; the POST handler flips it so the
 * accept-reload comes back unlocked — the same pair of responses a real accept
 * produces on the two sides of the reload.
 */
async function stubWorkspace(page, { apiCalls } = {}) {
  const state = { accepted: false, decisions: [] };

  await page.addInitScript(() => {
    localStorage.setItem('ai-fleet.locale', 'en');
    localStorage.setItem('e2e.signedin', '1');
  });
  await page.route('**/api/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (apiCalls) apiCalls.push(`${route.request().method()} ${pathname}`);
    // The identity probe is the only response that varies with the decision, and
    // the accept call is the write being recorded.
    if (pathname === '/api/auth/me') {
      return json(route, {
        authenticated: true,
        role: 'admin',
        // What the gateway hands a caller it has downgraded to the public surface.
        permissions: state.accepted
          ? { workspace: 'write', planning: 'write', insights: 'write', settings: 'write', org: 'write' }
          : { workspace: 'read' },
        user: { sub: 'firebase|max', name: 'Max Operator', email: 'max@example.com' },
        eula: { version: '2.0.0', status: state.accepted ? 'accepted' : null, accepted: state.accepted },
        notificationsEnabled: false,
      });
    }
    if (pathname === '/api/eula' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() || {};
      state.decisions.push(body.decision);
      if (body.decision === 'accepted') state.accepted = true;
      return json(route, {
        version: '2.0.0',
        status: body.decision,
        accepted: body.decision === 'accepted',
        via: 'user',
        at: '2026-12-06T00:00:00.000Z',
      });
    }
    if (pathname === '/api/eula') {
      return json(route, { version: '2.0.0', status: null, accepted: state.accepted, via: null, at: null });
    }
    return json(route, {});
  });
  await page.route('**/vendor/firebase/firebase-app.js', (route) => route.fulfill({
    status: 200, contentType: 'text/javascript', body: 'export function initializeApp() { return {}; }',
  }));
  await page.route('**/vendor/firebase/firebase-auth.js', (route) => route.fulfill({
    status: 200, contentType: 'text/javascript', body: FIREBASE_AUTH_STUB,
  }));
  await page.route('**/api/auth/config', (route) => {
    if (apiCalls) apiCalls.push('GET /api/auth/config');
    return json(route, {
      mode: 'firebase', enabled: true, provider: 'firebase',
      firebase: { apiKey: 'AIzaTESTKEY', authDomain: 'demo-proj.firebaseapp.com', projectId: 'demo-proj' },
      publicPermissions: { workspace: 'read' },
    });
  });
  await page.route('**/legal/terms.md', (route) => route.fulfill({
    status: 200, contentType: 'text/markdown', body: TERMS_MARKDOWN,
  }));
  return state;
}

test('a signed-in caller without acceptance is prompted before any tenant call runs', async ({ page }) => {
  const apiCalls = [];
  await stubWorkspace(page, { apiCalls });

  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });

  const dialog = page.getByRole('dialog').filter({ has: page.locator('.eula-accept') });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Accept the End User License Agreement' })).toBeVisible();
  await expect(dialog.getByText('This Agreement is binding between you and the Licensor.')).toBeVisible();
  await expect(dialog.locator('.eula-version')).toHaveText('v2.0.0');
  // Focus starts on the way forward, not the way out.
  await expect(dialog.locator('.eula-accept')).toBeFocused();

  // Escape and a backdrop click must not stand in for a decision.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.mouse.click(4, 4);
  await expect(dialog).toBeVisible();

  // The prompt precedes the workspace: only the identity probe runs. Organization
  // context, per-tenant deployment resolution, the agent hydration, and the stream
  // token are each a 403 for a caller held at the public surface.
  expect(apiCalls).toEqual(expect.arrayContaining(['GET /api/auth/config', 'GET /api/auth/me']));
  expect(apiCalls.filter((call) => !/^GET \/api\/auth\//.test(call))).toEqual([]);

  // Behind the prompt the shell says what this session is: signed in and read-only
  // by terms, so nothing on it asks the person to sign in again.
  const shell = page.locator('#view');
  await expect(shell.getByText('Signed in · read only')).toBeVisible();
  await expect(shell.getByRole('link', { name: /Sign in/ })).toHaveCount(0);
});

test('declining records the rejection and leaves a permanent way to accept', async ({ page }) => {
  const state = await stubWorkspace(page);
  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });

  const dialog = page.getByRole('dialog').filter({ has: page.locator('.eula-accept') });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue in read-only' }).click();

  await expect.poll(() => state.decisions).toEqual(['rejected']);
  await expect(dialog).toHaveCount(0);

  // The session stays signed in, and the notice that replaces the guest strip is
  // not dismissible: it is the only surface left that offers Accept.
  const notice = page.locator('#guest-banner.terms-banner');
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Review and accept' })).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Dismiss' })).toHaveCount(0);
  await expect(page.locator('#auth-control')).toContainText('Max Operator');

  await notice.getByRole('button', { name: 'Review and accept' }).click();
  await expect(dialog).toBeVisible();
});

test('accepting records the decision and reloads into the unlocked workspace', async ({ page }) => {
  const state = await stubWorkspace(page);
  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });

  const dialog = page.getByRole('dialog').filter({ has: page.locator('.eula-accept') });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /I accept/ }).click();

  await expect.poll(() => state.decisions).toEqual(['accepted']);
  // recordEulaChoice reloads, so the unlock is proven by the second boot: no
  // dialog, no notice, and the tenant probes the first boot was held back from.
  await expect(page.getByRole('dialog').filter({ has: page.locator('.eula-accept') })).toHaveCount(0);
  await expect(page.locator('#guest-banner')).toBeHidden();
  await expect(page).toHaveURL(/#\/(agent|organization)$/);
});

test('a 403 EULA_REQUIRED mid-action reopens the prompt the user declined', async ({ page }) => {
  const state = await stubWorkspace(page);
  await page.route('**/api/settings', (route) => {
    if (state.accepted) return json(route, {});
    return json(route, {
      error: 'Accept the End User License Agreement before using this workspace.',
      code: 'EULA_REQUIRED',
      version: '2.0.0',
    }, 403);
  });
  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });

  const dialog = page.getByRole('dialog').filter({ has: page.locator('.eula-accept') });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue in read-only' }).click();
  await expect(dialog).toHaveCount(0);

  // A declined prompt must not silently swallow the next refusal: the caller
  // needs to see that the action they just took is the one the agreement holds.
  await page.evaluate(async () => {
    const { api } = await import('/js/api.js');
    await api.getSettings().catch(() => {});
  });
  await expect(dialog).toBeVisible();
  await expect(state.decisions).toEqual(['rejected']);
});

test('an accepted session never sees the prompt', async ({ page }) => {
  const state = await stubWorkspace(page);
  state.accepted = true;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto('/#/agent', { waitUntil: 'domcontentloaded' });

  await expect(page.locator('#view')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('dialog').filter({ has: page.locator('.eula-accept') })).toHaveCount(0);
  await expect(page.locator('#guest-banner')).toBeHidden();
  expect(errors).toEqual([]);
});
