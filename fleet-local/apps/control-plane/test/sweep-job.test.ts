import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SWEEPS, main } from '../src/jobs/sweep.ts';

// The Cloud Run Jobs in deploy/gcp/terraform/fleet_bff_service.tf pass one of these keys as
// argv, and their names come from a variable an operator sets. A key that exists only on one
// side of that seam fails quietly: Terraform's check block refuses a name that isn't here, and
// a Job whose name isn't scheduled simply never bills (or never expires an approval).
test('the sweep entrypoint accepts exactly the three names Terraform is allowed to schedule', () => {
  assert.deepEqual(Object.keys(SWEEPS).sort(), ['approvals', 'metering', 'qoder-tokens']);
});

test('each sweep takes its own advisory lock, in the fleet namespace', () => {
  const locks = Object.values(SWEEPS).map((sweep) => sweep.lock);
  // One shared key would make two different sweeps skip each other: metering would report
  // "skipped: locked" whenever the approval tick happened to be running.
  assert.equal(new Set(locks).size, locks.length, 'locks must be one per sweep, not one per process');
  for (const lock of locks) {
    assert.ok(lock.startsWith('fleet:'), `${lock} must carry the fleet: prefix — fleet_control is shared`);
  }
});

// A bad argv must fail before the first pool.connect(): the Job retries once, so a name typo
// would otherwise show up as two database connections and a stack trace instead of one line
// that says which names are accepted.
test('an unknown or missing sweep name exits 1 without touching the database', async () => {
  const lines = withCapturedLogs();
  try {
    assert.equal(await main([]), 1, 'no argv is a refusal, not a run-everything default');
    assert.equal(await main(['nope']), 1);
    // Object.hasOwn, not truthiness: SWEEPS["constructor"] is an object but is not a sweep.
    assert.equal(await main(['constructor']), 1, 'an inherited key must not resolve to a sweep');
  } finally {
    lines.restore();
  }
  const reports = lines.logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(reports.length, 3);
  for (const report of reports) {
    assert.equal(report.msg, 'fleet_sweep_job', 'the metric filter counts on this one literal');
    assert.equal(report.level, 'error');
    assert.equal(report.failed, true);
  }
  // The message has to enumerate the accepted set: this is the only thing an operator sees in
  // the Job log, and `gcloud run jobs describe` will not explain the typo.
  for (const name of ['metering', 'approvals', 'qoder-tokens']) {
    assert.ok(String(reports[1]?.error).includes(name), 'the refusal names what it expected');
  }
});

function withCapturedLogs(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
  return { logs, restore: () => { console.log = original; } };
}
