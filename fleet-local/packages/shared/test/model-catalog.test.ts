import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  DIGEST_PIN,
  QODER_CATALOG_ENTRY,
  parseModelCatalog,
  withByoCatalog,
} from '../src/index.ts';

const digest = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'3'.repeat(64)}`;
const images = { qoder: digest };

test('parseModelCatalog accepts the byo runtimes and keeps experimental', () => {
  const catalog = parseModelCatalog(
    JSON.stringify([
      { id: 'mock', label: 'Mock', model: 'mock-gpt', default: true },
      { id: 'qoder', label: 'Qoder', model: 'openrouter/qwen/qwen3.8-flash', runtime: 'qoder', experimental: true },
      { id: 'deepagent', label: 'DeepAgent', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', runtime: 'deepagent' },
      { id: 'deepseek', label: 'DeepSeek', model: 'openrouter/deepseek/deepseek-chat', runtime: 'deepseek' },
    ]),
  );
  assert.equal(catalog[1]?.runtime, 'qoder');
  assert.equal(catalog[1]?.experimental, true);
  assert.equal(catalog[2]?.runtime, 'deepagent');
  assert.equal(catalog[3]?.runtime, 'deepseek');
});

test('parseModelCatalog rejects an unknown runtime, naming all six', () => {
  assert.throws(
    () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', runtime: 'opencode' }])),
    /runtime must be kagent\|claude\|codex\|qoder\|deepagent\|deepseek/,
  );
});

test('parseModelCatalog rejects a non-boolean experimental flag', () => {
  assert.throws(
    () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', experimental: 'yes' }])),
    /experimental must be a boolean/,
  );
});

test('the shipped catalog carries no byo runtime by default', () => {
  for (const runtime of ['qoder', 'deepagent', 'deepseek'] as const) {
    assert.equal(
      DEFAULT_MODEL_CATALOG.some((m) => m.runtime === runtime),
      false,
      `${runtime} must not ship in the default catalog`,
    );
  }
  assert.equal(QODER_CATALOG_ENTRY.runtime, 'qoder');
  // Not experimental: the BYO canary passed, so the row is offered in the chat picker
  // and a new tenant's onboarding waits on its agent like every other runtime.
  assert.equal(QODER_CATALOG_ENTRY.experimental, undefined);
});

// deepagent settled a turn through a byo Harness in-cluster, so it is offered like
// every other runtime. deepseek is still gated, and on the image rather than the turn:
// a build without the profile patch dials the provider route its profile ships with.
test('the deepagent row is proven and the deepseek row is gated', () => {
  assert.equal(DEEPAGENT_CATALOG_ENTRY.runtime, 'deepagent');
  assert.equal(DEEPAGENT_CATALOG_ENTRY.experimental, undefined);
  assert.equal(DEEPSEEK_CATALOG_ENTRY.runtime, 'deepseek');
  assert.equal(DEEPSEEK_CATALOG_ENTRY.experimental, true);
});

test('withByoCatalog appends only the runtimes with an image', () => {
  const base = [...DEFAULT_MODEL_CATALOG];
  assert.equal(withByoCatalog(base, {}), base);
  const withQ = withByoCatalog(base, images);
  assert.equal(withQ.length, base.length + 1);
  assert.equal(withQ.at(-1)?.runtime, 'qoder');
  const withAll = withByoCatalog(base, {
    qoder: digest,
    deepagent: `ghcr.io/niravshah2705/symphony/deepagent-runtime@sha256:${'4'.repeat(64)}`,
  });
  assert.deepEqual(withAll.slice(base.length).map((m) => m.runtime), ['qoder', 'deepagent']);
  // Appending must not mutate the caller's array or the shared entries.
  assert.equal(base.length, 5);
  withAll.at(-1)!.label = 'mutated';
  assert.notEqual(DEEPAGENT_CATALOG_ENTRY.label, 'mutated');
  assert.notEqual(QODER_CATALOG_ENTRY.label, 'mutated');
});

test('an explicit byo row in FLEET_MODELS wins over the appended one', () => {
  const custom = [{ id: 'qoder', label: 'My Qoder', model: 'openrouter/qwen/other', runtime: 'qoder' as const }];
  assert.deepEqual(withByoCatalog(custom, images), custom);
});

test('DIGEST_PIN accepts a manifest digest and refuses a tag', () => {
  assert.equal(DIGEST_PIN.test(digest), true);
  assert.equal(DIGEST_PIN.test('ghcr.io/niravshah2705/symphony/qoder-runtime:latest'), false);
  assert.equal(DIGEST_PIN.test('qoder-runtime@sha256:abc'), false);
});
