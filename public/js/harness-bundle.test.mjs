// Contract tests for the "Download harnesses" bundle. The property that matters is byte identity:
// every document in the file has to be the exact string crPreview served and the inspector printed,
// so these fixtures are real reports from the real renderer rather than hand-written YAML — a
// fixture the module could satisfy only by reformatting would prove nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.STORE_BACKEND = 'file';
process.env.SOFTWARE_FACTORY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-bundle-'));
process.env.SUBSTRATE_ATESPACE = 'tenant-bundle-01';

const require = createRequire(import.meta.url);
const materialize = require('../../packages/shared-core/src/workflow/materialize.js');

const { bundleDocuments, buildHarnessBundle, SEPARATOR } = await import('./harness-bundle.mjs');

function agentNode(id, harness, modelFamily) {
  return {
    id,
    kind: 'agent',
    name: id,
    harness,
    modelFamily,
    model: `${modelFamily}-model`,
    backend: 'kagent',
    x: 40,
    y: 20,
  };
}

function preview({ projectId, namespace, workerPool, nodes }) {
  return materialize.crPreview({
    graph: { id: 'harness-catalog', name: 'Harness', version: 3, nodes, edges: [] },
    projectId,
    organizationId: 'org-bundle',
    namespace,
    ...(workerPool ? { workerPool } : {}),
    compareDrift: false,
  });
}

const TEMPLATES = [
  {
    id: 'codex', harness: 'codex', label: 'Codex', stage: 'Development', lane: 'spine',
    modelFamily: 'openai', model: 'gpt-5-codex', sovereign: 'usa',
  },
  {
    id: 'codex-sarvam', harness: 'codex', label: 'Codex · Sarvam', stage: 'Development',
    lane: 'alternate', modelFamily: 'sarvam', model: 'sarvam-105b', sovereign: 'india',
  },
];

const REPORTS = new Map([
  ['codex', preview({ projectId: 'proj-a', namespace: 'fleet-tenant-a', nodes: [agentNode('codex', 'codex', 'openai')] })],
  ['codex-sarvam', preview({
    projectId: 'proj-a', namespace: 'fleet-tenant-a', workerPool: 'kagent-default',
    nodes: [agentNode('sarvam', 'codex', 'sarvam')],
  })],
]);

function bundleFor(ids, entries = new Map()) {
  const previews = new Map(ids.map((id) => [id, entries.get(id) || { status: 'ready', payload: REPORTS.get(id) }]));
  return buildHarnessBundle({
    templates: ids.map((id) => TEMPLATES.find((template) => template.id === id)),
    previews,
    organization: { id: 'org-bundle' },
  });
}

test('every served document appears in the bundle, unchanged and in the aside order', () => {
  const bundle = bundleFor(['codex', 'codex-sarvam']);
  const served = [...REPORTS.values()].flatMap((report) => bundleDocuments(report).map((doc) => doc.yaml));
  assert.ok(served.length >= 4, 'the renderer should produce a Harness and a ModelConfig per template');
  for (const yaml of served) {
    assert.ok(bundle.text.includes(yaml), 'each served yaml string must survive byte for byte');
  }
  // Order too, not just membership: a bundle whose Agent precedes its Harness is not the preview.
  // Sequential search, because two templates on the same harness legitimately render an identical
  // Harness document and indexOf() would report the first copy for both.
  let cursor = 0;
  for (const yaml of served) {
    const at = bundle.text.indexOf(yaml, cursor);
    assert.ok(at >= 0, `${yaml.split('\n')[0]} appears after the document before it`);
    cursor = at + yaml.length;
  }
  assert.equal(bundle.included, 2);
  assert.equal(bundle.objects, served.length);
});

test('documents are separated by the renderer’s own multi-doc separator', () => {
  const bundle = bundleFor(['codex']);
  const docs = bundleDocuments(REPORTS.get('codex'));
  assert.ok(docs.length >= 3, 'this fixture should render Harness, ModelConfig and Agent');
  assert.equal((bundle.text.match(/\n---\n/g) || []).length, docs.length - 1);
  // Each document's own "# Kind: name" line comes from the renderer, so the bundle adds a banner
  // above it and never a comment inside it: strip nothing, and the served string is intact.
  for (const doc of docs) {
    assert.ok(doc.yaml.startsWith('# '), 'the served yaml carries its own comment line');
  }
  assert.equal(SEPARATOR, '---\n');
  assert.ok(bundle.text.endsWith('\n'), 'a YAML stream ends with a newline');
});

test('the header names the tenant namespace and the pool the renderer actually used', () => {
  const bundle = bundleFor(['codex', 'codex-sarvam']);
  const head = bundle.text.slice(0, bundle.text.indexOf('# codex ·'));
  assert.match(head, /namespace\s+fleet-tenant-a/);
  assert.match(head, /workerPool\s+kagent-default/);
  assert.match(head, /organization\s+org-bundle/);
  assert.match(head, /apiVersion\s+api\.kagent\.dev\//);
  assert.match(head, /2 harnesses in this bundle/);
  // The gap note is the file admitting what it cannot contain; without a declared EgressPolicy the
  // line still has to say so, rather than the operator inferring absence from silence.
  assert.match(head, /EgressPolicy/);
});

test('a harness that renders no CR is a comment, never an invented manifest', () => {
  const empty = {
    ok: true,
    generatedAt: '2026-12-11T00:00:00.000Z',
    apiVersion: 'kagent.agentix.io/v1alpha1',
    namespace: 'fleet-tenant-a',
    prefix: 'p1a2b3c4d',
    workerPool: 'kagent-default',
    snapshotLocation: 's3://ate-snapshots/kagent/',
    runtime: [],
    agents: [],
    harnessEngines: [{ harness: 'openspec', engine: 'kagent', mapped: false }],
    drift: [],
    issues: [{
      level: 'info',
      code: 'noKagentCr',
      message: 'Template "openspec" renders no kagent CR: openspec composes a backend:substrate node.',
    }],
  };
  const templates = [{ id: 'openspec', harness: 'openspec', label: 'OpenSpec', sovereign: 'usa' }];
  const bundle = buildHarnessBundle({
    templates,
    previews: new Map([['openspec', { status: 'ready', payload: empty }]]),
    organization: { id: 'org-bundle' },
  });
  assert.equal(bundle.commented, 1);
  assert.equal(bundle.objects, 0);
  assert.equal(bundle.included, 0);
  assert.doesNotMatch(bundle.text, /^kind:/m);
  assert.match(bundle.text, /renders no kagent CR: openspec composes a backend:substrate node/);
});

test('a preview that failed is counted and says so instead of vanishing', () => {
  const bundle = bundleFor(['codex', 'codex-sarvam'], new Map([
    ['codex-sarvam', { status: 'error', message: 'The gateway answered 503.' }],
  ]));
  assert.equal(bundle.missing, 1);
  assert.match(bundle.text, /codex-sarvam · Codex · Sarvam\n#   preview failed: The gateway answered 503\./);
  assert.ok(bundle.text.includes(bundleDocuments(REPORTS.get('codex'))[0].yaml));
});

test('an unsettled preview contributes no YAML', () => {
  const bundle = bundleFor(['codex', 'codex-sarvam'], new Map([['codex-sarvam', { status: 'loading' }]]));
  assert.equal(bundle.missing, 1);
  assert.equal(bundle.included, 1);
  assert.match(bundle.text, /did not resolve/);
  assert.equal((bundle.text.match(/^kind: ModelConfig$/gm) || []).length, 1);
});

test('a gap the report flagged is counted in the header, not swallowed', () => {
  const report = REPORTS.get('codex');
  const withGap = {
    ...report,
    issues: [...report.issues, { level: 'error', code: 'egressPolicyNotRendered', message: 'x', name: 'eg' }],
  };
  const bundle = buildHarnessBundle({
    templates: [TEMPLATES[0]],
    previews: new Map([['codex', { status: 'ready', payload: withGap }]]),
    organization: { id: 'org-bundle' },
  });
  assert.match(bundle.text, /#   - EgressPolicy: 1 Agent reference to an EgressPolicy appears below/);
});
