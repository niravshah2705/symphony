import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.ts';

// The gateway accrues `spend` AFTER `litellm_settings.cost_margin_config`
// (proxy/spend_tracking/spend_tracking_utils.py:851 writes the post-margin
// `response_cost`), and it compares that number to `max_budget` directly. So a
// `max_budget` written in dollars caps spend at 1/100 of the intended amount: every
// tenant 429s inside an hour and it reads as a model failure. These two numbers are
// the only thing standing between the rename and that bug.
const OLD_USD_CAP = 20;

test('the project budget is a credit figure, valued at the cap it enforced before markup', () => {
  assert.equal(config.defaultProjectBudgetCredits, OLD_USD_CAP * 100);
});

test('the opening wallet grant is credits and stays the rupee amount it always granted', () => {
  // A top-up goes to the Flexprice wallet, which has always been INR: re-basing this by
  // ×100 would hand every new org 87x the free credit. It was misnamed `Usd`, nothing more.
  assert.equal(config.defaultOrgTopupCredits, 50);
  assert.notEqual(config.defaultOrgTopupCredits, config.defaultProjectBudgetCredits);
});

test('the deployed ConfigMap names the unit and agrees with the code default', () => {
  const cm = readFileSync(fileURLToPath(new URL('../../../deploy/bff/configmap.yaml', import.meta.url)), 'utf8');
  const env = (name: string): string | undefined => cm.match(new RegExp(`^\\s*${name}:\\s*"?([0-9]+)"?`, 'm'))?.[1];
  assert.equal(env('DEFAULT_PROJECT_BUDGET_CREDITS'), String(config.defaultProjectBudgetCredits));
  assert.equal(env('DEFAULT_ORG_TOPUP_CREDITS'), String(config.defaultOrgTopupCredits));
  // The pre-rename names must be gone, not shadowed: an env the code no longer reads
  // still sits in the ConfigMap looking like the deployed cap.
  assert.equal(env('DEFAULT_PROJECT_BUDGET_USD'), undefined);
  assert.equal(env('DEFAULT_ORG_BUDGET_USD'), undefined);
});
