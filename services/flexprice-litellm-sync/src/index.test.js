'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { boot, main } = require('./index');
const { loadConfig } = require('./config');

const FULL = {
  LITELLM_URL: 'http://litellm:4000',
  LITELLM_MASTER_KEY: 'sk-master-value',
  FLEXPRICE_API_URL: 'http://flexprice:8080',
  FLEXPRICE_API_KEY: 'fp-key-value',
  FLEET_DATABASE_URL: 'postgres://u:p@h:5432/fleet_control',
};

function captureStdout(t) {
  const lines = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  const exitCode = process.exitCode;
  t.after(() => {
    process.stdout.write = original;
    process.exitCode = exitCode;
  });
  return {
    lines: () => lines.map((l) => JSON.parse(l.trim())),
    events: () => lines.map((l) => JSON.parse(l.trim()).event),
  };
}

function withEnv(t, env) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('FLSYNC_') || ['LITELLM_URL', 'LITELLM_MASTER_KEY', 'FLEXPRICE_API_URL', 'FLEXPRICE_API_KEY', 'FLEET_DATABASE_URL'].includes(key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith('FLSYNC_')) delete process.env[key];
    Object.assign(process.env, saved);
  });
}

// The failure this pins is the expensive one: an operator sets FLSYNC_MODE=enforce, one value was
// never wired, and nothing says so until the first org goes broke.
test('boot refuses enforce with an incomplete config, naming what is missing', (t) => {
  const out = captureStdout(t);
  const ok = boot(loadConfig({ ...FULL, FLSYNC_MODE: 'enforce', FLEXPRICE_API_KEY: '' }));
  assert.equal(ok, false);
  assert.deepEqual(out.events(), ['boot', 'boot_refused']);
  assert.deepEqual(out.lines()[1].config_errors, ['flexprice_api_key', 'enforce_with_incomplete_config']);
  assert.equal(out.lines().join('').includes('sk-master-value'), false);
});

test('boot reports the resolved mode so a ConfigMap typo is visible in the log', (t) => {
  const out = captureStdout(t);
  assert.equal(boot(loadConfig({ ...FULL, FLSYNC_MODE: 'enfore' })), true);
  const line = out.lines()[0];
  assert.equal(line.mode, 'off');
  assert.deepEqual(line.config_errors, []);
});

// Off is the shipped default, and a pod that cannot reach anything must still answer /healthz and
// hold its routes for the operator: crashing here turns a no-op into an outage.
test('boot lets off come up unconfigured', (t) => {
  const out = captureStdout(t);
  assert.equal(boot(loadConfig({})), true);
  assert.deepEqual(out.events(), ['boot']);
});

test('a refused boot exits non-zero and never opens a socket', async (t) => {
  withEnv(t, { FLSYNC_MODE: 'enforce', FLEXPRICE_API_URL: '', LITELLM_URL: '' });
  const out = captureStdout(t);
  const original = globalThis.fetch;
  let dialed = false;
  globalThis.fetch = async () => { dialed = true; return { ok: true, status: 200, async text() { return '{}'; } }; };
  t.after(() => { globalThis.fetch = original; });
  await main(['serve']);
  assert.equal(process.exitCode, 1);
  assert.ok(out.events().includes('boot_refused'));
  assert.equal(dialed, false);
});

test('an unknown command is a usage error, not a crash', async (t) => {
  withEnv(t, { FLSYNC_MODE: 'off', ...FULL });
  captureStdout(t);
  await main(['frobnicate']);
  assert.equal(process.exitCode, 2);
});
