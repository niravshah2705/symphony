'use strict';

// Contract test for the fleet app published as a microfrontend at platform.archagentix.com/fleet-embed/
// and MOUNTED into the platform's own Fleet view.
//
// The app is the Vite library build of fleet-local/apps/spa (vite.embed.config.ts), staged into
// public/fleet-embed by the deploy-spa job and published by `firebase deploy --only hosting:app`.
// The shapes below are the ones a future edit is most likely to undo:
//
//   * Firebase publishes the WHOLE public/ tree on every deploy. A run that skipped the staging
//     step would not leave the old /fleet-embed/ in place — it would DELETE it. So the staging is
//     unconditional inside the job: the `spa` filter decides whether the job runs, never whether
//     the bundle is staged.
//   * The bundle is a MODULE, not a page. An index.html in dist-embed means the standalone SPA was
//     built instead, and the host would mount a page — the exact delivery this change replaced.
//   * The host imports the entry by absolute path and the entry fetches its stylesheet from its
//     own directory, so the entry and the stylesheet keep stable names and must never be cached.
//     Everything else is content-hashed and cached forever.
//   * For a repeated header key the LAST matching rule wins, so the specific no-store rules have
//     to come after both the generic `**/*.@(css|json)` rule and the `/fleet-embed/**` rule.
//   * The app renders into a shadow root, which is what keeps its stylesheet out of the platform's
//     cascade. The host must therefore hand it the token and the origins (it must not initialise a
//     second Firebase app — app/duplicate-app — nor re-fetch /config.js), and must release the
//     mounted root when the view is discarded.
//   * The Agent view mounts ONE conversation off the same bundle, behind window.__FLEET_AGENT_CHAT__.
//     It is dark by default because the two chats are different agents — the omnibox turn posts
//     /api/agent/message and paints its rails from the routeResult, the fleet chat runs the org's
//     project agent through the control plane. The rules below are what keeps that mount from
//     becoming a second, unhosted, un-teared-down copy of the app.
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
const viteEmbed = read('fleet-local', 'apps', 'spa', 'vite.embed.config.ts');
const embedTsx = read('fleet-local', 'apps', 'spa', 'src', 'embed.tsx');
const fleetChat = read('fleet-local', 'apps', 'spa', 'src', 'copilot', 'chat', 'FleetChat.tsx');
const themeToggle = read('fleet-local', 'apps', 'spa', 'src', 'copilot', 'ThemeToggle.tsx');
const fleetView = read('public', 'js', 'views', 'fleet.js');
const agentView = read('public', 'js', 'views', 'agent.js');
const chatOnly = read('fleet-local', 'apps', 'spa', 'src', 'copilot', 'ChatOnly.tsx');
const useWorkspace = read('fleet-local', 'apps', 'spa', 'src', 'copilot', 'useWorkspace.ts');
const appJs = read('public', 'js', 'app.js');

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

const STAGING_STEP = 'Build and stage the fleet embed bundle at /fleet-embed/';

test('the app target no longer serves a standalone fleet app', () => {
  const rules = app.rewrites.map((rule) => [rule.source, rule.destination]);
  assert.deepEqual(rules, [
    ['/sitemap.xml', '/sitemap-platform.xml'],
    ['/.well-known/ai-catalog.json', '/ai-catalog.json'],
    ['**', '/index.html'],
  ], 'the /fleet rewrites are gone: the fleet app is mounted into the shell, not served as its own page');

  // /fleet-embed/** are REAL files staged into public/, so they must never be caught by the
  // catch-all — but a catch-all that answers them would only ever answer a 404, and the rules
  // below assume the files exist.
  const sources = app.headers.map((rule) => rule.source);
  assert.ok(!sources.some((source) => source.startsWith('/fleet/') || source === '/fleet'),
    'a /fleet cache rule survived the withdrawal');
});

test('the /fleet-embed cache rules come after the rules they override', () => {
  const sources = app.headers.map((rule) => rule.source);
  const generic = sources.indexOf('**/*.@(css|json)');
  assert.notEqual(generic, -1, 'the generic no-cache rule is missing — the /fleet-embed rules are ordered against it');

  const immutable = app.headers.find((rule) => rule.source === '/fleet-embed/**');
  assert.deepEqual(immutable?.headers, [{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }],
    'the hashed chunks are the one thing that should be cached forever');
  for (const entry of ['/fleet-embed/fleet-embed.js', '/fleet-embed/fleet-embed.css']) {
    const rule = app.headers.find((candidate) => candidate.source === entry);
    assert.deepEqual(rule?.headers, [{ key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' }],
      `${entry} is fetched by name on every visit and must never be cached, or a deploy leaves a browser on the old bundle`);
  }

  // Firebase matches every rule and keeps the LAST value for a repeated key.
  assert.ok(sources.indexOf('/fleet-embed/**') > generic, '/fleet-embed/** must be listed after the generic rule');
  for (const entry of ['/fleet-embed/fleet-embed.js', '/fleet-embed/fleet-embed.css']) {
    assert.ok(sources.indexOf(entry) > sources.indexOf('/fleet-embed/**'),
      `${entry} must be listed after /fleet-embed/**, or the immutable rule wins and the entry is cached for a year`);
  }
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

test('deploy-spa builds the embed bundle and stages it unconditionally', () => {
  const job = jobBody(deploy, 'deploy-spa');
  assert.match(job, /if: needs\.changes\.outputs\.spa == 'true'/);

  const step = stepBody(job, STAGING_STEP);
  assert.match(step, /npm ci --prefix fleet-local/);
  assert.match(step, /npm --prefix fleet-local run build:embed -w @fleet-local\/spa/);
  assert.match(step, /rm -rf public\/fleet-embed/);
  assert.match(step, /cp -R fleet-local\/apps\/spa\/dist-embed public\/fleet-embed/);
  assert.match(step, /test -f public\/fleet-embed\/fleet-embed\.js/);
  // Firebase publishes the whole public/ tree: a deploy that reached the site without this
  // step would delete the live bundle rather than leave it alone.
  assert.doesNotMatch(step, /^\s*if:/m, 'the staging must not be conditional');

  // The obfuscator rewrites public/js/** — it must never see the fleet bundle, so the staging
  // has to come after it.
  assert.ok(
    job.indexOf('Obfuscate SPA client JS') < job.indexOf(STAGING_STEP),
    'the fleet bundle must be staged after obfuscation, never before it',
  );
});

test('the staging refuses a dist that is not the mountable module', () => {
  const step = stepBody(jobBody(deploy, 'deploy-spa'), STAGING_STEP);
  assert.match(step, /\[ -f fleet-local\/apps\/spa\/dist-embed\/index\.html \]/,
    'an index.html in dist-embed means the standalone page was built — the host imports a module');
  assert.match(step, /\[ ! -f fleet-local\/apps\/spa\/dist-embed\/fleet-embed\.js \]/,
    'the entry the Fleet view imports must exist before anything is published');
  assert.match(step, /test -f fleet-local\/apps\/spa\/dist-embed\/fleet-embed\.css/,
    'mountFleet fetches ./fleet-embed.css next to the entry, so a hashed stylesheet would break the mount');

  // The standalone app is withdrawn from the site, so no step may stage it.
  assert.doesNotMatch(step, /cp -R fleet-local\/apps\/spa\/dist public\/fleet(?!-)/,
    'the standalone dist must not be published any more');
  assert.doesNotMatch(jobBody(deploy, 'deploy-spa'), /FLEET_SPA_BASE/,
    'the embed build has its own base; a runtime base belongs to the standalone build only');
});

test('checks compile both fleet builds, so a type error cannot reach the deploy', () => {
  assert.match(checks, /npm --prefix fleet-local run build -w @fleet-local\/spa/);
  assert.match(checks, /npm --prefix fleet-local run build:embed -w @fleet-local\/spa/);
});

test('the embed build emits one ES module with a stable stylesheet', () => {
  assert.match(viteEmbed, /base: '\/fleet-embed\/'/);
  assert.match(viteEmbed, /formats: \['es'\]/, 'library mode defaults to es AND umd for a single entry');
  assert.match(viteEmbed, /fileName: 'fleet-embed'/, 'the host imports this name');
  assert.match(viteEmbed, /cssFileName: 'fleet-embed'/, 'mountFleet fetches ./fleet-embed.css next to the entry');
  assert.doesNotMatch(viteEmbed, /inlineDynamicImports/,
    'inlining the lazy chunks would ship one huge file the platform would have to parse up front');
  // Library mode deliberately does NOT replace process.env.NODE_ENV (a real library must
  // let its consumer decide), and react / assistant-ui / copilotkit read it in top-level
  // statements. Without the define the entry throws `ReferenceError: process is not
  // defined` the moment the Fleet view imports it, and the browser shows the fallback.
  assert.match(viteEmbed, /'process\.env\.NODE_ENV': JSON\.stringify\('production'\)/,
    'the embed bundle must define process.env.NODE_ENV itself or the mount dies on import');
});

test('the mount takes its identity from the host instead of building its own', () => {
  assert.match(embedTsx, /export async function mountFleet\(/);
  assert.match(embedTsx, /setTokenProvider\(options\.getToken\)/);
  assert.match(embedTsx, /setEmbedded\(true\)/);
  // The page already initialised Firebase and loaded /config.js: a second initializeApp throws
  // app/duplicate-app, and a second config fetch is a request that answers nothing.
  assert.doesNotMatch(embedTsx, /initAuth|loadRuntimeConfig/);
  assert.match(embedTsx, /attachShadow\(\{ mode: 'open' \}\)/);
  assert.match(embedTsx, /unmount\(\)/, 'the host must be able to release the root');
});

test('nothing in the guest reaches for the document it is mounted inside', () => {
  assert.match(fleetChat, /enableInspector=\{false\}/,
    'the AG-UI inspector docks against the DOCUMENT and would shove the platform chrome sideways');
  assert.match(themeToggle, /isEmbedded\(\)/,
    'the embedded app follows the platform theme; writing the host documentElement would fight it');
  assert.match(viteEmbed, /__FLEET_PORTAL_ROOT__/,
    'third-party portals must land inside the shadow tree or their overlays render unstyled');
});

test('the platform Fleet view hosts the app and releases it', () => {
  assert.match(fleetView, /import\(EMBED_ENTRY\)/);
  assert.match(fleetView, /const EMBED_ENTRY = '\/fleet-embed\/fleet-embed\.js'/);
  assert.match(fleetView, /getToken: \(force\) => getFirebaseIdToken\(force\)/,
    'the app must send the platform session, and the source must never reject');
  assert.match(fleetView, /export function dispose\(\)/);
  assert.doesNotMatch(fleetView, /from '\.\.\/fleet-api\.js'/, 'the cross-origin client died with the native view it served');
  assert.doesNotMatch(fleetView, /href: '\/fleet\/'/, 'there is no standalone app to link to any more');

  assert.match(appJs, /for \(const entry of Object\.values\(routes\)\) entry\.dispose\(\);/,
    'freshView() is the one place every path discards #view, so it is where a mounted app is released');
  assert.match(appJs, /name === 'fleet' \? 'view view-fleet'/,
    'the mounted app paints the whole pane; syncShell would otherwise put the standard padding back');
});

// --------------------------------------------------------------------------- #/agent

test('the conversation mount shares the Fleet mount’s plumbing instead of duplicating it', () => {
  assert.match(embedTsx, /export async function mountFleetChat\(/);
  assert.match(embedTsx, /function mountTree\(/);
  assert.match(embedTsx, /mountTree\(container, options, <App \/>\)/);
  assert.match(embedTsx, /<ChatOnly/);
  // One shadow tree, one portal root, one theme observer for BOTH entries. These are the four rules
  // the cascade depends on (styles out of the host, overlays inside the tree, the platform palette
  // inherited), and a second copy of any of them is a mount that drifts the first time one is fixed.
  for (const [spelling, what] of [
    [/attachShadow\(\{ mode: 'open' \}\)/g, 'the shadow root'],
    [/__FLEET_PORTAL_ROOT__ = /g, 'the portal container'],
    [/new MutationObserver\(applyTheme\)/g, 'the theme observer'],
    [/setEmbedded\(true\)/g, 'the embedded flag'],
  ]) {
    assert.equal((embedTsx.match(spelling) ?? []).length, 1, `${what} is built twice, so the two entries can disagree about it`);
  }
  // The stylesheet is still fetched from the entry's own location, and still by that stable name.
  assert.match(embedTsx, /new URL\('\.\/fleet-embed\.css', import\.meta\.url\)/);
});

test('the Agent view gates the mount, pins the conversation id, and releases it', () => {
  // Same bundle, same path: a second entry would be a second build, cache rule and CSP surface.
  assert.match(agentView, /const EMBED_ENTRY = '\/fleet-embed\/fleet-embed\.js'/);
  assert.match(agentView, /window\.__FLEET_AGENT_CHAT__/, 'the swap is an operator decision, not a cleanup');
  assert.match(agentView, /configGlobal\('__FLEET_BFF__'\) !== ''/,
    'mounting against no control plane turns the pane into a wall of retry buttons');
  assert.match(agentView, /typeof module\?\.mountFleetChat !== 'function'/,
    'a browser holding the previous bundle exports only mountFleet: say so instead of painting nothing');
  assert.match(agentView, /export function dispose\(\)/, 'app.js discards #view through this, and a React root left running keeps its streams');
  assert.match(agentView, /getToken: \(force\) => getFirebaseIdToken\(force\)/);
  assert.match(agentView, /disposeChat\(\);/, 'both invalidate() and a fresh mount retire the previous root');
  // A refusal replaces the pane, and a stale generation means a newer mount already owns it; both
  // have to release the root rather than drop it, or it keeps rendering into a detached node.
  assert.match(agentView, /refused = true;\n\s*release\(\);/);
  assert.match(agentView, /if \(mine !== chatGeneration \|\| refused\) \{\n\s*release\(\);/);

  // The thread handle passes through: the platform mints conv_[A-Za-z0-9_-]{1,64} and the BFF keys
  // sessions.thread_id on the same shape, so the URL, the trace sessionId and the panel agree.
  const mountCall = /await module\.mountFleetChat\(mount, \{[\s\S]*?\n    \}\)/.exec(agentView);
  assert.ok(mountCall, 'the mount call is gone or reshaped');
  assert.match(mountCall[0], /threadId,/);
  assert.match(mountCall[0], /orgHint,/);
  // The platform's project id is NOT sent. Fleet project ids come from listProjects for the
  // resolved org, and matching two namespaces on luck is how a conversation gets filed under the
  // wrong project — useWorkspace only honours a pin it can find in that list.
  assert.doesNotMatch(mountCall[0], /projectId/, 'a platform project id must not reach the fleet mount');
  // The hint handed down is the workspace's own organisation, in both forms a fleet org matches on.
  assert.match(agentView, /orgHint: fleetOrgHint\(\)/);
  assert.match(agentView, /function fleetOrgHint\(\) \{[\s\S]*?activeWorkspaceOrganization\(context\)/);
  assert.match(agentView, /langfuseUi: configGlobal\('__FLEET_LANGFUSE_UI__'\)/,
    'the panel must not depend on a browser-reachable console, which self-hosting leaves empty');

  // Public and EULA-blocked stay vanilla: hydratePublicAgent is a docs read surface with no fleet
  // org, project or session, so there is nothing for a mount to pin.
  assert.match(agentView, /const useFleetChat = session\.enabled && !publicMode\(session\) && fleetChatEnabled\(\);/);
  const scaffoldBody = /function ensureAgentScaffold[\s\S]*?\n  return \{ root, pauseHost/.exec(agentView);
  assert.ok(scaffoldBody, 'ensureAgentScaffold no longer has the shape this test reads');
  assert.match(scaffoldBody[0], /if \(chat\) \{[\s\S]*?wrap\.replaceChildren\(pauseHost, chatSlot\)/,
    'the pause notices stay the platform’s; only the transcript and the composer move');
  assert.match(scaffoldBody[0], /\} else \{[\s\S]*?buildComposer\(stream/,
    'the vanilla composer is built only when nothing is mounted over it');
  assert.match(agentView, /'data-fleet-chat-note'/,
    'a pre-swap conversation with platform history is named, never left silently empty');
});

test('the conversation mount resolves its organisation instead of forwarding the host’s', () => {
  assert.match(chatOnly, /api\.me\(\)/);
  assert.match(chatOnly, /export function pickOrg\(/);
  // Only an id this call returned goes any further.
  assert.match(chatOnly, /orgs\.find\(\(o\) => o\.id === id \|\| o\.slug === id\)/);
  // A multi-org account gets no silent first-org fallback: answering about a tenant the person did
  // not ask about would put the transcript, the model list and the panel all in that other tenant.
  assert.match(chatOnly, /orgs\.length === 1 && orgs\[0\]/);
  assert.match(chatOnly, /onUnavailable\?\.\(phase\.reason, phase\.detail\)/);
  // The pin reaches the state machine: no localStorage adopt/write for a host-named thread, and the
  // transcript read is armed without waiting for a session row the pre-swap thread never gets.
  assert.match(useWorkspace, /if \(pinnedThread\) return;/);
  assert.match(useWorkspace, /const started = runBegun \|\| Boolean\(active\) \|\| Boolean\(pinnedThread\);/);
});
