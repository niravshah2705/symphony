'use strict';

const { scrub } = require('./config');

// One JSON line per event, the same reasoning as fleet-local/apps/control-plane/src/jobs/sweep.ts:
// 35-37 — Cloud Logging parses it into jsonPayload, which is what a log-based metric or an alert
// filter counts. It is also this service's ENTIRE audit record: the approved plan holds no tables of
// its own, so "what did the sync do and on what authority" has to be answerable from the log stream
// plus LiteLLM's own audit rows. That is why `skipped_unknown`, `skipped_foreign` and
// `skipped_inactive` are distinct outcomes rather than silence: a line that is absent is
// indistinguishable from a tick that never ran.
//
// Written to stdout only. Unlike shared-core's logger this appends no data/app.log, because a second
// file holding the same decision stream is the duplication the service exists to avoid.

// An Error is serialized as the reason plus where it happened — never its body. The upstream error
// body is text this service does not control, and in-cluster LiteLLM/Flexprice failures have a habit
// of quoting the configuration that broke (fleet-local/docs/TROUBLESHOOTING.md's T-04 is exactly that
// shape: an error message carrying a connection string). The path is host-free by construction
// (src/http.js:3-11), so what survives is: which endpoint, which status, which failure class.
function describeError(err) {
  if (err === undefined || err === null) return {};
  if (typeof err !== 'object') return { err: String(err) };
  const out = {
    name: err.name || 'Error',
    message: err.message ? String(err.message).slice(0, 200) : undefined,
    code: err.code,
  };
  if (err.status !== undefined) out.status = err.status;
  if (err.path) out.path = err.path;
  return { err: out };
}

function write(level, fields) {
  const { err, ...rest } = fields || {};
  const record = { service: 'flexprice-litellm-sync', level, time: new Date().toISOString(), ...scrub(rest), ...describeError(err) };
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

module.exports = {
  info: (fields) => write('info', fields),
  warn: (fields) => write('warn', fields),
  error: (fields) => write('error', fields),
  describeError,
};
