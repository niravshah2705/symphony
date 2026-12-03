import test from 'node:test';
import assert from 'node:assert/strict';
import { namespaceStep } from '../src/onboarding/steps/namespace.ts';
import { SHARED_NAMESPACE, type TenantMode } from '../src/onboarding/names.ts';
import type { StepContext } from '../src/onboarding/machine.ts';
import { withFakeCluster } from './fake-cluster.ts';

// The step that decides what a tenant may touch in the cluster, driven against a fake
// kubectl/helm so the assertion is the commands issued rather than the message returned.
// The rule the whole design rests on: a shared-mode org CONSUMES tenant-common and
// provisions nothing, while legacy and dedicated still own their namespace.
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';

const ctx = (mode: TenantMode): StepContext => ({
  orgId: mode === 'legacy' ? 'aaa-id' : UUID,
  orgSlug: mode === 'legacy' ? 'aaa' : UUID,
  orgName: 'Demo',
  userId: 'user-uuid',
  userEmail: 'nirav@example.com',
  dedicatedPool: mode === 'dedicated',
  results: {},
});

const gatedNamespace = (name: string) =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name, labels: { 'ate.dev/api-access': 'true', 'kagent.io/tenancy': 'shared' } },
  });

const wholeSharedNamespace = {
  [`namespace-${SHARED_NAMESPACE}`]: gatedNamespace(SHARED_NAMESPACE),
  'serviceaccount-sa-common': '{"kind":"ServiceAccount"}',
  'workerpool-pool-common': '{"kind":"WorkerPool"}',
};

// The baseline the shared release ships with, plus a neighbour's entry: a write that dropped
// either would cut off an org nobody asked about.
const livePolicies = {
  credentialProvider: {
    issuer: 'kagent',
    namespacePolicies: [
      { allowedNamespaces: ['ate-system'], atespace: 'kagent' },
      { allowedNamespaces: ['ate-system', 'org-final'], atespace: 'org-final' },
    ],
  },
};

// The same release once s07b has run: tenant-common's own gate is committed infrastructure,
// so a shared-mode org finds it there instead of writing it.
const provisionedShared = {
  credentialProvider: {
    ...livePolicies.credentialProvider,
    namespacePolicies: [
      ...livePolicies.credentialProvider.namespacePolicies,
      { allowedNamespaces: [SHARED_NAMESPACE], atespace: SHARED_NAMESPACE },
    ],
  },
};

const policiesOf = (values: Record<string, unknown>) =>
  ((values.credentialProvider ?? {}) as { namespacePolicies?: { atespace: string }[] }).namespacePolicies ?? [];

const writes = (commands: string[]) => commands.filter((c) => /^helm upgrade|^kubectl apply/.test(c));

test('a shared-mode org verifies tenant-common and provisions nothing', async (t) => {
  const cluster = await withFakeCluster(
    t,
    { resources: wholeSharedNamespace, values: provisionedShared },
    async () => {
      assert.deepEqual(await namespaceStep(ctx('shared')), {
        namespace: SHARED_NAMESPACE,
        workerPool: 'pool-common',
        shared: true,
      });
    },
  );
  assert.deepEqual(cluster.applied, [], 'shared mode must not apply a single manifest');
  assert.deepEqual(writes(cluster.commands), [], 'shared mode must not write the substrate release');
  assert.deepEqual(
    cluster.commands.filter((c) => c.startsWith('kubectl get')).map((c) => c.split(' ').slice(2, 4).join('/')),
    [`namespace/${SHARED_NAMESPACE}`, 'serviceaccount/sa-common', 'workerpool/pool-common'],
  );
});

test('a missing shared namespace fails the step, naming the script that owns it', async (t) => {
  const cluster = await withFakeCluster(t, { values: livePolicies }, async () => {
    await assert.rejects(namespaceStep(ctx('shared')), /not provisioned — missing: namespace\/tenant-common/);
  });
  // Fails closed: nothing half-created, which is the point of the separate cluster step.
  assert.deepEqual(writes(cluster.commands), []);
});

test('a shared namespace missing its egress gate is refused, not repaired', async (t) => {
  const cluster = await withFakeCluster(
    t,
    {
      resources: {
        [`namespace-${SHARED_NAMESPACE}`]: JSON.stringify({ kind: 'Namespace', metadata: { name: SHARED_NAMESPACE } }),
        'serviceaccount-sa-common': '{}',
        'workerpool-pool-common': '{}',
      },
      values: provisionedShared,
    },
    async () => {
      await assert.rejects(namespaceStep(ctx('shared')), /ate\.dev\/api-access=true/);
    },
  );
  // Stamping the label would make the control plane the owner of cluster infrastructure —
  // and kubectl apply of a bare Namespace strips the labels the last-applied did not carry.
  assert.deepEqual(cluster.applied, []);
});

test('a shared namespace without its policy entry fails rather than writing one', async (t) => {
  const cluster = await withFakeCluster(
    t,
    { resources: wholeSharedNamespace, values: { credentialProvider: { namespacePolicies: [] } } },
    async () => {
      await assert.rejects(namespaceStep(ctx('shared')), /substrate credentialProvider gate/);
    },
  );
  assert.deepEqual(cluster.commands.filter((c) => c.startsWith('helm upgrade')), []);
});

test('a shared namespace whose gate went missing fails before any write', async (t) => {
  // The live release looks exactly like this: s07b is re-run against a values file another
  // step overwrote, and tenant-common's entry is gone. Appending it here would make the
  // control plane the author of cluster infrastructure, so the org must fail instead —
  // and the two existing grants must still be untouched afterwards.
  const cluster = await withFakeCluster(
    t,
    { resources: wholeSharedNamespace, values: livePolicies },
    async () => {
      await assert.rejects(namespaceStep(ctx('shared')), /substrate credentialProvider gate/);
    },
  );
  assert.deepEqual(cluster.commands.filter((c) => c.startsWith('helm upgrade')), []);
  assert.deepEqual(cluster.applied, []);
});

for (const mode of ['legacy', 'dedicated'] as const) {
  test(`a ${mode}-mode org still creates its namespace, pool, service account and gate`, async (t) => {
    const expected =
      mode === 'legacy'
        ? { ns: 'org-aaa', pool: 'org-aaa', sa: 'org-aaa-pool' }
        : { ns: `tenant-${UUID}`, pool: `pool-${UUID}`, sa: `sa-${UUID}` };
    const cluster = await withFakeCluster(t, { values: livePolicies }, async () => {
      assert.deepEqual(await namespaceStep(ctx(mode)), {
        namespace: expected.ns,
        workerPool: expected.pool,
        shared: false,
      });
    });

    const applied = cluster.applied.map(
      (line) => JSON.parse(line) as { kind: string; metadata: { name: string; labels?: Record<string, string> }; spec?: Record<string, unknown> },
    );
    assert.deepEqual(
      applied.map((o) => `${o.kind}/${o.metadata.name}`),
      [`Namespace/${expected.ns}`, `ServiceAccount/${expected.sa}`, `WorkerPool/${expected.pool}`],
    );
    // The three things a tenant must own, stamped as its own.
    assert.equal(applied[0].metadata.labels?.['ate.dev/api-access'], 'true');
    assert.equal(applied[0].metadata.labels?.['fleet.local/org-id'], ctx(mode).orgId);
    // The service account name is never derived from the pool: `${pool}-pool` would read
    // "pool-common-pool" the moment a shared pool is reused.
    assert.deepEqual((applied[2].spec?.template ?? {}).serviceAccountName, expected.sa);

    const upgrades = cluster.commands.filter((c) => c.startsWith('helm upgrade'));
    assert.equal(upgrades.length, 1, 'exactly one substrate write');
    assert.ok(upgrades[0].includes('--reuse-values'), upgrades[0]);
    assert.equal(cluster.upgrades.length, 1);
    // Appended, never replaced: helm swaps whole lists, so both existing grants must come
    // back out of the write alongside this org's, or their tenants lose every credential.
    assert.deepEqual(policiesOf(cluster.upgrades[0]).map((p) => p.atespace), ['kagent', 'org-final', expected.ns]);
    assert.deepEqual(policiesOf(cluster.upgrades[0])[0], livePolicies.credentialProvider.namespacePolicies[0]);
  });
}

test('a resumed dedicated run re-appends nothing it already granted', async (t) => {
  const ns = `tenant-${UUID}`;
  const cluster = await withFakeCluster(
    t,
    { values: { credentialProvider: { namespacePolicies: [{ allowedNamespaces: [ns], atespace: ns }] } } },
    async () => {
      await namespaceStep(ctx('dedicated'));
    },
  );
  assert.deepEqual(cluster.commands.filter((c) => c.startsWith('helm upgrade')), [], 'the entry exists, so the release stays untouched');
});
