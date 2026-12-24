// Browser e2e for the Harness tab and the create-org derivation — the two surfaces the last two
// weeks of work built on. They are tested through /dev/onboarding-preview.html, which mounts the
// real Shell, Harness, HarnessConfigForm and YamlPreview over a stubbed fetch and records every
// request the app makes. The recording is what makes these tests worth having: the contract of this
// surface is the body it POSTs (the derived `setup` ask, the whole-catalog `[]` signal, `render:
// 'manifests'`, the draft carried into the run), and none of it is visible in the DOM.

import { test, expect } from '@playwright/test';

const PREVIEW = '/dev/onboarding-preview.html';
const ORG_NAME = 'Acme Robotics';
const NAMESPACE = 'tenant-11112222-3333-4444-5555-666677778888';

// Fixture catalog order (src/dev/onboardingPreview.tsx). The two qoder rows are the mapping twins,
// so only their order distinguishes them.
const ROWS = ['mock', 'kagent-claude', 'kagent-nemotron', 'qoder', 'qoder-a2ui'];

test.describe('harness configuration', () => {
  // The first load of this entry makes Vite compile the whole Shell graph, including the chat
  // surface it imports; the project's 30s ceiling is not sized for that.
  test.describe.configure({ timeout: 90_000 });

  async function openShell(page, query = '') {
    await page.goto(`${PREVIEW}?${query}`, { waitUntil: 'commit' });
    await expect(page.locator('header.topbar')).toBeVisible({ timeout: 60_000 });
  }

  async function openHarness(page, query = '') {
    await openShell(page, query);
    await page.getByRole('button', { name: 'Harness', exact: true }).click();
    await expect(page.getByRole('heading', { name: `Harness — ${ORG_NAME}` })).toBeVisible();
  }

  const tabs = (page) => page.locator('nav.tabs button.tab');
  const chip = (page, id) => page.locator('.agent-chip').nth(ROWS.indexOf(id));
  const chipBox = (page, id) => chip(page, id).locator('input[type="checkbox"]');
  const applyButton = (page) => page.getByRole('button', { name: /Re-apply|Apply & run/ });
  const saveButton = (page) => page.getByRole('button', { name: 'Save defaults' });
  const previewPanel = (page) => page.locator('details.card').filter({ hasText: 'Advanced — manifests before apply' });
  const yaml = (page) => page.locator('pre.yaml-preview');

  const matching = (page, suffix, method) =>
    page.evaluate(
      ([s, m]) => (window.__fleetOnboard?.requests ?? []).filter((r) => r.path.endsWith(s) && r.method === m),
      [suffix, method],
    );

  /** Wait for `count` writes to have landed, then hand back their bodies. Saving is async, so
   *  reading the log right after the click would race the request rather than assert it. */
  async function bodies(page, suffix, method, count = 1) {
    await expect.poll(() => matching(page, suffix, method).then((rows) => rows.length)).toBe(count);
    return (await matching(page, suffix, method)).map((r) => r.body);
  }

  test('the harness tab is owner-only', async ({ page }) => {
    await openShell(page);
    await expect(tabs(page)).toHaveText(['Onboarding', 'Chat', 'Costs', 'Harness', 'Credentials', 'Offboarding']);

    await openShell(page, 'role=member');
    await expect(tabs(page)).toHaveText(['Onboarding', 'Chat', 'Costs']);
  });

  test('an org being torn down drops the harness and credentials tabs', async ({ page }) => {
    await openShell(page, 'status=offboarding');
    await expect(tabs(page)).toHaveText(['Onboarding', 'Chat', 'Costs', 'Offboarding']);
  });

  test('the saved document decides which rows start ticked, and nothing is dirty', async ({ page }) => {
    await openHarness(page, 'saved=restricted&states=partial');

    for (const id of ['mock', 'kagent-claude', 'qoder']) await expect(chipBox(page, id)).toBeChecked();
    for (const id of ['kagent-nemotron', 'qoder-a2ui']) await expect(chipBox(page, id)).not.toBeChecked();

    // A form that matches its row has no write to make, and a full run is not needed to re-apply.
    await expect(saveButton(page)).toBeDisabled();
    await expect(applyButton(page)).toHaveText('Apply & run onboarding');
    await expect(page.getByText('2/10 onboarding steps')).toBeVisible();
  });

  test('unticking a row makes the save live and sends the restricted list', async ({ page }) => {
    await openHarness(page);
    await chipBox(page, 'qoder-a2ui').click();
    await expect(saveButton(page)).toBeEnabled();

    await saveButton(page).click();
    await expect(page.getByText('Saved. The next onboarding run')).toBeVisible();
    const [sent] = await bodies(page, '/onboard-config', 'PUT');
    expect(sent).toEqual({ agentIds: ['mock', 'kagent-claude', 'kagent-nemotron', 'qoder'] });

    // The saved echo is what the form is now measured against, so the dirty flag clears itself.
    await expect(saveButton(page)).toBeDisabled();
  });

  // `[]` is the whole-catalog restriction, not "nothing": dropping the last row reads back as every
  // row being on, and the write says so. (The form's "no rows selected" warning is therefore
  // unreachable — there is no state that renders it.)
  test('dropping the last selected row collapses back to the whole catalog', async ({ page }) => {
    await openHarness(page, 'saved=restricted');
    for (const id of ['mock', 'kagent-claude', 'qoder']) await chipBox(page, id).click();

    await expect(page.locator('.agent-chip input:not(:checked)')).toHaveCount(0);
    await saveButton(page).click();
    const [sent] = await bodies(page, '/onboard-config', 'PUT');
    expect(sent).toEqual({ agentIds: [] });
  });

  test('declining a plugin drops its id and restoring every one omits the field', async ({ page }) => {
    await openHarness(page);
    const webFetch = page.getByLabel('Web fetch');

    await webFetch.click();
    await saveButton(page).click();
    await webFetch.click();
    await saveButton(page).click();

    const [declined, restored] = await bodies(page, '/onboard-config', 'PUT', 2);
    expect(declined.pluginIds).toEqual(['a2ui-tools', 'laya-decision', 'markitdown', 'claude-mem']);
    // Everything on stores nothing at all — the pre-feature document, byte for byte.
    expect(restored).toEqual({});
  });

  test('egress and model config write the fields they own', async ({ page }) => {
    await openHarness(page);
    await page.locator('select:has(option[value="restricted"])').selectOption('restricted');
    await page.locator('select:has(option[value="free"])').selectOption('free');
    await saveButton(page).click();

    const [sent] = await bodies(page, '/onboard-config', 'PUT');
    expect(sent).toEqual({ egressProfile: 'restricted', modelConfigId: 'free' });
  });

  test('a preset fills the prompt and editing it flips the select to Custom', async ({ page }) => {
    await openHarness(page);
    const system = page.locator('select:has(option[value="planner"])');
    const prompt = page.locator('textarea');

    await system.selectOption('planner');
    await expect(prompt).toHaveValue('You are an engineering agent. Write the plan before you write the diff.');
    await expect(page.getByText('Editing flips this to custom.')).toBeVisible();

    await prompt.fill('You are an agent that stops before every write.');
    await expect(system).toHaveValue('');
    await expect(system.locator('option[value=""]')).toHaveText('Custom');
    await expect(page.getByText('Custom text — applied verbatim.')).toBeVisible();

    await saveButton(page).click();
    const [sent] = await bodies(page, '/onboard-config', 'PUT');
    // The preset id is UI-only: the text is what the renderer applies, and '' records that it is
    // nobody's preset any more.
    expect(sent).toEqual({ systemMessage: 'You are an agent that stops before every write.', systemMessagePreset: '' });
  });

  test('the BYOK block reports each key and leaves when no row can use one', async ({ page }) => {
    await openHarness(page);
    await expect(page.getByText('Bring your own keys')).toBeVisible();
    await expect(page.getByText('Not configured — platform key will be used.')).toBeVisible();
    await expect(page.getByText('Your key — in use')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add securely' })).toHaveCount(1);
    expect((await matching(page, '/secure-credential', 'GET')).length).toBeGreaterThan(0);

    // Only the selected rows decide whether the section exists at all.
    for (const id of ['qoder-a2ui', 'qoder', 'kagent-claude']) await chipBox(page, id).click();
    await expect(page.getByText('Bring your own keys')).toHaveCount(0);
  });

  test('the manifests panel renders on expand and Apply waits for it', async ({ page }) => {
    await openHarness(page, 'preview=slow');
    await expect(previewPanel(page).getByText('expand to render')).toBeVisible();
    await expect(yaml(page)).toHaveCount(0);
    await expect(applyButton(page)).toBeEnabled();

    await previewPanel(page).locator('> summary').click();
    await expect(applyButton(page)).toBeDisabled();
    await expect(yaml(page).first()).toContainText('# fleet-local tenant manifests');
    await expect(applyButton(page)).toBeEnabled();

    expect((await bodies(page, '/onboard/preview', 'POST'))[0].render).toBe('manifests');
    await expect(previewPanel(page).getByText(`namespace ${NAMESPACE}`)).toBeVisible();
    // The values document stays collapsed, so this one is about the panel holding it, not showing it.
    await expect(previewPanel(page).getByText('helm release kagent')).toHaveCount(1);
    // The review set is the raw objects plus the chart's, for this org's rows.
    await expect(yaml(page).first()).toContainText('kind: Namespace');
    await expect(yaml(page).first()).toContainText('name: agent-qoder-a2ui-worker');
    await expect(yaml(page).first()).toContainText('kind: RemoteMCPServer');
    // No key value ever reaches the panel, only the names it must hold.
    await expect(yaml(page).first()).not.toContainText('stringData:');

    // Editing while the panel is open makes what is on screen stale, and Apply refuses to sign off
    // on YAML that no longer matches the form.
    await chipBox(page, 'mock').click();
    await expect(applyButton(page)).toBeDisabled();
    await expect(applyButton(page)).toBeEnabled();
    const second = (await bodies(page, '/onboard/preview', 'POST', 2))[1];
    expect(second.config.agentIds).toEqual(['kagent-claude', 'kagent-nemotron', 'qoder', 'qoder-a2ui']);
  });

  test('a render that fails holds Apply and says why', async ({ page }) => {
    await openHarness(page, 'preview=error');
    await previewPanel(page).locator('> summary').click();

    await expect(page.getByText('helm template failed')).toBeVisible();
    await expect(applyButton(page)).toBeDisabled();
    await expect(applyButton(page)).toHaveAttribute('title', 'the current selections do not render — fix them first');
    await expect(yaml(page)).toHaveCount(0);
  });

  // Missing helm is a degraded host, not a broken tenant: the operator still sees the values
  // document, and Apply still works.
  test('a host that cannot render the chart still applies', async ({ page }) => {
    await openHarness(page, 'preview=degraded');
    await previewPanel(page).locator('> summary').click();

    // The degraded reason sits inside the manifests section, which stays collapsed when there is
    // nothing to render — so this is a presence check, and the tenant owner still gets Apply.
    await expect(previewPanel(page).getByText('helm is not on this host')).toHaveCount(1);
    await expect(yaml(page)).toHaveCount(1);
    await expect(yaml(page).first()).toContainText('tenancy:');
    await expect(applyButton(page)).toBeEnabled();
  });

  test('Apply persists the dirty draft through the run stream', async ({ page }) => {
    await openHarness(page, 'states=partial');
    await chipBox(page, 'qoder-a2ui').click();
    await applyButton(page).click();

    // The draft rides the run request even though nothing was saved first: the route persists it
    // before it hijacks the socket, so later resumes render what is on this screen.
    const [run] = await bodies(page, '/onboard', 'POST');
    expect(run).toEqual({ config: { agentIds: ['mock', 'kagent-claude', 'kagent-nemotron', 'qoder'] } });
    expect(await matching(page, '/onboard-config', 'PUT')).toHaveLength(0);

    await expect(page.getByText('Onboarding complete — the saved harness config is live.')).toBeVisible();
    await expect(page.getByText('10/10 onboarding steps')).toBeVisible();
    await expect(applyButton(page)).toHaveText('Re-apply (idempotent)');
    // Applying adopted the draft as the saved document, so the form has no unsaved write left.
    await expect(saveButton(page)).toBeDisabled();
  });

  test('Discover re-reads the cluster past the picker cache', async ({ page }) => {
    await openHarness(page);
    await page.getByRole('button', { name: 'Discover installed agents' }).click();

    await bodies(page, '/onboard/discover', 'POST');
    await expect(page.getByText('Discovered models: claude-sonnet-4-5, qwen3.8-flash')).toBeVisible();
  });

  test('the create form derives the harness from the answers it was given', async ({ page }) => {
    await openShell(page);
    await page.getByRole('button', { name: '+ New org' }).click();
    const form = page.locator('form.inline-form');

    await form.getByPlaceholder('Organisation name').fill('Northstar Labs');
    // The colon keeps these off the advanced checkbox, whose name also ends in "harness".
    await expect(form.getByLabel('Harness:')).toHaveValue('kagent');
    // The settled rows drive the defaults, and features only unlock once a model is chosen.
    await expect(form.getByLabel('Model:')).toHaveValue('mock');
    await expect(form.getByLabel('Tool approvals')).toBeDisabled();
    await form.getByLabel('Model:').selectOption('claude-sonnet-4-5');
    await form.getByLabel('Surface cards (A2UI)').check();
    await form.getByLabel('Tool approvals').check();
    await form.getByRole('button', { name: 'Create', exact: true }).click();

    const [sent] = await bodies(page, '/api/orgs', 'POST');
    expect(sent).toEqual({
      name: 'Northstar Labs',
      dedicatedPool: false,
      setup: { runtime: 'kagent', model: 'claude-sonnet-4-5', features: ['a2ui', 'hitl'] },
    });
    await expect(page.getByText('Derived kagent × claude-sonnet-4-5')).toBeVisible();
  });

  test('the create form refuses to derive from half an answer', async ({ page }) => {
    await openShell(page);
    await page.getByRole('button', { name: '+ New org' }).click();
    const form = page.locator('form.inline-form');

    await form.getByPlaceholder('Organisation name').fill('Northstar Labs');
    await form.getByLabel('Model:').selectOption('');
    await form.getByRole('button', { name: 'Create', exact: true }).click();

    await expect(form.getByText('Pick a harness and model')).toBeVisible();
    expect(await matching(page, '/api/orgs', 'POST')).toHaveLength(0);
  });

  test('a cluster without the shared tenant creates dedicated orgs only', async ({ page }) => {
    await openShell(page, 'shared=missing');
    await page.getByRole('button', { name: '+ New org' }).click();
    const form = page.locator('form.inline-form');
    const dedicated = form.getByLabel('Dedicated worker pool');

    await expect(dedicated).toBeChecked();
    await expect(dedicated).toBeDisabled();
    await expect(form.getByText('Dedicated worker pool — required on this cluster')).toBeVisible();
    await expect(form.getByText('No shared tenant on this cluster')).toBeVisible();

    await form.getByPlaceholder('Organisation name').fill('Northstar Labs');
    await form.getByRole('button', { name: 'Create', exact: true }).click();
    const [sent] = await bodies(page, '/api/orgs', 'POST');
    // What is sent matches the box that could not be unticked, so the route never sees a 409 ask.
    expect(sent).toMatchObject({ name: 'Northstar Labs', dedicatedPool: true });
  });

  test('a dead options endpoint still creates the whole catalog', async ({ page }) => {
    await openShell(page, 'options=fail');
    await page.getByRole('button', { name: '+ New org' }).click();
    const form = page.locator('form.inline-form');

    await expect(form.getByText('Loading harness options… creating the whole catalog')).toBeVisible();
    await expect(form.getByLabel('Loading harness options')).toBeChecked();
    await expect(form.getByLabel('Loading harness options')).toBeDisabled();

    await form.getByPlaceholder('Organisation name').fill('Northstar Labs');
    await form.getByRole('button', { name: 'Create', exact: true }).click();

    const [sent] = await bodies(page, '/api/orgs', 'POST');
    // No `setup` and no `agents`: a dead dropdown is no reason to block onboarding.
    expect(sent).toEqual({ name: 'Northstar Labs', dedicatedPool: false });
    await expect(page.getByText('Derived kagent ×')).toHaveCount(0);
  });
});
