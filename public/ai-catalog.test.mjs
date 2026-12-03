import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

console.log('Running ARD ai-catalog Static Tests...');

// The host rewrites every unknown path to index.html, so a missing or renamed
// catalog is a 200 that parses as HTML — the exact failure Lighthouse reports as
// "Malformed JSON in manifest". This file must exist and stay schema-valid.
const catalogPath = path.join(__dirname, 'ai-catalog.json');
const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

assert.strictEqual(catalog.specVersion, '1.0', "specVersion must be '1.0' (the version the ARD conformance suite expects)");
assert.ok(Array.isArray(catalog.entries) && catalog.entries.length > 0, 'entries must be a non-empty array');

const ALLOWED_TYPES = new Set([
  'application/ai-catalog+json',
  'application/agent-card+json',
  'application/a2a-agent-card+json',
  'application/mcp-server-card+json',
  'application/agent-skills+zip',
  'application/agent-skills+gzip',
  'text/markdown; profile="urn:air:agent-skills"',
  'application/ai-registry',
  'application/ai-registry+json',
]);
// URN pattern from the ARD spec, as Lighthouse checks it in third-party/ard/ard.js.
const URN_REGEX = /^urn:air:([a-zA-Z0-9.-]+)(?::([a-zA-Z0-9._:-]+))?:([a-zA-Z0-9._-]+)$/;
const seen = new Set();

for (const entry of catalog.entries) {
  const label = entry.displayName || entry.identifier || 'entry';
  assert.ok(URN_REGEX.test(entry.identifier || ''), `${label}: identifier must match urn:air:<publisher>:<namespace>:<agent-name>`);
  assert.ok(!seen.has(entry.identifier), `${label}: duplicate identifier`);
  seen.add(entry.identifier);
  assert.ok(entry.displayName, `${label}: missing displayName`);
  assert.ok(ALLOWED_TYPES.has(entry.type), `${label}: type '${entry.type}' is outside the ARD standard discovery types`);
  assert.ok((entry.url ? 1 : 0) + (entry.data ? 1 : 0) === 1, `${label}: exactly one of url or data is required`);
  assert.ok(Array.isArray(entry.representativeQueries) && entry.representativeQueries.length >= 2 && entry.representativeQueries.length <= 5,
    `${label}: representativeQueries must hold 2 to 5 strings`);
  assert.ok(entry.representativeQueries.every((query) => typeof query === 'string'), `${label}: every query must be a string`);
  assert.ok(Array.isArray(entry.capabilities) && entry.capabilities.every((capability) => typeof capability === 'string'),
    `${label}: capabilities must be an array of strings`);

  if (entry.url) {
    const url = new URL(entry.url);
    assert.strictEqual(url.protocol, 'https:', `${label}: url must be https`);
    assert.strictEqual(url.host, 'platform.archagentix.com', `${label}: catalog is published by this host, so it may only advertise this host`);
    // An advertised resource that 404s into the SPA shell is worse than none.
    const onDisk = path.join(__dirname, decodeURIComponent(url.pathname));
    assert.ok(fs.existsSync(onDisk), `${label}: ${url.pathname} is not served from public/`);
  }
}

// Discovery: Lighthouse stops at the first signal it finds, and the signal here is
// the SPA's own <link rel="ai-catalog">. It deliberately is NOT mirrored into
// robots.txt as an Agentmap: scripts/build-marketing-site.js copies robots.txt
// verbatim to www.archagentix.com, and an ARD catalog is scoped to the host that
// serves it.
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
assert.ok(/<link[^>]+rel="ai-catalog"[^>]+href="\/ai-catalog\.json"/.test(html), 'index.html must advertise the catalog with <link rel="ai-catalog">');

const robots = fs.readFileSync(path.join(__dirname, 'robots.txt'), 'utf8');
assert.doesNotMatch(robots, /^Agentmap:/im, 'robots.txt is published on both hosts, so it must not claim this host-only catalog');

console.log('ARD ai-catalog static checks passed.');
