'use strict';

// Infra contract for the admin console: the pieces must agree with each other,
// not just exist. A rotation of any one half (tf env name, workflow image id,
// firebase target, config global) that forgets the other halves is exactly the
// silent breakage this file refuses to merge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const TF = path.join(ROOT, 'deploy', 'gcp', 'terraform');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readTf = (name) => fs.readFileSync(path.join(TF, name), 'utf8');

const adminTf = readTf('admin_service.tf');
const variablesTf = readTf('variables.tf');
const localsTf = readTf('locals.tf');
const firebaseTf = readTf('firebase.tf');
const cloudRunTf = readTf('cloud_run.tf');
const dockerfile = read('deploy', 'gcp', 'Dockerfile.admin');
const firebaseJson = JSON.parse(read('firebase.json'));
const firebaserc = JSON.parse(read('.firebaserc'));
const deployYml = read('.github', 'workflows', 'deploy.yml');
const deployAdminYml = read('.github', 'workflows', 'deploy-admin.yml');

test('admin service is publicly reachable but app-gated, with the documented env', () => {
  assert.match(adminTf, /ingress\s*=\s*"INGRESS_TRAFFIC_ALL"/);
  assert.match(adminTf, /resource "google_cloud_run_v2_service_iam_member" "public_reaches_admin"[\s\S]*?member\s*=\s*"allUsers"/);
  // "PORT" is a Cloud Run reserved env name (declaring it fails service creation
  // with a 400), so the port travels under the service-prefixed name.
  for (const name of ['ADMIN_SERVICE_PORT', 'ADMIN_ALLOWED_EMAILS', 'ADMIN_UI_ORIGIN', 'ORG_URL', 'SETTINGS_URL', 'BILLING_URL']) {
    assert.ok(adminTf.includes(`${name} `) || adminTf.includes(`${name} =`), `admin env missing ${name}`);
  }
  assert.ok(!/(^|[{,\s])PORT\s*=/.test(adminTf), 'admin_service.tf must not declare the reserved PORT env');
  // The internal token is the whole S2S authorization: same count-gating as
  // billing (no secret => no env => upstreams fail closed).
  assert.match(adminTf, /google_secret_manager_secret\.internal_api_token\[\*\]\.secret_id/);
  // Substrate is a capability, not a URL: admin gets the address only.
  assert.match(adminTf, /local\.substrate_enabled \? \{ SUBSTRATE_URL = var\.substrate_url \} : \{\}/);
  assert.ok(!adminTf.includes('SUBSTRATE_WORKER_POOL'), 'substrate control env must not leak into admin');
  assert.ok(!adminTf.includes('SUBSTRATE_TOKEN'), 'no substrate bearer in plaintext env');
});

test('admin SA holds exactly the upstream grants and nothing more', () => {
  assert.match(adminTf, /roles\/firebaseauth\.admin/);
  for (const [res, svc] of [['admin_invokes_org', 'google_cloud_run_v2_service.org'], ['admin_invokes_settings', 'google_cloud_run_v2_service.settings'], ['admin_invokes_billing', 'google_cloud_run_v2_service.billing']]) {
    const svcRe = svc.replace(/\./g, '\\.');
    const m = adminTf.match(new RegExp(`resource "google_cloud_run_v2_service_iam_member" "${res}"[\\s\\S]*?name\\s*=\\s*${svcRe}\\.name`));
    assert.ok(m, `${res} must bind run.invoker on ${svc}`);
  }
  // It must NOT hold provider-secret or vault access — settings is the secret source.
  assert.ok(!adminTf.includes('archagentix--common'), 'admin must not reference provider secrets directly');
});

test('operator inputs default to the intended console access', () => {
  const emails = variablesTf.match(/variable "admin_allowed_emails"[\s\S]*?default\s*=\s*"([^"]*)"/);
  assert.ok(emails, 'admin_allowed_emails variable missing');
  assert.equal(emails[1], 'niravshah2705@gmail.com');
  const domain = variablesTf.match(/variable "admin_custom_domain"[\s\S]*?default\s*=\s*"([^"]*)"/);
  assert.equal(domain[1], 'admin.archagentix.com');
  // The CORS allowlist is the whole set of origins the console is served from.
  // Both halves come from local.admin_site_hosts so CORS and authorized_domains
  // cannot drift; dropping a host from CORS kills boot, dropping it from the
  // auth list lets the page load and then refuses sign-in.
  assert.match(localsTf, /admin_site_hosts\s*=\s*\[\s*"\$\{local\.admin_site_id\}\.web\.app",\s*"\$\{local\.admin_site_id\}\.firebaseapp\.com"\s*\]/);
  assert.match(localsTf, /admin_ui_origins\s*=\s*concat\(\s*\[\s*for h in local\.admin_site_hosts : "https:\/\/\$\{h\}"/);
  assert.match(localsTf, /for d in local\.admin_domains : "https:\/\/\$\{d\}"/);
  assert.match(localsTf, /admin_ui_origin\s*=\s*join\(","\s*,\s*local\.admin_ui_origins\)/);
});

test('firebase hosting: site, domain and authorized domains all carry admin', () => {
  assert.match(firebaseTf, /resource "google_firebase_hosting_site" "admin"[\s\S]*?site_id\s*=\s*local\.admin_site_id/);
  assert.match(firebaseTf, /resource "google_firebase_hosting_custom_domain" "admin"/);
  assert.match(firebaseTf, /authorized_domains = concat\(\[[\s\S]*?local\.admin_domains, local\.admin_site_hosts\)/);
  // The gateway's custom-domain join lists admin too (single source of the set).
  assert.ok(cloudRunTf.includes('local.admin_domains'));
});

test('firebase.json + .firebaserc bind the admin target noindex', () => {
  const target = firebaseJson.hosting.find((h) => h.target === 'admin');
  assert.ok(target, 'hosting target "admin" missing');
  assert.equal(target.public, 'admin');
  const allHeaders = target.headers.flatMap((h) => h.headers.map((x) => `${x.key}:${x.value}`));
  assert.ok(allHeaders.includes('X-Robots-Tag:noindex, nofollow'));
  assert.ok(allHeaders.some((h) => h.startsWith('Content-Security-Policy:') && h.includes("frame-ancestors 'none'")));
  assert.deepEqual(firebaserc.targets['adlc-9e72f'].hosting.admin, ['adlc-9e72f-admin']);
  assert.match(localsTf, /admin_site_id\s*=\s*"\$\{var\.project_id\}-admin"/);
});

test('image build: Dockerfile and deploy.yml agree on the service id', () => {
  assert.match(dockerfile, /--workspace=@software-factory\/admin/);
  assert.match(dockerfile, /EXPOSE 8080/);
  assert.match(dockerfile, /CMD \["node", "services\/admin\/src\/index\.js"\]/);
  assert.match(deployYml, /admin:\s*\['services\/admin\/\*\*', 'deploy\/gcp\/Dockerfile\.admin'\]/);
  assert.match(deployYml, /\[ "\$ADMIN"\s*=\s*"true" \]; then push admin admin-service deploy\/gcp\/Dockerfile\.admin/);
  assert.match(deployYml, /write_tag admin resolve admin admin-service/);
  assert.match(deployYml, /-var="admin_image_tag=\$\{\{ steps\.tags\.outputs\.admin \}\}"/);
  assert.match(localsTf, /admin_image\s*=\s*"\$\{local\.image_base\}\/\$\{var\.admin_service_name\}:\$\{local\.admin_tag\}"/);
  assert.match(variablesTf, /variable "admin_service_name"[\s\S]*?default\s*=\s*"admin-service"/);
});

test('the console shell is gated on authorization, not on sign-in', () => {
  const page = read('admin', 'app.mjs');
  // Authentication is not authorization: the tabs must follow an allowlisted
  // read (adminOk), never the mere presence of a Firebase user. Otherwise any
  // Google account sees the whole console until the first 403 lands.
  assert.match(page, /var adminOk = false;/);
  assert.match(page, /\$\('tabs'\)\.hidden = !adminOk;/);
  assert.match(page, /showPanel\(name\) \{\s*var signed = adminOk;/);
  assert.ok(!/\$\('tabs'\)\.hidden = !currentUser;/.test(page), 'tabs must not track authentication alone');
  // A refused session must still be able to sign out, so the signed-in bar
  // (its Sign out) stays bound to the user, not to adminOk.
  assert.match(page, /\$\('signed-in'\)\.hidden = !currentUser;/);
  // And a network-level failure names the origin pair instead of "Failed to fetch".
  assert.match(page, /Cannot reach the admin API at ' \+ cfg\.apiBase \+ ' from ' \+ location\.origin/);
  // A 401 on an hour-old ID token is a refresh, not a refusal: without the
  // forced re-issue, a tab left open reports an allowlist problem it does not have.
  assert.match(page, /res = await send\(path, opts, await refreshAccessToken\(\)\);/);
  assert.match(page, /return currentUser\.getIdToken\(!!refresh\);/);
  // And a call with no session at all says so instead of throwing on null.
  assert.match(page, /Your session has ended/);
  // The origin message must not swallow it: only a network TypeError is a
  // cross-origin refusal.
  assert.match(page, /if \(!\(err instanceof TypeError\)\) throw err;/);
  // 401 and 403 stay separate answers: one is a re-sign-in, the other a refusal.
  assert.match(page, /if \(res\.status === 401\) \{[\s\S]*?if \(res\.status === 403\) \{/);
});

test('UI deploy pins the config global the page actually reads', () => {
  assert.match(deployAdminYml, /--only hosting:admin/);
  // The workflow overwrites admin/config.js with exactly the global app.mjs reads.
  const workflowGlobal = deployAdminYml.match(/window\.(__[A-Z_]+_CONFIG__) = \{ apiBase:/);
  assert.ok(workflowGlobal, 'deploy-admin.yml generates no runtime config');
  const committed = read('admin', 'config.js');
  assert.ok(committed.includes(`${workflowGlobal[1]} = {`), 'committed admin/config.js uses a different global than the workflow generates');
  const page = read('admin', 'app.mjs');
  assert.ok(page.includes(workflowGlobal[1]), 'admin/app.mjs does not read the generated config global');
  // No event-payload interpolation in the workflow (script-injection gate).
  assert.ok(!deployAdminYml.includes('github.event.'), 'workflow must not interpolate raw event payloads');
});
