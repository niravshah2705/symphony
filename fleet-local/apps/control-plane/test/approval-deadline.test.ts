// The sweep's half of the approval deadline: what the rows are written with, and what the
// claim reads back. There is no database in this suite by design, so `pool.query` is
// replaced with a recorder — the statements themselves are what is under test, since the
// failure modes here are silent ones: a `SET` that forgets to clear a deadline leaves a
// running turn owed a denial, and a claim that is not `SKIP LOCKED` posts that denial twice
// on a two-replica BFF.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pool } from '../src/db/client.ts';
import {
  beginTurn,
  claimExpiredApprovals,
  pauseTurn,
  rearmApprovalDeadline,
  settleTurn,
} from '../src/db/sessions.ts';

interface Call {
  text: string;
  params: unknown[];
}

const calls: Call[] = [];
const realQuery = pool.query;
pool.query = ((text: string, params: unknown[] = []) => {
  calls.push({ text, params });
  return Promise.resolve({ rows: [], rowCount: 0 }) as never;
}) as never;
test.after(() => {
  pool.query = realQuery as never;
});

const compact = (text: string) => text.replace(/\s+/g, ' ').trim();
const sql = (index: number) => compact(calls[index]?.text ?? '');
const last = (): Call => {
  const call = calls.at(-1);
  assert.ok(call, 'no query was issued');
  return call;
};

async function record(run: () => Promise<unknown>): Promise<Call> {
  calls.length = 0;
  await run();
  return last();
}

test('a pause writes the deadline it promises the browser', async () => {
  const until = '2026-12-05T12:07:00.000Z';
  const call = await record(() => pauseTurn('session-1', 4, 'approve this?', until));
  assert.match(call.text, /SET status = 'awaiting_input'/);
  assert.equal(compact(call.text).includes('awaiting_until = $4'), true, sql(0));
  assert.deepEqual(call.params, ['session-1', 4, 'approve this?', until]);
  // A pause recorded before the deadline existed stays un-deadlined: the sweep skips it
  // rather than inventing a window nobody was shown.
  const bare = await record(() => pauseTurn('session-1', 0));
  assert.equal(bare.params[3], null);
});

// resume → the row runs again; settle/abandon → it is over. Either way the platform no
// longer owes an answer, and a leftover deadline would have the sweep deny a turn that is
// already in flight.
test('every transition out of the pause clears the deadline', async () => {
  for (const [name, run] of [
    ['beginTurn', () => beginTurn('session-1')],
    ['settleTurn', () => settleTurn('session-1', 2, 'completed', null)],
  ] as const) {
    const call = await record(run);
    assert.equal(compact(call.text).includes('awaiting_until = NULL'), true, `${name} must clear the deadline: ${call.text}`);
  }
});

test('the claim takes each expired row once, and owes it nothing afterwards', async () => {
  const now = new Date('2026-12-05T13:00:00.000Z');
  const call = await record(() => claimExpiredApprovals(now));
  const text = compact(call.text);
  assert.equal(text.includes('SET awaiting_until = NULL'), true, 'the claim must clear the row it takes');
  assert.equal(text.includes("status = 'awaiting_input'"), true);
  assert.equal(text.includes('awaiting_until IS NOT NULL'), true, 'a row with no deadline was never asked');
  assert.equal(text.includes('awaiting_until <= $1'), true);
  // The two clauses that make the claim safe to run from more than one replica, and bounded
  // so one pass cannot monopolise the interval.
  assert.equal(text.includes('FOR UPDATE SKIP LOCKED'), true);
  assert.equal(text.includes('LIMIT $2'), true);
  assert.deepEqual(call.params, [now, 20]);
  // The returned row is read for its deadline, so the column has to be in the projection.
  assert.equal(/RETURNING (.*)$/.exec(text)?.[1]?.includes('awaiting_until'), true);
});

// migrate() applies schema.sql on boot, so a missing column here is a runtime error in
// every statement above — and the only place it would surface is a deployed BFF.
test('the deadline the sweep reads is a column the schema ships', () => {
  const schema = readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /ALTER TABLE sessions ADD COLUMN IF NOT EXISTS awaiting_until timestamptz/);
  // The claim runs every interval, so it must not be a sequential scan of every session.
  assert.match(
    schema.replace(/\s+/g, ' '),
    /CREATE INDEX IF NOT EXISTS sessions_approval_deadline_idx ON sessions \(awaiting_until\) WHERE status = 'awaiting_input'/,
  );
});

// A transport failure is not a refusal: the row goes back to the queue with a deadline, and
// only while it is still paused.
test('re-arming hands the row to the next sweep without reviving a resumed one', async () => {
  const until = new Date('2026-12-05T14:00:00.000Z');
  const call = await record(() => rearmApprovalDeadline('session-1', until));
  assert.equal(compact(call.text).includes('SET awaiting_until = $2'), true);
  assert.equal(compact(call.text).includes("AND status = 'awaiting_input'"), true);
  assert.deepEqual(call.params, ['session-1', until]);
});
