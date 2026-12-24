'use strict';

const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

// CONTEXT_TELEMETRY is read once, at config module load, and CONFIG is frozen — so
// each deployment shape is asserted in its own subprocess (the same pattern as
// llm-gateway.test.js / egress-wiring.test.js). This section decides how much new
// ingest a deployment gets, so "off is normal" and "the allowlist actually filters"
// both have to be provable rather than assumed.
const DUMP = `
const { CONFIG } = require('./src/config');
const { contextTelemetryEnabled } = require('./src/agent/run-context');
console.log(JSON.stringify({
  section: CONFIG.CONTEXT_TELEMETRY,
  orgA: contextTelemetryEnabled({ orgId: 'org-a' }),
  orgB: contextTelemetryEnabled({ orgId: 'org-b' }),
  noOrg: contextTelemetryEnabled({}),
}));
`;

function withEnv(env) {
  const out = execFileSync(process.execPath, ['-e', DUMP], {
    cwd: path.resolve(__dirname, '..', '..'),
    env: {
      ...process.env,
      CONTEXT_TELEMETRY_ENABLED: '',
      CONTEXT_TELEMETRY_MAX_TURN_SPANS: '',
      CONTEXT_TELEMETRY_ORG_ALLOWLIST: '',
      ...env,
    },
    encoding: 'utf8',
    // The typo case exits non-zero, and its stack would otherwise be dumped into
    // every test run's output. execFileSync still puts stderr in error.message.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim());
}

test('an unconfigured deployment collects nothing and bounds spans at 24', () => {
  const r = withEnv({});

  assert.equal(r.section.enabled, false, 'a merge must not turn on new ingest by itself');
  assert.equal(r.section.maxTurnSpans, 24);
  assert.deepEqual(r.section.orgAllowlist, []);
  assert.equal(r.orgA, false, 'the gate refuses even with an org');
});

test('the boolean follows the repo-wide vocabulary, and a typo refuses to load', () => {
  for (const value of ['true', 'TRUE', ' true ', '1', 'yes', 'on']) {
    assert.equal(withEnv({ CONTEXT_TELEMETRY_ENABLED: value }).orgA, true, `${JSON.stringify(value)} enables`);
  }
  for (const value of ['', 'false', 'FALSE', '0', 'no', 'off']) {
    assert.equal(withEnv({ CONTEXT_TELEMETRY_ENABLED: value }).orgA, false, `${JSON.stringify(value)} does not enable`);
  }

  // boolEnv throws rather than guessing, so `ENABLED=ture` is a boot failure an
  // operator sees, not a silent no-op that leaves the panel empty forever.
  assert.throws(
    () => withEnv({ CONTEXT_TELEMETRY_ENABLED: 'ture' }),
    /CONTEXT_TELEMETRY_ENABLED must be a boolean/,
    'a misspelling fails loudly'
  );
});

test('an empty allowlist means every org, and a listed one means only that org', () => {
  const open = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true' });
  assert.equal(open.orgA, true);
  assert.equal(open.orgB, true, 'no allowlist is the whole fleet, not nobody');

  const scoped = withEnv({ CONTEXT_TELEMETRY_ENABLED: 'true', CONTEXT_TELEMETRY_ORG_ALLOWLIST: ' org-a , org-x ' });
  assert.equal(scoped.orgA, true);
  assert.equal(scoped.orgB, false, 'a tenant that has not been enabled produces unchanged traces');
  assert.deepEqual(scoped.section.orgAllowlist, ['org-a', 'org-x'], 'the list is trimmed, not padded');

  assert.equal(scoped.noOrg, false, 'a run with no org cannot be attributed later, so it is not collected');
});

test('the span ceiling survives junk without falling to zero', () => {
  // 0 spans would mean the gate is on and nothing is written — the worst of both.
  assert.equal(withEnv({ CONTEXT_TELEMETRY_MAX_TURN_SPANS: '40' }).section.maxTurnSpans, 40);
  assert.equal(withEnv({ CONTEXT_TELEMETRY_MAX_TURN_SPANS: '0' }).section.maxTurnSpans, 24);
  assert.equal(withEnv({ CONTEXT_TELEMETRY_MAX_TURN_SPANS: 'ten' }).section.maxTurnSpans, 24);
  assert.equal(withEnv({ CONTEXT_TELEMETRY_MAX_TURN_SPANS: '-5' }).section.maxTurnSpans, 1);
  assert.equal(withEnv({ CONTEXT_TELEMETRY_MAX_TURN_SPANS: '7.6' }).section.maxTurnSpans, 8);
});
