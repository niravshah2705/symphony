'use strict';

const { loadConfig, configErrors } = require('./config');
const db = require('./db');
const log = require('./log');
const reconcile = require('./reconcile');
const { createApp } = require('./app');

// Two entry points, one engine. `tick` is a single pass that exits, so a Cloud Run Job or a
// Cron Job can drive it; `serve` is the interval plus the operator routes. The distinction is the
// deployment-shape question fleet-local is itself undecided on (fleet-local/apps/control-plane/src/
// db/advisory.ts:11-14: rolling from interval timers to Jobs leaves two processes that both believe
// they are the sweeper), and the advisory lock in src/db.js is what makes the answer not matter —
// both shapes are safe, so either can be chosen without touching this file.

function boot(config) {
  // The boot report: names only, never values. What this prevents is an operator setting enforce
  // and discovering at the first block that a value was never set — the position packages/shared-core/
  // src/billing/gate.js:113-115 takes for the same reason.
  const errors = configErrors(config);
  log.info({
    event: 'boot',
    mode: config.mode,
    detect: config.detect,
    port: config.port,
    tickSeconds: config.tickSeconds,
    config_errors: errors,
  });
  // Off with a broken config is a service doing nothing, which is what it was told to do. Enforce
  // with a broken config is neither: it is an operator's billing decision that cannot be carried
  // out, so it must be loud. Partial configuration (LiteLLM reachable, Flexprice not) is refused on
  // the same grounds — a half-wired pass would read every wallet as `unknown` and quietly stop
  // enforcing, which looks identical from the outside to an org that paid.
  if (config.mode !== 'off' && errors.length) {
    log.error({ event: 'boot_refused', mode: config.mode, config_errors: errors });
    return false;
  }
  return true;
}

async function commandTick(config) {
  const report = await reconcile.runTick(config);
  await db.closePool();
  return report;
}

async function commandServe(config) {
  const app = createApp({ config });
  const server = app.listen(config.port, () => {
    log.info({ event: 'listening', port: config.port });
  });

  let busy = false;
  const timer = setInterval(async () => {
    // A tick that starts late is a tick that runs on the next interval: overlapping passes in one
    // process would be two writers moving the same team's metadata, and the advisory lock only
    // protects against the case where they are in different processes.
    if (busy) {
      log.warn({ event: 'tick_skipped', reason: 'in_process_tick_running' });
      return;
    }
    busy = true;
    try {
      await reconcile.runTick(config);
    } finally {
      busy = false;
    }
  }, Math.max(30, config.tickSeconds) * 1000);

  const shutdown = async () => {
    clearInterval(timer);
    // Deliberately no force-close of the server: an in-flight /admin/tick answer is the operator's
    // view of a pass that may be mid-write, and dropping it would leave them guessing.
    server.close();
    await db.closePool();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  return server;
}

async function main(argv) {
  const command = String(argv[0] || 'serve');
  const config = loadConfig();
  if (!boot(config)) {
    process.exitCode = 1;
    return;
  }
  if (command === 'tick') {
    const report = await commandTick(config);
    process.exitCode = report.action === 'applied' || report.action === 'shadow' || report.action === 'skipped' ? 0 : 1;
    return;
  }
  if (command === 'serve') {
    await commandServe(config);
    return;
  }
  log.error({ event: 'unknown_command', command });
  process.exitCode = 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    log.error({ event: 'fatal', err });
    process.exitCode = 1;
  });
}

module.exports = { boot, main, commandTick, commandServe };
