'use strict';

// Structural invariants for the Langfuse trace path on GKE.
//
// The shape here is the opposite of the FlexPrice and LiteLLM suites: those roots
// install something and the tests keep the cloud copy faithful to the kind copy. This
// one has NOTHING installed — GKE is a client of Langfuse Cloud, through the egress
// sidecar's /langfuse route — so what can drift is not a chart version but the
// *decision*: the moment a self-hosted half appears without this document changing, or
// the moment a credential acquires a second home, or the moment an in-cluster address is
// guessed instead of required, the failure is silent traces and a doc nobody trusts.
//
// The route identity itself (prefix, auth family, key names, upstream default) is
// already pinned in packages/shared/src/egress.test.js, the injection and its
// fail-closed half in services/proxy/src/proxy.test.js, the four secret maps in
// packages/shared/src/egress-secret-parity.test.js, and the decision->metric binding in
// deploy/gcp/observability-config.test.js. Nothing here re-tests those.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const GCP = path.join(ROOT, 'deploy', 'gcp');

const litellmDir = path.join(GCP, 'terraform-litellm');
const litellmTf = ['helm.tf', 'secrets.tf', 'variables.tf', 'outputs.tf']
  .map((f) => read('deploy', 'gcp', 'terraform-litellm', f)).join('\n');
const rootVars = read('deploy', 'gcp', 'terraform', 'variables.tf');
const rootLocals = read('deploy', 'gcp', 'terraform', 'locals.tf');
const deploySh = read('deploy', 'gcp', 'deploy.sh');
const bootstrapSh = read('deploy', 'gcp', 'bootstrap.sh');
const workflow = read('.github', 'workflows', 'deploy.yml');
const localScript = read('fleet-local', 'scripts', '20-langfuse.sh');
const localValues = read('fleet-local', 'deploy', 'langfuse', 'values.yaml');
const parityDoc = read('docs', 'LANGFUSE_LOCAL_TO_GKE.md');

/** Every .tf in every deploy/gcp root, as one string. */
function allCloudTf(dir = GCP, into = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allCloudTf(full, into);
    else if (entry.name.endsWith('.tf')) into.push(fs.readFileSync(full, 'utf8'));
  }
  return into.join('\n');
}

/** Comments explain a decision; they are not evidence that code implements it. */
function codeOnly(source) {
  return source.split('\n').filter((line) => !/^\s*(#|\/\/|\*)/.test(line)).join('\n');
}

test('GKE installs no Langfuse: the cloud half is a SaaS client, by construction', () => {
  const code = codeOnly(allCloudTf());
  // The sentence in docs/LANGFUSE_LOCAL_TO_GKE.md is "nothing in deploy/gcp installs
  // Langfuse". If that stops being true, the parity map needs rewriting in the same
  // commit — and until it does, a langfuse resource in a deploy root is a bug.
  assert.doesNotMatch(code, /^resource\s+"[^"]+"\s+"[^"]*langfuse[^"]*"/m,
    'a Terraform resource named for Langfuse appeared in deploy/gcp; update the doc thesis first');
  assert.doesNotMatch(code, /chart\s*=\s*"[^"]*langfuse/i,
    'a Langfuse helm release appeared in deploy/gcp');
  assert.doesNotMatch(code, /kind\s*=\s*"(Deployment|StatefulSet|DaemonSet|CronJob)"[^]{0,400}langfuse/i,
    'a Langfuse workload appeared in deploy/gcp');
  // And nothing resolves the kind cluster's in-cluster address (fleet-local/deploy/
  // langfuse/values.yaml, port-forwards.sh). It is the failure this suite exists for:
  // langfuse_logger swallows a failed export, so healthy probes meant zero traces.
  assert.doesNotMatch(code, /langfuse-web/,
    'no deploy/gcp code may dial the fleet-local langfuse-web Service');
  // No front, same argument as the LiteLLM root: a publicly reachable trace sink is a
  // second credential surface, and the local install keeps ingress disabled too.
  assert.doesNotMatch(code, /kind\s*=\s*"(Ingress|Gateway|HTTPRoute|Certificate)"[^]{0,600}langfuse/is,
    'the hosted console is the UI; nothing here may expose a Langfuse');
  assert.match(localValues, /ingress:\s*\n\s*enabled: false/,
    'local stays unexposed too, or "same posture by construction" is a stale claim');
});

test('the Langfuse pair has one Secret Manager home, and terraform-litellm only reads it', () => {
  // CLAUDE.md: a credential lives in exactly one place. Two containers holding the same
  // pk/sk means two rotation paths and one audit gap — the same rule that retired
  // flexprice-postgres-password in favour of fleet-postgres-password.
  const owned = /litellm_secret_ids = \{([\s\S]*?)\}/.exec(litellmTf);
  assert.ok(owned, 'terraform-litellm must declare its owned container inventory');
  assert.doesNotMatch(owned[1], /langfuse/, 'this root must not create a container for a pair the root stack owns');
  assert.match(litellmTf, /litellm_shared_secret_ids = var\.langfuse_enabled \? var\.langfuse_secret_ids : \{\}/);
  for (const id of ['langfuse-public-key', 'langfuse-secret-key']) {
    assert.ok(rootVars.includes(`"${id}"`), `${id} must be created by ../terraform's extra_secret_ids`);
    assert.match(deploySh, new RegExp(`seed_secret ${id}`), `${id} needs a seeding path an operator can follow`);
    assert.match(bootstrapSh, new RegExp(`ensure_secret ${id}`), `${id} must survive a bootstrap re-run`);
  }
  // Reading a cross-root container is authorised by the project-level role bootstrap.sh
  // grants gh-deployer, so a second IAM binding in the litellm root would be a second
  // path to the same permission.
  assert.doesNotMatch(litellmTf, /google_secret_manager_secret\w*\.litellm_langfuse/,
    'no resource for a container this root does not own');

  // The Kubernetes Secret keeps its name (fleet-local/scripts/verify-e2e.sh:147 reads
  // the literal); only its source moved.
  assert.match(litellmTf, /default\s*=\s*"litellm-langfuse-keys"/);
  const mirror = /- name: Mirror the Secret Manager values into the cluster\n        env:\n          # Spelled from the module's own inventory([\s\S]*?)\n      - name: Validate configuration/.exec(workflow);
  assert.ok(mirror, 'the litellm mirror step is missing or renamed');
  assert.doesNotMatch(mirror[1], /access litellm-langfuse-keys/, 'CI must not read a retired container');
  assert.match(mirror[1], /LANGFUSE_SECRET_IDS: langfuse-public-key langfuse-secret-key/);
});

test('the callback host is required, never guessed, and never a duplicate of the Secret', () => {
  const host = /LANGFUSE_HOST = ([^\n]+)/.exec(codeOnly(litellmTf));
  assert.ok(host, 'helm.tf must render LANGFUSE_HOST for the callback');
  assert.match(host[1], /var\.langfuse_host/, 'the host comes from the operator input only');
  // LANGFUSE_HOST as a Secret key AND an envVars entry is two sources for one URL — the
  // shape fleet-local's --reuse-values patch left behind.
  const keys = /^          LANGFUSE_KEYS: ([^\n]*)$/m.exec(workflow);
  assert.ok(keys, 'the mirror step must declare its Langfuse key list');
  assert.ok(!/LANGFUSE_HOST/.test(keys[1]), 'the pair is the Secret; the host is envVars');
  assert.match(litellmTf, /precondition \{\s*\n\s*condition\s*=\s*!var\.langfuse_enabled \|\| trimspace\(var\.langfuse_host\) != ""/,
    'enabled-without-a-host must fail the plan; a precondition, because cross-variable validation needs Terraform >= 1.9');
});

test('the cloud trace surface is operator-settable and reaches every container', () => {
  // The point of the root-stack variables is that common_env forwards them; a variable
  // nothing emits is a setting that looks configurable and does nothing.
  for (const name of ['langfuse_environment', 'langfuse_service_name', 'langfuse_base_url', 'langfuse_project_id']) {
    assert.match(rootVars, new RegExp(`variable "${name}" \\{`), `terraform must declare var.${name}`);
    assert.match(deploySh, new RegExp(`-var="${name}=\\$\{LANGFUSE_[A-Z_]+\\}"`),
      `deploy.sh must forward ${name}, or the variable is unreachable from the documented path`);
  }
  const env = codeOnly(rootLocals);
  // Unconditional: both have non-empty defaults, so emitting them always is behaviour-
  // identical to the code default and visible in a plan.
  assert.match(env, /LANGFUSE_ENVIRONMENT\s*=\s*var\.langfuse_environment/);
  assert.match(env, /LANGFUSE_SERVICE_NAME\s*=\s*var\.langfuse_service_name/);
  // Conditional: an empty override must NOT ship as an empty env var, because the
  // consumer falls back on absence (langfuseUpstream / traceUrlFor).
  for (const name of ['LANGFUSE_BASE_URL', 'LANGFUSE_PROJECT_ID']) {
    assert.match(env, new RegExp(`trimspace\\(var\\.[a-z_]+\\) != "" \\? \\{ ${name} = trimspace\\(var\\.[a-z_]+\\) \\} : \\{\\}`),
      `${name} must be emitted only when set`);
  }
  // And the secret pair must stay out of the plaintext env, by the same rule that keeps
  // every other provider key out of an agent container's env.
  assert.doesNotMatch(env, /LANGFUSE_PUBLIC_KEY|LANGFUSE_SECRET_KEY/,
    'the pair is resolved by the settings service and injected by the sidecar, never rendered into common_env');
});

test('the parity doc is a record, not a prediction', () => {
  // The two literals the local installer actually runs, read from the script and the
  // values file rather than from prose: a local bump that forgets the doc is exactly how
  // "cloud matches local" becomes a stale claim.
  const chart = /--version ([0-9.]+)/.exec(localScript);
  const image = /tag:\s*"([^"]+)"/.exec(localValues);
  assert.ok(chart && image, 'the local installer must pin a chart version and an image tag');
  assert.ok(parityDoc.includes(chart[1]), `docs must state the chart version 20-langfuse.sh installs (${chart[1]})`);
  assert.ok(parityDoc.includes(image[1]), `docs must state the image tag values.yaml pins (${image[1]})`);
  assert.match(parityDoc, /v4 requires ClickHouse/, 'and the reason the pin stops at v3');

  // The constraints a future install inherits, each recorded rather than rediscovered.
  for (const needed of [
    'shared-stores/fleet-postgres',
    'flexprice-clickhouse',
    'Blob store = GCS, not a sixth RustFS',
    'ClusterIP only',
    'One home for the pair, unchanged',
  ]) {
    assert.ok(parityDoc.includes(needed), `docs/LANGFUSE_LOCAL_TO_GKE.md §5 must record: ${needed}`);
  }
  // The APPLY.md pointers the operator follows from here.
  const applyMd = read('deploy', 'gcp', 'terraform-litellm', 'APPLY.md');
  assert.match(applyMd, /^## 5\. Langfuse, if you turn it on$/m);
  assert.match(applyMd, /^## 8\. Retiring the `litellm-langfuse-keys` container$/m);
  assert.match(applyMd, /terraform state rm 'google_secret_manager_secret\.litellm\["litellm-langfuse-keys"\]'/,
    'the removal is a destroy CI refuses, so the runbook has to name state rm');
});
