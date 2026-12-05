import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateCosts, defaultWindow } from '../src/costs/flexprice.ts';
import type { FlexpriceEvent } from '../src/clients/flexprice.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJ_A = '22222222-2222-4222-8222-222222222222';
const PROJ_B = '33333333-3333-4333-8333-333333333333';
const ALICE = 'aaaaaaaa-0000-4000-8000-000000000000';
const BOB = 'bbbbbbbb-0000-4000-8000-000000000000';
const window = defaultWindow(30);

function ev(eventName: string, properties: Record<string, string>): FlexpriceEvent {
  return {
    id: `ev-${Math.random()}`,
    event_name: eventName,
    external_customer_id: ORG,
    timestamp: new Date().toISOString(),
    properties,
  };
}

// The property names are the gateway callback's, not the outbox's: `token_credits` is the
// money carrier (100 = ₹1), `project_id`/`user_id` replace `raw_team`/`raw_user`, and
// `user_id` is the member UUID rather than the login.
const usage = [
  ev('ai.usage', { project_id: PROJ_A, user_id: ALICE, input_tokens: '100', output_tokens: '50', total_tokens: '150', token_credits: '200' }),
  ev('ai.usage', { project_id: PROJ_B, user_id: BOB, input_tokens: '200', output_tokens: '100', total_tokens: '300', token_credits: '500' }),
];
const compute = [
  ev('fleet.actor_compute', { project_id: PROJ_A, user_id: ALICE, duration_seconds: '120' }),
  ev('fleet.actor_compute', { project_id: PROJ_B, user_id: BOB, duration_seconds: '60' }),
];

test('aggregateCosts sums totals across projects and users', () => {
  const c = aggregateCosts(ORG, window, usage, compute);
  assert.equal(c.totals.inputTokens, 300);
  assert.equal(c.totals.outputTokens, 150);
  assert.equal(c.totals.totalTokens, 450);
  assert.equal(c.totals.credits, 700);
  assert.equal(c.totals.actorSeconds, 180);
});

test('aggregateCosts breaks down by project and user id', () => {
  const c = aggregateCosts(ORG, window, usage, compute);
  assert.equal(c.byProject[PROJ_A]?.totalTokens, 150);
  assert.equal(c.byProject[PROJ_B]?.inputTokens, 200);
  assert.equal(c.byUser[ALICE]?.outputTokens, 50);
  assert.equal(c.byUser[BOB]?.totalTokens, 300);
});

test('aggregateCosts rows carry per-project actor seconds', () => {
  const c = aggregateCosts(ORG, window, usage, compute);
  assert.equal(c.rows.length, 2);
  const a = c.rows.find((r) => r.projectId === PROJ_A);
  const b = c.rows.find((r) => r.projectId === PROJ_B);
  assert.equal(a?.actorSeconds, 120);
  assert.equal(a?.credits, 200);
  assert.equal(b?.actorSeconds, 60);
  assert.equal(b?.orgId, ORG);
});

test('aggregateCosts tolerates missing/blank numeric properties', () => {
  const c = aggregateCosts(ORG, window, [ev('ai.usage', { project_id: PROJ_A })], []);
  assert.equal(c.totals.totalTokens, 0);
  assert.equal(c.totals.credits, 0);
  assert.equal(c.byProject[PROJ_A]?.inputTokens, 0);
});

test('aggregateCosts counts untagged usage in totals but not breakdowns', () => {
  const c = aggregateCosts(ORG, window, [ev('ai.usage', { total_tokens: '10', token_credits: '1' })], []);
  assert.equal(c.totals.totalTokens, 10);
  assert.equal(c.totals.credits, 1);
  assert.deepEqual(c.byProject, {});
  assert.deepEqual(c.byUser, {});
  assert.equal(c.rows.length, 0);
});

test('aggregateCosts on empty input is all zeros', () => {
  const c = aggregateCosts(ORG, window, [], []);
  assert.equal(c.totals.actorSeconds, 0);
  assert.equal(c.totals.credits, 0);
  assert.deepEqual(c.rows, []);
});

// The rows a re-seeded database still holds: history written before the field was renamed.
// A reader that fell back to `reported_cost` would price a USD figure as credits, so the
// ONLY carrier is token_credits and a legacy row contributes nothing.
test('a pre-rename event contributes no credits', () => {
  const c = aggregateCosts(ORG, window, [
    ev('ai.usage', { project_id: PROJ_A, total_tokens: '150', reported_cost: '0.02' }),
  ], []);
  assert.equal(c.totals.credits, 0);
  assert.equal(c.totals.totalTokens, 150);
});
