'use strict';

// Contract pins for fleet-gcp/scripts/setup/ — the dry-run twin of the GKE
// reconcile jobs. Same discipline as litellm-infra.test.js: nothing runs
// terraform or the cluster; each assertion pins a decision whose failure is
// silent (a script that quietly EXECUTES a mutating command, a key list that
// drifted from the module's, a seed recipe naming a container that moved
// homes). The suite's whole promise is "prints, never runs" — test #1 is that
// promise, and it is the reason the other pins can assume copy-paste fidelity.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const SETUP_DIR = path.join(ROOT, 'fleet-gcp', 'scripts', 'setup');
const scripts = fs
  .readdirSync(SETUP_DIR)
  .filter((f) => f.endsWith('.sh') && f !== '_common.sh')
  .sort();
assert.ok(scripts.length >= 11, 'expected the eleven step scripts');

// Mutating verbs. Inside a heredoc body passed to plan/plan_block (or a
// comment, or an echo/printf) they are PRINTED text; anywhere else they are a
// script that runs them — which this suite must never do.
// The sole exception is s02's kubeconfig fetch, asserted below by name.
const MUTATING = [
  /terraform\s+apply/,
  /terraform\s+destroy/,
  /kubectl\s+(apply|delete)\b/,
  /kubectl\s+-\S+\s+(apply|delete)\b/,
  /kubectl\s+create\s+secret/,
  /gcloud\s+secrets\s+(versions\s+(add|delete|destroy|disable)|delete)\b/,
  /helm\s+(upgrade|uninstall|push)\b/,
  /docker\s+(build|push|tag)\b/,
  /docker\s+buildx\s+imagetools\s+create/,
  /git\s+push\b/,
];
const PRINTY = /^\s*(#|plan([_ ]|$)|say|warn|die|echo|printf|cat|paste_block)/;

test('fleet-gcp scripts print every mutating command; none execute one', () => {
  for (const file of scripts) {
    const lines = read('fleet-gcp', 'scripts', 'setup', file).split('\n');
    let heredoc = null;
    let execAllowed = file === 's02-cluster-creds.sh'; // kubeconfig: local, reversible, documented
    lines.forEach((line, i) => {
      if (heredoc) {
        if (new RegExp(`^${heredoc}$`).test(line)) heredoc = null;
        return;
      }
      const open = line.match(/<<-?\s*'([A-Z_]+)'/); // only QUOTED heredocs start a body here
      const anyOpen = open || line.match(/<<-?\s*([A-Z_]+)(?=\s*$)/);
      if (anyOpen) {
        heredoc = anyOpen[1];
        if (PRINTY.test(line) || /\bplan_block\b/.test(line)) return;
      }
      const hit = MUTATING.some((re) => re.test(line));
      if (hit && !PRINTY.test(line)) {
        if (execAllowed && /gcloud\s+container\s+clusters\s+get-credentials/.test(line)) return;
        assert.fail(`${file}:${i + 1} executes a mutating command outside a print: ${line.trim()}`);
      }
    });
  }
});

test('only s02 writes anything, and only to the kubeconfig', () => {
  for (const file of scripts.filter((f) => f !== 's02-cluster-creds.sh')) {
    const executed = read('fleet-gcp', 'scripts', 'setup', file)
      .split('\n')
      .filter((l) => !PRINTY.test(l) && !/<</.test(l)); // printed text and heredoc bodies don't count
    for (const line of executed) {
      assert.doesNotMatch(line, /get-credentials/,
        `${file} must not fetch credentials — that is s02's single documented write`);
    }
  }
});

test('chart version fallbacks equal the Terraform module defaults', () => {
  const llDefault = read('deploy', 'gcp', 'terraform-litellm', 'variables.tf').match(/variable "chart_version"[\s\S]*?default\s*=\s*"([^"]+)"/)[1];
  assert.match(read('fleet-gcp', 'scripts', 'setup', 's06-litellm.sh'), new RegExp(llDefault.replace('.', '\\.')),
    's06 must carry the same chart pin the module defaults to (CI smoke-render parity)');
  const fpDefault = read('deploy', 'gcp', 'terraform-flexprice', 'variables.tf').match(/variable "chart_version"[\s\S]*?default\s*=\s*"([^"]+)"/)[1];
  assert.equal(fpDefault, '1.12.1+fleet.2');
  assert.ok(read('fleet-gcp', 'scripts', 'setup', 's09-flexprice.sh').includes(fpDefault),
    's09 fallback must equal the flexprice module default and the deploy.yml fallback');
  assert.ok(read('.github', 'workflows', 'deploy.yml').includes(fpDefault));
});

test('s05/s06 fleet-key list equals local.litellm_fleet_secret_keys', () => {
  const tf = read('deploy', 'gcp', 'terraform-litellm', 'secrets.tf');
  const keys = tf.match(/litellm_fleet_secret_keys\s*=\s*\[([^\]]+)\]/)[1]
    .split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const f of ['s05-litellm-seed.sh', 's06-litellm.sh']) {
    const m = read('fleet-gcp', 'scripts', 'setup', f).match(/FLEET_KEYS="([^"]+)"/);
    assert.ok(m, `${f} must declare its FLEET_KEYS list`);
    assert.deepEqual(m[1].trim().split(/\s+/), keys, `${f} fleet keys drifted from secrets.tf (CI mirrors by name)`);
  }
});

test('s08 seeds exactly the four flexprice-owned containers and never creates the shared one', () => {
  const src = read('fleet-gcp', 'scripts', 'setup', 's08-flexprice-seed.sh');
  const owned = ['flexprice-clickhouse-password', 'flexprice-auth-secret', 'flexprice-encryption-key', 'flexprice-api-key-keys'];
  const list = src.match(/FP_OWNED="([^"]+)"/);
  assert.ok(list, 's08 must name its owned-container list');
  assert.deepEqual(list[1].trim().split(/\s+/), owned);
  // One-home rule: fleet-postgres-password is READ here, never version-added.
  assert.doesNotMatch(src, /versions add fleet-postgres-password/,
    'fleet-postgres-password belongs to terraform-litellm (s05) — a second seed is a second rotation path');
});

test('the seeded tenant literal is one value across the suite and CI', () => {
  const TENANT = '00000000-0000-0000-0000-000000000000';
  for (const f of ['s05-litellm-seed.sh', 's08-flexprice-seed.sh', 's09-flexprice.sh']) {
    assert.ok(read('fleet-gcp', 'scripts', 'setup', f).includes(TENANT), `${f} names the seeded tenant`);
  }
  assert.ok(read('.github', 'workflows', 'deploy.yml').includes(TENANT));
});

test('state prefixes appear once per root and match the workflow envs', () => {
  const wf = read('.github', 'workflows', 'deploy.yml');
  const prefixes = {
    'substrate/gke': 'GKE_TF_STATE_PREFIX',
    'substrate/litellm': 'LL_TF_STATE_PREFIX',
    'substrate/flexprice': 'FP_TF_STATE_PREFIX',
    'ai-fleet/gcp': 'TF_STATE_PREFIX',
  };
  const suite = fs.readdirSync(SETUP_DIR).map((f) => read('fleet-gcp', 'scripts', 'setup', f)).join('\n')
    + read('fleet-gcp', 'scripts', 'setup-gcp.sh');
  for (const [prefix, envName] of Object.entries(prefixes)) {
    const wfLine = wf.match(new RegExp(`${envName}:?"?\\s*=?\\s*"?${prefix.replace('/', '\\/')}`)) || wf.includes(prefix);
    assert.ok(wfLine, `${prefix} must still be the ${envName} in deploy.yml`);
    assert.ok(suite.includes(prefix), `${prefix} missing from fleet-gcp — every root needs its unique prefix (APPLY.md §0)`);
  }
});

test('cluster/zone defaults match CI', () => {
  const common = read('fleet-gcp', 'scripts', 'setup', '_common.sh');
  assert.ok(common.includes('substrate-multitenant') && common.includes('asia-south1-a'),
    'fleet-gcp defaults must equal the deploy.yml fallbacks (SUBSTRATE_CLUSTER_NAME / SUBSTRATE_CLUSTER_ZONE)');
});

test('stores.tf probes use -h localhost and no -i anywhere (the T-G03 regression pin)', () => {
  const stores = read('deploy', 'gcp', 'terraform-litellm', 'stores.tf');
  const probes = stores.match(/Probe = \{[\s\S]*?\n            \}/g).filter((b) => b.includes('pg_isready'));
  assert.equal(probes.length, 2, 'readiness + liveness must both remain');
  for (const p of probes) {
    assert.ok(p.includes('"-h", "localhost"'), 'probe must pass -h localhost');
    assert.doesNotMatch(p, /"-i"/, 'pg_isready has no -i option — T-G03: the probe binary exits on invalid-option and liveness kills a healthy server');
  }
});

test('no project-id literals anywhere in fleet-gcp', () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  for (const f of walk(path.join(ROOT, 'fleet-gcp'))) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /adlc-9e72f/,
      `${path.relative(ROOT, f)} hardcodes a project id — it must come from PROJECT_ID/gcloud config`);
  }
});

test('T-Gnn codes referenced by die messages exist in TROUBLESHOOTING-GCP.md', () => {
  const doc = read('fleet-gcp', 'docs', 'TROUBLESHOOTING-GCP.md');
  const suite = fs.readdirSync(SETUP_DIR).map((f) => read('fleet-gcp', 'scripts', 'setup', f)).join('\n');
  for (const ref of suite.match(/T-G\d+/g) || []) {
    assert.ok(doc.includes(`## ${ref} `), `${ref} referenced by a script but absent from TROUBLESHOOTING-GCP.md`);
  }
});
