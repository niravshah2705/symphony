// Browser e2e for the parked-turn collapse: when a run stops on a decision card, the turn that
// stopped collapses to its head plus "Waiting for your decision", and nothing else. The detail it
// drops — the step trail, the tool table, the scratchpad, the narration that announced the dialog —
// is what a person was scrolling past to find the one question. /dev/workspace-preview.html is the
// right seam because it mounts the production MessageList and TurnLedger over the same fixture
// transcript a live run leaves behind, and drives `interrupts`/`surfaceOpen` the way FleetChat does,
// so the collapse is proven against the props that decide it rather than against a cluster.

import { test, expect } from '@playwright/test';

const PREVIEW = '/dev/workspace-preview.html';

test.describe('parked turn', () => {
  // A cold Vite dev server compiles this preview's whole module graph on the first real request,
  // which the project's 30s ceiling is not sized for. The ceiling costs a warm run nothing.
  test.describe.configure({ timeout: 90_000 });

  // The assistant turn, and the only article carrying that accent: collapsed and expanded are the
  // same element, so every assertion here is about what is inside it, not about what replaced it.
  const turn = (page) => page.locator('article.border-cobalt-accent');

  // Three parts of the expanded ledger, each from a different branch of TurnLedger: the tool table
  // summary, a finished reasoning disclosure, and the closing answer. If all three survive, the turn
  // was rendered; if all three are gone, it collapsed.
  const DETAIL = ['Tool calls', 'Thought for', 'two cycles stale'];

  async function openTurn(page, state) {
    // 'commit', not 'load': the compile belongs to the document, so waiting for the load event here
    // would be waiting for it inside `goto`. The assertion below waits for the same thing in a way a
    // warm page finishes instantly.
    await page.goto(`${PREVIEW}?state=${state}`, { waitUntil: 'commit' });
    await expect(turn(page)).toHaveCount(1, { timeout: 60_000 });
  }

  for (const state of ['interrupt', 'approval', 'restored']) {
    test(`a run parked on ${state} shows only its head and the waiting line`, async ({ page }) => {
      await openTurn(page, state);

      // The collapse keeps the head: whose turn this is and what it is blocked on.
      await expect(turn(page).getByText('Claude Sonnet 4.5')).toBeVisible();
      await expect(turn(page).getByText('Waiting for your decision')).toBeVisible();

      for (const detail of DETAIL) await expect(turn(page)).not.toContainText(detail);
      // Structurally, not just textually: a parked turn holds no disclosure and no table.
      await expect(turn(page).locator('details')).toHaveCount(0);
      await expect(turn(page).locator('table')).toHaveCount(0);

      // The card that replaced them is on screen, so the turn is silent because the decision is loud
      // — not because the transcript failed to render.
      await expect(page.locator('.aui-hitl-a2ui').first()).toBeVisible();
    });
  }

  test('the same turn shows its whole detail while nobody is waiting on it', async ({ page }) => {
    await openTurn(page, 'full');

    for (const detail of DETAIL) await expect(turn(page)).toContainText(detail);
    await expect(turn(page).locator('table')).toHaveCount(1);
    await expect(turn(page)).not.toContainText('Waiting for your decision');
  });

  test('a streaming turn is live but not parked, so it keeps its trail', async ({ page }) => {
    await openTurn(page, 'running');

    // `running` marks the in-flight tool row; only a card in the interrupts slot parks a turn. They
    // are different states and must not be confused for the same strip.
    await expect(turn(page).getByRole('cell', { name: 'Running' })).toBeVisible();
    await expect(turn(page).locator('table')).toHaveCount(1);
    await expect(turn(page)).not.toContainText('Waiting for your decision');
  });

  // The catan turn crosses into and out of the collapse from both directions, which is the only way
  // to see that `!surfaceOpen` and `interrupts !== null` are separate terms: the a2ui surface is an
  // unanswered card too, but it lives in its own slot, so the turn must stay readable until it is
  // answered — and only then collapse for the ask that follows it.
  test('an open a2ui surface holds the collapse off, and answering it lets the park collapse the turn', async ({ page }) => {
    await openTurn(page, 'catan');

    // Parked on an ask, with the surface card still unanswered: the turn is still showing its work.
    await expect(turn(page)).toContainText('The layout decides the tiles module, so I am asking before I write it.');
    await expect(turn(page)).not.toContainText('Waiting for your decision');

    await page.getByRole('button', { name: 'Classic 19-hex — Fixed resource ring, textbook start' }).click();
    await page.getByRole('button', { name: 'Send choice' }).click();
    await expect(page.locator('.aui-a2ui-tool')).toContainText('Answer sent (choice_submit)');

    // Same turn, same card still open below it — the surface leaving the screen is what collapsed it.
    await expect(turn(page).getByText('Waiting for your decision')).toBeVisible();
    await expect(turn(page)).not.toContainText('Tool calls');
    await expect(turn(page)).not.toContainText('The layout decides the tiles module');
    await expect(page.locator('.aui-hitl-a2ui').last().getByRole('button', { name: 'Classic 19-hex', exact: true })).toBeVisible();

    // Answer the ask and the run resumes, so the record is the reader's again.
    await page.locator('.aui-hitl-a2ui').last().getByRole('button', { name: 'Classic 19-hex', exact: true }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(turn(page)).toContainText('Tool calls');
    await expect(turn(page)).not.toContainText('Waiting for your decision');
  });
});
