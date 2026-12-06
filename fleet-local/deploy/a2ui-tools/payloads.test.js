// Contract test: the Python payload builders must emit the exact A2UI v1.0
// vocabulary the shipped renderer (fleet-local/apps/spa/src/assistant-ui/a2ui/,
// @a2ui/web_core/v1_0 MessageProcessor) accepts. v0.9/v0.8 spellings —
// literalString, explicitList, MultipleChoice, usageHint — are what broke the
// original draft of this server, so they are asserted absent by name.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PAYLOADS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'payloads.py');
const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const V1_COMPONENTS = new Set(['Text', 'Button', 'Row', 'Column', 'Card', 'ChoicePicker', 'List', 'Image']);

function fixture(name) {
  const run = spawnSync('python3', [PAYLOADS, '--fixture', name], { encoding: 'utf8' });
  if (run.error && run.error.code === 'ENOENT') return null; // no python3 on this runner
  assert.equal(run.status, 0, `payloads.py --fixture ${name} failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

function surface(messages) {
  assert.equal(messages.length, 1);
  assert.equal(messages[0].version, '1.0');
  const s = messages[0].createSurface;
  assert.ok(s && s.surfaceId && s.components && s.dataModel !== undefined);
  assert.equal(s.catalogId, BASIC_CATALOG_ID);
  return s;
}

function assertV1Components(components, at) {
  for (const c of components) {
    assert.equal(typeof c.component, 'string', `${at}: "component" must be a string discriminator, not a nested object`);
    assert.ok(V1_COMPONENTS.has(c.component), `${at}: "${c.component}" is not a v1.0 basic-catalog component`);
    assert.ok(!('literalString' in c), `${at}/${c.id}: literalString is v0.9 — v1.0 uses plain strings`);
    assert.ok(!('usageHint' in c), `${at}/${c.id}: usageHint is pre-v1.0 — Text takes variant caption|body`);
    if (Array.isArray(c.children)) {
      for (const child of c.children) assert.equal(typeof child, 'string', `${at}/${c.id}: children are ids`);
    } else if (c.children !== undefined) {
      assert.ok('path' in c.children && 'componentId' in c.children, `${at}/${c.id}: children is a plain id array or a data-list template`);
    }
    if (c.action) {
      assert.ok(c.action.event && typeof c.action.event.name === 'string', `${at}/${c.id}: action must be {event:{name,context}}`);
      if (c.action.event.context) {
        for (const [k, v] of Object.entries(c.action.event.context)) {
          assert.equal(typeof k, 'string');
          assert.ok(typeof v === 'string' || typeof v === 'object' && v !== null && !Array.isArray(v), `${at}/${c.id}: context is a {key: value} map, not a [{key,value}] list`);
        }
      }
    }
  }
  // Every id referenced by children/child must exist.
  const ids = new Set(components.map((c) => c.id));
  for (const c of components) {
    const refs = Array.isArray(c.children) ? c.children : c.child ? [c.child] : [];
    for (const r of refs) assert.ok(ids.has(r), `${at}: child "${r}" is not defined`);
  }
  assert.ok(ids.has('root'), `${at}: surface needs a root component`);
}

function assertNoV09Tokens(json, at) {
  const text = JSON.stringify(json);
  for (const banned of ['literalString', 'explicitList', 'MultipleChoice', 'usageHint', '"primary":true', '"primary": true']) {
    assert.ok(!text.includes(banned), `${at}: payload contains v0.9/v0.8 token "${banned}"`);
  }
}

test('choices fixture is v1.0 ChoicePicker shape', (t) => {
  const messages = fixture('choices');
  if (!messages) return t.skip('python3 not available');
  const s = surface(messages);
  assert.ok(s.surfaceId.startsWith('choice-'));
  assertV1Components(s.components, 'choices');
  assertNoV09Tokens(messages, 'choices');

  const picker = s.components.find((c) => c.component === 'ChoicePicker');
  assert.ok(picker, 'single-select renders a ChoicePicker, not per-option Buttons');
  assert.equal(picker.variant, 'mutuallyExclusive');
  assert.equal(picker.displayStyle, 'chips');
  assert.deepEqual(picker.value, { '@path': '/choice' });
  assert.deepEqual(picker.options.map((o) => o.value), ['staging', 'prod']);
  for (const o of picker.options) assert.deepEqual(Object.keys(o), ['label', 'value']);
  assert.deepEqual(s.dataModel, { choice: [] });

  const submit = s.components.find((c) => c.id === 'submit_btn');
  assert.equal(submit.action.event.name, 'choice_submit');
  assert.deepEqual(submit.action.event.context, { choice: { '@path': '/choice' } });
  assert.equal(submit.variant, 'primary');
});

test('confirm fixture is v1.0 Card/Button shape', (t) => {
  const messages = fixture('confirm');
  if (!messages) return t.skip('python3 not available');
  const s = surface(messages);
  assert.ok(s.surfaceId.startsWith('confirm-'));
  assertV1Components(s.components, 'confirm');
  assertNoV09Tokens(messages, 'confirm');

  const root = s.components.find((c) => c.id === 'root');
  assert.equal(root.component, 'Card');
  const confirm = s.components.find((c) => c.id === 'confirm_btn');
  const reject = s.components.find((c) => c.id === 'cancel_btn');
  assert.equal(confirm.action.event.name, 'confirm_submit');
  assert.deepEqual(confirm.action.event.context, { decision: 'approved', severity: 'warning' });
  assert.equal(reject.action.event.name, 'confirm_submit');
  assert.equal(reject.action.event.context.decision, 'rejected');
});

test('payloads.py rejects an unknown fixture', (t) => {
  const run = spawnSync('python3', [PAYLOADS, '--fixture', 'nope'], { encoding: 'utf8' });
  if (run.error && run.error.code === 'ENOENT') return t.skip('python3 not available');
  assert.equal(run.status, 2);
});
