'use strict';

// Contract test for the fleet app published at platform.archagentix.com/fleet/.
//
// The app is the Vite SPA in fleet-local/apps/spa, built by the deploy-spa job, staged
// into public/fleet and published by `firebase deploy --only hosting:app`. The shapes
// below are the ones a future edit is most likely to undo:
//
//   * Firebase publishes the WHOLE public/ tree on every deploy. A run that skipped the
//     staging step would not leave the old /fleet/ in place — it would DELETE it. So the
//     staging is unconditional inside the job: the `spa` filter decides whether the job
//     runs, never whether /fleet/ is staged.
//   * The base is env-driven. The same source builds the dist the BFF image serves at the
//     origin root (SPA_ROOT) and the dist the site serves at /fleet/, and a hardcoded base
//     breaks one of the two.
//   * The runtime config is injected by main.tsx, not by a <script> tag in index.html:
//     Vite's HTML transform rewrites a root-absolute src against the base, so the tag
//     would ask for /fleet/config.js — a file that does not exist — and the app would
//     render "not configured" on a deployment that is configured.
//   * The /fleet rewrites sit before the catch-all, and the /fleet cache rules after the
//     generic **/*.@(css|json) no-cache rule: Firebase matches rewrites in order, and for
//     a repeated header key the LAST matching rule wins.
//
// It reads the files and runs nothing, the same discipline as the other *-infra.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const deploy = read('.github', 'workflows', 'deploy.yml');
const checks = read('.github', 'workflows', 'checks.yml');
const firebase = JSON.parse(read('firebase.json'));
const viteConfig = read('fleet-local', 'apps', 'spa', 'vite.config.ts');
const spaHtml = read('fleet-local', 'apps', 'spa', 'index.html');
const mainTsx = read('fleet-local', 'apps', 'spa', 'src', 'main.tsx');
const costsTsx = read('fleet-local', 'apps', 'spa', 'src', 'components', 'Costs.tsx');
const fleetView = read('public', 'js', 'views', 'fleet.js');

const app = firebase.hosting.find((site) => site.target === 'app');
assert.ok(app, 'the app hosting target is missing from firebase.json');

// One job's body, cut at the next top-level key so an assertion about "what this job does"
// cannot be satisfied by a sentence in another job or in the header comment.
function jobBody(source, name) {
  const start = source.indexOf(`\n  ${name}:`);
  assert.notEqual(start, -1, `${name} is not a job in this workflow`);
  const next = /\n {2}[a-z_]+:/.exec(source.slice(start + 1));
  return source.slice(start, next ? start + 1 + next.index : undefined);
}

// One step of a job, cut the same way: a guard that lives in the neighbouring step is not
// a guard on this one.
function stepBody(job, name) {
  const start = job.indexOf(`      - name: ${name}`);
  assert.notEqual(start, -1, `the "${name}" step is missing`);
  const next = /\n {6}- /.exec(job.slice(start + 1));
  return job.slice(start, next ? start + 1 + next.index : undefined);
}

test('the app target answers /fleet before the catch-all', () => {
  const rules = app.rewrites.map((rule) => [rule.source, rule.destination]);
  const fleet = rules.filter(([source]) => source === '/fleet' || source === '/fleet/**');
  assert.deepEqual(fleet, [
    ['/fleet', '/fleet/index.html'],
    ['/fleet/**', '/fleet/index.html'],
  ], 'both /fleet forms must rewrite to the fleet app shell');

  const catchAll = rules.findIndex(([source]) => source === '**');
  assert.notEqual(catchAll, -1, 'the platform catch-all must stay');
  for (const [source] of fleet) {
    assert.ok(
      rules.findIndex(([candidate]) => candidate === source) < catchAll,
      `${source} must be rewritten before the catch-all, or the platform shell answers it`,
    );
  }
});

test('the /fleet cache rules come after the generic no-cache rule', () => {
  const sources = app.headers.map((rule) => rule.source);
  const generic = sources.indexOf('**/*.@(css|json)');
  assert.notEqual(generic, -1, 'the generic no-cache rule is missing — the /fleet rules are ordered against it');

  const shell = app.headers.find((rule) => rule.source === '/fleet/index.html');
  assert.deepEqual(shell?.headers, [{ key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' }],
    'the app shell must never be cached, or a deploy leaves every browser on the old chunks');
  const assets = app.headers.find((rule) => rule.source === '/fleet/assets/**');
  assert.deepEqual(assets?.headers, [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    'the hashed assets are the one thing that should be cached forever');

  assert.ok(sources.indexOf('/fleet/index.html') > generic, '/fleet/index.html must be listed after the generic rule');
  assert.ok(sources.indexOf('/fleet/assets/**') > generic,
    '/fleet/assets/** must be listed after the generic rule, or its css stays no-cache');
});

test('the spa filter carries the fleet app and the lockfile its build installs from', () => {
  const changes = jobBody(deploy, 'changes');
  // The array form only: the job's `outputs:` block also carries a bare `spa:` key, and a
  // match on that would let the filter lose every path without failing here.
  const filter = /^\s*spa:\s*(\[[^\]]*\])/m.exec(changes);
  assert.ok(filter, 'the spa path filter is missing from the changes job');
  for (const trigger of ['public/**', 'firebase.json', 'fleet-local/apps/spa/**', 'fleet-local/package-lock.json']) {
    assert.ok(filter[1].includes(trigger), `the spa filter must include ${trigger}`);
  }
});

test('deploy-spa builds the fleet app at /fleet/ and stages it unconditionally', () => {
  const job = jobBody(deploy, 'deploy-spa');
  assert.match(job, /if: needs\.changes\.outputs\.spa == 'true'/);

  const step = stepBody(job, 'Build and stage the fleet app at /fleet/');
  assert.match(step, /FLEET_SPA_BASE: \/fleet\//);
  assert.match(step, /npm ci --prefix fleet-local/);
  assert.match(step, /npm --prefix fleet-local run build -w @fleet-local\/spa/);
  assert.match(step, /rm -rf public\/fleet/);
  assert.match(step, /cp -R fleet-local\/apps\/spa\/dist public\/fleet/);
  assert.match(step, /test -f public\/fleet\/index\.html/);
  // Firebase publishes the whole public/ tree: a deploy that reached the site without this
  // step would delete the live app rather than leave it alone.
  assert.doesNotMatch(step, /^\s*if:/m, 'the staging must not be conditional');

  // The obfuscator rewrites public/js/** — it must never see the fleet bundle, so the
  // staging has to come after it.
  assert.ok(
    job.indexOf('Obfuscate SPA client JS') < job.indexOf('Build and stage the fleet app at /fleet/'),
    'the fleet bundle must be staged after obfuscation, never before it',
  );
});

test('the build refuses a dist that would ask for a runtime config that does not exist', () => {
  const step = stepBody(jobBody(deploy, 'deploy-spa'), 'Build and stage the fleet app at /fleet/');
  assert.match(step, /grep -q '\/fleet\/config\.js' fleet-local\/apps\/spa\/dist\/index\.html/,
    'a root-absolute script src rewritten against the base must fail the build');
  assert.match(step, /grep -q '\/fleet\/assets\/' fleet-local\/apps\/spa\/dist\/index\.html/,
    'a build whose base never took effect must fail before it is published');
});

test('the runtime config is injected at runtime, never from index.html', () => {
  assert.match(mainTsx, /script\.src = '\/config\.js'/);
  assert.doesNotMatch(spaHtml, /config\.js/,
    'a root-absolute script src in index.html is rewritten to /fleet/config.js by the build');
});

test('the SPA base is env-driven so one source serves both mounts', () => {
  assert.match(viteConfig, /base: process\.env\.FLEET_SPA_BASE \|\| '\/'/);
});

test('the Langfuse link is a runtime global, not a localhost origin', () => {
  assert.match(costsTsx, /window\.__FLEET_LANGFUSE_UI__/);
  assert.doesNotMatch(costsTsx, /localhost:3000/, 'a published app must not send an operator to a dead localhost origin');

  const job = jobBody(deploy, 'deploy-spa');
  assert.match(job, /FLEET_LANGFUSE_UI_URL: \$\{\{ vars\.FLEET_LANGFUSE_UI_URL \}\}/);
  assert.match(job, /window\.__FLEET_LANGFUSE_UI__='\$FLEET_LANGFUSE_UI_URL'/);
});

test('checks compile the fleet app, so a type error cannot reach the deploy', () => {
  assert.match(checks, /npm --prefix fleet-local run build -w @fleet-local\/spa/);
});

test('the platform Fleet view links to the published app', () => {
  assert.match(fleetView, /href: '\/fleet\/'/);
  assert.match(fleetView, /rel: 'noopener'/);
});
