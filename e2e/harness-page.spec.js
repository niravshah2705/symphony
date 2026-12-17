'use strict';

// The read-only Harness page: the pre-stored template registry drawn on the Workflow
// designer's canvas as a lifecycle decision tree. These specs pin the three claims the
// page exists to make — every template is a card at the designer's own size, the engine
// and origin statements are honest about what kagent really renders, and the page writes
// nothing.

const { test, expect } = require('@playwright/test');

// The same payloads the gateway serves, from the same files: an invented catalog here
// would let the page pass against shapes nobody ships.
const { globalCatalog } = require('@software-factory/shared-core/agent/global-catalog');
const harnessTemplates = require('../packages/shared-core/src/agent/harness-templates.js');
const { crPreview } = require('../packages/shared-core/src/workflow/materialize.js');
const { DEFAULT_GATE_TEMPLATE } = require('../packages/shared-core/src/workflow-defaults.js');

const USER_ID = 'firebase|harness-reader';
const ORG = Object.freeze({ id: 'org-acme', name: 'Acme Platform', role: 'MEMBER', projects: [] });

const FIREBASE_AUTH_STUB = `
  const user = {
    uid: '${USER_ID}',
    displayName: 'Harness Reader',
    email: 'harness@example.com',
    photoURL: '',
    getIdToken: async () => 'browser-access-token',
  };
  export const browserLocalPersistence = {};
  export const browserPopupRedirectResolver = {};
  export function initializeAuth(_app, options) {
    if (options.persistence !== browserLocalPersistence || 'popupRedirectResolver' in options) {
      throw new Error('unexpected eager auth initialization');
    }
    return { currentUser: user };
  }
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

/**
 * The harness-template preview response, assembled the way
 * `services/gateway/src/routes/workflows.js` assembles it for a deployment with no
 * kagent connection: the registry's own node, no project binding to compare drift
 * against. That route's own contract — GET, the query parameters, the 404 — is held by
 * `services/gateway/src/routes/workflows.test.js`; this spec needs the browser half.
 */
function previewFor(templateId, params = {}) {
  const template = harnessTemplates.harnessTemplate(templateId);
  if (!template) return null;
  const namespace = String(params.namespace || '');
  const workerPool = String(params.workerPool || '');
  const outcome = crPreview({
    graph: { id: template.id, name: template.label, nodes: [template.node] },
    projectId: 'proj-harness',
    organizationId: ORG.id,
    client: undefined,
    ...(namespace ? { namespace } : {}),
    ...(workerPool ? { workerPool } : {}),
    compareDrift: false,
    intent: {
      id: template.id,
      harness: template.harness,
      modelConfig: template.modelConfig?.name || '',
      egress: (template.egress || []).map((policy) => policy.name),
      materializable: template.materializable,
    },
  });
  return {
    ...outcome,
    template: {
      id: template.id,
      harness: template.harness,
      label: template.label,
      summary: template.summary,
      sovereign: template.sovereign,
      modelFamily: template.modelFamily,
      model: template.model,
      materializable: template.materializable,
      crKinds: template.crKinds,
      engine: template.engine,
    },
  };
}

async function installHarnessStubs(page, { catalog = {}, permissions = { workspace: 'read', org: 'read' } } = {}) {
  const mutations = [];
  const reads = [];
  const served = { ...globalCatalog(), ...catalog };

  await page.addInitScript(() => {
    localStorage.setItem('ai-fleet.locale', 'en');
  });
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
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== 'GET') mutations.push(`${request.method()} ${url.pathname}`);
    else reads.push(url.pathname + url.search);

    if (url.pathname === '/api/workflows/catalog') return json(route, served);
    const preview = url.pathname.match(/^\/api\/workflows\/harness-templates\/([^/]+)\/cr-preview$/);
    if (preview) {
      const body = previewFor(decodeURIComponent(preview[1]), {
        namespace: url.searchParams.get('namespace'),
        workerPool: url.searchParams.get('workerPool'),
      });
      return body ? json(route, body) : json(route, { error: 'Harness template was not found.', code: 'template_not_found' }, 404);
    }
    if (url.pathname === '/api/workflows') {
      return json(route, {
        workflows: [],
        customAgents: [],
        customContexts: [],
        gateTemplate: DEFAULT_GATE_TEMPLATE,
        locked: false,
        scope: 'all',
      });
    }
    if (url.pathname === '/api/auth/config') {
      return json(route, {
        mode: 'firebase',
        enabled: true,
        provider: 'firebase',
        firebase: { apiKey: 'AIzaTESTKEY', authDomain: 'demo.firebaseapp.com', projectId: 'demo' },
        publicPermissions: { workspace: 'read' },
        publicWorkflows: 'demo',
        publicDemo: { run: true, cost: true },
      });
    }
    if (url.pathname === '/api/auth/me') {
      return json(route, {
        authenticated: true,
        role: 'viewer',
        permissions,
        user: { sub: USER_ID, name: 'Harness Reader', email: 'harness@example.com' },
      });
    }
    if (url.pathname === '/api/org/me/context') {
      return json(route, {
        user: { id: USER_ID, email: 'harness@example.com', full_name: 'Harness Reader' },
        organizations: [ORG],
      });
    }
    if (url.pathname === '/api/config') {
      return json(route, { authenticated: true, status: 'shared', gatewayUrl: '', orgName: ORG.name });
    }
    if (url.pathname === '/api/locale/suggestions') {
      return json(route, { locale: 'en', recommendedLocale: 'en' });
    }
    return json(route, {});
  });

  return { mutations, reads };
}

async function openHarness(page) {
  const response = await page.goto('/#/harness', { waitUntil: 'domcontentloaded' });
  expect(response && response.ok()).toBeTruthy();
  await expect(page.locator('.harness-page')).toBeVisible();
  await expect(page.locator('.workflow-node--agent').first()).toBeVisible();
}

test.describe('harness page', () => {
  test('every template is a designer-sized card on the tree, and the page writes nothing', async ({ page }) => {
    const { mutations, reads } = await installHarnessStubs(page);
    await openHarness(page);

    const templates = harnessTemplates.harnessTemplates();
    await expect(page.locator('.workflow-node--agent')).toHaveCount(templates.length);
    await expect(page.locator('.workflow-node--gate')).toHaveCount(1);
    await expect(page.locator('.workflow-node--approval')).toHaveCount(2);

    // The card size is the whole premise of reusing the canvas: no second, smaller card.
    for (const selector of ['.workflow-node--agent', '.workflow-node--approval']) {
      const widths = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).width));
      expect(new Set(widths), `${selector} cards must all be the designer's 310px`).toEqual(new Set(['310px']));
    }
    const gateWidth = await page.locator('.workflow-node--gate').evaluate((node) => getComputedStyle(node).width);
    expect(gateWidth, 'the gate is the compact diamond, as on the designer').toBe('150px');

    // Nothing may overlap: two rows of cards is all the 2500x1040 stage holds.
    // offsetWidth/offsetHeight rather than getBoundingClientRect: the stage carries the
    // zoom transform, and the layout question here is the card's own box.
    const boxes = await page.locator('.workflow-node').evaluateAll((nodes) => nodes.map((node) => ({
      id: node.dataset.nodeId,
      left: Number.parseFloat(node.style.left),
      top: Number.parseFloat(node.style.top),
      width: node.offsetWidth,
      height: node.offsetHeight,
    })));
    const overlaps = [];
    for (const box of boxes) {
      expect(box.left, `${box.id} sits inside the stage`).toBeGreaterThanOrEqual(0);
      expect(box.top + box.height, `${box.id} fits the 1040px stage`).toBeLessThan(1040);
    }
    for (let a = 0; a < boxes.length; a += 1) {
      for (let b = a + 1; b < boxes.length; b += 1) {
        const [x, y] = [boxes[a], boxes[b]];
        const shared = x.left < y.left + y.width && y.left < x.left + x.width && x.top < y.top + y.height && y.top < x.top + x.height;
        if (shared) overlaps.push(`${x.id}/${y.id}`);
      }
    }
    expect(overlaps, 'no two cards may share canvas space').toEqual([]);

    // Engine honesty on the face of the card, for the harnesses kagent does not name.
    for (const id of ['gemini-cli', 'qoder', 'deepagent', 'opencode']) {
      const card = page.locator(`.workflow-node[data-node-id="${id}"]`);
      await expect(card.locator('.harness-engine-note--warn')).toContainText('falls back');
    }
    for (const id of ['openspec', 'github-actions', 'otel']) {
      const card = page.locator(`.workflow-node[data-node-id="${id}"]`);
      await expect(card.locator('.harness-node-engine .workflow-node-pill')).toContainText('no CR');
      await expect(card.locator('.harness-engine-note--warn')).toContainText('no CR is rendered');
    }
    await expect(page.locator('.workflow-node[data-node-id="codex-sarvam"] .harness-origin-chip')).toContainText('India');
    await expect(page.locator('.workflow-node[data-node-id="claude-code"] .harness-node-engine .workflow-node-pill'))
      .toContainText('claude', 'a mapped harness names its engine on the card, with no warning line');
    await expect(page.locator('.workflow-node[data-node-id="claude-code"] .harness-engine-note')).toHaveCount(0);
    await expect(page.locator('.workflow-node[data-node-id="deepagent"] .harness-origin-chip'))
      .toContainText('origin depends on what you bring');

    // The rollback is an overlay: 15 drawn connections in the graph, and the loopback
    // carries no data-edge-id because it cannot be selected or saved.
    await expect(page.locator('.workflow-edge-group[data-edge-id]')).toHaveCount(15);
    await expect(page.locator('.workflow-edge-group.is-pending')).toHaveCount(1);
    await expect(page.locator('.workflow-edge-group.is-pending [data-edge-id]')).toHaveCount(0);

    // Read-only: the shell and the page issued no write, and the designer's own routes
    // were never called.
    expect(mutations).toEqual([]);
    expect(reads.filter((read) => /cr-preview|catalog|\/api\/workflows$/.test(read)).length).toBeGreaterThan(2);
    await expect(page.locator('.harness-page')).toHaveAttribute('data-editable', 'false');
  });

  test('the origin filter dims cards without touching them, and the aside renders the real manifests', async ({ page }) => {
    const { mutations } = await installHarnessStubs(page);
    await openHarness(page);

    await expect(page.locator('.workflow-inspector h1, .workflow-inspector .workflow-panel-header')).toContainText('Gemini CLI');
    const sarvam = page.locator('.harness-filter', { hasText: 'India' });
    await expect(sarvam, 'the filter only offers origins this catalog really has').toBeVisible();
    await sarvam.click();
    await expect(page.locator('.workflow-node.is-dimmed')).toHaveCount(9);
    await expect(page.locator('.workflow-node[data-node-id="codex-sarvam"].is-dimmed')).toHaveCount(0);
    await expect(page.locator('.workflow-edge-group.is-dimmed')).not.toHaveCount(0);

    await page.locator('.harness-filter', { hasText: 'All origins' }).click();
    await expect(page.locator('.workflow-node.is-dimmed')).toHaveCount(0);

    // A card whose configuration is unchanged by the filter: dimming paints, it does not
    // write. The harness and family pills still name exactly what they did before it ran.
    const sarvamCard = page.locator('.workflow-node[data-node-id="codex-sarvam"]');
    await expect(sarvamCard.locator('.workflow-node-field').filter({ hasText: 'Harness' }).locator('.workflow-node-pill'))
      .toContainText('codex');
    await expect(sarvamCard.locator('.workflow-node-field').filter({ hasText: 'Model family' }).locator('.workflow-node-pill'))
      .toContainText('Sarvam');

    await page.locator('.workflow-node[data-node-id="codex-sarvam"]').click();
    const inspector = page.locator('.workflow-inspector');
    await expect(inspector).toContainText('sarvam-105b');
    await expect(inspector).toContainText('kagent CRs: Harness, ModelConfig, Agent');
    // The sovereign claim is traceable, not decorative: the family's provider row.
    await expect(inspector).toContainText(/Origin evidence: INDIA .*sarvam/);
    await expect(inspector.locator('.harness-cr-doc')).toHaveCount(3);
    await expect(inspector.locator('.harness-cr-doc').first().locator('pre')).toContainText('kind: Harness');
    await expect(inspector.locator('.workflow-preflight-group--error')).toContainText('egressPolicyNotRendered');
    // And it says whose problem those rows are: the renderer's, not the operator's.
    await expect(inspector.locator('.harness-preview-caveat')).toContainText('not a value you set');
    // The engine line comes off the rendered Harness body, not the registry row.
    await expect(inspector.locator('.harness-preview-engines')).toContainText('codex');
    await expect(inspector.locator('.harness-preview-engines .harness-engine-state--ok'))
      .toContainText('named in the Harness CR');

    // The copy control is the page's other interaction, and what it puts on the
    // clipboard has to be the manifest an operator would paste into a review.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    const harnessDoc = inspector.locator('.harness-cr-doc').filter({ hasText: 'harness/' }).first();
    await harnessDoc.locator('summary').click();
    await harnessDoc.locator('.harness-copy').click();
    await expect(page.locator('#toast')).toContainText('copied');
    const pasted = await page.evaluate(() => navigator.clipboard.readText());
    expect(pasted).toContain('kind: Harness');
    expect(mutations).toEqual([]);
  });

  test('Download harnesses emits the page’s own YAML, for the tenant and pool the fields name, and writes nothing', async ({ page }) => {
    const { mutations, reads } = await installHarnessStubs(page);
    // The file never reaches disk here: intercepting the Blob at createObjectURL is the same byte
    // sequence the download carries, and it keeps the assertion on the text rather than on
    // Playwright's download plumbing (which this project does not configure).
    await page.addInitScript(() => {
      window.__bundles = [];
      window.__bundleNames = [];
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        blob.text().then((text) => window.__bundles.push(text));
        return create(blob);
      };
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function capture(...args) {
        if (this.download) window.__bundleNames.push(this.download);
        return click.apply(this, args);
      };
    });
    await openHarness(page);

    await page.locator('.workflow-node[data-node-id="claude-code"]').click();
    const inspector = page.locator('.workflow-inspector');
    await expect(inspector.locator('.harness-cr-doc').first().locator('pre')).toContainText('kind: Harness');

    // The two fields are the page's only way to say which tenant a manifest is for. They drive the
    // same query parameters the preview route already reads, so the aside and the file move together.
    const namespace = page.locator('#harness-tenant-namespace');
    await namespace.fill('fleet-tenant-a');
    await namespace.press('Enter');
    const pool = page.locator('#harness-worker-pool');
    await pool.fill('fleet-pool-a');
    await pool.press('Enter');
    await expect(inspector.locator('pre.harness-cr-yaml').first()).toContainText("namespace: 'fleet-tenant-a'");
    expect(reads.some((read) => read.includes('namespace=fleet-tenant-a'))).toBe(true);
    expect(reads.some((read) => read.includes('workerPool=fleet-pool-a'))).toBe(true);

    await page.locator('.harness-download').click();
    await expect.poll(() => page.evaluate(() => window.__bundles.length)).toBe(1);
    const bundle = await page.evaluate(() => window.__bundles[0]);
    const fileName = await page.evaluate(() => window.__bundleNames[0]);

    // Byte identity, not similarity: every document the aside is printing appears in the file
    // exactly as the server rendered it. textContent rather than innerText because innerText is the
    // browser's rendering of the text, and the promise is about the string.
    const shown = await inspector.locator('pre.harness-cr-yaml').allTextContents();
    expect(shown.length).toBeGreaterThan(2);
    for (const yaml of shown) expect(bundle).toContain(yaml);

    // Every card in view, once each. Which templates render a Harness at all is derived from the
    // registry's own reports, so a new template cannot silently desync this count.
    const withHarness = harnessTemplates.harnessTemplates()
      .filter((template) => previewFor(template.id).runtime.some((doc) => doc.kind === 'Harness'));
    expect((bundle.match(/^kind: Harness$/gm) || []).length).toBe(withHarness.length);
    expect(bundle).toContain('# codex-sarvam · Codex on Sarvam');
    expect(bundle).toMatch(/^# namespace\s+fleet-tenant-a$/m);
    expect(bundle).toMatch(/^# workerPool\s+fleet-pool-a$/m);
    expect(bundle).toContain('workerPoolRef:');
    expect(bundle).toMatch(/name: '?fleet-pool-a'?/);
    expect(fileName).toMatch(/^kagent-harnesses-fleet-tenant-a-\d+-\d{4}-\d{2}-\d{2}\.yaml$/);
    await expect(page.locator('#toast')).toContainText('Downloaded');
    await expect(page.locator('.harness-download')).toBeEnabled();

    // The origin filter is a way of looking at the catalog, and the bundle follows it: India holds
    // one harness, so the file carries one section — with the pool still fixed, because that is the
    // point of typing it.
    await page.locator('.harness-filter', { hasText: 'India' }).click();
    await page.locator('.harness-download').click();
    await expect.poll(() => page.evaluate(() => window.__bundles.length)).toBe(2);
    const india = await page.evaluate(() => window.__bundles[1]);
    expect(india).not.toContain('# claude-code ·');
    expect((india.match(/^kind: Harness$/gm) || []).length).toBe(1);
    expect(india).toContain('1 harness in this bundle');
    expect(india).toMatch(/^# workerPool\s+fleet-pool-a$/m);

    // A value the route would reject never reaches a request: the field snaps back and says why,
    // so a manifest is never filed against a namespace nobody typed correctly.
    await namespace.fill('not a valid name');
    await namespace.press('Enter');
    await expect(page.locator('#toast')).toContainText('letters, digits, dot, dash, underscore or colon');
    await expect(namespace, 'a rejected value snaps back to the last one the page used').toHaveValue('fleet-tenant-a');
    expect(reads.filter((read) => read.includes('namespace=not'))).toEqual([]);

    // The download is a read of what the page already showed. Every request above was a GET.
    expect(mutations).toEqual([]);
  });

  test('a harness with no CR says so instead of fabricating one, and the legend carries the gaps', async ({ page }) => {
    await installHarnessStubs(page);
    await openHarness(page);

    await page.locator('.harness-template-row[data-harness-template="github-actions"]').click();
    const inspector = page.locator('.workflow-inspector');
    await expect(inspector).toContainText('kagent CRs: none');
    await expect(inspector.locator('.harness-cr-doc')).toHaveCount(0);
    await expect(inspector).toContainText('This template renders no kagent objects at all.');
    // The verdict is not an error: a substrate-only template materializes nothing, and
    // says so in the info group (`noKagentCr`) rather than failing a preflight it cannot
    // take part in.
    await expect(inspector.locator('.workflow-preflight-group--error')).toHaveCount(0);
    await expect(inspector.locator('.workflow-preflight-group--info')).toContainText('noKagentCr');

    // Below 1081px the designer's panels become drawers and the canvas toolbar grows
    // its toggle; at the desktop width the legend is simply the always-visible palette.
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.locator('.workflow-canvas-toolbar button', { hasText: 'Legend' }).click();
    const palette = page.locator('.workflow-palette');
    await expect(palette).toBeVisible();
    await expect(palette).toContainText('Harnesses without a template');
    await expect(palette.locator('.harness-gap')).toContainText('deepseek');
    await expect(palette).toContainText('Reading this tree');
  });

  test('a read-only member gets the page, and an anonymous visitor never sees the link', async ({ page }) => {
    await installHarnessStubs(page);
    await page.goto('/#/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.sidebar-nav [data-route="harness"]')).toBeVisible();

    const signedOut = await page.context().newPage();
    await signedOut.route('**/vendor/firebase/firebase-app.js', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: 'export function initializeApp() { return {}; }',
    }));
    await signedOut.route('**/vendor/firebase/firebase-auth.js', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: `
        export const browserLocalPersistence = {};
        export const browserPopupRedirectResolver = {};
        export function initializeAuth() { return { currentUser: null }; }
        export function onAuthStateChanged(_auth, callback) { Promise.resolve().then(() => callback(null)); return () => {}; }
        export class GoogleAuthProvider { static credential() { return {}; } setCustomParameters() {} }
        export class OAuthProvider { credential() { return {}; } setCustomParameters() {} }
        export async function signInWithCredential() { return { user: null }; }
        export async function signInWithPopup() { return { user: null }; }
        export async function signOut() {}
      `,
    }));
    await signedOut.route('**/api/auth/config', (route) => json(route, {
      mode: 'firebase',
      enabled: true,
      firebase: { apiKey: 'AIzaTESTKEY', authDomain: 'demo.firebaseapp.com', projectId: 'demo' },
      publicPermissions: { workspace: 'read' },
      publicWorkflows: 'demo',
    }));
    await signedOut.route('**/api/auth/me', (route) => json(route, { authenticated: false, role: 'public', permissions: { workspace: 'read' }, user: null }));
    await signedOut.route('**/api/org/me/context', (route) => json(route, { user: null, organizations: [] }));
    await signedOut.route('**/api/config', (route) => json(route, { authenticated: false, status: 'shared', gatewayUrl: '', orgName: null }));
    await signedOut.route('**/api/locale/suggestions', (route) => json(route, { locale: 'en', recommendedLocale: 'en' }));
    await signedOut.goto('/#/', { waitUntil: 'domcontentloaded' });
    await expect(signedOut.locator('#view .shell-ready, #view')).toBeVisible();
    // toBeHidden rather than toHaveCount(0): the shell hides a nav item with the
    // `hidden` attribute and keeps the element, which is what the assertion has to pin.
    await expect(signedOut.locator('.sidebar-nav [data-route="harness"]')).toBeHidden();
    await signedOut.close();
  });
});
