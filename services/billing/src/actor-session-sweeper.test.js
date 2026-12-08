'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sweepActorSessions } = require('./actor-session-sweeper');

function fixture(overrides = {}) {
  let row = {
    id: 'session-1', agentId: 'actor-1', orgId: 'org-1', tier: 'standard-1v1g',
    startedAt: 1794000000, lastSeenAt: 1794000090, hourlyRateTokenCredits: 0,
    status: 'RUNNING', metered: false, ...overrides,
  };
  const recorded = [];
  const emitted = [];
  return {
    now: 1794000400,
    store: {
      listActorSessions: () => [row],
      getActorSession: () => row,
      updateActorSession: (_id, patch) => {
        row = row.status === 'CLOSED' ? {
          ...row,
          metered: Boolean(row.metered || patch.metered),
          metricsExported: Boolean(row.metricsExported || patch.metricsExported),
          metricsSkipped: row.metricsSkipped || patch.metricsSkipped || '',
          metricsAttempts: Math.max(Number(row.metricsAttempts) || 0, Number(patch.metricsAttempts) || 0),
        }
          : { ...row, ...patch };
        return row;
      },
    },
    metrics: { emit: async (session) => { emitted.push(session); return true; } },
    recordActorUsage: (session) => recorded.push(session),
    recorded, emitted, row: () => row,
  };
}

test('planner crash closes at runner last-seen, not fresh scrape or sweep time', async () => {
  const deps = fixture();
  const result = await sweepActorSessions(deps);
  assert.equal(result.settled, 1);
  assert.equal(deps.row().stoppedAt, 1794000090);
  assert.equal(deps.row().durationSeconds, 90);
  assert.equal(deps.row().closeReason, 'orphan');
  assert.equal(deps.recorded[0].durationSeconds, 90);
  assert.equal(deps.emitted[0].status, 'CLOSED');
  const again = await sweepActorSessions({ ...deps, now: 1794009000 });
  assert.equal(again.settled, 0);
  assert.equal(deps.recorded.length, 1);
});

test('a still-heartbeating actor is never swept', async () => {
  const deps = fixture({ lastSeenAt: 1794000390 });
  assert.equal((await sweepActorSessions(deps)).orphaned, 0);
  assert.equal(deps.recorded.length, 0);
});

test('a young session without an observed heartbeat remains running', async () => {
  const deps = fixture({ startedAt: 1794000390, lastSeenAt: 1794000390 });
  assert.equal((await sweepActorSessions(deps)).settled, 0);
});

test('a failed close remains retryable and keeps its original duration', async () => {
  const deps = fixture();
  const first = await sweepActorSessions({ ...deps, recordActorUsage: () => { throw new Error('outbox outage'); } });
  assert.equal(first.failed, 1);
  assert.equal(deps.row().status, 'CLOSED');
  assert.equal(deps.row().metered, false);
  const second = await sweepActorSessions({ ...deps, now: 1794009999 });
  assert.equal(second.retried, 1);
  assert.equal(deps.recorded[0].durationSeconds, 90);
});

test('final telemetry retries independently after metering without billing again', async () => {
  const deps = fixture();
  const first = await sweepActorSessions({ ...deps, metrics: { emit: async () => false } });
  assert.equal(first.settled, 1);
  assert.equal(first.metricsPending, 1);
  assert.equal(deps.row().metered, true);
  assert.equal(Boolean(deps.row().metricsExported), false);
  const second = await sweepActorSessions(deps);
  assert.equal(second.settled, 0);
  assert.equal(second.metricsRetried, 1);
  assert.equal(deps.row().metricsExported, true);
  assert.equal(deps.recorded.length, 1);
  assert.equal((await sweepActorSessions(deps)).metricsRetried, 0);
});

test('clock skew never produces a credit or sweeps a future heartbeat', async () => {
  const deps = fixture({ lastSeenAt: 1794000500 });
  assert.equal((await sweepActorSessions(deps)).settled, 0);
});

test('invalid grace or clock is refused, not an immediate mass close', async () => {
  for (const graceSeconds of [-1, NaN, 'bad']) {
    await assert.rejects(sweepActorSessions({ ...fixture(), graceSeconds }), TypeError);
  }
  await assert.rejects(sweepActorSessions({ ...fixture(), now: 'bad' }), TypeError);
});

test('an unconfigured OTLP endpoint skips once and still books the money', async () => {
  const deps = fixture();
  const emits = [];
  const first = await sweepActorSessions({
    ...deps,
    metrics: { configured: false, emit: async (session) => { emits.push(session); return false; } },
  });
  assert.equal(first.settled, 1);
  assert.equal(deps.recorded.length, 1);
  assert.deepEqual(emits, []);
  assert.equal(first.metricsPending, 0);
  assert.equal(first.metricsDropped, 1);
  assert.equal(deps.row().metricsSkipped, 'otel_endpoint_unset');
  assert.equal(Boolean(deps.row().metricsExported), false);
  const second = await sweepActorSessions(deps);
  assert.equal(second.metricsRetried, 0);
  assert.equal(second.metricsDropped, 0);
  assert.equal(second.deferred, 0);
  assert.equal(deps.recorded.length, 1);
});

test('a flapping endpoint caps retries and drains the queue instead of retrying forever', async () => {
  const deps = fixture();
  let emits = 0;
  const metrics = { configured: true, emit: async () => { emits += 1; return false; } };
  for (const now of [1794000400, 1794000700, 1794001000, 1794001300, 1794001600, 1794001900]) {
    const result = await sweepActorSessions({ ...deps, now, metrics, maxAttempts: 5 });
    assert.ok(result.metricsPending + result.metricsDropped >= 1);
  }
  assert.equal(emits, 5);
  assert.equal(deps.row().metricsAttempts, 5);
  assert.equal(deps.row().metricsSkipped, 'export_attempts_exhausted');
  const drained = await sweepActorSessions({ ...deps, now: 1794009999, metrics });
  assert.equal(drained.retried, 0);
  assert.equal(drained.metricsRetried, 0);
  assert.equal(drained.metricsPending, 0);
  assert.equal(drained.metricsDropped, 0);
});

test('backlog beyond the per-tick cap is deferred and picked up next tick', async () => {
  const rows = [0, 1, 2, 3, 4].map((index) => ({
    id: `session-${index}`, agentId: `actor-${index}`, orgId: 'org-1', tier: 'standard-1v1g',
    startedAt: 1794000000, lastSeenAt: 1794000090, stoppedAt: 1794000090, durationSeconds: 90,
    hourlyRateTokenCredits: 0, status: 'CLOSED', metered: true, metricsExported: false,
  }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const sweep = (maxSessions) => sweepActorSessions({
    now: 1794000400,
    maxSessions,
    metrics: { configured: true, emit: async () => true },
    store: {
      listActorSessions: () => [...byId.values()],
      getActorSession: (id) => byId.get(id),
      updateActorSession: (id, patch) => {
        const row = byId.get(id);
        Object.assign(row, patch);
        return row;
      },
    },
  });
  const first = await sweep(2);
  assert.equal(first.metricsRetried, 2);
  assert.equal(first.deferred, 3);
  assert.equal([...byId.values()].filter((row) => !row.metricsExported).length, 3);
  const second = await sweep(2);
  assert.equal(second.metricsRetried, 2);
  assert.equal(second.deferred, 1);
  const third = await sweep(2);
  assert.equal(third.metricsRetried, 1);
  assert.equal(third.deferred, 0);
  assert.equal([...byId.values()].filter((row) => !row.metricsExported).length, 0);
});
