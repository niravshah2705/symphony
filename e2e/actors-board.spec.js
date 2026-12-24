'use strict';

// The actors board's summary strip: how many of this workspace's runs need the
// operator, painted above the grid and repainted every minute while the page is open.
//
// These specs pin the three claims `d00dd168` makes and nothing else. The counts come
// from `public/js/actor-cards.mjs`, which derives "needs attention" client-side because
// substrate has no such field. An outage hands the browser an empty actor list, which is
// indistinguishable from an idle workspace, so the tiles must say unknown rather than
// assert a zero the response cannot support. And the 60s repaint is a timer this view owns
// for as long as it is on screen — a repaint that closes a control the operator is holding,
// or a second interval stacked behind a route change, is the failure mode to guard.

const { test, expect } = require('@playwright/test');

// Legal states and the project->name-prefix rule, from the module that defines them: an
// invented state here would let the buckets pass against a payload nobody ships.
const { ACTOR_STATE, actorProjectToken } = require('../packages/shared-core/src/agent/substrate.js');

const USER_ID = 'firebase|actors-operator';
const ORG = Object.freeze({ id: 'org-acme', name: 'Acme Platform', role: 'MEMBER' });

const FIREBASE_AUTH_STUB = `
  const user = {
    uid: '${USER_ID}',
    displayName: 'Actors Operator',
    email: 'actors@example.com',
    photoURL: '',
    getIdToken: async () => 'browser-access-token',
  };
  export const browserLocalPersistence = {};
  export const browserPopupRedirectResolver = {};
  export function initializeAuth(_app, options) { return { currentUser: user }; }
  export function onAuthStateChanged(_auth, callback) {
    Promise.resolve().then(() => callback(user));
    return () => {};
  }
  export class GoogleAuthProvider { static credential() { return {}; } setCustomParameters() {} }
  export class OAuthProvider { credential() { return {}; } setCustomParameters() {} }
  export async function signInWithCredential() { return { user }; }
  export async function signInWithPopup() { return { user }; }
  export async function signOut() {}
`;

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function actor(name, state, extra = {}) {
  return { name, state, workerPod: `${name}-pod-abcde`, nodeName: 'node-a', ...extra };
}

/**
 * The status response exactly as `services/orchestrator/src/routes/substrate-access.js`
 * assembles it — same keys, and the same rule that the actor list is only fetched when
 * the plane answers, which is *why* the tiles refuse to print a count during an outage.
 */
function statusResponse({
  actors = [],
  configured = true,
  credentialConfigured = true,
  connected = true,
  planeStatus = 'SERVING',
  projectFilter = null,
  atespace = 'acme-platform',
} = {}) {
  const listed = configured && connected ? actors : [];
  return {
    agentPattern: 'substrate',
    atespace,
    workerPool: 'shared-pool',
    ingressUrl: '',
    configured,
    credentialConfigured,
    status: {
      configured,
      connected,
      url: 'http://ateapi.substrate.svc:8080',
      status: planeStatus,
      grpcStatus: connected ? 0 : 14,
      grpcMessage: connected ? '' : 'UNAVAILABLE',
      atespace,
    },
    actors: listed,
    projectFilter,
    contextProjectId: projectFilter ? projectFilter.projectId : '',
  };
}

function filterEcho(projectId) {
  return { projectId, namePrefix: `plan-${actorProjectToken(projectId)}-` };
}

/**
 * `profile` picks the session: 'local' is the unconfigured development gateway (everything
 * permitted, no organization at all), 'member' and 'reader' are real Firebase sessions whose
 * workspace permission decides both the route gate and the card verbs.
 *
 * `status(callIndex, projectId)` returns the payload for the nth status call, so a test can
 * make the plane's answer change underneath the board — which is the only way to see whether
 * a repaint actually happened.
 */
async function installActorsStubs(page, {
  profile = 'local',
  projects = [],
  status = () => statusResponse(),
  confirmAnswer = true,
  holdVerbs = false,
} = {}) {
  const reads = [];
  const mutations = [];
  const statuses = [];
  const verbs = [];
  let releaseVerbs;
  const held = new Promise((resolve) => { releaseVerbs = resolve; });

  await page.addInitScript(({ confirm: answer }) => {
    localStorage.setItem('ai-fleet.locale', 'en');
    localStorage.setItem('lm.lastWorkspaceRoute', 'actors');
    // The view calls the bare global, so a main-world override catches it and keeps the
    // message the operator was shown — Playwright's own auto-dismiss cannot be asserted on.
    window.__confirms = [];
    window.confirm = (message) => { window.__confirms.push(message); return answer; };
  }, { confirm: confirmAnswer });

  if (profile !== 'local') {
    await page.route('**/vendor/firebase/firebase-app.js', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: 'export function initializeApp() { return {}; }',
    }));
    await page.route('**/vendor/firebase/firebase-auth.js', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: FIREBASE_AUTH_STUB,
    }));
  }

  // Everything answers from this one handler. The catch-all is load-bearing rather than
  // incidental: an unknown GET becomes `{}`, which `buildActorCards` reads as a plane that
  // is not configured, so a status route a test forgot to answer fails loudly as an outage.
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET') reads.push(`${url.pathname}${url.search}`);
    else mutations.push(`${request.method()} ${url.pathname}`);

    if (url.pathname === '/api/auth/config') {
      if (profile === 'local') return json(route, { mode: 'disabled', enabled: false });
      return json(route, {
        mode: 'firebase',
        enabled: true,
        provider: 'firebase',
        firebase: { apiKey: 'AIzaTESTKEY', authDomain: 'demo.firebaseapp.com', projectId: 'demo' },
        publicPermissions: { workspace: 'read' },
      });
    }
    if (url.pathname === '/api/auth/me') {
      return json(route, {
        authenticated: true,
        role: profile === 'reader' ? 'viewer' : 'member',
        permissions: profile === 'reader' ? { workspace: 'read', org: 'read' } : { workspace: 'write', org: 'read' },
        user: { sub: USER_ID, name: 'Actors Operator', email: 'actors@example.com' },
        // Deliberately absent: `notificationsEnabled` opens the global SSE stream, and a
        // server-pushed event re-rendering under a faked clock is a flake nobody can read.
      });
    }
    if (url.pathname === '/api/org/me/context') {
      return json(route, {
        user: { id: USER_ID, email: 'actors@example.com', full_name: 'Actors Operator' },
        organizations: [{ ...ORG, projects }],
      });
    }
    if (url.pathname === '/api/config') {
      return json(route, { authenticated: true, status: 'shared', gatewayUrl: '', orgName: ORG.name });
    }
    if (url.pathname === '/api/locale/suggestions') return json(route, { locale: 'en', recommendedLocale: 'en' });
    if (url.pathname === '/api/settings') {
      return json(route, { hasKey: false, planningConfigured: false, planningProvider: 'linear' });
    }
    if (url.pathname === '/api/roles/assumed') return json(route, { assumedRole: null });

    if (url.pathname === '/api/agent/substrate/status') {
      statuses.push(`${url.pathname}${url.search}`);
      const outcome = status(statuses.length, url.searchParams.get('projectId') || '');
      if (outcome && outcome.__fail) return json(route, { error: outcome.error }, outcome.__fail);
      return json(route, outcome);
    }
    return json(route, {});
  });

  // Registered after the catch-all so it wins for the verb paths, and answers them apart
  // because a held verb is the only way to observe the one-in-flight freeze.
  await page.route('**/api/agent/substrate/actors/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    verbs.push(`${request.method()} ${path}`);
    if (holdVerbs) await held;
    return json(route, { ok: true });
  });

  return {
    reads,
    mutations,
    statuses,
    verbs,
    releaseVerbs: () => releaseVerbs(),
    confirmations: () => page.evaluate(() => window.__confirms.slice()),
  };
}

async function openActors(page) {
  const response = await page.goto('/#/actors', { waitUntil: 'domcontentloaded' });
  expect(response && response.ok()).toBeTruthy();
  await expect(page.locator('.actors-overview')).toBeVisible();
}

/**
 * Re-run the view on a page that is already the actors route.
 *
 * `goto` of an unchanged hash is a same-document navigation: no hashchange, so no render,
 * and the board would keep showing the previous case. Only a reload repaints from scratch.
 */
async function reloadActors(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.actors-overview')).toBeVisible();
}

/** The three summary tiles, in the order `renderOverview` declares them. */
function tiles(page) {
  return page.locator('.actors-overview .metric-card');
}

/** The nav entry. `body` also carries `data-route`, so the link tag is part of the match. */
function navEntry(page) {
  return page.locator(`a[data-route="actors"]`);
}

/**
 * Runner-side quiescence. Under `page.clock` the page's own timers are fake, so
 * `page.waitForTimeout` never returns; this waits in the test process instead, which is
 * what "let any request already in flight land" needs before a *did not happen* check.
 */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 250));
}

function tileValues(page) {
  return tiles(page).locator('.metric-value');
}

function tileNotes(page) {
  return tiles(page).locator('.metric-note');
}

test.describe('actors board summary', () => {
  test('the board counts what needs the operator above the grid, in the order the summary declares', async ({ page }) => {
    const allEight = [
      actor('plan-acme-run1', ACTOR_STATE[2]),
      actor('plan-acme-run2', ACTOR_STATE[1]),
      actor('plan-acme-run3', ACTOR_STATE[4]),
      actor('plan-acme-run4', ACTOR_STATE[3]),
      actor('plan-acme-run5', ACTOR_STATE[5]),
      actor('plan-acme-run6', ACTOR_STATE[7]),
      actor('plan-acme-run7', ACTOR_STATE[6]),
      actor('plan-acme-run8', ACTOR_STATE[0]),
    ];
    await installActorsStubs(page, { status: () => statusResponse({ actors: allEight }) });
    await openActors(page);

    await expect(tiles(page)).toHaveCount(3);
    await expect(tiles(page).locator('.metric-label')).toHaveText([
      'Needs action',
      'Suspended',
      'Action needed or suspended',
    ]);
    // attention = CRASHED + REVERTING + DELETING + UNSPECIFIED, paused = SUSPENDED + SUSPENDING.
    await expect(tileValues(page)).toHaveText(['4', '2', '6']);
    await expect(tileNotes(page)).toHaveText([
      'Crashed, reverting, deleting or unrecognized',
      'Suspended or suspending',
      'of 8 actors',
    ]);

    // The tiles answer "how many of my runs", the pills answer "how many cards am I shown".
    // With a healthy plane they agree, and both are here so the next change cannot silently
    // make one of them the other's definition.
    await expect(page.locator('.actors-summary')).toContainText('running: 2');
    await expect(page.locator('.actors-summary')).toContainText('attention: 4');
    await expect(page.locator('.actors-bucket-running .actors-card')).toHaveCount(2);
    await expect(page.locator('.actors-bucket-paused .actors-card')).toHaveCount(2);
    await expect(page.locator('.actors-bucket-attention .actors-card')).toHaveCount(4);

    // The stamp is the machine-readable one; the visible text is `toLocaleTimeString()`,
    // which belongs to the runner's locale and timezone and is therefore not asserted.
    const stamp = page.locator('.actors-overview-note time');
    await expect(stamp).toHaveCount(1);
    await expect(stamp).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    await expect(stamp).toHaveAttribute('data-i18n-skip', 'true');
  });

  test('a state this build has never seen is counted as needing action, not left off the board', async ({ page }) => {
    // A newer substrate reports a ninth state; one actor arrives with no state at all; one
    // arrives as a literal null. None of the three may be dropped or guessed as idle.
    await installActorsStubs(page, {
      status: () => statusResponse({ actors: [{ name: 'plan-a', state: 'REBOOTING' }, { name: 'plan-b' }, null] }),
    });
    await openActors(page);

    await expect(tileValues(page)).toHaveText(['3', '0', '3']);
    await expect(page.locator('.actors-card-attention')).toHaveCount(3);
    await expect(page.locator('.actors-card-attention .actors-card-state')).toHaveText([
      'REBOOTING',
      'UNSPECIFIED',
      'UNSPECIFIED',
    ]);
    // The unrecognized state says so instead of dressing itself up as a known failure.
    await expect(page.locator('.actors-card-attention').nth(0).locator('.actors-card-reason'))
      .toContainText('this build does not recognize');
    // A null element still gets a card; the board lost nothing by not understanding it.
    await expect(page.locator('.actors-card-attention').nth(2).locator('.actors-card-name'))
      .toHaveText('—');
    await expect(page.locator('.actors-pill-attention')).toHaveText('attention: 3');
  });

  test('a control plane that is not answering says unknown rather than a zero nobody can defend', async ({ page }) => {
    // Exactly what the route ships during an outage: it never calls listActors, so the list
    // is empty and an empty grid would read as an idle workspace.
    await installActorsStubs(page, {
      status: () => statusResponse({ connected: false, planeStatus: 'OFFLINE' }),
    });
    await openActors(page);

    await expect(tiles(page)).toHaveCount(3);
    await expect(tileValues(page)).toHaveText(['—', '—', '—']);
    const values = await tileValues(page).allTextContents();
    expect(values).toEqual(['—', '—', '—']);
    expect(values, 'an outage must never be rendered as a count').not.toContain('0');
    // No note: with no trustworthy list there is nothing to explain the number by.
    await expect(page.locator('.actors-overview .metric-note')).toHaveCount(0);
    await expect(page.locator('.actors-overview-note')).toContainText('The substrate control plane is not answering.');

    // The contrast that makes the claim: the card count is one (the outage itself) while
    // the tiles refuse to count actors at all.
    await expect(page.locator('.actors-pill-attention')).toHaveText('attention: 1');
    await expect(page.locator('.actors-card-attention')).toHaveCount(1);
    await expect(page.locator('.actors-card-attention .actors-card-actions button')).toHaveCount(0);
  });

  test('the three ways the plane can be missing name three different problems', async ({ page }) => {
    // Each reason sends the operator to a different screen, so they must not collapse into
    // one generic message. One page, three reloads, so the comparison is visible in a diff.
    const cases = [
      { configured: false, credentialConfigured: false, reason: 'The substrate is configured, but its control-plane credential is missing.' },
      { configured: false, credentialConfigured: true, reason: 'Substrate is not configured for this organization.' },
      { configured: true, connected: false, reason: 'The substrate control plane is not answering.' },
    ];
    let index = 0;
    await installActorsStubs(page, { status: () => statusResponse(cases[index]) });

    for (let step = 0; step < cases.length; step += 1) {
      await test.step(cases[step].reason, async () => {
        index = step;
        if (step === 0) await openActors(page);
        else await reloadActors(page);
        await expect(tileValues(page)).toHaveText(['—', '—', '—']);
        await expect(page.locator('.actors-overview-note')).toContainText(cases[step].reason);
        await expect(page.locator('.actors-card-attention').first().locator('.actors-card-reason'))
          .toContainText(cases[step].reason);
      });
    }
  });

  test('a project filter is reported from the server\'s echo, not from what the browser asked for', async ({ page }) => {
    const seen = [];
    await installActorsStubs(page, {
      profile: 'member',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }, { id: 'proj-vega', name: 'Vega' }],
      status: (callIndex, projectId) => {
        seen.push(projectId);
        return statusResponse({
          actors: [actor(`plan-${actorProjectToken(projectId)}-run1`, ACTOR_STATE[2])],
          projectFilter: projectId ? filterEcho(projectId) : null,
        });
      },
    });
    await openActors(page);

    // The workspace selection already resolved a project before this view mounted, so the
    // board opens filtered — and says so, because the server echoed the filter it applied.
    await expect(tileNotes(page)).toHaveText([
      'Crashed, reverting, deleting or unrecognized',
      'Suspended or suspending',
      'Filtered by project',
    ]);
    await expect(page.locator('.actors-filter-note')).toContainText('matched by the name prefix');

    await page.locator('select[name="actors-project-filter"]').selectOption('proj-vega');
    await expect.poll(() => seen.at(-1)).toBe('proj-vega');
    await expect(page.locator('.actors-filter-note')).toContainText(`plan-${actorProjectToken('proj-vega')}-`);
  });

  test('a filter the server did not echo is not advertised as a filter', async ({ page }) => {
    // The browser asked for one project. The response says it filtered nothing, and the
    // board must believe the response — a note derived from the request would lie about
    // which actors are on screen.
    await installActorsStubs(page, {
      profile: 'member',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }],
      status: () => statusResponse({ actors: [actor('plan-atlas-run1', ACTOR_STATE[2])] }),
    });
    await openActors(page);

    await expect(tileNotes(page)).toHaveText([
      'Crashed, reverting, deleting or unrecognized',
      'Suspended or suspending',
      'of 1 actors',
    ]);
    await expect(page.locator('.actors-filter-note')).toHaveCount(0);
    expect(page.url()).toContain('#/actors');
  });

  test('a verb reaches the tenant-scoped path by name and repaints the board from the plane\'s answer', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      status: (callIndex) => statusResponse({
        actors: [actor('plan-acme-run1', callIndex === 1 ? ACTOR_STATE[2] : ACTOR_STATE[4])],
      }),
    });
    await openActors(page);
    await expect(page.locator('.actors-card-running .actors-action-suspend')).toHaveCount(1);

    await page.locator('.actors-action-suspend').click();

    expect(recorded.verbs).toEqual(['POST /api/agent/substrate/actors/plan-acme-run1/suspend']);
    await expect(page.locator('#toast')).toContainText('Actor plan-acme-run1: suspend accepted.');
    // The card moved because the plane answered again, not because the click guessed: the
    // second status call reports SUSPENDED and the card follows it, losing its suspend verb.
    await expect(page.locator('.actors-card-paused')).toHaveCount(1);
    await expect(page.locator('.actors-card-paused .actors-action')).toHaveCount(2);
    await expect(page.locator('.actors-card-paused .actors-action-resume')).toHaveCount(1);
    expect(recorded.statuses.length).toBeGreaterThanOrEqual(2);
  });

  test('delete asks before it destroys, and says nothing to the plane when the answer is no', async ({ page }) => {
    const declined = await installActorsStubs(page, {
      confirmAnswer: false,
      status: () => statusResponse({ actors: [actor('plan-acme-run1', ACTOR_STATE[2])] }),
    });
    await openActors(page);

    await page.locator('.actors-action-delete').click();
    expect(await declined.confirmations()).toEqual([
      'Delete actor plan-acme-run1? Its run cannot be resumed afterwards.',
    ]);
    expect(declined.mutations.filter((m) => m.startsWith('DELETE')), 'a refused delete sends nothing').toEqual([]);
    await expect(page.locator('.actors-card-running')).toHaveCount(1);

    // The confirm override is page-scoped and its answer is fixed when it is installed, so
    // the reply cannot be flipped on the page that already declined — this is a second one.
    const second = await page.context().newPage();
    const accepted = await installActorsStubs(second, {
      confirmAnswer: true,
      status: () => statusResponse({ actors: [actor('plan-acme-run1', ACTOR_STATE[2])] }),
    });
    await openActors(second);
    await second.locator('.actors-action-delete').click();

    expect(accepted.verbs).toEqual(['DELETE /api/agent/substrate/actors/plan-acme-run1']);
    await expect(second.locator('#toast')).toContainText('Actor plan-acme-run1: delete accepted.');
  });

  test('an actor the tenant check cannot find is dropped, and a refusal keeps its card', async ({ page }) => {
    // 404 here is the atespace lookup answering, not a lost route: the name resolved outside
    // this organization, so the refetch that follows must be allowed to remove the card.
    const recorded = await installActorsStubs(page, {
      status: (callIndex) => statusResponse({
        actors: callIndex === 1 ? [actor('plan-acme-run1', ACTOR_STATE[2])] : [],
      }),
    });
    await openActors(page);

    await page.route('**/api/agent/substrate/actors/**', (route) => json(route, { error: 'context_not_found' }, 404));
    await page.locator('.actors-action-suspend').click();
    await expect(page.locator('#toast')).toContainText('Actor plan-acme-run1 is not in this organization any more.');
    await expect(page.locator('.actors-card')).toHaveCount(0);

    // A 503 is the plane refusing, not the actor being gone. Say so, and leave the button.
    const second = await page.context().newPage();
    const retry = await installActorsStubs(second, {
      status: () => statusResponse({ actors: [actor('plan-acme-run2', ACTOR_STATE[2])] }),
    });
    await second.route('**/api/agent/substrate/actors/**', (route) => json(route, { error: 'The control plane refused the request.' }, 503));
    await openActors(second);
    await second.locator('.actors-action-suspend').click();
    await expect(second.locator('#toast')).toContainText('Actor suspend failed: The control plane refused the request.');
    await expect(second.locator('.actors-card-running')).toHaveCount(1);
    expect(retry.statuses.length).toBeGreaterThanOrEqual(2);
  });

  test('one verb in flight freezes only that actor\'s card and swallows the second click', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      holdVerbs: true,
      profile: 'member',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }, { id: 'proj-vega', name: 'Vega' }],
      status: () => statusResponse({
        projectFilter: filterEcho('proj-atlas'),
        actors: [actor('plan-atlas-run1', ACTOR_STATE[2]), actor('plan-atlas-run2', ACTOR_STATE[2])],
      }),
    });
    await openActors(page);

    const run1 = page.locator('.actors-action-suspend[data-actor-name="plan-atlas-run1"]');
    const run2 = page.locator('.actors-action-suspend[data-actor-name="plan-atlas-run2"]');
    await run1.click();

    // The neighbour is still clickable, so the only thing standing between the operator and
    // two racing verbs is `if (pending) return`. That guard is what this asserts.
    await expect(run2).toBeEnabled();
    await run2.click();
    expect(recorded.verbs).toEqual(['POST /api/agent/substrate/actors/plan-atlas-run1/suspend']);

    // A repaint that lands while a verb is in flight is the one moment the per-card
    // `disabled` matters: only the actor being worked on loses its buttons.
    await page.locator('select[name="actors-project-filter"]').selectOption('proj-vega');
    await expect(run1).toBeDisabled();
    await expect(run2).toBeEnabled();

    await recorded.releaseVerbs();
    await expect(page.locator('#toast')).toContainText('Actor plan-atlas-run1: suspend accepted.');
    await expect(run1).toBeEnabled();
  });

  test('the board repaints itself every minute without anyone pressing refresh', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      status: (callIndex) => statusResponse({
        actors: [actor('plan-acme-run1', callIndex === 1 ? ACTOR_STATE[2] : ACTOR_STATE[5])],
      }),
    });
    // The interval is created during the first paint, so a clock installed afterwards would
    // not own it and the minute would simply never pass.
    await page.clock.install({ time: '2026-12-11T10:00:00.000Z' });
    await openActors(page);
    const before = await page.locator('.actors-overview-note time').getAttribute('datetime');
    await expect.poll(() => recorded.statuses.length).toBe(1);

    await page.clock.runFor('01:00');

    // The tick starts the fetch inside the page; the request lands here a beat later.
    await expect.poll(() => recorded.statuses.length).toBe(2);
    await expect(tileValues(page)).toHaveText(['1', '0', '1']);
    await expect(page.locator('.actors-card-running')).toHaveCount(0);
    await expect(page.locator('.actors-card-attention')).toHaveCount(1);
    const after = await page.locator('.actors-overview-note time').getAttribute('datetime');
    // Frozen Date still drifts a few milliseconds, so the elapsed stamp is a range, not a sum.
    const elapsed = Date.parse(after) - Date.parse(before);
    expect(elapsed).toBeGreaterThanOrEqual(59_000);
    expect(elapsed).toBeLessThan(61_000);
  });

  test('a minute passing while the operator holds a control does not close it under them', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      status: () => statusResponse({ actors: [actor('plan-acme-run1', ACTOR_STATE[2])] }),
    });
    await page.clock.install({ time: '2026-12-11T10:00:00.000Z' });
    await openActors(page);
    await expect.poll(() => recorded.statuses.length).toBe(1);

    // A repaint rebuilds the select, so a dropdown that is open would be destroyed mid-use.
    const select = page.locator('select[name="actors-project-filter"]');
    await select.focus();
    await page.clock.runFor('01:00');
    await settle();
    expect(recorded.statuses, 'the tick is skipped, not queued').toHaveLength(1);
    await expect(select).toBeFocused();

    // Releasing the control must resume repainting rather than leave the timer dead.
    await select.evaluate((node) => node.blur());
    await page.clock.runFor('01:00');
    await expect.poll(() => recorded.statuses.length).toBe(2);
  });

  test('leaving the actors route stops the repaint, and coming back starts exactly one timer', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      status: () => statusResponse({ actors: [actor('plan-acme-run1', ACTOR_STATE[2])] }),
    });
    await page.clock.install({ time: '2026-12-11T10:00:00.000Z' });
    await openActors(page);
    await expect.poll(() => recorded.statuses.length).toBe(1);

    // Same-document navigation: nothing tears the view down, so this view owns the timer.
    await page.evaluate(() => { window.location.hash = '#/privacy'; });
    await expect(page.locator('.actors-overview')).toHaveCount(0);
    await page.clock.runFor('05:00');
    await settle();
    expect(recorded.statuses, 'a board nobody is looking at must not poll the plane').toHaveLength(1);

    await page.evaluate(() => { window.location.hash = '#/actors'; });
    // Painted, not merely mounted: the overview element exists before the status call lands.
    await expect(page.locator('.actors-card-running')).toHaveCount(1);
    expect(recorded.statuses).toHaveLength(2);

    // One minute at a time, with the repaint allowed to finish in between: two minutes run
    // in a single call land the second tick while the first is still in flight, and the view
    // skips that by design. Two stacked intervals would add two reads to the first minute.
    await page.clock.runFor('01:00');
    await expect.poll(() => recorded.statuses.length).toBe(3);
    await settle();
    await page.clock.runFor('01:00');
    await expect.poll(() => recorded.statuses.length).toBe(4);
  });

  test('a board that cannot be read says so in both places and paints no tiles', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      status: () => ({ __fail: 503, error: 'The substrate control plane timed out.' }),
    });
    await openActors(page);

    const message = 'Actor status is unavailable: The substrate control plane timed out.';
    // The controls sit above the grid, so an error written only there scrolls away from
    // someone who landed on the summary. Both spots, one sentence.
    await expect(page.locator('.actors-controls .actors-error')).toHaveText(message);
    await expect(page.locator('.actors-overview .actors-error')).toHaveText(message);
    // Structurally impossible to show a defended-looking zero: the tiles are not rendered.
    await expect(page.locator('.actors-overview .metric-card')).toHaveCount(0);
    await expect(page.locator('.actors-grid .actors-card')).toHaveCount(0);
    // Not the outage rendering either: there is no stamp to read a stale count from.
    await expect(page.locator('.actors-overview-note')).toHaveCount(0);
    expect(recorded.statuses).toHaveLength(1);
  });

  test('the board is not a route a read-only member can open, and the nav agrees', async ({ page }) => {
    const recorded = await installActorsStubs(page, {
      profile: 'reader',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }],
    });
    await page.goto('/#/actors', { waitUntil: 'domcontentloaded' });

    // Every verb on a card is a workspace:write call, so the route is write-gated and the
    // page never loads a board whose buttons would all answer 403.
    await expect(page.locator('.empty h2')).toHaveText('You do not have access');
    await expect(page.locator('.actors-overview')).toHaveCount(0);
    expect(recorded.statuses, 'a refused route asks the plane for nothing').toEqual([]);

    // The same session sees the entry in the shell only when it may use it.
    await expect(navEntry(page)).toBeHidden();
  });

  test('a workspace write may open the board, and an outage never becomes a button', async ({ page }) => {
    await installActorsStubs(page, {
      profile: 'member',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }],
      status: () => statusResponse({ actors: [actor('plan-atlas-run1', ACTOR_STATE[2])] }),
    });
    await openActors(page);
    await expect(navEntry(page)).toBeVisible();
    await expect(page.locator('.actors-card-running .actors-action-suspend')).toHaveCount(1);

    // Same session, plane down: the outage card is an explanation, not an invitation.
    const second = await page.context().newPage();
    await installActorsStubs(second, {
      profile: 'member',
      projects: [{ id: 'proj-atlas', name: 'Atlas' }],
      status: () => statusResponse({ connected: false, planeStatus: 'OFFLINE' }),
    });
    await openActors(second);
    await expect(second.locator('.actors-card-attention')).toHaveCount(1);
    await expect(second.locator('.actors-card-attention button')).toHaveCount(0);
  });
});
