import { realpathSync } from 'node:fs';
import { close } from '../db/client.ts';
import { withAdvisoryLock } from '../db/advisory.ts';
import { sweepOnce } from '../metering/sweeper.ts';
import { sweepApprovalTimeouts } from '../hitl/timeout.ts';
import { rotateQoderTokens } from '../credentials/qoderTokens.ts';
import { shutdownMetrics } from '../metering/otlp.ts';

// One sweep, once, then exit — the Cloud Run Job form of the three timers src/server.ts starts
// in `interval` mode. Terraform names this file in each Job's argv (deploy/gcp/terraform/
// fleet_bff_service.tf), and the three keys below are the same three names it validates.
//
// Why this is a separate entrypoint instead of a flag on the server: a Job container must
// terminate. Running the HTTP server and ticking once would hold the instance open until the
// task timeout, so a successful sweep would read as a hung Job.
//
// The advisory lock is the whole reason a scheduled sweep is safe to add while an interval
// revision may still be running (a rollout is not instantaneous, and a manual `gcloud run jobs
// run` is always available). A tick that finds the lock held exits 0 and reports skipped — the
// next tick covers it — because a late sweep is harmless while a double sweep bills twice.

// Each sweep returns its own unit (rows billed, sessions expired, rotated token records), so the
// map is typed to the shape the reporter normalises rather than to one shared return type.
type Sweep = { lock: string; run: () => Promise<unknown> };

export const SWEEPS: Record<string, Sweep> = {
  metering: { lock: 'fleet:job:metering', run: () => sweepOnce() },
  approvals: { lock: 'fleet:job:approvals', run: () => sweepApprovalTimeouts() },
  'qoder-tokens': { lock: 'fleet:job:qoder-tokens', run: () => rotateQoderTokens() },
};

// One JSON line per run: Cloud Logging parses it into jsonPayload, which is what a log-based
// metric or an alert filter counts. `skipped` and `failed` must be distinguishable from a
// sweep that found nothing, or a Job stuck on a refused database connection looks healthy.
function report(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ msg: 'fleet_sweep_job', level: fields.failed ? 'error' : 'info', ...fields }));
}

export async function main(argv: string[]): Promise<number> {
  const name = argv[0];
  // hasOwn rather than a truthiness test: SWEEPS["constructor"] is an object but not a sweep, and
  // the argv comes from a Job spec an operator can edit by hand.
  const sweep = name && Object.hasOwn(SWEEPS, name) ? SWEEPS[name] : undefined;
  if (!sweep) {
    report({ failed: true, error: `unknown sweep "${name ?? ''}"; expected ${Object.keys(SWEEPS).join('|')}` });
    return 1;
  }
  const started = Date.now();
  try {
    const outcome = await withAdvisoryLock(sweep.lock, sweep.run);
    if (!outcome.acquired) {
      report({ sweep: name, skipped: 'locked', ms: Date.now() - started });
      return 0;
    }
    const value = outcome.value;
    // The three sweeps return different units (rows billed, sessions expired, tokens rotated);
    // `count` normalises them for one alert on "a tick did nothing".
    const count = Array.isArray(value) ? value.length : Number(value) || 0;
    report({ sweep: name, count, ms: Date.now() - started });
    return 0;
  } catch (err) {
    report({ sweep: name, failed: true, error: err instanceof Error ? err.message : String(err), ms: Date.now() - started });
    return 1;
  }
}

// The Job container must exit, so the pool is ended on every path. A throw from main() is
// reported rather than printed as a Node stack: argv mistakes and lock failures both need to
// land in the same log shape the metric filter reads.
//
// Guarded by "was this file the one invoked", so the mapping above is importable by a test
// without touching a database: realpath comparison because Cloud Run invokes the built path.
const invokedDirectly = !!process.argv[1] && import.meta.filename === realpathSync(process.argv[1]);
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => Promise.all([shutdownMetrics().catch(() => undefined), close().catch(() => undefined)]).then(() => code))
    .then((code) => process.exit(code))
    .catch((err) => {
      report({ failed: true, error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
}
