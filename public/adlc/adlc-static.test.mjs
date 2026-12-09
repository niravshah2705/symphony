import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('Firebase headers keep ADLC runtime config uncached', () => {
  const firebase = JSON.parse(fs.readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(firebase.hosting), 'hosting must be a multi-site array');
  const targets = firebase.hosting.map((site) => site.target);
  assert.deepEqual(targets, ['app', 'www', 'secrets', 'admin'], 'app, www, secrets and admin hosting targets must stay defined');

  const headers = firebase.hosting.find((site) => site.target === 'app').headers;
  const configRule = headers.find((rule) => rule.source === '/adlc/config.js');

  assert.deepEqual(configRule?.headers, [
    { key: 'Cache-Control', value: 'no-store' },
  ]);
});

test('www marketing site serves the promoted tree on its own hosting site', () => {
  const firebase = JSON.parse(fs.readFileSync(new URL('../../firebase.json', import.meta.url), 'utf8'));
  const app = firebase.hosting.find((site) => site.target === 'app');
  const www = firebase.hosting.find((site) => site.target === 'www');

  // firebase.json configs may carry site OR target, never both (CLI validation).
  assert.ok(!('site' in app) && !('site' in www), 'targets must be bound in .firebaserc, not site keys');

  const rc = JSON.parse(fs.readFileSync(new URL('../../.firebaserc', import.meta.url), 'utf8'));
  const bindings = rc.targets[rc.projects.default].hosting;
  assert.deepEqual(bindings.app, ['adlc-9e72f'], 'app target serves the default (platform) site');
  // Site id is "-marketing", not "-www": the Hosting API rejects "-www" names.
  assert.deepEqual(bindings.www, ['adlc-9e72f-marketing'], 'must match Terraform local.marketing_site_id');

  // The platform keeps this /adlc/ copy; www publishes the generated root tree.
  assert.equal(app.public, 'public');
  assert.equal(www.public, 'marketing');
  // The catch-all is last: Firebase matches rewrites in order, so any file alias has
  // to be listed before it or it would be answered with the SPA shell.
  assert.deepEqual(app.rewrites.map((rule) => [rule.source, rule.destination]), [
    ['/sitemap.xml', '/sitemap-platform.xml'],
    ['/.well-known/ai-catalog.json', '/ai-catalog.json'],
    ['/fleet', '/fleet/index.html'],
    ['/fleet/**', '/fleet/index.html'],
    ['**', '/index.html'],
  ], 'the SPA needs its catch-all, after the aliases it publishes');
  // www answers the legacy /adlc/ urls with a rewrite per promoted page, never a
  // catch-all (that would serve the landing page for unknown urls) and never a 301.
  assert.ok(!www.redirects, 'legacy /adlc/ urls must resolve without a redirect hop');
  assert.ok(www.rewrites.length > 0 && www.rewrites.every((rule) => rule.source.startsWith('/adlc')),
    'www is static: a catch-all would serve the landing page for unknown urls');
  assert.deepEqual(www.rewrites.slice(0, 2).map((rule) => rule.source), ['/adlc', '/adlc/'],
    'both legacy root forms must answer with the landing page');
});

test('ADLC manifest and service worker stay scoped to /adlc/', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('./manifest.webmanifest', import.meta.url), 'utf8'));
  const app = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
  const serviceWorker = fs.readFileSync(new URL('./sw.js', import.meta.url), 'utf8');

  assert.equal(manifest.start_url, '/adlc/');
  assert.equal(manifest.scope, '/adlc/');
  assert.match(app, /register\('\/adlc\/sw\.js', \{ scope: '\/adlc\/' \}\)/);
  assert.match(serviceWorker, /url\.pathname\.startsWith\('\/adlc\/'\)/);
  assert.doesNotMatch(serviceWorker, /\/js\//);
  const precacheList = serviceWorker.match(/const ASSETS = \[([\s\S]*?)\];/)?.[1] || '';
  assert.doesNotMatch(precacheList, /\/adlc\/config\.js/);
});

test('every clean-URL /adlc/ link resolves to an index.html on disk', () => {
  // Firebase Hosting only matches a trailing-slash URL like /adlc/blog/ against a
  // literal .../blog/index.html file — never a sibling blog.html. Any clean URL
  // added without a matching index.html silently falls through to the site-wide
  // catch-all rewrite and serves the root SPA instead. This test walks every
  // known ADLC page, collects the trailing-slash /adlc/... links it references,
  // and asserts each one has a real index.html at that path.
  const publicDir = fileURLToPath(new URL('../', import.meta.url));
  const pagesToScan = [
    './index.html',
    './blog/index.html',
    './brief/index.html',
    './blog/governance/index.html',
    './blog/isolation/index.html',
    './blog/evidence/index.html',
    './blog/lifecycle/index.html',
    './blog/integration/index.html',
    './blog/getting-started/index.html',
  ];

  const hrefPattern = /href="(\/adlc\/[^"]*\/)"/g;
  const missing = [];

  for (const page of pagesToScan) {
    const html = fs.readFileSync(new URL(page, import.meta.url), 'utf8');
    for (const match of html.matchAll(hrefPattern)) {
      const cleanUrl = match[1];
      const expectedFile = path.join(publicDir, cleanUrl, 'index.html');
      if (!fs.existsSync(expectedFile)) {
        missing.push(`${cleanUrl} (referenced in ${page})`);
      }
    }
  }

  assert.deepEqual(missing, []);
});

test('ADLC deploy config is generated from repo variables without GCS publishing', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');

  assert.match(workflow, /ADLC_TRY_NOW_URL/);
  assert.match(workflow, /ADLC_CANONICAL_ORIGIN/);
  assert.match(workflow, /public\/adlc\/config\.js/);
  assert.doesNotMatch(workflow, /\bgsutil\b/);
  assert.doesNotMatch(workflow, /storage buckets|gcloud storage/i);
});
