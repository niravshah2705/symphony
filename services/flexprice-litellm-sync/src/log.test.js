'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const log = require('./log');
const { HttpError } = require('./http');

function capture(t) {
  const lines = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  t.after(() => { process.stdout.write = original; });
  return () => lines.map((l) => JSON.parse(l.trim()));
}

test('one JSON line per event, with the fields a log-based metric counts on', (t) => {
  const read = capture(t);
  log.info({ event: 'tick', mode: 'enforce', blocked: 2, unblocked: 1 });
  const [line] = read();
  assert.equal(line.service, 'flexprice-litellm-sync');
  assert.equal(line.level, 'info');
  assert.equal(line.event, 'tick');
  assert.equal(line.blocked, 2);
  assert.ok(!Number.isNaN(Date.parse(line.time)), 'time parses, so Cloud Logging indexes the line');
});

test('the three levels are the three the alert filters will use', (t) => {
  const read = capture(t);
  log.info({ event: 'a' });
  log.warn({ event: 'b' });
  log.error({ event: 'c' });
  assert.deepEqual(read().map((l) => [l.level, l.event]), [['info', 'a'], ['warn', 'b'], ['error', 'c']]);
});

// This stream is the audit record: a skipped decision has to be as visible as a taken one, or
// "the sync found nothing" and "the sync could not ask" look identical after the fact.
test('a skip is a line, not silence', (t) => {
  const read = capture(t);
  log.warn({ event: 'skipped_unknown', org: 'org-1', why: 'unreachable' });
  log.info({ event: 'skipped_foreign', team: 'proj-1' });
  log.info({ event: 'skipped_inactive', org: 'org-1', status: 'disabled' });
  assert.deepEqual(read().map((l) => l.event), ['skipped_unknown', 'skipped_foreign', 'skipped_inactive']);
});

test('secret-shaped field names are masked in the line', (t) => {
  const read = capture(t);
  log.info({ event: 'x', accessToken: 'opaque-value', apiKey: 'k', credential: 'c', org: 'o1' });
  const [line] = read();
  assert.equal(line.accessToken, '••••');
  assert.equal(line.apiKey, '••••');
  assert.equal(line.credential, '••••');
  assert.equal(JSON.stringify(line).includes('opaque-value'), false);
  assert.equal(line.org, 'o1');
});

// The balance is the number a human asks for after a block. Masking it because the field name
// contains "token" would leave the audit record unable to answer its own question.
test('tokenCredits survives as a number', (t) => {
  const read = capture(t);
  log.info({ event: 'wallet', balance: 0, tokenCredits: 1200 });
  const [line] = read();
  assert.equal(line.tokenCredits, 1200);
  assert.equal(line.balance, 0);
});

// An upstream error body is text this service does not control, and in-cluster failures quote the
// configuration that broke. The decision stream ships to Cloud Logging, so it must not carry it.
test('an error is reduced to its class, never its body', (t) => {
  const read = capture(t);
  const leaky = new HttpError(503, '/team/list', 'dial postgres://fleet_admin:S3cr3t@10.4.0.9:5432 failed');
  log.error({ event: 'tick_failed', err: leaky });
  const [line] = read();
  assert.equal(line.err.name, 'HttpError');
  assert.equal(line.err.status, 503);
  assert.equal(line.err.path, '/team/list');
  assert.equal(JSON.stringify(line).includes('S3cr3t'), false);
  // The message is host-free at the source (src/http.js), so it is safe to keep for triage.
  assert.equal(line.err.message, '/team/list -> 503');
});

test('a transport error keeps its code and loses nothing else', (t) => {
  const read = capture(t);
  log.error({ event: 'x', err: Object.assign(new Error('connect ECONNREFUSED 10.4.0.9:4000'), { code: 'ECONNREFUSED' }) });
  const [line] = read();
  assert.equal(line.err.code, 'ECONNREFUSED');
  assert.equal(line.err.name, 'Error');
});

test('a missing err field adds nothing at all', (t) => {
  const read = capture(t);
  log.info({ event: 'tick', blocked: 0 });
  assert.equal('err' in read()[0], false);
});

test('a long message is bounded so one bad line cannot fill the log', (t) => {
  const read = capture(t);
  log.error({ event: 'x', err: new Error('E'.repeat(5000)) });
  assert.ok(read()[0].err.message.length <= 200);
});
