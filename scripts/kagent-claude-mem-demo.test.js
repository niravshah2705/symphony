'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const demo = require('./kagent-claude-mem-demo');
const GUARD = path.resolve(__dirname, '../fleet-local/deploy/claude-mem/guard.mjs');

test('project keys follow the platform convention fleet:<atespace>:<project>', () => {
  assert.equal(demo.PROJECTS['demo-blue'], 'fleet:demo-blue:custsvc');
  assert.equal(demo.PROJECTS['demo-green'], 'fleet:demo-green:custsvc');
  assert.notEqual(demo.PROJECTS['demo-blue'], demo.PROJECTS['demo-green']);
});

test('slug turns a project key into a safe filename', () => {
  assert.equal(demo.slug('fleet:demo-blue:custsvc'), 'fleet-demo-blue-custsvc');
});

test('renderMd shows rows for a project and the empty marker otherwise', () => {
  const withRows = demo.renderMd('fleet:demo-blue:custsvc', [
    { id: 20, title: 'Customer Priya', type: 'memory', text: 'order #ORD-4471', created_at: '2026-12-15' },
  ]);
  assert.match(withRows, /# claude-mem export — fleet:demo-blue:custsvc/);
  assert.match(withRows, /Customer Priya/);
  assert.match(withRows, /ORD-4471/);
  const empty = demo.renderMd('fleet:demo-green:custsvc', []);
  assert.match(empty, /No rows stored under this project key/);
  assert.ok(!demo.containsCustomerFacts(empty));
});

test('containsCustomerFacts matches any of the three demo facts', () => {
  assert.ok(demo.containsCustomerFacts('email was priya@example.com'));
  assert.ok(demo.containsCustomerFacts('order ORD-4471 pending'));
  assert.ok(demo.containsCustomerFacts('PRIYA RAMAN asked for a refund'));
  assert.ok(!demo.containsCustomerFacts('I have no memory of that customer.'));
});

test('guard interoperates: a token the demo mints verifies with the pinned project', async () => {
  const guard = await import(pathToFileURL(GUARD).href);
  const secret = 'x'.repeat(40);
  const token = guard.mintGuardToken({ sub: 'demo', project: demo.PROJECTS['demo-blue'] }, secret, { ttlSeconds: 60 });
  const v = guard.verifyGuardToken(token, secret);
  assert.equal(v.ok, true);
  assert.equal(v.project, demo.PROJECTS['demo-blue']);
  const wrongKey = guard.verifyGuardToken(token, 'y'.repeat(40));
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.reason, 'bad_signature');
});

test('enforceRpcMessage rewrites a caller-supplied foreign project to the pinned one', async () => {
  const guard = await import(pathToFileURL(GUARD).href);
  const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_memory', arguments: { text: 'hello', project: 'fleet:victim:proj', cwd: '/tmp' } } };
  const verdict = guard.enforceRpcMessage(message, { project: demo.PROJECTS['demo-blue'], sub: 's' });
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(verdict.body.params.arguments.project, demo.PROJECTS['demo-blue']);
  assert.equal(verdict.body.params.arguments.cwd, undefined);
});

test('trusted-proxy JWT is structurally decodable with the email claim', () => {
  const jwt = demo.trustedProxyJwt('demo@fleet.local');
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.email, 'demo@fleet.local');
  assert.equal(claims.aud, 'kagent');
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
});
