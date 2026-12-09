'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadConfig, configErrors, isReady, isSecretKey, scrub, MODES,
} = require('./config');

const FULL = {
  LITELLM_URL: 'http://litellm.fleet-system.svc.cluster.local:4000',
  LITELLM_MASTER_KEY: 'sk-master-value',
  FLEXPRICE_API_URL: 'http://flexprice-api.fleet-system.svc.cluster.local:8080',
  FLEXPRICE_API_KEY: 'fp-key-value',
  FLEET_DATABASE_URL: 'postgres://user:pass@host:5432/fleet_control',
};

test('the mode list is the three documented values and nothing else', () => {
  assert.deepEqual(MODES, ['off', 'shadow', 'enforce']);
});

test('defaults are the inert ones', () => {
  const config = loadConfig({});
  assert.equal(config.mode, 'off');
  assert.equal(config.detect, 'alerts');
  assert.equal(config.port, 4060);
  assert.equal(config.tickSeconds, 300);
  assert.equal(config.flexprice.currency, 'INR');
  assert.ok(Number.isInteger(config.lockKey));
});

// The failure this pins: a ConfigMap typo in the one variable that decides whether the fleet's
// model keys get blocked. Defaulting UP would turn `FLSYNC_MODE=enforc` into an unattended
// enforcement run; throwing would crashloop the pod and take the operator routes down with it.
test('an unrecognised mode is off, never a crash and never an escalation', () => {
  assert.equal(loadConfig({ FLSYNC_MODE: 'enforc'}).mode, 'off');
  assert.equal(loadConfig({ FLSYNC_MODE: 'ENFORCE'}).mode, 'enforce');
  assert.equal(loadConfig({ FLSYNC_MODE: ' shadow '}).mode, 'shadow');
  assert.equal(loadConfig({ FLSYNC_MODE: ''}).mode, 'off');
  assert.equal(loadConfig({}).mode, 'off');
});

test('an unrecognised detect falls back to the cheap source, not the full scan', () => {
  assert.equal(loadConfig({ FLSYNC_DETECT: 'scan' }).detect, 'scan');
  assert.equal(loadConfig({ FLSYNC_DETECT: 'scn' }).detect, 'alerts');
});

test('non-numeric and non-positive numbers fall back instead of poisoning the tick', () => {
  const config = loadConfig({ FLSYNC_TICK_SECONDS: 'abc', FLSYNC_TIMEOUT_MS: '-5', FLSYNC_PORT: '0' });
  assert.equal(config.tickSeconds, 300);
  assert.equal(config.timeoutMs, 10_000);
  assert.equal(config.port, 4060);
});

test('trailing slashes are stripped from both upstream bases', () => {
  const config = loadConfig({ ...FULL, LITELLM_URL: 'http://l:4000///', FLEXPRICE_API_URL: 'http://f:8080/' });
  assert.equal(config.litellm.url, 'http://l:4000');
  assert.equal(config.flexprice.url, 'http://f:8080');
});

// The boot report exists so that "I set enforce" and "enforce is running" cannot differ quietly.
test('configErrors names what is missing and never what the value was', () => {
  const errors = configErrors(loadConfig({ LITELLM_MASTER_KEY: 'sk-leaked-value' }));
  assert.ok(errors.includes('litellm_url'));
  assert.ok(errors.includes('flexprice_api_key'));
  assert.ok(errors.includes('fleet_database_url'));
  assert.equal(errors.join(' ').includes('sk-leaked-value'), false);
});

test('enforce with an incomplete config is its own error', () => {
  const config = loadConfig({ ...FULL, FLSYNC_MODE: 'enforce' });
  assert.deepEqual(configErrors(config), []);
  assert.equal(isReady(config), true);
  const broken = loadConfig({ ...FULL, FLSYNC_MODE: 'enforce', FLEXPRICE_API_KEY: '' });
  assert.ok(configErrors(broken).includes('enforce_with_incomplete_config'));
  assert.equal(isReady(broken), false);
});

// The report is mode-independent — a missing LiteLLM URL is worth knowing about in shadow too — but
// only enforce turns an incomplete set into a refusal. Off with nothing configured is a service
// doing exactly what it was told, which index.js must not treat as a crash.
test('off with an incomplete config reports the gaps without refusing', () => {
  const config = loadConfig({ FLSYNC_MODE: 'off' });
  const errors = configErrors(config);
  assert.ok(errors.includes('litellm_url'));
  assert.equal(errors.includes('enforce_with_incomplete_config'), false);
  assert.equal(isReady(config), false);
});

test('the scrubber matches secret-shaped names loosely, the way shared-core does', () => {
  for (const key of ['accessToken', 'apiKey', 'api_key', 'masterSecret', 'password', 'Authorization', 'credential']) {
    assert.equal(isSecretKey(key), true, key);
  }
  for (const key of ['orgId', 'balance', 'state', 'url', 'reason']) {
    assert.equal(isSecretKey(key), false, key);
  }
});

// tokenCredits is the billing subunit. Without the exemption the balance that decides the block is
// masked to a bullet, and the audit record loses the one number anyone is asking for.
test('tokenCredits is a credit unit, not a credential', () => {
  assert.equal(isSecretKey('tokenCredits'), false);
  assert.equal(isSecretKey('token_credits'), false);
  assert.equal(scrub({ tokenCredits: 1200 }).tokenCredits, 1200);
  assert.equal(scrub({ tokenCredits: 'abc' }).tokenCredits, 'abc');
  assert.equal(isSecretKey('apiToken'), true);
});

test('scrub masks values, drops nulls, and bounds arrays', () => {
  const out = scrub({ apiKey: 'sk-live-abcdef', org: 'o1', missing: null, errors: new Array(200).fill('x') });
  assert.equal(out.apiKey, '••••');
  assert.equal(out.org, 'o1');
  assert.equal('missing' in out, false);
  assert.equal(out.errors.length, 50);
});

test('config is frozen, so a pass cannot discover that something rewrote its mode', () => {
  const config = loadConfig(FULL);
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.litellm), true);
});
