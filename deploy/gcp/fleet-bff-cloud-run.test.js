'use strict';

// Contract tests for the fleet BFF's Cloud Run edge leg (deploy/gcp/terraform/
// fleet_bff_service.tf) and the seams it crosses: the app's role and sweep-mode switches
// (fleet-local/apps/control-plane/src/roles.ts, jobs/sweep.ts, db/advisory.ts) and the CI steps
// that build, tag, apply and seed it (.github/workflows/deploy.yml).
//
// Every assertion here guards a failure that produces no error: a credential shipped as a
// plaintext env, a sweeper that runs twice and double-bills, an edge that boots believing it has
// a delegate it cannot reach, a Job whose entrypoint was renamed. All of those apply clean.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readTf = (name) => read('deploy', 'gcp', 'terraform', name);

const bffTf = readTf('fleet_bff_service.tf');
const variablesTf = readTf('variables.tf');
const rolesTs = read('fleet-local', 'apps', 'control-plane', 'src', 'roles.ts');
const serverTs = read('fleet-local', 'apps', 'control-plane', 'src', 'server.ts');
const configTs = read('fleet-local', 'apps', 'control-plane', 'src', 'config.ts');
const sweepTs = read('fleet-local', 'apps', 'control-plane', 'src', 'jobs', 'sweep.ts');
const advisoryTs = read('fleet-local', 'apps', 'control-plane', 'src', 'db', 'advisory.ts');
const relayTs = read('fleet-local', 'apps', 'control-plane', 'src', 'kagent', 'relay.ts');
const a2aTs = read('fleet-local', 'apps', 'control-plane', 'src', 'kagent', 'a2a.ts');
const internalTs = read('fleet-local', 'apps', 'control-plane', 'src', 'routes', 'internal.ts');
const leaseTs = read('fleet-local', 'apps', 'control-plane', 'src', 'queue', 'onboard-lease.ts');
const onboardingRunTs = read('fleet-local', 'apps', 'control-plane', 'src', 'onboarding', 'run.ts');
const orgsTs = read('fleet-local', 'apps', 'control-plane', 'src', 'routes', 'orgs.ts');
const deployYml = read('.github', 'workflows', 'deploy.yml');

// Terraform comments start with `#`, TypeScript with `//`. A negative assertion must not be
// satisfied by the sentence explaining why the thing is absent — otherwise a reverted line and a
// comment about that line are indistinguishable.
const stripComments = (text, marker) => text
  .split('\n')
  .filter((line) => !line.trim().startsWith(marker))
  .join('\n');
const tfCode = stripComments(bffTf, '#');

// The body of a block, found by brace matching from its header. Headers must include the opening
// brace (or be a call whose first `{` is the region being inspected).
function block(source, header) {
  const at = source.indexOf(header);
  assert.notEqual(at, -1, `missing block: ${header}`);
  let depth = 0;
  for (let i = source.indexOf('{', at); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') depth -= 1;
    else continue;
    if (depth === 0) return source.slice(at, i + 1);
  }
  throw new Error(`unbalanced braces in ${header}`);
}

const resourceHeaders = [...bffTf.matchAll(/^resource "([a-z0-9_]+)" "([a-z0-9_]+)" \{/gm)]
  .map((m) => m[0]);

test('the edge is one new file with a stated, reviewable resource inventory', () => {
  // 17: the SA, two minted secrets (+versions, +accessors), the seeded ids (+accessor), the
  // service, its public invoker, the firestore grant, the sweep Job, the scheduler SA, its grant,
  // and the tick. The number is the assertion: an unlisted resource is a grant or a credential
  // that nobody reviewed, and a smaller list means one silently disappeared.
  assert.equal(resourceHeaders.length, 17, `unexpected resource set:\n${resourceHeaders.join('')}`);
  assert.deepEqual(
    resourceHeaders.map((h) => {
      const [, type, name] = h.match(/^resource "([a-z0-9_]+)" "([a-z0-9_]+)" \{$/);
      return `${type}.${name}`;
    }).sort(),
    [
      'google_cloud_run_v2_job.fleet_bff_sweep',
      'google_cloud_run_v2_job_iam_member.fleet_bff_scheduler_runs_job',
      'google_cloud_run_v2_service.fleet_bff',
      'google_cloud_run_v2_service_iam_member.public_reaches_fleet_bff',
      'google_cloud_scheduler_job.fleet_bff_sweep',
      'google_project_iam_member.fleet_bff_firestore_user',
      'google_secret_manager_secret.fleet_bff_seeded',
      'google_secret_manager_secret.fleet_bff_session_secret',
      'google_secret_manager_secret.fleet_bff_provisioner_token',
      'google_secret_manager_secret_iam_member.fleet_bff_minted_accessor',
      'google_secret_manager_secret_iam_member.fleet_bff_seeded_accessor',
      'google_secret_manager_secret_version.fleet_bff_session_secret',
      'google_secret_manager_secret_version.fleet_bff_provisioner_token',
      'google_service_account.fleet_bff',
      'google_service_account.fleet_bff_scheduler',
      'random_password.fleet_bff_provisioner_token',
      'random_password.fleet_bff_session_secret',
    ].sort(),
  );
});

test('every resource is gated on fleet_bff_enabled, whose default is off', () => {
  // The migration is opt-in. A stack that never turns it on must plan to zero diff, because a
  // half-configured edge serving /api beside the in-cluster BFF means two writers of one session
  // table and two sweepers of one billing queue.
  assert.match(variablesTf, /variable "fleet_bff_enabled"[\s\S]*?default\s+= false/);
  for (const header of resourceHeaders) {
    assert.match(
      block(bffTf, header),
      /^\s*(count|for_each)\s+= (local\.fleet_bff_on|local\.fleet_bff_sweeps|length\(local\.fleet_bff_sweeps\))/m,
      `${header.split('\n')[0].trim()} is not gated on the opt-in (or on the sweep map derived from it)`,
    );
  }
  // One derivation, so no Job can be scheduled while the feature is off.
  assert.match(bffTf, /fleet_bff_sweeps\s*=\s*local\.fleet_bff_on \? var\.fleet_bff_sweep_schedules : \{\}/);
});

test('the edge declares its role and does not inherit the platform cloud profile', () => {
  assert.match(bffTf, /FLEET_ROLE\s*=\s*"edge"/);
  assert.match(rolesTs, /const ROLES: readonly FleetRole\[\] = \['all', 'edge', 'cluster'\]/);
  assert.match(configTs, /role: parseRole\(opt\('FLEET_ROLE', 'all'\)\)/);

  // local.common_env is the packages/shared profile (STORE_BACKEND, MESSAGING_MODE, PUBSUB_*
  // topics, AUTH_MODE=firebase, the Firebase web config). The BFF imports @fleet-local/shared and
  // reads none of it; merging that map would claim this service writes the platform's store.
  const plainEnv = localSource('fleet_bff_plain_env');
  assert.ok(plainEnv.includes('FLEET_ROLE'), 'the plain env must be read whole, not as a brace-matched slice');
  assert.ok(!plainEnv.includes('local.common_env'), 'the platform env map must not be merged into the fleet edge');
  assert.ok(!plainEnv.includes('local.substrate'), 'substrate env is a capability for the control plane, not the browser-facing edge');
});

test('no cluster, SPA, or platform-secret input reaches a browser-facing container', () => {
  // The edge's security claim is that the container a browser can reach cannot mutate a tenant.
  // Each name below would quietly reverse it (a kube credential, a cluster role) or is the old
  // in-cluster Deployment's shape (mounted SPA, chart paths, the platform's own secret refs).
  for (const forbidden of [
    'GOOGLE_APPLICATION_CREDENTIALS', 'KUBECONFIG', 'TENANT_CHART_PATH',
    'SUBSTRATE_', 'OPENROUTER_MANAGEMENT_SECRET_NAME', 'PLATFORM_SECRET_NAME', 'FIREBASE_',
    'roles/container.admin', 'workload_identity_pool', 'helm', 'kubectl',
  ]) {
    assert.ok(!tfCode.toLowerCase().includes(forbidden.toLowerCase()), `fleet_bff_service.tf must not reference ${forbidden}`);
  }
  // PORT is reserved by Cloud Run: declaring it fails revision creation with a 400.
  assert.ok(!/(^|[{,\s])PORT\s*=/.test(tfCode), 'the reserved PORT env must not be declared');
});

test('the edge accepts a Firebase ID token and answers the platform origin, cross-origin', () => {
  // The platform workspace page (platform.archagentix.com) calls the hosted edge cross-origin,
  // carrying its Firebase Auth ID token as `Authorization: Bearer`. Two PLAIN env names carry the
  // bridge — both audience strings / an allowlist, never a credential — and neither is
  // FIREBASE_-named, because the token is verified with jose against the Google STS JWKS the
  // Google path already uses (no firebase-admin, no second key source).
  const plainEnv = localSource('fleet_bff_plain_env');
  assert.match(plainEnv, /FLEET_AUTH_PROJECT_ID = trimspace\(var\.fleet_bff_auth_project_id\)/);
  assert.match(plainEnv, /FLEET_ALLOWED_ORIGINS = join\(",", \[for o in var\.fleet_bff_allowed_origins/);
  assert.match(configTs, /authProjectId: opt\('FLEET_AUTH_PROJECT_ID', ''\)/);
  assert.match(configTs, /allowedOrigins: splitList\(opt\('FLEET_ALLOWED_ORIGINS', ''\)\)/);

  // The variables default off (Google-only, no CORS ⇒ byte-identical to before), and the project
  // id carries the same shape config.ts refuses to boot without.
  assert.match(variablesTf, /variable "fleet_bff_auth_project_id"[\s\S]*?default\s+= ""/);
  assert.match(variablesTf, /variable "fleet_bff_allowed_origins"[\s\S]*?default\s+= \[\]/);
  assert.match(variablesTf, /variable "fleet_bff_auth_project_id"[\s\S]*?\{6,30\}[\s\S]*?validation|validation[\s\S]*?\{6,30\}/);

  // Enabling the edge without the bridge is a plan-time refusal, not a live 401 in a browser.
  const svc = block(bffTf, 'resource "google_cloud_run_v2_service" "fleet_bff" {');
  assert.match(svc, /condition\s*=\s*trimspace\(var\.fleet_bff_auth_project_id\) != ""/);
  assert.match(svc, /condition\s*=\s*length\(\[for o in var\.fleet_bff_allowed_origins : trimspace\(o\) if trimspace\(o\) != ""\]\) > 0/);

  // The naming guard is enforced, not documented: a FIREBASE_* env never reaches the container.
  assert.match(block(bffTf, 'check "fleet_bff_env_naming" {'), /!can\(regex\("FIREBASE", k\)\)/);

  // The verifier lives in auth/firebase.ts, reuses google.ts's JWKS, and pulls in no SDK.
  const firebaseTs = read('fleet-local', 'apps', 'control-plane', 'src', 'auth', 'firebase.ts');
  const googleTs = read('fleet-local', 'apps', 'control-plane', 'src', 'auth', 'google.ts');
  assert.match(firebaseTs, /export async function verifyFirebaseIdToken/);
  assert.match(firebaseTs, /securetoken\.google\.com\/\$\{config\.authProjectId\}/);
  assert.match(googleTs, /export \{ remoteJwks \}/);
  assert.doesNotMatch(firebaseTs, /firebase-admin/, 'no SDK dependency and no second key source');
  // The plugin only reaches the Firebase verifier when authProjectId is set, so kind stays Google-only.
  const pluginTs = read('fleet-local', 'apps', 'control-plane', 'src', 'auth', 'plugin.ts');
  assert.match(pluginTs, /if \(config\.authProjectId\) \{/);
  assert.match(pluginTs, /verifyFirebaseIdToken\(token\)/);

  // CORS is Bearer-only: no allow-credentials ever, and an empty allowlist registers nothing.
  const corsTs = read('fleet-local', 'apps', 'control-plane', 'src', 'http', 'cors.ts');
  assert.match(corsTs, /export function registerCors/);
  assert.match(corsTs, /if \(config\.allowedOrigins\.length === 0\) return/);
  assert.doesNotMatch(corsTs, /setHeader\(\s*['"]Access-Control-Allow-Credentials/i,
    'the caller never relies on a third-party cookie, so the edge must not advertise credentialed CORS');
});

test('the edge serves no bundled SPA, even though its image contains one', () => {
  // deploy/bff/Dockerfile:36 bakes SPA_ROOT=/app/apps/spa/dist and that path exists in the
  // fallback then answers a mis-typed /api or /internal call with index.html and a 200. The hosted
  // SPA lives on Firebase Hosting; the fallback exists for kind's single-container shape.
  assert.match(read('fleet-local', 'deploy', 'bff', 'Dockerfile'), /ENV NODE_ENV=production \\\n    SPA_ROOT=\/app\/apps\/spa\/dist/);
  assert.match(localSource('fleet_bff_plain_env'), /SPA_ROOT = ""/);
  assert.match(serverTs, /if \(config\.spaRoot && servesBrowser\(config\.role\)\)/);
});

test('the identity the edge runs as is its own and holds one GCP role', () => {
  assert.match(bffTf, /account_id\s*=\s*"fleet-bff-sa"/);
  // P5 shrinks the in-cluster fleet-bff SA from cluster-admin. This file must not re-widen the
  // edge with a role of its own: the only project grant is the Credentials drop-box read.
  assert.deepEqual(
    [...bffTf.matchAll(/^resource "google_project_iam_member"[\s\S]*?role\s*=\s*"([^"]+)"/gm)].map((m) => m[1]),
    ['roles/datastore.user'],
  );
  // The drop box lives in another project by nature (the kind stack reads adlc-9e72f), and
  // google_project_iam_member cannot reach across. A binding for a foreign project id is either
  // an apply error or a grant on a project this stack does not own, so it is made only when the
  // value names this one.
  assert.match(bffTf, /count = local\.fleet_bff_on && trimspace\(var\.fleet_bff_secrets_firestore_project\) == var\.project_id \? 1 : 0/);
});

test('SECRETS_FIRESTORE_PROJECT is always stated, because Cloud Run injects the fallback', () => {
  // config.ts: secretsFirestoreProject = opt('SECRETS_FIRESTORE_PROJECT', opt('GOOGLE_CLOUD_PROJECT', '')).
  // Omitting the name does NOT mean unset on Cloud Run — the platform injects GOOGLE_CLOUD_PROJECT
  // — so omission silently points the Credentials tab at this stack's own collection, which has
  // no datastore.user binding when the variable is empty. An explicit "" is the only inert state.
  assert.match(configTs, /secretsFirestoreProject: opt\('SECRETS_FIRESTORE_PROJECT', opt\('GOOGLE_CLOUD_PROJECT', ''\)\)/);
  assert.match(bffTf, /\{ SECRETS_FIRESTORE_PROJECT = trimspace\(var\.fleet_bff_secrets_firestore_project\) \}/);
});

test('every credential arrives by secret ref, and only the two ownerless values are minted', () => {
  // The env->secret map is the single place a credential name is spelled, and both containers
  // iterate it. Asserted against the file (not an extracted block) because the merge's first
  // argument closes on its own line.
  assert.match(bffTf, /\{ for k, v in var\.fleet_bff_secret_ids : k => v \}/);
  assert.match(bffTf, /FLEET_SESSION_SECRET\s*=\s*"fleet-session-secret"/);
  assert.match(bffTf, /FLEET_PROVISIONER_TOKEN\s*=\s*"fleet-provisioner-token"/);
  assert.equal([...bffTf.matchAll(/^resource "random_password"/gm)].length, 2);
  assert.deepEqual(
    [...bffTf.matchAll(/^resource "random_password" "([a-z0-9_]+)"/gm)].map((m) => m[1]).sort(),
    ['fleet_bff_provisioner_token', 'fleet_bff_session_secret'],
  );

  // A minted third-party key is worse than a missing one: LiteLLM rejects it forever and the
  // service boots, so the failure surfaces on the first model call. Hence the four seeded ids are
  // created empty here and versioned by CI.
  assert.match(bffTf, /resource "google_secret_manager_secret" "fleet_bff_seeded"[\s\S]*?for_each = local\.fleet_bff_on \? var\.fleet_bff_secret_ids : \{\}/);
  assert.ok(!/resource "google_secret_manager_secret_version" "fleet_bff_seeded"/.test(bffTf),
    'Terraform must not write a version for a key it cannot mint');
  // prevent_destroy on all three secret resources: the session key logs every browser out if it
  // goes, and a seeded id that disappears takes the operator's published value with it.
  for (const name of ['fleet_bff_session_secret', 'fleet_bff_provisioner_token', 'fleet_bff_seeded']) {
    assert.match(block(bffTf, `resource "google_secret_manager_secret" "${name}" {`), /prevent_destroy = true/);
  }

  // Service and Job must mount the same set, or the sweep container boots without a database and
  // every tick reports a connection failure that reads as an unhealthy Job rather than a misconfig.
  assert.equal([...bffTf.matchAll(/for_each = local\.fleet_bff_secret_env/g)].length, 2);
  assert.equal([...bffTf.matchAll(/version = "latest"/g)].length, 2, 'rotated secrets read at latest');
  // No credential is ever a plaintext env value: the plain map is merged from role, origin,
  // client id, urls, config and the drop-box project only.
  const plainEnv = localSource('fleet_bff_plain_env');
  for (const secret of ['FLEET_DATABASE_URL', 'LITELLM_MASTER_KEY', 'FLEXPRICE_API_KEY', 'LANGFUSE_SECRET_KEY',
    'FLEET_SESSION_SECRET', 'FLEET_PROVISIONER_TOKEN']) {
    assert.ok(!plainEnv.includes(`${secret} =`), `${secret} must not be a plaintext env value`);
  }
});

test('the service is browser-facing, long-streaming, gen2, and probed on an unauthenticated path', () => {
  const svc = block(bffTf, 'resource "google_cloud_run_v2_service" "fleet_bff" {');
  // The SPA calls this cross-origin (app.fleet.dev and platform.archagentix.com must coexist),
  // and access control is the Google ID token the app verifies — not the transport.
  assert.match(svc, /ingress\s*=\s*"INGRESS_TRAFFIC_ALL"/);
  assert.match(bffTf, /resource "google_cloud_run_v2_service_iam_member" "public_reaches_fleet_bff"[\s\S]*?member\s*=\s*"allUsers"/);
  // routes/a2a.ts pipes the controller's SSE body to the browser for the length of a turn, which
  // is longer than Cloud Run's 300s default.
  assert.match(svc, /timeout\s*=\s*"3600s"/);
  assert.equal([...bffTf.matchAll(/execution_environment\s*=\s*"EXECUTION_ENVIRONMENT_GEN2"/g)].length, 2, 'service and Job are both gen2');
  assert.match(svc, /max_instance_request_concurrency = var\.fleet_bff_concurrency/);
  assert.match(svc, /container_port = 8080/);
  assert.equal([...svc.matchAll(/path = "\/healthz"/g)].length, 2, 'startup and liveness both probe /healthz');
  // The probe is only safe while /healthz is registered ahead of the auth routes: the ordering is
  // an argument in a code comment, and if auth ever moves to a global preHandler both probes 503
  // and the symptom reads like a code regression.
  assert.ok(
    serverTs.indexOf("'/healthz'") < serverTs.indexOf('app.register(authRoutes)'),
    '/healthz must stay registered ahead of the auth routes',
  );

  // The two claims that make this the edge rather than a second copy of the in-cluster BFF.
  assert.match(rolesTs, /export function servesClusterApi\(role: FleetRole\): boolean \{\n  return role === 'cluster'/);
  assert.match(rolesTs, /export function holdsClusterAccess\(role: FleetRole\): boolean \{\n  return role !== 'edge'/);
});

test('the edge reaches the cluster only through the VPC, and refuses to be enabled without it', () => {
  const svc = block(bffTf, 'resource "google_cloud_run_v2_service" "fleet_bff" {');
  assert.match(svc, /vpc_access \{\n\s*egress = var\.vpc_egress_mode/);
  assert.match(svc, /network_interfaces \{\n\s*network\s+= var\.vpc_network\n\s*subnetwork = var\.vpc_subnet/);
  // Without the VPC the service renders, answers the org list, and then fails every onboarding
  // step with a connection error that never mentions the cause.
  assert.match(svc, /condition\s*=\s*var\.vpc_network != "" && var\.vpc_subnet != ""/);
  assert.match(svc, /condition\s*=\s*try\(endswith\(local\.vpc_egress_subnet\.network, "\/\$\{var\.vpc_network\}"\), true\)/);
  // Terraform's `||` is eager: `x == null || x.attr` ERRORS when x is null instead of
  // reading as satisfied, which refused the whole apply with both VPC flags off (2026-12-08).
  assert.doesNotMatch(svc, /local\.vpc_egress_subnet == null \|\| endswith/, 'the null guard must live inside try()');
  // role=edge with no delegate is the same class of failure one step later. config.ts already
  // refuses it at boot; a plan-time refusal names the fronts instead of a 500 in a browser.
  assert.match(configTs, /role=edge needs FLEET_PROVISIONER_URL and FLEET_PROVISIONER_TOKEN/);
  assert.match(svc, /condition\s*=\s*lookup\(local\.fleet_bff_plain_env, "FLEET_PROVISIONER_URL", ""\) != ""/);
  // The DSN is the one required value Terraform cannot mint (its password belongs to the
  // flexprice root's Namespace), so the refusal has to name the secret rather than 400 on apply.
  assert.match(svc, /condition\s*=\s*contains\(keys\(var\.fleet_bff_secret_ids\), "FLEET_DATABASE_URL"\)/);
  assert.match(svc, /condition\s*=\s*trimspace\(var\.fleet_bff_public_origin\) != "" && trimspace\(var\.fleet_bff_google_client_id\) != ""/);
  // HCL merge precedence is silent: a name written twice means one of the two values never ships.
  assert.match(bffTf, /fleet_bff_env_collisions = setintersection\(local\.fleet_bff_reserved_env, toset\(keys\(var\.fleet_bff_config\)\)\)/);
  assert.match(svc, /condition = length\(local\.fleet_bff_env_collisions\) == 0/);
});

test('the URL names the edge may be given are exactly the ones config.ts reads', () => {
  // A typo (`LITELM_URL`) ships an env nothing reads, so the container keeps dialing the
  // in-cluster ClusterDNS default — which off-node is unroutable. The allowlist is therefore
  // checked against the app rather than maintained by hand.
  const listSrc = (bffTf.match(/fleet_bff_url_names = toset\(\[([\s\S]*?)\]\)/) || [])[1] || '';
  const urlNames = [...listSrc.matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
  assert.ok(urlNames.length >= 5, `expected several URL overrides, got ${urlNames.join(', ')}`);
  const readable = new Set([...configTs.matchAll(/\b(?:opt|req)\(\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]));
  for (const name of urlNames) {
    assert.ok(readable.has(name), `${name} is offered to the edge but config.ts never reads it`);
  }
  // The list is enforced, not merely documented: the check block refuses any other key.
  assert.match(block(bffTf, 'check "fleet_bff_urls" {'), /contains\(local\.fleet_bff_url_names, k\)/);
  // kagent cannot be fronted — its A2A port sits behind a podSelector NetworkPolicy that drops
  // node-originated LB traffic — so the edge reaches it through the provisioner relay. Recorded
  // here so a future "just add a front" has to argue with the policy instead of discovering it
  // live on the agent conversation page.
  assert.match(bffTf, /KAGENT_CONTROLLER_URL[\s\S]{0,600}cannot be fronted|cannot be fronted[\s\S]{0,600}KAGENT_CONTROLLER_URL/);
  assert.match(bffTf, /\/internal\/cluster\/a2a/);
});

test('one sweep name, one Job, one tick — and the Job exits instead of serving', () => {
  const job = block(bffTf, 'resource "google_cloud_run_v2_job" "fleet_bff_sweep" {');
  // parallelism 1 + task_count 1: two tasks of the same sweep are two writers of one queue, and
  // the advisory lock is the backstop, not the design.
  assert.match(job, /parallelism = 1/);
  assert.match(job, /task_count\s+= 1/);
  assert.match(job, /command = \["node"\]/);
  assert.match(job, /args\s+= \["apps\/control-plane\/dist\/jobs\/sweep\.js", each\.key\]/);
  assert.match(job, /FLEET_SWEEP_MODE = "job"/);
  assert.match(job, /max_retries = 1/);

  // A Job container must terminate; main() closes the pool and exits with the sweep status.
  assert.match(sweepTs, /process\.exit/);
  assert.match(sweepTs, /export const SWEEPS/, 'the argv map is exported so a test can pin its keys');
  assert.match(sweepTs, /fleet_bff_service\.tf/, 'the entrypoint documents the Terraform seam that names it');

  // The scheduler identity's only privilege is running these Jobs. If it could also invoke the
  // service, a leaked scheduler credential becomes a credential that calls the browser-facing API.
  assert.match(bffTf, /account_id\s*=\s*"fleet-bff-scheduler-sa"/);
  assert.equal(
    [...bffTf.matchAll(/member\s*=\s*"serviceAccount:\$\{google_service_account\.fleet_bff_scheduler\[0\]\.email\}"/g)].length,
    1, 'the scheduler SA is granted exactly one role: run.invoker on the sweep Jobs',
  );
  assert.match(bffTf, /https:\/\/run\.googleapis\.com\/v2\/projects\/\$\{var\.project_id\}\/locations\/\$\{var\.region\}\/jobs\/\$\{google_cloud_run_v2_job\.fleet_bff_sweep\[each\.key\]\.name\}:run/);
});

test('the sweep names agree across all four places they are spelled', () => {
  const checkNames = [...block(bffTf, 'check "fleet_bff_sweep_mode" {')
    .matchAll(/contains\(\[([^\]]+)\], k\)/g)][0][1]
    .split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
  const varNames = [...variablesTf.matchAll(/contains\(\["metering", "approvals", "qoder-tokens"\], k\)/g)];
  const argMap = [...sweepTs.matchAll(/^\s*'?([a-z-]+)'?: \{ lock: '(fleet:job:[a-z-]+)'/gm)]
    .map((m) => [m[1], m[2]]);
  assert.deepEqual(checkNames.slice().sort(), ['approvals', 'metering', 'qoder-tokens']);
  assert.equal(varNames.length, 1, 'the variable validation must name the same three as the check block');
  assert.deepEqual(argMap.map(([name]) => name).sort(), checkNames.slice().sort());
  assert.ok(/for_each = local\.fleet_bff_sweeps/.test(bffTf), 'Job names come from the map key');
  // Each sweep takes its OWN lock: two names on one key would make the metering tick report
  // "skipped: locked" because an unrelated approval sweep happened to be running.
  assert.equal(new Set(argMap.map(([, lock]) => lock)).size, argMap.length);
  for (const [, lock] of argMap) {
    assert.ok(lock.startsWith('fleet:'), `${lock} must carry the fleet: prefix — fleet_control is shared with the billing schema`);
  }
});

test('the tick has exactly one owner, and idle-CPU throttling follows that owner', () => {
  // The single derivation: adding a Job schedule is what turns the in-process timers off. Two
  // sweepers double-write flexprice.bulkEvents, which is a wrong invoice rather than a warning.
  assert.match(bffTf, /fleet_bff_sweep_mode = length\(local\.fleet_bff_sweeps\) > 0 \? "job" : "interval"/);
  assert.match(bffTf, /for_each = merge\(local\.fleet_bff_plain_env, \{ FLEET_SWEEP_MODE = local\.fleet_bff_sweep_mode \}\)/);
  // cpu_idle throttles an instance with no requests. With interval timers in-process that parks
  // the sweeper: turns settle, nothing bills, and an approval pause expires silently.
  assert.match(bffTf, /cpu_idle\s*= length\(local\.fleet_bff_sweeps\) > 0/);
  assert.match(rolesTs, /export function runsTimers\(role: FleetRole, sweepMode: SweepMode = 'interval'\): boolean \{/);
  assert.match(rolesTs, /return role !== 'cluster' && sweepMode === 'interval'/);
  assert.match(serverTs, /runsTimers\(config\.role, config\.sweepMode\)/);
  assert.match(configTs, /sweepMode: parseSweepMode\(opt\('FLEET_SWEEP_MODE', 'interval'\)\)/);
});

test('the rollout window is covered by a session-held advisory lock', () => {
  // FLEET_SWEEP_MODE cannot cover the deployment window: while a rollout is in progress an
  // interval-mode revision is still ticking beside the first Job run. That window is the whole
  // reason this lock exists.
  assert.match(advisoryTs, /export async function withAdvisoryLock</);
  // A lock taken through pool.query is released the moment the client returns to the pool, so the
  // second sweeper acquires it happily and both bill the same turn.
  assert.match(advisoryTs, /await pool\.connect\(\)/);
  assert.match(advisoryTs, /pg_try_advisory_lock/);
  assert.match(advisoryTs, /pg_advisory_unlock/);
  assert.match(sweepTs, /withAdvisoryLock\(sweep\.lock, sweep\.run\)/);
  // A tick that finds the lock held exits 0 and reports `skipped`, or every deploy overlap alerts.
  assert.match(sweepTs, /skipped: 'locked'/);
  assert.match(tsOnly(advisoryTs), /return \{ acquired: false \}/, 'the refusal is a value, not an exception');
  // Unlock failure must not hand the next borrower a session that still holds the lock.
  assert.match(advisoryTs, /client\.release\(releaseError\)/);
});

function tsOnly(text) {
  return text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
}

// A local's full definition, up to the next top-level local. Brace matching is the wrong tool
// here: `merge(` opens its first `{` inside an argument that closes on the same line, so a
// balanced-brace read stops after the first map and a negative assertion would pass on a slice
// that never contained the thing it forbids.
function localSource(name) {
  const at = bffTf.indexOf(`  ${name} = `);
  assert.notEqual(at, -1, `missing local: ${name}`);
  const next = bffTf.slice(at + 1).match(/\n {2}\S/);
  return bffTf.slice(at, next ? at + 1 + next.index : undefined);
}

test('CI builds, tags, applies and seeds the edge — and never invents a third-party key', () => {
  // Its own path filter: the fleet-local image is deliberately not part of `$all`, so a platform
  // release cannot publish it by accident.
  assert.match(deployYml, /fleet_bff: \['fleet-local\/apps\/control-plane\/\*\*'/);
  assert.match(deployYml, /\[ "\$FLEET_BFF" = "true" \]; then push fleet-bff fleet-bff fleet-local\/deploy\/bff\/Dockerfile fleet-local/);
  assert.match(deployYml, /write_tag fleet_bff resolve_optional fleet-bff "\$FLEET_BFF_SERVICE_NAME" "\$FLEET_BFF_ENABLED"/);
  assert.match(deployYml, /steps\.tags\.outputs\.fleet_bff \}\}" \] && apply_args\+=\(-var="fleet_bff_image_tag=/);

  // Plan and apply must agree on the opt-in, or CI validates a topology it never applies.
  assert.match(deployYml, /-var="fleet_bff_enabled=\$\{FLEET_BFF_ENABLED\}"/);
  assert.match(deployYml, /-var="fleet_bff_enabled=\$\{\{ vars\.FLEET_BFF_ENABLED \|\| 'false' \}\}"/);
  for (const map of ['fleet_bff_urls', 'fleet_bff_config', 'fleet_bff_secret_ids', 'fleet_bff_sweep_schedules']) {
    assert.ok(deployYml.includes(`"${map}=`), `${map} is never handed to the apply`);
  }

  // The four values Terraform creates but cannot mint. `rand` is absent from every fleet call by
  // design; a generated LiteLLM master key is permanently invalid and reads as a working deploy.
  for (const call of ['seed_fleet_secret FLEET_DATABASE_URL', 'seed_fleet_secret LITELLM_MASTER_KEY',
    'seed_fleet_secret FLEXPRICE_API_KEY', 'seed_fleet_secret LANGFUSE_SECRET_KEY']) {
    const line = deployYml.split('\n').find((l) => l.trim().startsWith(call));
    assert.ok(line, `${call} missing`);
    assert.ok(!/\brand\b/.test(line), `${line.trim()} may not mint a third-party credential`);
  }
  // The ids come from the same repo variable the plan receives, so a rename cannot leave this
  // step publishing a version of a secret nothing mounts.
  assert.match(deployYml, /if \[ -n "\$\{FLEET_BFF_SECRET_IDS\/\/\[\[:space:\]\]\/\}" \]; then fleet_ids="\$FLEET_BFF_SECRET_IDS"; fi/);
  assert.match(deployYml, /gcloud secrets versions list "\$id" --project "\$PROJECT_ID" \\\n\s+--filter=state:enabled/);

  // The platform bridge is applied the same way the rest of the edge is. The project id is a
  // scalar passed unconditionally (empty = the Terraform default, and enabled+empty refuses at
  // the precondition); the origin allowlist is a list, appended only when set and validated as a
  // JSON array, because `-var="fleet_bff_allowed_origins="` is not HCL and an empty value must
  // not silently ship an edge the browser cannot preflight against.
  assert.match(deployYml, /-var="fleet_bff_auth_project_id=\$\{\{ vars\.FLEET_BFF_AUTH_PROJECT_ID \}\}"/);
  assert.match(deployYml, /FLEET_BFF_ALLOWED_ORIGINS: \$\{\{ vars\.FLEET_BFF_ALLOWED_ORIGINS \}\}/);
  assert.match(deployYml, /type == "array"[\s\S]*?fleet_bff_allowed_origins=\$\{FLEET_BFF_ALLOWED_ORIGINS\}/);

  // The SPA gets the edge URL baked into config.js so the Fleet page can dial it. Derivation
  // mirrors GATEWAY_URL (name-projectnumber-region.run.app) and is empty unless the opt-in is on,
  // so a stack with no hosted edge keeps __FLEET_BFF__ = '' and the view inert.
  assert.match(deployYml, /FLEET_BFF_URL="https:\/\/\$\{FLEET_BFF_SERVICE_NAME\}-\$\{PROJECT_NUMBER\}\.\$\{REGION\}\.run\.app"/);
  assert.match(deployYml, /if \[ "\$FLEET_BFF_ENABLED" = "true" \]; then[\s\S]*?FLEET_BFF_URL=/);
  assert.match(deployYml, /"window\.__FLEET_BFF__='\$FLEET_BFF_URL';"/);
});

test('the relay the edge points at is a real route, and the edge dials nothing else', () => {
  // fleet_bff_service.tf claims the edge reaches kagent through the provisioner's relay instead of
  // a front. That claim is only documentation until the string is checked against both halves of
  // the pair: a renamed route constant would leave the Terraform comment describing a 404, and a
  // stray direct dial in the A2A facade would leave one call site failing at the NetworkPolicy
  // while every other turn worked.
  const route = /export const A2A_RELAY_PATH = '([^']+)'/.exec(relayTs);
  assert.ok(route, 'the caller half must name the route once');
  assert.equal(route[1], '/internal/cluster/a2a');
  assert.ok(bffTf.includes(route[1]), 'the Terraform comment and the route constant are one string');
  // The route mounts the constant, not a second copy of the string: the caller and the listener
  // cannot then drift apart, and the only place the path is spelled twice is here and in the
  // Terraform comment above — which is asserted against the constant rather than the reverse.
  assert.match(internalTs, /url: A2A_RELAY_PATH/, 'the cluster leg registers the relay route');
  assert.match(block(internalTs, "app.route({\n    method: 'POST',"), /bodyLimit: A2A_RELAY_BODY_LIMIT/);

  // The path is the only part a caller controls, so it is anchored, and it cannot express an
  // origin: no scheme, no `//`, no query, two DNS-label segments plus the card suffix.
  const shape = /export const A2A_RELAY_PATH_SHAPE =\s*(\/\^[^;]*?\/[a-z]*);/.exec(relayTs);
  assert.ok(shape, 'the relay must declare its path allowlist');
  assert.ok(shape[1].startsWith('/^\\/agents\\/'), `${shape[1]} does not begin at /agents/`);
  assert.ok(shape[1].endsWith('$/'), `${shape[1]} is not anchored at the end`);
  // Positive and negative together: the two name classes are length-bounded literals, and there is
  // no wildcard, no negated class and no unescaped dot anywhere a caller could park a host.
  assert.equal((shape[1].match(/\{0,61\}/g) ?? []).length, 2, 'both segments must be bounded DNS labels');
  assert.doesNotMatch(shape[1], /\.\*|\[\^|\(\?=/, 'a wildcard or negated class would let one segment reach anywhere');
  assert.match(shape[1], /\\\.well-known\\/);

  // Every A2A request goes through a2aFetch. This is the assertion that keeps the "cannot be
  // fronted" note true in code rather than in prose.
  const dials = tsOnly(a2aTs).match(/(?:^|[^A-Za-z.])fetch\(/g) ?? [];
  assert.deepEqual(dials, [], 'a direct fetch() in the A2A facade would dial an unroutable ClusterIP from the edge');
  assert.equal((tsOnly(a2aTs).match(/a2aFetch\(|fetch: a2aFetch/g) ?? []).length, 7, 'seven dials, seven relays');

  // The edge must not be able to answer its own relay: internalRoutes is mounted only for the
  // role that serves the cluster API, and this workload publishes the other one.
  assert.match(serverTs, /if \(servesClusterApi\(config\.role\)\) \{[\s\S]{0,400}await app\.register\(internalRoutes\)/);
  assert.match(bffTf, /FLEET_ROLE\s*=\s*"edge"/);

  // And the reason none of this is optional, read from the policy itself: :8083 is admitted by
  // namespace, so a Cloud Run source IP is dropped however Terraform sets vpc_access. If that
  // policy ever admits the edge directly, the relay becomes redundant — and that is the change to
  // argue with, not a line in this file.
  const kagentPolicy = read('fleet-local', 'deploy', 'networkpolicy', 'kagent-controller.yaml');
  assert.match(kagentPolicy, /name: fleet-system/);
  assert.match(kagentPolicy, /port: 8083/);
  assert.doesNotMatch(kagentPolicy, /ipBlock/, 'an ipBlock here would make the relay unnecessary, and would have to be said so');
});

// A Set is a per-process mutex, and `min_instance_count = 3` means three processes. Two edge
// instances that both believe they own an org's onboarding run the same DAG twice: two LiteLLM
// virtual keys, two entitlements, two helm releases — and the loser's stale-row reset flips the
// winner's in-flight 'running' rows back to pending, which is the state the machine reads as
// "nobody is here, I may start". Nothing errors; the tenant is simply wrong. So the guard has to
// live in the database, and the fail-silent halves are: the lock being process-scoped instead of
// session-scoped (a crash would then wedge the org forever), and the reset happening outside the
// lease (which would make the guard cosmetic).
test('an onboarding run is fenced by a session-held database lease, not by a process', () => {
  assert.match(leaseTs, /import \{ withAdvisoryLock[^}]*\} from '\.\.\/db\/advisory\.ts'/,
    'the onboarding guard must be the same lock the sweep Jobs use, not a second mechanism');
  const leaseName = /export const ONBOARD_LEASE_NAME = '([^']+)'/.exec(leaseTs);
  assert.ok(leaseName, 'the lease name is spelled once');
  assert.ok(leaseName[1].startsWith('fleet:'), 'fleet_control is shared with the flexprice schema');
  assert.match(leaseTs, /`\$\{ONBOARD_LEASE_NAME\}\$\{orgId\}`/, 'one lease per org, so tenants onboard in parallel');

  // The default is the real lock: an injected fake that became the production value would make
  // every test below pass while the deployed edge still raced itself.
  assert.match(onboardingRunTs, /import \{[^}]*withOnboardLease[^}]*\} from '\.\.\/queue\/onboard-lease\.ts'/);
  assert.match(onboardingRunTs, /const lease = deps\.lease \?\? withOnboardLease;/);
  // The whole body — including the stale reset — is inside the callback, so a refused claim
  // cannot read or write a row.
  const guarded = block(onboardingRunTs, 'await lease(ctx.orgId, async () => {');
  assert.match(guarded, /resetStaleOnboardStates|deps\.resetStale \?\? resetStaleOnboardStates/,
    'resetting another instance\'s running rows is the damage the lease exists to prevent');
    const beforeClaim = tsOnly(onboardingRunTs.split('await lease(ctx.orgId')[0]);
  assert.doesNotMatch(beforeClaim, /resetStaleOnboardStates\(/, 'no reset before the claim');

  // A refused claim is a distinct answer from a failed step: the wizard must watch, not retry.
  assert.match(onboardingRunTs, /if \(!outcome\.acquired\) throw new OnboardBusyError/);
  assert.match(orgsTs, /if \(isOnboardBusy\(err\)\) \{/, 'the route branches on the refusal, not on its wording');
});

const tailTs = read('fleet-local', 'apps', 'control-plane', 'src', 'onboarding', 'tail.ts');
const onboardingDbTs = read('fleet-local', 'apps', 'control-plane', 'src', 'db', 'onboarding.ts');

// The lease turns "someone else is running this" from impossible into routine, so the watcher is
// what makes the refusal a good answer instead of a dead end. Two things fail silently here: a
// `running` row whose write time arrives as a Date makes the grace arithmetic NaN, so a finished
// run never settles and a dead one is indistinguishable from it; and a tail that could write would
// be a second driver of a machine two instances already contend over.
test('a browser that did not start the run can follow it', () => {
  // The row's own instant, as a number: `timestamptz` is a Date and `int8` a string to node-pg.
  assert.match(onboardingDbTs, /\(extract\(epoch from updated_at\) \* 1000\)::double precision AS updated_at_ms/,
    'the SSE cursor has to be one comparable number on every path');

  // A reader only: nothing in the tail may start, reset or advance a run.
  assert.match(tailTs, /import \{ loadStates[^}]*\} from '\.\.\/db\/onboarding\.ts'/);
  assert.doesNotMatch(tsOnly(tailTs), /saveState|resetStale|runMachine/, 'a watcher that writes is a second driver');
  // Settle on "nothing running AND nothing has moved for a grace window", never on the first alone.
  assert.match(tailTs, /running === 0/, 'a run between two steps of one wave is not a finished run');
  assert.match(tailTs, /now\(\) - newest >= graceMs/, 'the grace window is what separates the two');
  // ...and an empty table is not "finished" when the caller says a holder owns the run: a POST
  // refused by a holder that has not written its first row yet is precisely the run worth following.
  assert.match(tailTs, /rows === 0 \? !deps\.ownerHeld && now\(\) - startedAt >= graceMs/,
    'a refusal with no rows must keep watching, not settle in the same tick');
  assert.match(block(orgsTs, 'if (isOnboardBusy(err)) {'), /ownerHeld: true/,
    'the route is the one that knows a holder exists — the tail only believes it');
  assert.match(tailTs, /deps\.onEvent\(\{ event: 'step', data: state, id: String\(state\.updatedAtMs\) \}\)/,
    'the event id is the write instant, so any instance can resume a reconnect');

  // The POST: a busy org is watched, not failed.
  const busyBranch = block(orgsTs, 'if (isOnboardBusy(err)) {');
  assert.match(busyBranch, /tailOnboarding\(/, 'a second tab follows the run that is happening next door');
  assert.doesNotMatch(busyBranch, /send\('error'/, 'busy is not an error: nothing failed');

  // The GET: the same tail, reachable on a page load with a reconnecting cursor.
  const eventsRoute = orgsTs.split("app.get('/api/orgs/:orgId/onboard/events'")[1];
  assert.ok(eventsRoute, 'the tail needs its own route: a reload must attach, not start');
  const head = eventsRoute.slice(0, 1_200);
  assert.match(head, /\{ preHandler: requireAuth \}/, 'a run another tenant is holding is not public');
  assert.match(head, /await orgContext\(request, orgId\)/, 'the org in the path is the org the session may read');
  assert.match(head, /parseLastEventId\(request\.headers\['last-event-id'\]\)/,
    'the browser\'s cursor is the only way a reconnect does not replay the whole run');
  assert.match(head, /tailOnboarding\(/);
  assert.match(head, /clientGone: closeWatcher\(reply\)/,
    'a watcher that outlives its browser holds a poll loop and a connection for nothing');
});
