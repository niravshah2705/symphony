import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MODEL_ID_LENGTH,
  SHARED_NAMESPACE,
  assertNamesFit,
  keyAlias,
  litellmSecretKey,
  modeFor,
  orgToken,
  resolveNaming,
  type TenantNaming,
} from '../src/onboarding/names.ts';

const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const TOKEN = '60c90971';

// The three modes, as the org row would produce them: a typed slug that differs from the
// id (legacy), slug === id (shared), slug === id plus the checkbox (dedicated).
const legacy = resolveNaming({ orgId: 'org-uuid', orgSlug: 'aaa' });
const shared = resolveNaming({ orgId: UUID, orgSlug: UUID });
const dedicated = resolveNaming({ orgId: UUID, orgSlug: UUID, dedicatedPool: true });

const view = (n: TenantNaming) => ({
  mode: n.mode,
  token: n.token,
  namespace: n.namespace,
  release: n.release,
  secret: n.secret,
  secretKey: n.secretKey,
  workerPool: n.workerPool,
  serviceAccount: n.serviceAccount,
  tenantId: n.tenantId,
  namePrefix: n.namePrefix,
  nameSuffix: n.nameSuffix,
  agent: n.agent('qoder'),
  model: n.model('qoder'),
  template: n.template('qoder'),
  harness: n.harness('qoder'),
  egress: n.egress('qoder'),
  mcp: n.mcp('webfetch'),
  snapshotRoot: n.snapshotRoot('s3://ate-snapshots'),
});

test('the mode matrix is the whole naming contract', () => {
  assert.deepEqual(
    [view(legacy), view(shared), view(dedicated)],
    [
      {
        mode: 'legacy',
        token: '',
        namespace: 'org-aaa',
        release: 'aaa-kagent-tenant',
        secret: 'litellm-aaa-default',
        secretKey: 'key',
        workerPool: 'org-aaa',
        serviceAccount: 'org-aaa-pool',
        tenantId: 'aaa',
        namePrefix: 'aaa-',
        nameSuffix: '',
        agent: 'aaa-agent-qoder-worker',
        model: 'aaa-model-qoder',
        template: 'aaa-template-qoder-coding',
        harness: 'aaa-harness-qoder',
        egress: 'aaa-egress-qoder',
        mcp: 'aaa-mcp-webfetch',
        snapshotRoot: 's3://ate-snapshots/aaa',
      },
      {
        mode: 'shared',
        token: TOKEN,
        namespace: SHARED_NAMESPACE,
        release: `kagent-${TOKEN}`,
        secret: `secrets-litellm-${TOKEN}`,
        secretKey: 'key',
        workerPool: 'pool-common',
        serviceAccount: 'sa-common',
        tenantId: UUID,
        namePrefix: '',
        nameSuffix: `-${TOKEN}`,
        agent: `agent-qoder-worker-${TOKEN}`,
        model: `model-qoder-${TOKEN}`,
        template: `template-qoder-coding-${TOKEN}`,
        harness: `harness-qoder-${TOKEN}`,
        egress: `egress-qoder-${TOKEN}`,
        mcp: `mcp-webfetch-${TOKEN}`,
        snapshotRoot: `s3://ate-snapshots/${UUID}`,
      },
      {
        mode: 'dedicated',
        token: '',
        namespace: `tenant-${UUID}`,
        release: 'kagent',
        secret: 'secrets-litellm',
        secretKey: 'key',
        workerPool: `pool-${UUID}`,
        serviceAccount: `sa-${UUID}`,
        tenantId: UUID,
        namePrefix: '',
        nameSuffix: '',
        agent: 'agent-qoder-worker',
        model: 'model-qoder',
        template: 'template-qoder-coding',
        harness: 'harness-qoder',
        egress: 'egress-qoder',
        mcp: 'mcp-webfetch',
        snapshotRoot: `s3://ate-snapshots/${UUID}`,
      },
    ],
  );
  // The config overrides the shared namespace name; nothing else moves.
  assert.equal(
    resolveNaming({ orgId: UUID, orgSlug: UUID, sharedNamespace: 'tenant-other' }).namespace,
    'tenant-other',
  );
});

// The live orgs are not migrated, so every name they carry today must come out of this
// function byte-for-byte, or their next chat turn looks for an object that does not exist.
// These are the values read off the cluster: helm get values aaa-kagent-tenant plus
// kubectl -n org-aaa get agents,secrets,workerpool,sa.
test('legacy names are reproduced byte-for-byte', () => {
  const aaa = resolveNaming({ orgId: 'aaa-id-not-slug', orgSlug: 'aaa', projectSlug: 'default' });
  assert.equal(aaa.namespace, 'org-aaa');
  assert.equal(aaa.workerPool, 'org-aaa');
  assert.equal(aaa.serviceAccount, 'org-aaa-pool');
  assert.equal(aaa.release, 'aaa-kagent-tenant');
  assert.equal(aaa.secret, 'litellm-aaa-default');
  assert.equal(aaa.tenantId, 'aaa');
  assert.equal(aaa.snapshotRoot('s3://ate-snapshots'), 's3://ate-snapshots/aaa');
  assert.equal(aaa.agent('nemotron-claude'), 'aaa-agent-nemotron-claude-worker');
  assert.equal(aaa.template('nemotron'), 'aaa-template-nemotron-coding');
  assert.equal(aaa.mcp('webfetch'), 'aaa-mcp-webfetch');
  assert.equal(aaa.agent('qoder'), 'aaa-agent-qoder-worker');
  assert.equal(aaa.harness('qoder'), 'aaa-harness-qoder');
  assert.equal(aaa.egress('qoder'), 'aaa-egress-qoder');
  assert.equal(keyAlias('aaa-id-not-slug', 'proj-uuid'), 'fleet:aaa-id-not-slug:proj-uuid');
  assert.equal(litellmSecretKey, 'key');
  // A legacy second project keeps its own Secret; the new modes deliberately do not.
  assert.equal(resolveNaming({ orgId: 'x', orgSlug: 'aaa', projectSlug: 'billing' }).secret, 'litellm-aaa-billing');
});

test('mode is detected, never stored', () => {
  assert.equal(modeFor({ id: UUID, slug: 'aaa' }), 'legacy', 'a typed slug predates uuid slugs');
  assert.equal(modeFor({ id: UUID, slug: UUID }), 'shared');
  assert.equal(modeFor({ id: UUID, slug: UUID, dedicated_pool: true }), 'dedicated');
  // The belt: an org row that looks new read through a project that still points at an
  // org-<slug> namespace is a legacy tenant, and re-deriving it would name nothing.
  assert.equal(modeFor({ id: UUID, slug: UUID }, 'org-aaa'), 'legacy');
  assert.equal(modeFor({ id: UUID, slug: UUID, dedicated_pool: true }, 'org-aaa'), 'legacy');
  assert.equal(modeFor({ id: UUID, slug: UUID }, 'tenant-common'), 'shared');
  assert.equal(modeFor({ id: UUID, slug: UUID }, null), 'shared');
});

test('the token is the uuid without dashes, first eight', () => {
  assert.equal(orgToken(UUID), TOKEN);
  assert.equal(orgToken('abc'), 'abc');
  assert.equal(orgToken('a-b').length <= 8, true);
  // Shared-mode isolation rests on this token: two orgs whose first eight hex digits
  // collide would adopt each other's objects, because names — not labels — are the
  // ownership boundary inside tenant-common. createOrg() checks this before inserting.
  assert.notEqual(orgToken(UUID), orgToken('60c90972-1a2b-4c3d-8e7f-001122334455'));
});

const RFC1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const CLUSTER_OBJECTS = ['tenant-common', 'pool-common', 'sa-common'];

test('every derived name is a valid Kubernetes object name and never a cluster object', () => {
  for (const naming of [legacy, shared, dedicated]) {
    const names = [
      naming.namespace,
      naming.release,
      naming.secret,
      naming.workerPool,
      naming.serviceAccount,
      naming.agent('qoder'),
      naming.model('nemotron-claude'),
      naming.template('nemotron-claude'),
      naming.harness('custom-claude'),
      naming.egress('qoder'),
      naming.mcp('webfetch'),
    ];
    for (const name of names) {
      assert.match(name, RFC1123, `${naming.mode}: ${name}`);
      assert.ok(name.length <= 63, `${naming.mode}: ${name} is ${name.length} chars`);
      if (naming.mode !== 'shared') {
        assert.ok(!CLUSTER_OBJECTS.includes(name), `${naming.mode} must never name ${name} a shared cluster object`);
      }
    }
  }
});

test('assertNamesFit stops an over-long model id before anything is mutated', () => {
  const at = (len: number) => 'x'.repeat(len);
  // The cap is the worst case across modes, and it is the shared one: no prefix, plus the
  // 8-character token on template-<id>-coding.
  assert.equal(MAX_MODEL_ID_LENGTH, 38);
  assert.equal(shared.template(at(MAX_MODEL_ID_LENGTH)).length, 63);
  for (const naming of [legacy, shared, dedicated]) {
    assert.ok(naming.template(at(MAX_MODEL_ID_LENGTH)).length <= 63, naming.mode);
    assert.doesNotThrow(() => assertNamesFit(naming, [{ id: at(MAX_MODEL_ID_LENGTH) }]));
  }
  {
    // assert.throws hands back nothing, so the message and the status code are read from a
    // captured error: the step surface that shows this is config.ts's boot guard.
    let err: (Error & { statusCode?: number }) | undefined;
    try {
      assertNamesFit(shared, [{ id: at(MAX_MODEL_ID_LENGTH + 1) }]);
    } catch (caught) {
      err = caught as Error & { statusCode?: number };
    }
    assert.ok(err, 'a 39-character catalog id must not reach helm');
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /is 64 characters; the Kubernetes limit is 63/);
    assert.ok(err.message.includes('mode "shared"'), err.message);
  }
  // A name that overflows on its own — not through the catalog — is reported too: in legacy
  // mode the namespace carries the slug, so a 60-character slug makes org-<slug> 64.
  assert.throws(() => assertNamesFit(resolveNaming({ orgId: UUID, orgSlug: 'z'.repeat(60) }), []), /is 64 characters/);
});
