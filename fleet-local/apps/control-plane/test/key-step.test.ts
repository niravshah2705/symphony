import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { config } from '../src/config.ts';
import { litellmHarnessKey, keyAlias } from '../src/onboarding/names.ts';
import { ensureHarnessKeys, keyStep } from '../src/onboarding/steps/key.ts';
import { litellmKeyedRuntimes } from '@fleet-local/shared';
import { withFakeCluster } from './fake-cluster.ts';
import type { StepContext } from '../src/onboarding/machine.ts';

// Same stub shape as test/plan-step.test.ts: every POST /key/generate records its body and
// returns a fresh sk- value, so the recorded calls show exactly which keys a run minted.
interface Mint {
  key_alias: string;
  team_id: string;
  metadata?: Record<string, string>;
}
function stubKeyMints(t: TestContext): Mint[] {
  const mints: Mint[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname !== '/key/generate') throw new Error(`unexpected fetch: ${u.pathname}`);
    const body = JSON.parse(String(init?.body)) as Mint;
    mints.push(body);
    return new Response(JSON.stringify({ key: `sk-harness-${mints.length}` }), { status: 200 });
  }) as typeof fetch;
  return mints;
}

const shared = { orgId: '60c90971-1a2b-4c3d-8e7f-001122334455', projectId: 'proj-1' };
const budget = { max_budget: 2000, budget_duration: '30d' };
const b64 = (v: string) => Buffer.from(v).toString('base64');

test('ensureHarnessKeys mints one key per runtime, tagged with its harness', async (t) => {
  const mints = stubKeyMints(t);
  const runtimes = ['kagent', 'claude', 'opencode'];
  let result!: Awaited<ReturnType<typeof ensureHarnessKeys>>;
  await withFakeCluster(t, {}, async () => {
    result = await ensureHarnessKeys({
      ...shared,
      namespace: 'tenant-common',
      secretName: 'secrets-litellm',
      runtimes,
      budget,
      models: ['nemotron'],
      secretExists: true,
    });
  });
  assert.deepEqual(
    mints.map((m) => m.metadata?.fleet_harness),
    runtimes,
    'each mint carries the runtime token fleet_identity.py reads as `harness`',
  );
  assert.deepEqual(mints.map((m) => m.key_alias), runtimes.map((r) => keyAlias(shared.orgId, shared.projectId, r)));
  assert.deepEqual(result.created, runtimes.map(litellmHarnessKey));
  assert.deepEqual(result.secretKeys, Object.fromEntries(runtimes.map((r) => [r, litellmHarnessKey(r)])));
});

// The bare `key` is the whole Secret's history: a rerun over a tenant that already has every
// harness key must not mint, and must not even touch the cluster — otherwise a retried
// onboarding silently rotates the credential an in-flight agent is authenticating with.
test('ensureHarnessKeys is idempotent: a present key is never re-minted', async (t) => {
  const mints = stubKeyMints(t);
  const runtimes = ['kagent', 'claude'];
  const existingData = { key: b64('sk-old'), 'key-kagent': b64('sk-kagent'), 'key-claude': b64('sk-claude') };
  let result!: Awaited<ReturnType<typeof ensureHarnessKeys>>;
  await withFakeCluster(t, {}, async () => {
    result = await ensureHarnessKeys({
      ...shared,
      namespace: 'tenant-common',
      secretName: 'secrets-litellm',
      runtimes,
      budget,
      models: ['nemotron'],
      existingData,
      secretExists: true,
    });
  });
  assert.deepEqual(mints, []);
  assert.deepEqual(result.created, []);
});

// A partially-failed run converges: only the missing key is minted, and the patch carries only
// that key — merge-patch, so an unrelated data key (QODER_PAT) is untouched either way.
test('ensureHarnessKeys mints only the missing key of a partial set', async (t) => {
  const mints = stubKeyMints(t);
  let result!: Awaited<ReturnType<typeof ensureHarnessKeys>>;
  await withFakeCluster(t, {}, async () => {
    result = await ensureHarnessKeys({
      ...shared,
      namespace: 'tenant-common',
      secretName: 'secrets-litellm',
      runtimes: ['kagent', 'claude', 'codex'],
      budget,
      models: ['nemotron'],
      existingData: { 'key-kagent': b64('sk-kagent') },
      secretExists: true,
    });
  });
  assert.deepEqual(mints.map((m) => m.key_alias), [
    keyAlias(shared.orgId, shared.projectId, 'claude'),
    keyAlias(shared.orgId, shared.projectId, 'codex'),
  ]);
  assert.deepEqual(result.created, ['key-claude', 'key-codex']);
});

// The create-vs-patch branch is the credential-safety contract: applyManifest over an
// existing Secret deletes every data key the manifest omits (apply_ref_check /
// credentials/qoderTokens depend on MEMORY_GUARD_TOKEN and QODER_* surviving).
test('ensureHarnessKeys patches an existing Secret and applies a manifest only when creating', async (t) => {
  stubKeyMints(t);
  const patch = await withFakeCluster(t, {}, async () => {
    await ensureHarnessKeys({
      ...shared,
      namespace: 'tenant-common',
      secretName: 'secrets-litellm',
      runtimes: ['claude'],
      budget,
      models: ['nemotron'],
      secretExists: true,
    });
  });
  assert.ok(patch.commands.some((line) => line.startsWith('kubectl patch secret secrets-litellm')));
  assert.deepEqual(patch.applied, [], 'a merge patch, never a whole-object apply over a live Secret');

  const fresh = await withFakeCluster(t, {}, async () => {
    await ensureHarnessKeys({
      ...shared,
      namespace: 'org-aaa',
      secretName: 'secrets-litellm-aaa',
      runtimes: ['kagent', 'claude'],
      budget,
      models: ['nemotron'],
      secretExists: false,
    });
  });
  assert.equal(fresh.commands.some((line) => line.startsWith('kubectl patch')), false);
  // The shim logs `kubectl apply -f -` stdin line by line, so reassemble before matching.
  const manifest = fresh.applied.join('\n');
  assert.match(manifest, /name: secrets-litellm-aaa/);
  assert.match(manifest, new RegExp(`fleet.local/org-id: ${shared.orgId}`));
  assert.match(manifest, /key-kagent: /);
  assert.match(manifest, /key-claude: /);
});

// A mint that answers without a key must not become an empty Secret key: the renderer would
// still point the agent's secretRef at it and the harness would boot with an empty Bearer.
test('ensureHarnessKeys refuses to record a mint that returned no key', async (t) => {
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async () => new Response(JSON.stringify({ key: '' }), { status: 200 })) as typeof fetch;
  await withFakeCluster(t, {}, async () => {
    await assert.rejects(
      ensureHarnessKeys({
        ...shared,
        namespace: 'tenant-common',
        secretName: 'secrets-litellm',
        runtimes: ['kagent'],
        budget,
        models: ['nemotron'],
        secretExists: true,
      }),
      /returned no key/,
    );
  });
});

// The echo check is the mint-time half of the attribution contract: a LiteLLM that accepts
// the metadata but drops fleet_harness is exactly the silent billing gap this change exists
// to close, so an echoed-metadata mint without the tag must fail loudly.
test('ensureHarnessKeys rejects a mint whose echoed metadata lost fleet_harness', async (t) => {
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ key: 'sk-x', metadata: { fleet_org: shared.orgId } }), { status: 200 })) as typeof fetch;
  await withFakeCluster(t, {}, async () => {
    await assert.rejects(
      ensureHarnessKeys({
        ...shared,
        namespace: 'tenant-common',
        secretName: 'secrets-litellm',
        runtimes: ['claude'],
        budget,
        models: ['nemotron'],
        secretExists: true,
      }),
      /without fleet_harness=claude/,
    );
  });
});

// Step-level wiring: a fresh tenant gets the bare legacy key plus one per keyed runtime, the
// deployment catalog's set (not the org's), and the step result names every rendered secretKey.
test('keyStep mints the bare key and the whole keyed-runtime family for a fresh tenant', async (t) => {
  const mints = stubKeyMints(t);
  const runtimes = litellmKeyedRuntimes(config.modelCatalog);
  assert.ok(runtimes.length >= 3, 'the default catalog must key kagent, claude and codex');
  const ctx = {
    orgId: shared.orgId,
    orgSlug: shared.orgId,
    userId: 'user-1',
    userEmail: 'nirav@example.com',
    dedicatedPool: false,
    results: { project: { projectId: shared.projectId, slug: 'default' } },
  } as unknown as StepContext;
  const world = await withFakeCluster(t, {}, async () => {
    const result = (await keyStep(ctx)) as Record<string, unknown>;
    assert.deepEqual(result.secretKeys, Object.fromEntries(runtimes.map((r) => [r, litellmHarnessKey(r)])));
    assert.deepEqual(result.keyNames, runtimes.map(litellmHarnessKey));
    assert.equal(result.secretKey, 'key');
    assert.equal(result.namespace, 'tenant-common');
  });
  // The bare legacy key first, and it belongs to no runtime.
  assert.equal(mints[0]?.key_alias, keyAlias(shared.orgId, shared.projectId));
  assert.equal(mints[0]?.metadata?.fleet_harness, undefined);
  assert.deepEqual(mints.slice(1).map((m) => m.metadata?.fleet_harness), runtimes);
  // Secret absent → the bare-key branch creates it by manifest; the per-runtime keys merge-
  // patch onto the Secret the create just made. (The shim logs apply stdin line by line.)
  const manifest = world.applied.join('\n');
  assert.match(manifest, /data:\n {2}key: /);
  assert.equal(manifest.includes('key-kagent'), false, 'the create manifest holds only the bare key');
  assert.ok(world.commands.some((line) => line.startsWith('kubectl patch secret')));
});

// The back-compat guarantee keyStep exists for: a tenant onboarded before the per-runtime
// family reruns this step and gains keys without rotating the bare one — and without a
// whole-object apply that would wipe the operator-seeded QODER_PAT beside it.
test('keyStep over an existing Secret patches and never applies', async (t) => {
  const mints = stubKeyMints(t);
  const secret = JSON.stringify({
    data: { key: b64('sk-legacy'), QODER_PAT: b64('pat'), MEMORY_GUARD_TOKEN: b64('mg') },
  });
  // orgSlug === orgId with dedicated_pool, so this resolves to the dedicated shape:
  // namespace tenant-<uuid>, Secret secrets-litellm.
  const ctx = {
    orgId: shared.orgId,
    orgSlug: shared.orgId,
    dedicatedPool: true,
    results: { project: { projectId: shared.projectId, slug: 'default' } },
  } as unknown as StepContext;
  const world = await withFakeCluster(t, { resources: { 'secret-secrets-litellm': secret } }, async () => {
    await keyStep(ctx);
  });
  assert.deepEqual(mints.map((m) => m.metadata?.fleet_harness), litellmKeyedRuntimes(config.modelCatalog));
  assert.equal(world.applied.length, 0, 'the live Secret (QODER_PAT, MEMORY_GUARD_TOKEN) must survive via merge patch');
  assert.ok(world.commands.some((line) => line.startsWith('kubectl patch secret secrets-litellm ')));
});
