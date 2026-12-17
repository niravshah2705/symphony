// Browser e2e for the tenant-qoder catan turn in the CopilotKit workspace chat: the agent answers
// "build me a Catan app" by rendering an a2ui-tools choice surface and then parks on an
// ask_user_request. The preview page mounts the same MessageList / A2uiSurfaces / InterruptCard
// that FleetChat renders, so what is proven here is the piece a wire test cannot reach — that the
// generated card is what a person actually clicks, that the MCP call behind it never shows up in
// the ledger, and that the answers the clicks produce carry the ids the resume needs.

import { test, expect } from '@playwright/test';

const PREVIEW = '/dev/workspace-preview.html';

// The card's output contract: [a2ui-action] tool=<bare name> event=<name> context=<json>.
const ACTION = /^\[a2ui-action\] tool=render_choices event=choice_submit context=\{"choice":\["classic"\]\}$/;

async function openCatanTurn(page) {
  await page.goto(`${PREVIEW}?state=catan`);
  await expect(page.locator('.aui-a2ui-tool .a2ui-chip').first()).toBeVisible();
}

test('the qoder a2ui surface renders as a clickable card, and the MCP call stays out of the ledger', async ({ page }) => {
  await openCatanTurn(page);

  await expect(page.locator('.aui-a2ui-tool')).toHaveCount(1);
  await expect(page.locator('.aui-a2ui-tool')).toContainText('How should the Catan board be laid out?');
  await expect(page.getByRole('button', { name: 'Classic 19-hex — Fixed resource ring, textbook start' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Randomized — Shuffled hexes each game' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send choice' })).toBeVisible();

  // What the run really called is an MCP binding (mcp__a2ui-tools__render_choices); the row, the
  // step chip, and the tool result are all hidden, so the tool name never reaches the page text.
  const body = await page.locator('body').innerText();
  expect(body).not.toContain('mcp__a2ui-tools__');
  expect(body).not.toContain('render_choices');
  expect(body).not.toContain('Rendered a choice card for the board layout.');
});

test('answering the surface card and the parked ask card sends the a2ui action and the ask_user_response', async ({ page }) => {
  await openCatanTurn(page);

  // (1) The render_choices surface: pick a chip, send it, and the card reports the single action
  // rather than offering a second one.
  await page.getByRole('button', { name: 'Classic 19-hex — Fixed resource ring, textbook start' }).click();
  await expect(page.getByRole('button', { name: 'Classic 19-hex — Fixed resource ring, textbook start' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Send choice' }).click();
  await expect(page.locator('.aui-a2ui-tool')).toContainText('Answer sent (choice_submit)');
  await expect.poll(() => page.evaluate(() => window.__fleetPreview?.actions ?? [])).toEqual([expect.stringMatching(ACTION)]);

  // (2) The park: the ask_user_request is a generated A2UI form too, and its answer is the typed
  // payload the harness accepts — keyed to the request id it parked on, not the interrupt id.
  const ask = page.locator('.aui-hitl-a2ui').last();
  await expect(ask.getByRole('button', { name: 'Classic 19-hex', exact: true })).toBeVisible();
  await ask.getByRole('button', { name: 'Classic 19-hex', exact: true }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();

  const [answer] = await page.evaluate(() => window.__fleetPreview?.answers ?? []);
  expect(answer).toBeTruthy();
  expect(answer.payload).toMatchObject({
    type: 'ask_user_response',
    id: 'toolu_ask_catan',
    answers: [{ answer: ['Classic 19-hex'] }],
  });
  expect(answer.text).toContain('Classic 19-hex');
  await expect(page.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
});

test('a run the platform refuses is reported with its code and what to cancel', async ({ page }) => {
  await page.goto(`${PREVIEW}?state=conflict`);
  const error = page.locator('body');
  await expect(error).toContainText('resource conflict: session has an active task');
  await expect(error).toContainText('the previous turn is still running');
  await expect(error).toContainText('(code: failed)');
});

// The A2UI renderer holds the surface ids it has been fed, so a card whose payload array is rebuilt
// on re-render used to answer with "Surface … already exists" instead of a form. Every pause state
// is checked for a live picker, which is what a person needs to answer.
for (const [state, control] of [
  ['interrupt', 'Send answer'],
  ['approval', 'Send decision'],
]) {
  test(`the ${state} pause renders its generated form`, async ({ page }) => {
    await page.goto(`${PREVIEW}?state=${state}`);
    await expect(page.getByRole('button', { name: control })).toBeVisible();
    await expect(page.locator('.aui-hitl-a2ui .a2ui-chip').first()).toBeVisible();
    await expect(page.locator('body')).not.toContainText('failed to render');
  });
}
