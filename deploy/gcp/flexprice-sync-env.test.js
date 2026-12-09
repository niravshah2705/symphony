'use strict';

// Structural invariants for the flexprice-litellm-sync deployment surface: the env names the
// service reads, the names Terraform emits, and the names the fleet-local manifests set.
//
// Same reasoning as substrate-env.test.js: every consumer in services/flexprice-litellm-sync falls
// back to a safe default when a name is absent, so a misspelled key NEVER errors. The pod boots, the
// Job runs green, and the pass reports `skipped_unknown` / `litellm_unreachable` forever — a
// deployment that has quietly stopped blocking anyone, which is indistinguishable from an fleet with
// no broke orgs. Both directions of the mismatch are silent: an env nobody reads is invisible in a
// plan, and an unwired name leaves the workload running whatever it last did.
//
// The second thing this pins is the mode escalation path, because it is the only part of this service
// that can hurt a customer: shadow is the default everywhere, and `enforce` requires a human to say
// probe.js gate C was measured.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const configSrc = read('services', 'flexprice-litellm-sync', 'src', 'config.js');
const indexSrc = read('services', 'flexprice-litellm-sync', 'src', 'index.js');
const appSrc = read('services', 'flexprice-litellm-sync', 'src', 'app.js');
const dockerfile = read('deploy', 'gcp', 'Dockerfile.flexprice-litellm-sync');
const tfSync = read('deploy', 'gcp', 'terraform', 'flexprice_sync_service.tf');
const tfVariables = read('deploy', 'gcp', 'terraform', 'variables.tf');
const cmYaml = read('fleet-local', 'deploy', 'flexprice-litellm-sync', 'configmap.yaml');
const deployYaml = read('fleet-local', 'deploy', 'flexprice-litellm-sync', 'deployment.yaml');
const secretYaml = read('fleet-local', 'deploy', 'flexprice-litellm-sync', 'secret.example.yaml');
const workflow = read('.github', 'workflows', 'deploy.yml');

// Every env name src/config.js reads, taken from the source rather than restated here — a list
// copied into a test is a second answer to "what does this service read", and the two drift.
const READ_NAMES = [...new Set([...configSrc.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]))].sort();
// The names that must exist for a pass to be able to write anything (src/config.js:configErrors).
const REQUIRED = ['FLEET_DATABASE_URL', 'FLEXPRICE_API_KEY', 'FLEXPRICE_API_URL', 'LITELLM_MASTER_KEY', 'LITELLM_URL'];
// Names with a code default that a deployment is expected to state anyway.
const OPTIONAL = ['FLSYNC_MODE', 'FLSYNC_DETECT', 'FLSYNC_MAX_ORGS', 'FLSYNC_TIMEOUT_MS', 'FLSYNC_WALLET_CURRENCY', 'FLEXPRICE_ENVIRONMENT_ID'];

function namesIn(text) {
  return [...new Set([...text.matchAll(/\b((?:FLSYNC|LITELLM|FLEXPRICE|FLEET)_[A-Z0-9_]+)\b/g)].map((m) => m[1]))];
}

// An env NAME that appears in prose is not an env that is SET, and the header comments in the
// Terraform deliberately discuss the names it omits. Match the assignment, not the mention.
function isSetAsEnv(text, name) {
  return new RegExp(`^\\s*${name}\\s*=`, 'm').test(text);
}

// Same reasoning for the YAML manifests: `# FLSYNC_MODE: "shadow"` in a comment is not the ConfigMap
// setting the key. Match a mapping entry at the indentation of the data block.
function isSetAsYamlKey(text, name) {
  return new RegExp(`^\\s*${name}:\\s`, 'm').test(text);
}

// -----------------------------------------------------------------------------

test('the config surface is the set the tests below reason about', () => {
  assert.ok(READ_NAMES.length >= 10, `expected the env reads to be found in source, got ${READ_NAMES.join(',')}`);
  for (const name of REQUIRED.concat(OPTIONAL)) {
    assert.ok(READ_NAMES.includes(name), `src/config.js no longer reads ${name}; update this file's expectations deliberately`);
  }
});

test('terraform emits no env name the service never reads', () => {
  // FLSYNC_ADMIN_TOKEN is in the exclusion because it is deliberately ABSENT from the Job; its
  // absence is asserted separately. Any other unread name is a typo that ships invisibly.
  const emitted = namesIn(tfSync).filter((n) => /^(FLSYNC|LITELLM|FLEXPRICE|FLEET)_/.test(n));
  const unknown = emitted.filter((n) => !READ_NAMES.includes(n) && !REQUIRED.includes(n));
  assert.deepEqual(unknown, [], `flexprice_sync_service.tf sets ${unknown.join(',')} — src/config.js reads none of these`);
});

test('both fleet-local manifests set only names the service reads', () => {
  for (const [label, source] of [['configmap', cmYaml], ['secret.example', secretYaml]]) {
    const set = namesIn(source).filter((n) => /^(FLSYNC|LITELLM|FLEXPRICE|FLEET)_/.test(n));
    const unknown = set.filter((n) => !READ_NAMES.includes(n));
    assert.deepEqual(unknown, [], `${label}.yaml names ${unknown.join(',')}, which nothing in src/config.js reads`);
  }
});

test('every credential the pass needs is delivered by BOTH deployment shapes', () => {
  for (const name of REQUIRED) {
    assert.ok(cmYaml.includes(name) || deployYaml.includes(name) || secretYaml.includes(name), `fleet-local never sets ${name}`);
    assert.ok(tfSync.includes(name), `the Cloud Run Job never sets ${name}, so it boots into mode-refused or an inert pass`);
  }
});

test('the Job carries no admin token, because nothing in it listens', () => {
  // The token exists to guard the HTTP surface. A Job has no surface, so a seeded FLSYNC_ADMIN_TOKEN
  // here would be a credential with no consumer — the "fifth place for a key" failure in miniature.
  assert.equal(isSetAsEnv(tfSync, 'FLSYNC_ADMIN_TOKEN'), false, 'flexprice_sync_service.tf mounts an admin token on a workload that runs no server');
  assert.equal(/env\.FLSYNC_ADMIN_TOKEN/.test(appSrc), false, 'the token must come from config.js, not be read ad hoc');
  assert.ok(secretYaml.includes('FLSYNC_ADMIN_TOKEN'), 'fleet-local DOES serve /admin/*, so the token belongs there');
  assert.equal(isSetAsYamlKey(cmYaml, 'FLSYNC_ADMIN_TOKEN'), false, 'a bearer token belongs in the Secret, never the ConfigMap');
});

test('no plain env name collides with a secret env name', () => {
  // merge() is last-write-wins in HCL, so a duplicate renders one value and silently drops the other.
  const plain = namesIn(tfSync.slice(tfSync.indexOf('flexprice_sync_plain_env'), tfSync.indexOf('flexprice_sync_secret_env')));
  const secretKeys = [...tfVariables.slice(tfVariables.indexOf('variable "flexprice_sync_secret_ids"'))]
    .join('').match(/\b[A-Z][A-Z0-9_]{3,}\b(?=\s*=\s*")/g) || [];
  const collision = plain.filter((n) => secretKeys.includes(n));
  assert.deepEqual(collision, [], `${collision.join(',')} is set as both a value and a secret_ref in the same container`);
});

test('the shipped mode is shadow in every shape, and the code default below it is off', () => {
  // Three defaults, one direction: a deployment that sets nothing must not write.
  assert.match(tfVariables, /variable "flexprice_sync_mode" \{[\s\S]*?default\s+= "shadow"/);
  assert.ok(cmYaml.includes('FLSYNC_MODE: "shadow"'), 'the fleet-local ConfigMap must ship shadow, not enforce');
  assert.match(configSrc, /resolveMode\(env\.FLSYNC_MODE\)/, 'mode still resolves defensively');
  assert.match(configSrc, /return MODES\.includes\(m\) \? m : 'off'/, 'an unrecognised mode must fall to off, never up');
});

test('enforce is gated on a measured probe, in the plan rather than in a comment', () => {
  assert.match(tfSync, /flexprice_sync_mode != "enforce" \|\| var\.flexprice_sync_probe_verified/,
    'the precondition that makes gate C a plan-time fact is gone');
  assert.match(tfVariables, /variable "flexprice_sync_probe_verified" \{[\s\S]*?default\s+= false/);
  assert.ok(tfSync.includes('probe.js'), 'the refusal must name the script that answers the question');
});

test('the Job overrides the image CMD to a single pass, and the image serves by default', () => {
  assert.match(dockerfile, /CMD \["node", "services\/flexprice-litellm-sync\/src\/index\.js", "serve"\]/);
  assert.match(tfSync, /command = \["node"\]/);
  assert.match(tfSync, /args\s+= \["services\/flexprice-litellm-sync\/src\/index\.js", "tick"\]/);
  // The exit code is what a Scheduler alarm counts, so the mapping is a deployment contract.
  assert.match(indexSrc, /report\.action === 'applied' \|\| report\.action === 'shadow' \|\| report\.action === 'skipped' \? 0 : 1/);
});

test('the tick cadence is the scheduler on GKE and the interval in-cluster, never both', () => {
  // FLSYNC_TICK_SECONDS means nothing to a Job. Emitting it there would advertise a knob that is
  // read by a different shape, which is how an operator ends up "fixing" the lag in the wrong place.
  assert.equal(isSetAsEnv(tfSync, 'FLSYNC_TICK_SECONDS'), false);
  assert.match(tfSync, /resource "google_cloud_scheduler_job" "flexprice_sync_tick"/);
  assert.ok(isSetAsYamlKey(cmYaml, 'FLSYNC_TICK_SECONDS'), 'the in-cluster serve form is the one that reads the interval');
});

test('both upstream addresses reach the Job through named, checked inputs', () => {
  // The substrate root owns the internal fronts; the flexprice root owns the DB. Nothing here may
  // invent an in-cluster DNS name, because a Cloud Run task cannot resolve one.
  assert.match(tfVariables, /variable "flexprice_sync_litellm_url"/);
  assert.ok(tfSync.includes('trimspace(var.flexprice_base_url)'), 'the Flexprice URL is billing\'s variable, not a second copy of the fact');
  assert.ok(tfSync.includes('trimspace(var.flexprice_environment_id)'));
  assert.ok(tfSync.includes('condition     = var.vpc_network != "" && var.vpc_subnet != ""'), 'the VPC reachability precondition is what turns a silent no-op into a refused plan');
});

test('the workflow builds the image and resolves its tag without describing a Service that does not exist', () => {
  assert.ok(workflow.includes('deploy/gcp/Dockerfile.flexprice-litellm-sync'), 'the deploy workflow never builds the sync image');
  assert.ok(workflow.includes('resolve_optional_job flexprice-sync'), 'the tag resolver must read a Job, not gcloud run services describe');
  assert.ok(workflow.includes('flexprice_sync_image_tag='), 'the resolved tag is never passed to terraform');
  assert.ok(workflow.includes('flexprice_sync_enabled='), 'the feature flag has no CI path, so a merge would revert an operator enablement');
});

test('the container is unprivileged and the secret is read from the sources that own it', () => {
  assert.match(deployYaml, /runAsNonRoot: true/);
  assert.match(deployYaml, /automountServiceAccountToken: false/);
  assert.ok(secretYaml.includes('litellm-masterkey'), 'secret.example must name where each value actually comes from');
  assert.ok(secretYaml.includes('litellm-fleet-secrets'), 'FLEXPRICE_API_KEY comes from the Secret, not the litellm Deployment env (T-15.20)');
  // The rule this service must never break: a credential reaching a workload that runs model output.
  // Asserted as facts rather than as a word ban, because the file's prose legitimately discusses the
  // substrate root (it owns the litellm front this Job dials).
  const roles = [...tfSync.matchAll(/^\s*role\s*=\s*"([^"]+)"/gm)].map((m) => m[1]).sort();
  assert.deepEqual(roles, ['roles/run.invoker', 'roles/secretmanager.secretAccessor'],
    'the sync identity may only read its own secrets and trigger its own Job — anything broader is a key that can be spent by whoever holds the SA');
  assert.equal(/google_cloud_run_v2_service\./.test(tfSync), false,
    'no HTTP workload here: a second service would be a second holder of LITELLM_MASTER_KEY behind a network edge');
  const identities = [...new Set([...tfSync.matchAll(/email\s*=\s*([^\n]+)/g)].map((m) => m[1].trim()))];
  assert.ok(identities.length && identities.every((e) => /flexprice_sync(_scheduler)?\b/.test(e)),
    `the Job runs as an identity this file does not own: ${identities.join(', ')}`);
});

// Both of these are the shape of failure this service produces: the pod comes up Ready, the tick
// reports a plausible reason, and nothing is blocked. Neither was caught by review of the manifests
// because each half reads correctly on its own — it is the pair (a Service alias and its target
// port, a hardening field and an image's named USER) that has to agree.

test('runAsNonRoot is a claim the kubelet can actually verify', () => {
  const users = [...dockerfile.matchAll(/^USER\s+(\S+)$/gm)].map((m) => m[1]);
  assert.ok(users.length, 'the runtime stage sets no USER, so runAsNonRoot is the only thing standing between this pod and root');
  if (users.every((u) => /^\d+$/.test(u))) return; // a numeric USER is self-verifying; nothing to pin
  // `USER node` is a name. Validating "not root" against a name means resolving it inside the image,
  // and with readOnlyRootFilesystem the kubelet will not: the container is refused with
  // CreateContainerConfigError, the entrypoint never runs, so there is no log line to read and
  // `rollout status` only times out.
  const uid = deployYaml.match(/^\s*runAsUser:\s*(\d+)$/m);
  assert.ok(uid, 'the manifest pins a numeric runAsUser beside runAsNonRoot, or the pod never starts');
  assert.equal(uid[1], '1000', 'uid 1000 is the node image user every COPY --chown in the Dockerfile writes for');
});

test('the egress policy allows the port the pod is reached on, not only the one the Service names', () => {
  const YAML = require('yaml');
  const np = YAML.parse(read('fleet-local', 'deploy', 'networkpolicy', 'flexprice-litellm-sync.yaml'));
  const ruleFor = (ns) => np.spec.egress.find((r) => (r.to || []).some((t) => t.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === ns));
  const ports = (r) => (r?.ports || []).map((p) => Number(p.port)).sort((a, b) => a - b);
  // Service/flexprice-api is 80 -> targetPort 8080, and kindnet evaluates an egress match on the
  // post-DNAT destination. Naming :80 alone drops the request, and a drop looks like an upstream
  // outage: the tick reports flexprice_unreachable with an AbortError after the full timeout.
  assert.deepEqual(ports(ruleFor('flexprice')), [80, 5432, 8080],
    'the flexprice rule must carry the alias port AND the container port it resolves to');
  // The litellm rule works today only because its Service port equals its container port. If an
  // operator ever fronts the proxy on a different port, the same silent-drop shape applies there.
  assert.deepEqual(ports(ruleFor('litellm')), [4000], 'the proxy admin port is the one /team/block needs');
});
