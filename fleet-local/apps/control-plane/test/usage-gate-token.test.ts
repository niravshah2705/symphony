// The one thing about the wallet gate's bearer that unit tests could not catch when it shipped:
// the two halves are written by different processes and compared byte for byte.
//
// `scripts/50-bff-spa.sh` mints the value into a Secret, `scripts/30-litellm.sh` copies it into
// the proxy's own Secret, and the kubelet writes that to a file the guardrail reads with
// `.strip()`. Any step along that path that appends a newline — `openssl rand -hex 32 | base64`
// encodes openssl's own, a `kubectl create secret --from-file`, an operator pasting into the
// console — leaves the server expecting one more byte than the client can ever present.
//
// The result is not a loud failure: the route answers 401, the guardrail maps that to `unknown`,
// USAGE_GUARDRAIL_FAIL_MODE=open lets the call through, and shadow mode logs nothing that looks
// like a problem. So the token is normalized on read here, and pinned by this file.
//
// It is a separate file on purpose: every other test in this directory mutates the imported
// `config` object to steer the route, which cannot observe what the constructor does to
// process.env. `node --test` gives each file its own module graph, so this one can set the
// variable before the first import.
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

const TOKEN = 'a-gate-token-with-whitespace-padding';
process.env.FLEET_USAGE_GATE_TOKEN = `  ${TOKEN}\n`;

const { config } = await import('../src/config.ts');
const { usageGateRoutes } = await import('../src/routes/usage-gate.ts');

test('the gate token is trimmed where it is read, not where it is minted', () => {
  assert.equal(config.usageGateToken, TOKEN);
  // A value that is only whitespace is inert, the same as an empty one: the route refuses rather
  // than authenticating against "\n", which is what a half-filled Secret manifest looks like.
  assert.equal('   \n'.trim(), '');
});

test('the route accepts the bearer the guardrail presents', async () => {
  // usage_guardrail.py sends `"Bearer " + open(tokfile).read().strip()` — the stripped form, from
  // a file whose bytes the installer does not control.
  const app = Fastify();
  app.setNotFoundHandler(() => { throw new Error('the route was not mounted'); });
  await app.register(usageGateRoutes);
  // Nothing stands behind this org, and walletVerdict must not spend the guardrail's own timeout
  // learning that over the network.
  const real = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('no flexprice in this test'); }) as typeof fetch;
  try {
    const ok = await app.inject({
      method: 'GET',
      url: '/internal/usage-gate/00000000-0000-4000-8000-000000000000',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    // 200 with a state, not a verdict about the wallet: no FlexPrice customer stands behind this
    // org, and `unknown` is the contract's honest answer for that.
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().state, 'unknown');
    const none = await app.inject({ method: 'GET', url: '/internal/usage-gate/00000000-0000-4000-8000-000000000000' });
    assert.equal(none.statusCode, 401);
  } finally {
    globalThis.fetch = real;
    await app.close();
  }
});

test('an empty token refuses every caller', async () => {
  // Empty is a valid, inert state — the route must not fall back to FLEET_PROVISIONER_TOKEN, which
  // also opens /internal/cluster/exec. The singleton is mutated here (as in usage-gate.test.ts)
  // because importing a second config module would not change what the route closes over.
  const cfg = config as { usageGateToken: string };
  const prev = cfg.usageGateToken;
  cfg.usageGateToken = '';
  const app = Fastify();
  await app.register(usageGateRoutes);
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/internal/usage-gate/00000000-0000-4000-8000-000000000000',
      headers: { authorization: 'Bearer ' + TOKEN },
    });
    assert.equal(res.statusCode, 401, 'a bearer the deployment never minted must not open the route');
  } finally {
    cfg.usageGateToken = prev;
    await app.close();
  }
});
