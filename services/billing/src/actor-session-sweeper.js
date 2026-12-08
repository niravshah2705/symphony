'use strict';

const store = require('@software-factory/shared-core/store');
const log = require('@software-factory/shared-core/logger');
const { settleOrphans, toEpochSeconds, ORPHAN_GRACE_SECONDS } = require('@software-factory/shared-core/billing/substrate-session');
const { finishActorSession } = require('@software-factory/shared-core/billing/actor-sessions');
const { createActorMetrics } = require('@software-factory/shared-core/otel/actor-metrics');

const DEFAULT_METRICS_ATTEMPTS = 5;
const DEFAULT_MAX_SESSIONS = 200;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
}

async function sweepActorSessions(deps = {}) {
  const db = deps.store || store;
  const now = toEpochSeconds(deps.now ?? Date.now());
  const graceSeconds = Number(deps.graceSeconds ?? process.env.SUBSTRATE_ORPHAN_GRACE_SECONDS ?? ORPHAN_GRACE_SECONDS);
  if (now == null || !Number.isFinite(graceSeconds) || graceSeconds < 0) {
    throw new TypeError('actor sweeper requires a timestamp and nonnegative grace seconds');
  }
  const metrics = deps.metrics || createActorMetrics();
  const maxAttempts = positiveInt(deps.maxAttempts ?? process.env.ACTOR_METRICS_MAX_ATTEMPTS, DEFAULT_METRICS_ATTEMPTS);
  const maxSessions = positiveInt(deps.maxSessions ?? process.env.ACTOR_SWEEP_MAX_SESSIONS, DEFAULT_MAX_SESSIONS);
  const telemetryConfigured = metrics.configured !== false;
  const sessions = db.listActorSessions();
  // Collector caches can keep being scraped after a planner dies; only runner heartbeats prove liveness.
  const orphaned = sessions.flatMap((session) => settleOrphans(new Map([[session.id, session]]), {
    now, graceSeconds, lastSeenSecondsAgo: new Map([[session.agentId, Math.max(0, now - session.lastSeenAt)]]),
  }));
  // metricsSkipped is terminal, so a queue that cannot be drained does not grow forever.
  const retries = sessions.filter((s) => s.status === 'CLOSED' && !s.metricsSkipped && (!s.metered || !s.metricsExported));
  const processed = retries.slice(0, maxSessions);
  const result = {
    orphaned: orphaned.length, settled: 0, retried: processed.filter((s) => !s.metered).length,
    metricsRetried: processed.filter((s) => s.metered && !s.metricsExported).length,
    metricsPending: 0, metricsDropped: 0, deferred: retries.length - processed.length, failed: 0,
  };
  let droppedUnconfigured = 0;
  let droppedExhausted = 0;
  for (const session of [...orphaned, ...processed]) {
    try {
      const closed = finishActorSession(session.id, session.stoppedAt, {
        ...deps, closeReason: session.closeReason || 'orphan',
      });
      if (!session.metered) result.settled += 1;
      const attempts = (Number(session.metricsAttempts) || 0) + 1;
      const skipReason = telemetryConfigured ? '' : 'otel_endpoint_unset';
      const exhausted = attempts > maxAttempts ? 'export_attempts_exhausted' : '';
      if (skipReason || exhausted) {
        db.updateActorSession(session.id, { metricsSkipped: skipReason || exhausted });
        result.metricsDropped += 1;
        if (skipReason) droppedUnconfigured += 1; else droppedExhausted += 1;
      } else if (await metrics.emit(closed, now * 1000)) {
        db.updateActorSession(session.id, { metricsExported: true });
      } else {
        db.updateActorSession(session.id, { metricsAttempts: attempts });
        result.metricsPending += 1;
      }
    } catch {
      result.failed += 1;
      log.error('actor_session_settlement_failed', { sessionId: session.id });
    }
  }
  if (result.metricsDropped) {
    log.error('actor_session_metrics_dropped', {
      dropped: result.metricsDropped,
      ...(droppedUnconfigured ? {
        unconfigured: droppedUnconfigured, requiredEnv: 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      } : {}),
      ...(droppedExhausted ? { exhausted: droppedExhausted, maxAttempts } : {}),
    });
  }
  if (result.deferred) {
    log.warn('actor_session_sweep_backlog', { deferred: result.deferred, maxSessions });
  }
  return result;
}

module.exports = { sweepActorSessions };
