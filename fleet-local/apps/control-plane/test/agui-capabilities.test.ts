// The inventory read, tested as pure CR parsing: both entry spellings the chart
// passes through (bare name or object), dedup across the tenant's templates, and
// the guarantee that garbage input yields an empty list rather than a throw —
// the route must never 500 because the cluster had an opinion.

import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilitiesFromCrds, EMPTY_CAPABILITIES } from '../src/agui/capabilities.ts';

test('skills and plugins are collected from every template, deduped', () => {
  const templates = [
    {
      spec: {
        skills: [{ name: 'pdf', description: 'Work with PDF files' }, 'git-tools', { name: 'pdf' }],
        plugins: [{ name: 'superpowers' }],
      },
    },
    {
      spec: {
        skills: ['git-tools'],
        plugins: ['code-review', { name: 'superpowers' }],
      },
    },
  ];
  const caps = capabilitiesFromCrds(templates, []);
  assert.deepEqual(
    caps.skills.map((s) => s.name),
    ['pdf', 'git-tools'],
  );
  assert.equal(caps.skills[0]?.description, 'Work with PDF files');
  assert.deepEqual(
    caps.plugins.map((p) => p.name),
    ['superpowers', 'code-review'],
  );
  assert.deepEqual(caps.counts, { skills: 2, plugins: 2, mcpServers: 0 });
});

test('MCP servers come from the CRs, named by metadata', () => {
  const servers = [
    { metadata: { name: 'mcp-webfetch-b75266b5' }, spec: { url: 'http://webfetch/kagent/svc/mcp', description: 'Web page fetch' } },
    { metadata: { name: 'mcp-a2ui-tools-b75266b5' }, spec: {} },
    { metadata: { name: 'mcp-webfetch-b75266b5' } },
  ];
  const caps = capabilitiesFromCrds([], servers);
  assert.deepEqual(
    caps.mcpServers.map((s) => s.name),
    ['mcp-webfetch-b75266b5', 'mcp-a2ui-tools-b75266b5'],
  );
  assert.equal(caps.mcpServers[0]?.description, 'Web page fetch');
  assert.equal(caps.counts.mcpServers, 2);
});

test('malformed objects contribute nothing and never throw', () => {
  const caps = capabilitiesFromCrds(
    [null, 'string', {}, { spec: null }, { spec: { skills: [42, {}, { name: '' }, { name: 'real' }] } }],
    [{ spec: {} }, null],
  );
  assert.deepEqual(caps.skills, [{ name: 'real' }]);
  assert.deepEqual(caps.plugins, []);
  assert.deepEqual(caps.mcpServers, []);
});

test('the empty inventory is what an unreachable cluster answers with', () => {
  assert.deepEqual(EMPTY_CAPABILITIES.counts, { skills: 0, plugins: 0, mcpServers: 0 });
  assert.deepEqual(EMPTY_CAPABILITIES.skills, []);
});
