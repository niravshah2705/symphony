import assert from 'node:assert/strict';
import test from 'node:test';

import { configMapPolicies, parseNamespacePolicies } from '../src/clients/substratePolicy.ts';
import { withFakeCluster } from './fake-cluster.ts';

// The credential gate has two backends, and the GKE one is a YAML document that lives
// inside a ConfigMap key. Both halves of that are where a mistake goes silent: mis-read the
// document and the write drops a tenant's grant (its actors then lose every credential,
// three hops from the cause), and mis-name the object and the write succeeds against
// something nothing mounts. These tests hold the reader, the writer, and the refusal.

const GATE = 'k8s-credential-provider-namespace-policy';
const KEY = 'namespace-policy.yaml';

test('the installer shapes of namespace-policy.yaml all read back as the same list', () => {
  assert.deepEqual(parseNamespacePolicies(''), []);
  assert.deepEqual(parseNamespacePolicies('policies: []'), []);
  assert.deepEqual(parseNamespacePolicies('# owned by ate-setup\npolicies: []\n'), []);

  assert.deepEqual(
    parseNamespacePolicies(
      ['---', 'policies:', '- atespace: tenant-a', '  allowedNamespaces:', '  - tenant-a', '  - substrate-credentials']
        .join('\n'),
    ),
    [{ atespace: 'tenant-a', allowedNamespaces: ['tenant-a', 'substrate-credentials'] }],
  );

  // Quoted scalars and a flow list, as a hand-edited entry arrives.
  assert.deepEqual(
    parseNamespacePolicies('policies:\n- atespace: "tenant-b"\n  allowedNamespaces: ["tenant-b"]\n'),
    [{ atespace: 'tenant-b', allowedNamespaces: ['tenant-b'] }],
  );
  assert.deepEqual(parseNamespacePolicies('policies:\n- atespace: tenant-c\n  allowedNamespaces: []\n'), [
    { atespace: 'tenant-c', allowedNamespaces: [] },
  ]);

  // Two entries keep their order: the write is a whole-list replace, so a reorder would
  // read as churn in the object the installer owns.
  const two = parseNamespacePolicies('policies:\n- atespace: a\n  allowedNamespaces:\n  - a\n- atespace: b\n  allowedNamespaces:\n  - b\n');
  assert.deepEqual(two.map((p) => p.atespace), ['a', 'b']);
});

test('what this module writes, it can read back', () => {
  const policies = [
    { atespace: 'tenant-a', allowedNamespaces: ['tenant-a'] },
    { atespace: 'tenant-b', allowedNamespaces: ['tenant-b', 'substrate-credentials'] },
  ];
  // renderNamespacePolicies is not exported because nothing outside this module may choose
  // the on-cluster form; round-tripping through the reader is the assertion that matters.
  const rendered = `${JSON.stringify({ policies })}\n`;
  assert.deepEqual(parseNamespacePolicies(rendered), policies);
});

test('anything the reader would silently drop is refused instead', () => {
  // A second top-level key: rewriting the key without it would delete it.
  assert.throws(() => parseNamespacePolicies('policies: []\notherThing: 1\n'), /unexpected top-level key/);
  assert.throws(
    () => parseNamespacePolicies('policies:\n- atespace: a\n  allowedNamespaces:\n  - a\n  role: writer\n'),
    /unknown policy key "role"/,
  );
  // An entry missing half its keys would be written back as a policy the provider ignores.
  assert.throws(() => parseNamespacePolicies('policies:\n- atespace: a\n'), /lacks atespace or allowedNamespaces/);
  assert.throws(() => parseNamespacePolicies('policies:\n- allowedNamespaces:\n  - a\n'), /lacks atespace/);
  assert.throws(() => parseNamespacePolicies('policies:\n- name: a\n  allowedNamespaces: []\n'), /unknown policy key "name"/);
  assert.throws(() => parseNamespacePolicies('{"policies": [{"allowedNamespaces": ["a"]}]}'), /lacks atespace/);
  assert.throws(() => parseNamespacePolicies('policies: {}'), /expected a top-level "policies:" list/);
  // Malformed JSON is a parse failure, not a fall-through to the block reader: a document
  // this module cannot trust must not be rewritten.
  assert.throws(() => parseNamespacePolicies('{"policies": '), SyntaxError);
  assert.throws(() => parseNamespacePolicies('{"policies": [], "gate": 1}'), /unexpected top-level key/);
  assert.throws(() => parseNamespacePolicies('{"policies": {"atespace": "a"}}'), /"policies" is not a list/);
});

test('the configmap backend reads the gate and writes the whole list back through one patch', async (t) => {
  const live = { policies: [{ atespace: 'tenant-a', allowedNamespaces: ['tenant-a'] }] };
  const cluster = await withFakeCluster(
    t,
    { resources: { [`configmap-${GATE}`]: JSON.stringify({ data: { [KEY]: `policies:\n- atespace: tenant-a\n  allowedNamespaces:\n  - tenant-a\n` } }) } },
    async () => {
      const gate = await configMapPolicies();
      assert.deepEqual(gate.policies, live.policies);
      await gate.write([...gate.policies, { atespace: 'tenant-b', allowedNamespaces: ['tenant-b'] }]);
    },
  );

  // A read, then exactly one write of the merged list — the helm backend's contract, kept.
  assert.equal(cluster.patches.length, 1);
  const patch = JSON.parse(cluster.patches[0].replace(/^patch configmap \S+ /, '')) as { data: Record<string, string> };
  assert.deepEqual(Object.keys(patch.data), [KEY]);
  assert.deepEqual(parseNamespacePolicies(patch.data[KEY]), [
    { atespace: 'tenant-a', allowedNamespaces: ['tenant-a'] },
    { atespace: 'tenant-b', allowedNamespaces: ['tenant-b'] },
  ]);
  // Written in place: a merge patch of one key leaves the ConfigMap's other data alone.
  assert.match(cluster.patches[0], /^patch configmap k8s-credential-provider-namespace-policy /);
  assert.match(cluster.commands.find((line) => line.includes('patch configmap')) ?? '', /--type merge/);
});

test('a gate the provider does not mount is refused, not created', async (t) => {
  // The absent-key case is the dangerous one: patching it would produce a ConfigMap that
  // looks right and is read by nothing, so every actor turn fails as a missing credential.
  await withFakeCluster(t, { resources: { [`configmap-${GATE}`]: JSON.stringify({ data: {} }) } }, async () => {
    await assert.rejects(configMapPolicies(), new RegExp(`carries no "${KEY}" key`));
  });
  await withFakeCluster(t, {}, async () => {
    await assert.rejects(configMapPolicies(), /k8s-credential-provider-namespace-policy/);
  });
});
