'use strict';

// `#/agent/conv_…` can hand its conversation pane to the fleet app instead of painting this view's
// own transcript. The swap is dark by default (`window.__FLEET_AGENT_CHAT__`), so the suite has to
// prove both halves: that nothing moves while the flag is unset, and that when an operator turns it
// on the pane is taken over by the mount, pinned to the SAME thread handle the URL carries, and
// released again when the route is left.
//
// The bundle itself is stubbed. These specs cover the host's side of the contract — the gate, the
// options handed down, the teardown, and what the pane says when any of those fail. The fleet app's
// own behaviour is covered by fleet-local/apps/spa (unit + its Playwright project) and by the
// structural cites in deploy/gcp/fleet-embed-hosting.test.js.

const { test, expect } = require('@playwright/test');

const USER_ID = 'firebase|fleet-host';
const BFF_ORIGIN = 'https://fleet.test';
const CONVERSATION_ID = 'conv_demo';

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * The published runtime config, exactly as a deployment writes it.
 *
 * Stubbed rather than edited because /config.js is fetched before any page module runs, so an
 * addInitScript value would be overwritten by the file it mirrors.
 */
async function runtimeConfig(page, { agentChat = '', bff = '' }) {
  await page.route('**/config.js', (route) => route.fulfill({
    status: 200,
    contentType: 'text/javascript',
    body: [
      "window.__API_BASE__='';",
      "window.__GA_MEASUREMENT_ID__='';",
      `window.__FLEET_BFF__='${bff}';`,
      "window.__FLEET_LANGFUSE_UI__='';",
      `window.__FLEET_AGENT_CHAT__='${agentChat}';`,
    ].join(' '),
  }));
}

/** A bundle that exports the conversation entry, and records what the host passed to it. */
async function stubEmbedBundle(page, { withConversationEntry = true } = {}) {
  const requests = [];
  await page.route('**/fleet-embed/fleet-embed.js', (route) => {
    requests.push(route.request().url());
    return route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: withConversationEntry
        ? `
          export async function mountFleetChat(el, options) {
            window.__fleetMounts = (window.__fleetMounts || 0) + 1;
            window.__fleetRaw = options;
            window.__fleetOptions = {
              keys: Object.keys(options).sort(),
              threadId: options.threadId,
              bffBase: options.bffBase,
              apiBase: options.apiBase,
              langfuseUi: options.langfuseUi,
              orgHintId: options.orgHint && options.orgHint.id,
              orgHintName: options.orgHint && options.orgHint.name,
              getToken: typeof options.getToken,
              onUnavailable: typeof options.onUnavailable,
            };
            el.dataset.fleetMounted = 'true';
            el.textContent = 'fleet conversation surface';
            return {
              unmount() {
                window.__fleetUnmounts = (window.__fleetUnmounts || 0) + 1;
                el.removeAttribute('data-fleet-mounted');
                el.textContent = '';
              },
            };
          }
          export async function mountFleet(el) { el.textContent = 'fleet app'; return { unmount() {} }; }
        `
        // The bundle a browser can still be holding from before this feature: only the whole-app
        // entry exists, and calling through it would throw — so the host must say so instead of
        // leaving a blank pane.
        : 'export async function mountFleet(el) { el.textContent = "fleet app"; return { unmount() {} }; }',
    });
  });
  return requests;
}

/** A signed-in session with one organisation, plus the agent reads this view needs to paint. */
async function installStubs(page) {
  await page.addInitScript(() => {
    localStorage.setItem('ai-fleet.locale', 'en');
    localStorage.setItem('lm.lastWorkspaceRoute', 'agent');
  });
  await page.route('**/vendor/firebase/firebase-app.js', (route) => route.fulfill({
    status: 200, contentType: 'text/javascript', body: 'export function initializeApp() { return {}; }',
  }));
  await page.route('**/vendor/firebase/firebase-auth.js', (route) => route.fulfill({
    status: 200,
    contentType: 'text/javascript',
    body: `
      const user = { uid: '${USER_ID}', displayName: 'Ada Operator', email: 'ada@example.com', photoURL: '',
        getIdToken: async () => 'browser-access-token' };
      export const browserLocalPersistence = {};
      export const browserPopupRedirectResolver = {};
      export function initializeAuth(_app, options) { return { currentUser: user }; }
      export function onAuthStateChanged(_auth, callback) { Promise.resolve().then(() => callback(user)); return () => {}; }
      export class GoogleAuthProvider { static credential() { return {}; } setCustomParameters() {} }
      export class OAuthProvider { credential() { return {}; } setCustomParameters() {} }
      export async function signInWithCredential() { return { user }; }
      export async function signInWithPopup() { return { user }; }
      export async function signOut() {}
    `,
  }));

  const conversation = {
    id: CONVERSATION_ID,
    title: 'Pricing rollout',
    createdAt: 't1',
    updatedAt: 't4',
    messageCount: 2,
    messages: [
      { role: 'user', text: 'Summarise the pricing rollout.', createdAt: 't2' },
      { role: 'assistant', text: 'Three rate cards, one migration.', createdAt: 't3', intent: 'general' },
    ],
  };

  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === '/api/auth/config') {
      return json(route, {
        mode: 'firebase', enabled: true, provider: 'firebase',
        firebase: { apiKey: 'AIzaTESTKEY', authDomain: 'demo.firebaseapp.com', projectId: 'demo' },
      });
    }
    if (path === '/api/auth/me') {
      return json(route, {
        authenticated: true, role: 'admin',
        user: { sub: USER_ID, name: 'Ada Operator', email: 'ada@example.com' },
        permissions: { workspace: 'write', planning: 'write', insights: 'write', settings: 'write', org: 'write' },
      });
    }
    if (path === '/api/org/me/context') {
      return json(route, {
        user: { id: USER_ID, email: 'ada@example.com', full_name: 'Ada Operator' },
        organizations: [{
          id: 'org-acme', name: 'Acme Platform', role: 'OWNER', is_default: true,
          projects: [{ id: 'prj_1', name: 'Checkout Platform' }],
        }],
      });
    }
    if (path === '/api/config') return json(route, { authenticated: true, status: 'shared', gatewayUrl: '', orgName: 'Acme Platform' });
    if (path === '/api/roles/assumed') return json(route, { assumedRole: null });
    if (path === '/api/locale/suggestions') return json(route, { locale: 'en', recommendedLocale: 'en' });
    if (path === '/api/settings') return json(route, { hasKey: true, planningConfigured: true, planningProvider: 'linear' });
    if (path === '/api/agent/status') {
      return json(route, {
        scheduleEnabled: true, intervalMinutes: 5, counts: {}, byomActiveModel: 'Test model',
        assumedRole: null, paused: false, pauseReason: null,
      });
    }
    if (path === '/api/coder') return json(route, { running: false, paused: false, pauseReason: null, inFlight: [] });
    if (path === '/api/agent/jobs') return json(route, { jobs: [] });
    if (path === '/api/agent/conversations') return json(route, { conversations: [conversation] });
    if (path === `/api/agent/conversations/${CONVERSATION_ID}`) return json(route, { conversation });
    // An unsettled SSE feed: the view opens it, and nothing here should depend on a live server.
    if (path === '/api/agent/workspace-stream') {
      return route.fulfill({ status: 200, body: '', headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
    }
    if (path === '/api/agent/workspace-stream-token') return json(route, { token: 'test-workspace-token' });
    return json(route, {});
  });
}

async function openConversation(page) {
  await page.goto(`/#/agent/${CONVERSATION_ID}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.agent-workspace')).toBeVisible();
}

// The scaffold is stamped `fleet-chat` only once the seed data has resolved and the mount has been
// asked for, so it is the one marker that separates "the route painted" from "the pane was handed
// over" — waiting on the slot alone could pass against the pre-hydration DOM.
async function settled(page, mode) {
  await expect(page.locator('[data-agent-scaffold]')).toHaveAttribute('data-agent-scaffold', mode, { timeout: 10_000 });
}

test('an unset flag keeps the workspace agent exactly as it was: composer, transcript, no bundle request', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: '', bff: BFF_ORIGIN });
  const requests = await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'hydrated');

  await expect(page.locator('textarea[name="agent-message"]')).toBeVisible();
  await expect(page.locator('[data-fleet-chat-slot]')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('the flag alone is not enough: with no control plane published the pane is not handed over', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: '' });
  const requests = await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'hydrated');

  // Mounting against no origin turns the conversation pane into a wall of retry buttons, so the
  // second condition is what keeps a flag-on deployment without a fleet BFF byte-identical to a
  // flag-off one.
  await expect(page.locator('textarea[name="agent-message"]')).toBeVisible();
  await expect(page.locator('[data-fleet-chat-slot]')).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('with the flag and a control plane the mount owns the pane, pinned to the URL\'s thread', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: BFF_ORIGIN });
  const requests = await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'fleet-chat');

  await expect(page.locator('[data-fleet-chat-slot] [data-fleet-mounted="true"]')).toBeVisible();
  // The platform composer must not be built under the mount: it is a live textarea with listeners,
  // an attachment row and a Send button nothing can see.
  await expect(page.locator('textarea[name="agent-message"]')).toHaveCount(0);
  expect(requests.length).toBe(1);

  const options = await page.evaluate(() => window.__fleetOptions);
  expect(options).toMatchObject({
    threadId: CONVERSATION_ID,
    bffBase: BFF_ORIGIN,
    apiBase: '',
    langfuseUi: '',
    orgHintId: 'org-acme',
    orgHintName: 'Acme Platform',
    getToken: 'function',
    onUnavailable: 'function',
  });
  // Two namespaces, deliberately not bridged: the platform project id is not a fleet project id, and
  // useWorkspace only honours a pin it can find in the org's own list.
  expect(options.keys).not.toContain('projectId');
  // The thread handle is the URL's, so the trace sessionId and the Context Inspector filter agree.
  expect(page.url().endsWith(`#/agent/${CONVERSATION_ID}`)).toBe(true);
});

test('a conversation that predates the mount says so instead of opening on an empty transcript', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: BFF_ORIGIN });
  await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'fleet-chat');

  // The fleet app replays only its own journal, so 2 platform turns read here as "nothing happened".
  const note = page.locator('[data-fleet-chat-note]');
  await expect(note).toContainText('2 earlier turns were recorded by the workspace agent');
  await expect(note.getByRole('link', { name: 'Open the fleet app' })).toHaveAttribute('href', '#/fleet');
});

test('leaving the route releases the mounted root', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: BFF_ORIGIN });
  await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'fleet-chat');
  await expect(page.locator('[data-fleet-chat-slot] [data-fleet-mounted="true"]')).toBeVisible();

  // app.js discards #view through the view's dispose(), and a React root left mounted keeps its
  // streams, timers and service-worker subscriptions alive against a tenant that is no longer shown.
  await page.evaluate(() => { window.location.hash = '#/usage'; });
  await expect.poll(() => page.evaluate(() => window.__fleetUnmounts || 0), { timeout: 10_000 }).toBe(1);
  await expect(page.locator('[data-fleet-chat-slot]')).toHaveCount(0);
});

test('a bundle from before the conversation entry says the page is too old, and paints nothing else', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: BFF_ORIGIN });
  await stubEmbedBundle(page, { withConversationEntry: false });
  await openConversation(page);
  await settled(page, 'fleet-chat');

  const note = page.locator('.fleet-chat-note.is-error');
  await expect(note).toContainText('too old to mount a single conversation');
  await expect(page.locator('[data-fleet-chat-slot] [data-fleet-mounted="true"]')).toHaveCount(0);
});

test('the mount\'s own refusal is named in the pane, not swallowed', async ({ page }) => {
  await installStubs(page);
  await runtimeConfig(page, { agentChat: 'true', bff: BFF_ORIGIN });
  await stubEmbedBundle(page);
  await openConversation(page);
  await settled(page, 'fleet-chat');

  // ChatOnly resolves the organisation itself, and reports why it could not. The host must surface
  // that reason: an unexplained empty pane reads as a lost conversation.
  await page.evaluate(() => {
    window.__fleetRaw.onUnavailable('no-org', 'This account can open 2 fleet organisations, so none was assumed.');
  });
  const note = page.locator('.fleet-chat-note.is-error');
  await expect(note).toContainText('This workspace has no fleet conversation to show.');
  await expect(note).toContainText('none was assumed');
  // The pane was replaced, so the app that refused it has to go with it — a root left rendering into
  // the detached node would keep its token provider and its <head> stylesheet alive.
  await expect.poll(() => page.evaluate(() => window.__fleetUnmounts || 0)).toBe(1);
  await expect(page.locator('[data-fleet-chat-slot] [data-fleet-mounted="true"]')).toHaveCount(0);
});
