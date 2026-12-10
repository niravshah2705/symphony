'use strict';

// Structural invariants for the LiteLLM gateway (and the shared Postgres) on GKE.
//
// Same discipline as deploy/gcp/flexprice-infra.test.js: nothing here runs
// Terraform or Helm. Each assertion pins a decision whose failure mode is silent —
// a gateway that proxies but never meters, a database that boots against the wrong
// host, a callback edit that reaches a ConfigMap and no process — rather than an
// error a plan would raise.
//
// The tests split into six groups:
//   * parity with fleet-local (the values twin, the callback set, the chart pin),
//   * the cross-root contract with terraform-flexprice (one shared database,
//     asserted from source because no single plan can see both roots),
//   * the CI wiring that is the only thing that makes either of the above real,
//   * the CI face of the pool teardown (litellm-nodepools.yml + cleanup/recreate),
//   * the runbook, whose numbered sections the source comments cite,
//   * the operator-facing tfvars examples of both roots.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..', '..');
const TF_DIR = path.join(ROOT, 'deploy', 'gcp', 'terraform-litellm');
const LL_VALUES = path.join(TF_DIR, 'values', 'litellm', 'base.yaml');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readTf = (name) => fs.readFileSync(path.join(TF_DIR, name), 'utf8');
const readAllTf = () => fs.readdirSync(TF_DIR).filter((f) => f.endsWith('.tf')).map(readTf).join('\n');

const variablesTf = readTf('variables.tf');
const mainTf = readTf('main.tf');
const storesTf = readTf('stores.tf');
const helmTf = readTf('helm.tf');
const callbacksTf = readTf('callbacks.tf');
const secretsTf = readTf('secrets.tf');
const namespacesTf = readTf('namespaces.tf');
const outputsTf = readTf('outputs.tf');
const workflow = read('.github', 'workflows', 'deploy.yml');
const powerWorkflow = read('.github', 'workflows', 'substrate-cluster-power.yml');
const nodepoolWorkflow = read('.github', 'workflows', 'litellm-nodepools.yml');
const nodePoolTf = readTf('node_pool.tf');
const cleanupScript = read('deploy', 'gcp', 'litellm-cleanup.sh');
const recreateScript = read('deploy', 'gcp', 'litellm-recreate.sh');

const cloud = YAML.parse(fs.readFileSync(LL_VALUES, 'utf8'));
const localBase = YAML.parse(read('fleet-local', 'deploy', 'litellm', 'values-base.yaml'));
const localPatch = YAML.parse(read('fleet-local', 'deploy', 'litellm', 'values-patch.yaml'));

// helm's own deep-merge, for the --reuse-values patch s03-litellm.sh applies in step 5.
function mergeValues(a, b) {
  if (b === undefined || b === null) return a;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return b;
  if (Array.isArray(a) || Array.isArray(b)) return b;
  const out = { ...a };
  for (const key of Object.keys(b)) out[key] = mergeValues(a[key], b[key]);
  return out;
}
const local = mergeValues(localBase, localPatch);

// Flatten to leaf paths so a nested divergence cannot hide behind a top-level
// key that happens to be present on both sides.
function leaves(obj, prefix = '') {
  const out = new Map();
  for (const [key, value] of Object.entries(obj || {})) {
    const at = `${prefix}${key}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of leaves(value, `${at}.`)) out.set(k, v);
    } else {
      out.set(at, Array.isArray(value) ? JSON.stringify(value) : value);
    }
  }
  return out;
}

// Extract a `locals` entry by bracket depth rather than by the next top-level
// keyword: every file here nests its maps inside `locals { }`, so block()'s
// paragraph cut would run to end-of-file and a "must not appear" assertion below
// would then be matching the rest of the file against itself.
function localMap(source, name) {
  const at = source.indexOf(`${name} = `);
  assert.notEqual(at, -1, `${name} is not declared`);
  const open = source.indexOf('{', at);
  const bracket = source.indexOf('[', at);
  // A list local (litellm_fleet_secret_keys) is as load-bearing as a map one.
  const start = bracket !== -1 && (open === -1 || bracket < open) ? bracket : open;
  assert.notEqual(start, -1, `${name} is neither a map nor a list`);
  const close = start === bracket ? ']' : '}';
  let depth = 0;
  let i = start;
  for (; i < source.length; i += 1) {
    if (source[i] === '{' || source[i] === '[') depth += 1;
    else if (source[i] === '}' || source[i] === ']') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.equal(source[i], close, `${name} does not close with ${close}`);
  return source.slice(start, i + 1);
}

// --- The chart pin ------------------------------------------------------------

test('the chart is pinned to the version fleet-local installs, from the same repository', () => {
  const pinned = block(variablesTf, 'variable "chart_version"');
  const version = pinned.match(/default\s*=\s*"([^"]+)"/)[1];

  // s03-litellm.sh is the local install. Two literals for one chart is how the
  // parity claim in docs/LITELLM_LOCAL_TO_GKE.md becomes false without anything
  // failing: cloud renders a different template set than the one the values file,
  // the probe windows and the callback chain were measured against.
  const setup = read('fleet-local', 'scripts', 'setup', 's03-litellm.sh');
  const localVersion = setup.match(/litellm-helm[^\n]*?--version\s+([0-9][0-9A-Za-z.+-]*)/);
  assert.ok(localVersion, 's03-litellm.sh no longer pins an explicit --version; the cloud pin has nothing to be checked against');
  assert.equal(version, localVersion[1],
    `cloud chart_version=${version} but fleet-local installs ${localVersion[1]}`);

  // The helm provider composes `<repository>/<chart>:<version>`. Both halves must be
  // present as SEPARATE variables: an `oci://ghcr.io/berriai/litellm-helm` in
  // chart_repository asks the registry for litellm-helm/litellm-helm and the release
  // fails to plan with a 404 that reads like a deleted upstream chart.
  const repo = block(variablesTf, 'variable "chart_repository"').match(/default\s*=\s*"([^"]+)"/)[1];
  const chart = block(variablesTf, 'variable "chart_name"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.equal(`${repo}/${chart}`, 'oci://ghcr.io/berriai/litellm-helm');
  assert.match(setup, new RegExp(`helm upgrade --install litellm ${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${chart}`),
    'the composed repository/chart must be the exact string the local install uses');

  // An exact version, not a range: a range lets Helm pick templates nobody probed.
  assert.match(pinned, /condition\s*=\s*can\(regex\(/, 'chart_version must validate');
  assert.match(pinned, /\^\[0-9\]\+\\\\\.\[0-9\]\+\\\\\.\[0-9\]\+/, 'chart_version must require an exact SemVer');
});

test('nothing is staged: the chart is used as upstream ships it', () => {
  // The counter-claim to the flexprice root, stated so a future editor does not
  // "fix" the asymmetry by adding a staging script. FlexPrice stages because its
  // templates are patched; here both local deviations from upstream defaults are
  // values-driven (infra probes, placement), so a staged copy would be a third
  // place to keep in sync and buy nothing.
  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'litellm-stage-chart.js')), false,
    'a staging script would mean the cloud chart is no longer the chart fleet-local renders');
  assert.match(helmTf, /repository = var\.chart_repository/, 'the release must install from the upstream OCI repo');
});

// --- Values: the cloud twin of values-base.yaml + values-patch.yaml ------------

test('cloud base.yaml is the values twin of fleet-local, with a closed list of deviations', () => {
  const l = leaves(local);
  const c = leaves(cloud);

  // EVERY divergence must appear below by name, with the reason. This is the whole
  // test: a new key that differs, or one added on a single side, fails here instead
  // of becoming the reason a cloud call is priced differently than a local one.
  const ALLOWED = {
    // image.repository / image.tag are Terraform's to set (local.litellm_image in
    // main.tf): the repository is the Artifact Registry mirror and the tag is the
    // content-derived one CI computes. The values file only carries pullPolicy.
    'image.tag': 'the cloud tag comes from var.image_tag, which CI overrides with the mirror tag',
    // The database moved: fleet-local still runs the chart-owned flexprice-postgresql
    // in the flexprice namespace; GKE runs the shared fleet-postgres that
    // ../terraform-litellm/stores.tf creates.
    'db.endpoint': 'the shared fleet-postgres replaces the per-stack flexprice-postgresql',
    // kind installs the stores through a chart whose Redis is a master/replica
    // StatefulSet (flexprice-redis-master); the flexprice GKE root renders a plain
    // flexprice-redis. s03-litellm.sh carries the same alias.
    'envVars.REDIS_HOST': 'the cloud flexprice-redis Service has no -master suffix',
    // Langfuse is not installed by this root, so the cloud baseline ships without
    // its callback and Secret; helm.tf adds both when var.langfuse_enabled is true.
    'environmentSecrets': 'langfuse is off until the platform installs it (helm.tf adds the second Secret)',
    'proxy_config.litellm_settings.callbacks': 'the langfuse entry is conditional in helm.tf',
    // 90 failures is kind's slow-disk answer (fleet-local T-25). On pd-ssd a proxy
    // that needs 90 x 5s to become ready is broken, and masking that is worse than
    // the restart it would have caused.
    'startupProbe.failureThreshold': 'cloud keeps the chart default 30: 90 was a kind I/O answer',
    // Redundant pins of the chart defaults (migrationJob.enabled true,
    // ttlSecondsAfterFinished 120) that fleet-local leaves implicit. Pinned here
    // because APPLY.md §4 depends on the TTL, and a default is not a contract.
    'migrationJob.enabled': 'pinned, not inherited from the chart default',
    'migrationJob.ttlSecondsAfterFinished': 'pinned: the re-apply path in APPLY.md relies on it',
  };

  const onlyLocal = [...l.keys()].filter((k) => !c.has(k));
  const onlyCloud = [...c.keys()].filter((k) => !l.has(k));
  const drift = [...l.keys()].filter((k) => c.has(k) && l.get(k) !== c.get(k));
  const diverged = [...onlyLocal, ...onlyCloud, ...drift];

  for (const key of diverged) {
    assert.ok(ALLOWED[key],
      `undocumented values divergence on "${key}" (local=${JSON.stringify(l.get(key))}, cloud=${JSON.stringify(c.get(key))}). `
      + 'Either match fleet-local or add the key to ALLOWED with the reason it differs.');
  }
  for (const key of Object.keys(ALLOWED)) {
    assert.ok(diverged.includes(key),
      `ALLOWED names "${key}" but the two files now agree on it: remove the stale exception`);
  }

  // The parts of the configuration that must be byte-identical, restated so the
  // allowlist above cannot be widened into swallowing them by accident.
  assert.deepEqual(cloud.proxy_config.litellm_settings.cost_margin_config,
    local.proxy_config.litellm_settings.cost_margin_config,
    'the credit multiplier card must be the same on both stacks or a cloud call costs different credits');
  assert.deepEqual(cloud.envVars.FLEXPRICE_CREDIT_SCALE, local.envVars.FLEXPRICE_CREDIT_SCALE);
  for (const flag of Object.keys(local.envVars)
    .filter((k) => k.startsWith('TOPIC_GUARDRAIL_') || k.startsWith('USAGE_GUARDRAIL_'))) {
    assert.equal(cloud.envVars[flag], local.envVars[flag], `guardrail flag ${flag} diverged`);
  }
  assert.deepEqual(cloud.proxy_config.router_settings, local.proxy_config.router_settings);
  assert.deepEqual(cloud.db.secret, local.db.secret, 'the DSN Secret keys must match what CI mirrors');
  assert.deepEqual(cloud.volumes, local.volumes, 'the /callbacks mount shape is part of the parity claim');
  assert.deepEqual(cloud.volumeMounts, local.volumeMounts);
  assert.deepEqual(cloud.resources, local.resources, 'memory is a REQUEST on both sides (fleet-local T-12)');
});

test('the model list carries mock-gpt and no cloud llm-mock exists to serve it', () => {
  const models = cloud.proxy_config.model_list.map((m) => m.model_name);
  assert.ok(models.includes('mock-gpt'), 'the guardrail fallback model must exist in the config');
  assert.equal(cloud.envVars.TOPIC_GUARDRAIL_FALLBACK_MODEL, 'mock-gpt',
    'the fallback must not be a paid model: a rewritten request that bills credits is a silent charge');
  // Honest gap, recorded rather than papered over: fleet-local/deploy/litellm/llm-mock.yaml
  // is not installed by this root, so a cloud request rewritten to mock-gpt has no
  // upstream. Shadow mode is what keeps that theoretical today.
  assert.equal(cloud.envVars.TOPIC_GUARDRAIL_MODE, 'shadow',
    'enforce without an llm-mock on GKE would fail every off-topic call instead of rewriting it');
  // Same reasoning for the wallet gate, which rewrites to the same zero-cost model.
  assert.equal(cloud.envVars.USAGE_GUARDRAIL_FALLBACK_MODEL, 'mock-gpt',
    'a blocked call rewritten to a paid model would bill an org that has no credit left');
  assert.equal(cloud.envVars.USAGE_GUARDRAIL_MODE, 'shadow',
    'enforce without an llm-mock on GKE would fail every exhausted-org call instead of answering it');
  assert.doesNotMatch(readAllTf(), /llm-mock/, 'this root must not claim to install the mock upstream');
});

// The wallet gate's two addresses: the control-plane Service it dials and the file its bearer
// arrives in. Both were wrong in the direction that cannot be observed — the URL named
// `fleet-provisioner`, a Deployment no root applies, so on the stack everyone runs the read
// 404s, the guardrail reports `unknown`, and in shadow mode a gate that never answers looks
// exactly like a gate that finds every org solvent.
test('the usage gate dials a control plane that exists and reads its bearer from a mount', () => {
  const url = new URL(cloud.envVars.USAGE_GUARDRAIL_API_URL);
  assert.equal(localBase.envVars.USAGE_GUARDRAIL_API_URL, cloud.envVars.USAGE_GUARDRAIL_API_URL);
  // The name in the URL must be a Service this repository actually installs, on both paths.
  const [serviceName, serviceNamespace] = url.hostname.split('.');
  assert.equal(serviceName, 'fleet-bff', 'the gate dials the control plane every stack runs');
  assert.equal(serviceNamespace, 'fleet-system');
  assert.equal(url.port, '8080');
  assert.match(
    read('deploy', 'gcp', 'terraform-fleet', 'workload.tf'),
    new RegExp(`name\\s+=\\s+"${serviceName}"`),
    'terraform-fleet must install the Service the values file names');
  assert.match(read('fleet-local', 'deploy', 'bff', 'deployment.yaml'), new RegExp(`name: ${serviceName}`),
    'fleet-local must install the same name, or the parity claim is one stack deep');
  // Not a role question any more, and the assertion is stronger for it: Phase 3 retired the
  // hosted fleet edge, so the Deployment this URL names is one process that registers the gate
  // unconditionally. Under the old split a correct Service name could still point at a shape
  // that did not serve the route (role=edge); with no split there is no such shape to miss, and
  // what is left to verify is that the registration is not hiding behind a predicate again.
  assert.match(read('fleet-local', 'apps', 'control-plane', 'src', 'server.ts'),
    /^\s*await app\.register\(usageGateRoutes\);/m,
    'server.ts must register the gate on the unconditional path, not inside an if');
  assert.ok(!/servesUsageGate|from '\.\/roles\.ts'/.test(read('fleet-local', 'apps', 'control-plane', 'src', 'server.ts')),
    'and no role predicate may come back to gate it — that file is deleted');
  // Neither deployment sets FLEET_ROLE, which is how a stale values file would resurrect the
  // 404 the name check above is for.
  for (const [where, body] of [
    ['terraform-fleet', read('deploy', 'gcp', 'terraform-fleet', 'workload.tf')],
    ['fleet-local', read('fleet-local', 'deploy', 'bff', 'deployment.yaml')],
  ]) {
    assert.ok(!/FLEET_ROLE/.test(body), `${where} must not pin a role for a process that has none`);
  }

  // The bearer is a file, its own secret, and its mount is optional: an unminted token must
  // read as "gate not configured", never as a pod that cannot schedule.
  const tokenFile = cloud.envVars.USAGE_GUARDRAIL_API_TOKEN_FILE;
  assert.equal(tokenFile, '/var/run/fleet/usage-gate/token');
  const vol = cloud.volumes.find((v) => v.name === 'usage-gate-token');
  const mount = cloud.volumeMounts.find((m) => m.mountPath === path.posix.dirname(tokenFile));
  assert.ok(vol && mount, 'the token file needs a volume or the guardrail reads a missing path');
  assert.equal(vol.secret.optional, true, 'optional is what lets the mount ship before the secret does');
  assert.notEqual(vol.secret.secretName, 'litellm-fleet-admin',
    'the gate bearer is its own secret, never the one holding the OpenRouter management key');
  assert.equal(mount.mountPath, path.posix.dirname(tokenFile));
});

// --- The callback set ---------------------------------------------------------

test('the ConfigMap ships exactly the file list fleet-local syncs', () => {
  const specs = read('fleet-local', 'deploy', 'litellm', 'callback-files.sh')
    .match(/callback_file_specs\(\)[\s\S]*?<<'SPEC'\n([\s\S]*?)\nSPEC/)[1]
    .trim().split('\n').map((line) => line.split('='));
  assert.ok(specs.length >= 8, 'callback_file_specs() lost entries; re-check the cloud map');

  const rendered = localMap(callbacksTf, 'litellm_callbacks');
  for (const [name, relPath] of specs) {
    assert.match(rendered, new RegExp(`"${name}"\\s*=\\s*file\\(`),
      `callbacks.tf does not ship ${name}, which fleet-local mounts — the proxy imports a missing module`);
    // credit-rates.yaml comes from the repo's own deploy/billing on both sides, so the
    // callback and the orchestrator price from one card.
    const expected = relPath.startsWith('../') ? 'deploy/billing/credit-rates.yaml' : `fleet-local/deploy/litellm/${name}`;
    assert.ok(fs.existsSync(path.join(ROOT, expected)), `the source this root renders is missing: ${expected}`);
  }
  const cloudNames = [...rendered.matchAll(/"([^"]+)"\s*=\s*file\(/g)].map((m) => m[1]).sort();
  assert.deepEqual(cloudNames, specs.map(([name]) => name).sort(),
    'the two callback file lists diverged — the hazard fleet-local/deploy/litellm/callback-files.sh exists to prevent');

  // The digest is what makes an edit reach the pods. Without the annotation, a
  // callback change updates the ConfigMap, kubelet refreshes the mounted file, and
  // the running process keeps its already-imported modules: the fix is invisible.
  assert.match(callbacksTf, /litellm_callbacks_sha256 = sha256\(join\(""/);
  assert.match(helmTf, /"fleet\.dev\/callbacks-sha256" = local\.litellm_callbacks_sha256/,
    'helm.tf must annotate the pod template with the digest, or a callback edit rolls nothing');
});

// --- The shared database: the cross-root contract ------------------------------

test('the shared Postgres host, the flexprice default, and the litellm DSN are one string', () => {
  const name = block(variablesTf, 'variable "postgres_name"').match(/default\s*=\s*"([^"]+)"/)[1];
  const ns = block(variablesTf, 'variable "shared_stores_namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  const composed = `${name}.${ns}.svc.cluster.local`;

  // This root computes postgres_full_name from the two variables; litellm's own
  // values file hardcodes the same host in db.endpoint.
  assert.match(storesTf, new RegExp(`postgres_full_name = "\\$\\{var\\.postgres_name\\}\\.\\$\\{var\\.shared_stores_namespace\\}\\.svc\\.cluster\\.local"`));
  assert.equal(cloud.db.endpoint, composed,
    'values/litellm/base.yaml must name the same host the StatefulSet Service provides');

  // The flexprice root defaults var.postgres_host to exactly this. No plan of one
  // root can see the other, so this comparison is the only thing standing between a
  // renamed Service and FlexPrice booting against a Postgres with no billing rows in
  // it (it fails closed on a host that does not resolve, which is the good case;
  // a stale-but-live second database is the bad one).
  const fp = read('deploy', 'gcp', 'terraform-flexprice', 'variables.tf');
  const fpHost = block(fp, 'variable "postgres_host"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.equal(fpHost, composed,
    `terraform-flexprice var.postgres_host=${fpHost} but this root renders ${composed}`);
  assert.match(outputsTf, /value\s+= var\.litellm_enabled \? local\.postgres_full_name/,
    'shared_postgres_host must output the composed local, not a re-spelled literal');
});

test('FlexPrice runs external against the shared store, and this root owns it alone', () => {
  const fpValues = YAML.parse(read('deploy', 'gcp', 'terraform-flexprice', 'values', 'base.yaml'));
  assert.equal(fpValues.postgres.external.enabled, true,
    'the flexprice chart must not render its own Postgres any more: two databases for one billing stack is the split this change removes');
  assert.equal(fpValues.postgres.internal, undefined);
  // The host pair arrives through local.flexprice_postgres_env, not the values file.
  const fpMain = read('deploy', 'gcp', 'terraform-flexprice', 'main.tf');
  assert.match(fpMain, /FLEXPRICE_POSTGRES_HOST\s*=\s*var\.postgres_host/);
  assert.match(fpMain, /FLEXPRICE_POSTGRES_READER_HOST\s*=\s*var\.postgres_host/);

  // One owner for the object. This root declares the StorageClass, Service and
  // StatefulSet; the flexprice root must not also declare any of them.
  assert.match(storesTf, /resource "kubernetes_storage_class_v1" "fleet_retained"/);
  assert.match(storesTf, /resource "kubectl_manifest" "postgres_statefulset"/);
  const fpAll = fs.readdirSync(path.join(ROOT, 'deploy', 'gcp', 'terraform-flexprice'))
    .filter((f) => f.endsWith('.tf')).map((f) => read('deploy', 'gcp', 'terraform-flexprice', f)).join('\n');
  assert.doesNotMatch(fpAll, /resource "kubernetes_storage_class_v1"|resource "kubectl_manifest" "postgres_/,
    'the shared stores must not be declared in two roots');
  // ... and the two classes are DIFFERENT objects: the flexprice chart renders its own
  // class name, so a shared name here would be a second field manager on a cluster-scoped
  // object whose parameters disagree.
  const fpClass = block(read('deploy', 'gcp', 'terraform-flexprice', 'variables.tf'), 'variable "storage_class_name"').match(/default\s*=\s*"([^"]+)"/)[1];
  const llClass = block(variablesTf, 'variable "postgres_storage_class"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.notEqual(fpClass, llClass, 'two roots must not create one StorageClass twice');
});

test('the shared database lives outside the gateway namespace', () => {
  const ns = block(variablesTf, 'variable "namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  const shared = block(variablesTf, 'variable "shared_stores_namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.notEqual(ns, shared,
    'the Postgres must not share a namespace with the proxy: destroy of one root, or a re-install of the other, would take the billing data with it');
  assert.match(namespacesTf, /resource "kubernetes_namespace_v1" "shared_stores"/);
  assert.match(namespacesTf, /resource "kubernetes_namespace_v1" "litellm"/);
});

test('initdb makes flexprice, so the litellm database needs its own Job', () => {
  // The failure the local profile fixes by hand (s03 execs CREATE DATABASE): the
  // chart's migration Job runs prisma INSIDE a database nothing created, and the
  // symptom is a Job that fails on `database "litellm" does not exist` while the
  // proxy pod stays healthy.
  assert.match(storesTf, /createdb --host=\\?"\$PGHOST\\?" --username=\\?"\$PGUSER\\?" litellm/);
  assert.match(storesTf, /GRANT ALL PRIVILEGES ON DATABASE litellm/);
  assert.match(storesTf, /POSTGRES_DB", value = "flexprice"/,
    'initdb must still make the database the FlexPrice chart expects on first contact');
  // A fixed Job name is immutable: the hash is what lets a changed template apply,
  // and the TTL is what stops a finished Job from blocking the next one.
  assert.match(storesTf, /name      = "litellm-db-init-\$\{local\.litellm_db_init_hash\}"/);
  assert.match(storesTf, /litellm_db_init_hash = substr\(sha256\(/);
  assert.match(storesTf, /ttlSecondsAfterFinished = 3600/);
  // The temporal database stays the flexprice root's Job. Two Jobs asserting one
  // database is two owners of one logical object.
  assert.doesNotMatch(storesTf, /createdb.*temporal/,
    'this root must not create the temporal database: ../terraform-flexprice/extras.tf owns it and its GRANT');
});

test('the shared store is Retain-backed and expandable, and destroy cannot take the data', () => {
  assert.match(storesTf, /reclaim_policy         = "Retain"/);
  assert.match(storesTf, /"helm\.sh\/resource-policy" = "keep"/);
  assert.match(storesTf, /allow_volume_expansion = true/);
  assert.match(storesTf, /type = "pd-ssd"/);
  assert.match(storesTf, /PGDATA", value = "\/var\/lib\/postgresql\/data\/pgdata"/,
    'a Retain volume mounted at the data root carries lost+found and initdb refuses it');
  // Three clients now dial one server: the image default of 100 connections is what
  // the per-app flexprice instance never had to raise.
  assert.match(storesTf, /max_connections=300/);
  assert.match(block(variablesTf, 'variable "postgres_size"'), /default\s*=\s*"20Gi"/);
});

test('the postgres exec probes pass pg_isready a flag set it actually accepts', () => {
  // pg_isready has -h for the host and no -i. With "-i localhost" every probe
  // invocation exits "invalid option", so a healthy database never turns Ready,
  // liveness restarts it on a loop, the db-init Job waits forever on the empty
  // Service endpoints, and the litellm-migrations pre-install hook dies with
  // BackoffLimitExceeded (the CI apply of 2026-12-08).
  const probes = storesTf.match(/(readiness|liveness)Probe = \{[\s\S]*?\n            \}/g) ?? [];
  assert.equal(probes.length, 2, 'the StatefulSet must carry both exec probes');
  for (const probe of probes) {
    assert.match(probe, /"pg_isready"/);
    assert.match(probe, /"-h",\s*"localhost"/);
    assert.doesNotMatch(probe, /"-i"/, 'pg_isready has no -i option: the probe can never pass');
  }
});

// --- Placement and posture ----------------------------------------------------

// --- Placement --------------------------------------------------------------

test('the pool boots on a tier SSD_TOTAL_GB does not count, so a SURGE node always fits', () => {
  // An absent disk_type makes GKE boot pd-balanced: the regional SSD_TOTAL_GB
  // quota (limit 500, ~498 spent on running nodes and Retain PVs) then has no
  // headroom for the surge node a SURGE pool edit schedules first, and the edit
  // fails before it applies. Observed 2026-12-11, CI run 48606183508: the
  // litellm-pool label change errored QUOTA_EXCEEDED and skipped kagent_reconcile
  // downstream. The declaration plus the validation are the guard.
  assert.match(nodePoolTf, /disk_type\s*=\s*var\.node_disk_type/);
  const disk = block(variablesTf, 'variable "node_disk_type"');
  assert.match(disk, /default\s*=\s*"pd-standard"/);
  assert.match(disk, /contains\(\["pd-standard", "hyperdisk-balanced"\]/,
    'the validation must refuse the SSD-counted tiers, not just describe them');
  // The sibling roots took the same position first; this pin exists so a
  // re-default back to pd-balanced is a deliberate edit, not an omission.
  assert.match(read('deploy', 'gcp', 'terraform-substrate-gke', 'variables.tf'),
    /variable "disk_type"[\s\S]*?default\s*=\s*"pd-standard"/);
});

test('every pod this root creates selects and tolerates the dedicated pool', () => {
  const placement = localMap(mainTf, 'litellm_placement');
  assert.match(placement, /cloud\.google\.com\/gke-nodepool" = var\.node_pool_name/);
  assert.match(placement, /key      = "fleet\.dev\/dedicated"/);
  assert.match(placement, /value    = "litellm"/);
  assert.match(placement, /effect   = "NoSchedule"/);
  // A taint without a toleration is a Pending pod, and `atomic` turns that into a
  // rolled-back release whose only clue is an event. So: all three consumers.
  assert.match(storesTf, /nodeSelector = local\.litellm_placement\.nodeSelector/);
  assert.match(storesTf, /tolerations  = local\.litellm_placement\.tolerations/);
  assert.match(helmTf, /nodeSelector = local\.litellm_placement\.nodeSelector/);
  assert.match(helmTf, /tolerations  = local\.litellm_placement\.tolerations/);
  assert.match(readTf('node_pool.tf'), /effect\s*=\s*"NO_SCHEDULE"/);

  // Never one of the pools the substrate power workflow parks at 03:00: a parked
  // pool holding the shared Postgres stops FlexPrice AND the gateway.
  for (const pool of ['SUBSTRATE_NODE_POOL', 'SUBSTRATE_SYSTEM_NODE_POOL', 'SUBSTRATE_TENANT_NODE_POOL']) {
    const named = powerWorkflow.match(new RegExp(`${pool}:\\s*\\$\\{\\{[^}]*\\}\\}|${pool}:\\s*'([^']+)'`));
    const value = named ? (named[1] || named[0]) : '';
    assert.doesNotMatch(value, /litellm-pool/, `${pool} must not be the pool this root schedules onto`);
  }
  assert.match(block(variablesTf, 'variable "node_pool_name"'), /default\s*=\s*"litellm-pool"/);
  assert.doesNotMatch(powerWorkflow, /litellm-pool/, 'the power workflow must never park this pool by name');
  assert.match(block(variablesTf, 'variable "node_min_count"'), /condition\s*=\s*var\.node_min_count >= 1/,
    'a pool that can scale to zero strands the shared database with nowhere to schedule');
});

test('PodSecurity is baseline because the database needs CHOWN, and restricted is only audited', () => {
  assert.match(namespacesTf, /pod-security\.kubernetes\.io\/enforce"?\s*=\s*"baseline"/);
  assert.match(namespacesTf, /pod-security\.kubernetes\.io\/audit"?\s*=\s*"restricted"/);
  assert.doesNotMatch(namespacesTf, /enforce"?\s*=\s*"restricted"/,
    'the postgres pod runs as uid 999 and needs the volume chowned: restricted refuses it');
});

test('there is no public front: the gateway is ClusterIP and reached through agentgateway', () => {
  // The decision is the user-approved one, and it is load-bearing for the egress
  // boundary: a second LLM endpoint that is publicly reachable is a second billing
  // surface nobody is watching. Scoped to DECLARATIONS rather than the whole source,
  // because a comment about the substrate root's cert-manager is not this root
  // installing an issuer.
  const declarations = readAllTf().split('\n').filter((line) => (
    /^resource "/.test(line) || /^kind\s+=/.test(line) || /^\s+kind\s+=/.test(line)
  )).join('\n');
  assert.doesNotMatch(declarations, /kubernetes_ingress|google_compute_(global_)?address|certificate_issuance/,
    'this root must not create an address, an issuer, or an Ingress');
  assert.doesNotMatch(declarations, /kind\s+=\s*"(Ingress|Gateway|HTTPRoute|Certificate)"/,
    'no public front: the seam is ../terraform-substrate-gke/agentgateway.tf');
  assert.doesNotMatch(readAllTf(), /certmanager|kubernetes_ingress_v1/,
    'an issuer here would be a second ACME account for the same hostname');
  assert.equal(cloud.service?.type, undefined, 'the chart default (ClusterIP) is the posture; do not override it');
  assert.match(outputsTf, /"http:\/\/\$\{local\.litellm_service_fqdn\}:4000"/);
  // The name three consumers hardcode. If var.namespace or the release name moves,
  // fleet-local/deploy/charts/kagent-tenant/values.yaml's baseUrl is a dead address.
  assert.match(outputsTf, /litellm_service_fqdn = "\$\{local\.litellm_service_name\}\.\$\{var\.namespace\}\.svc\.cluster\.local"/,
    'the FQDN must be composed from the service name and var.namespace, not spelled twice from var.namespace');
  const kagent = YAML.parse(read('fleet-local', 'deploy', 'charts', 'kagent-tenant', 'values.yaml'));
  const ns = block(variablesTf, 'variable "namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.equal(`http://litellm.${ns}.svc.cluster.local:4000/v1`, kagent.litellm.baseUrl,
    'the rendered address must equal the literal every kagent ModelConfig dials');
});

test('langfuse is off by default, enabling it needs a host, and nothing is guessed', () => {
  assert.match(block(variablesTf, 'variable "langfuse_enabled"'), /default\s*=\s*false/);
  // Helm REPLACES lists, so both branches must carry the complete callback chain:
  // a partial overlay would drop the billing callback and the proxy would meter
  // nothing while every probe stayed green.
  const chain = helmTf.match(/litellm_callback_chain = var\.langfuse_enabled \? \[([\s\S]*?)\] : \[([\s\S]*?)\]/);
  assert.ok(chain, 'helm.tf must define the callback chain as a two-branch conditional');
  for (const branch of [chain[1], chain[2]]) {
    for (const needed of ['topic_guardrail.topic_guard', 'usage_guardrail.usage_guard',
      'flexprice_callback.flexprice_logger', 'fleet_metadata.fleet_hook']) {
      assert.ok(branch.includes(needed), `callback chain is missing ${needed}`);
    }
  }
  assert.ok(chain[1].includes('langfuse'), 'the enabled branch must add the langfuse callback');
  assert.ok(!chain[2].includes('langfuse'), 'the disabled branch must not');
  // The Secret and the callback move together.
  assert.match(helmTf, /litellm_environment_secrets = var\.langfuse_enabled \? \[/);

  // The host has no fallback. The kind cluster's langfuse-web Service is created by
  // nothing in deploy/gcp, and langfuse_logger swallows a failed export — so a
  // guessed default is healthy probes with every trace dropped. Checked on CODE lines
  // only: the comments in helm.tf and variables.tf name the retired address at length,
  // which is the point of the comment and not the point of the assertion.
  const code = readAllTf().split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  assert.doesNotMatch(code, /langfuse-web/,
    'no in-cluster Langfuse exists on GKE; helm.tf must not resolve its address');
  assert.match(helmTf, /LANGFUSE_HOST = strtrim\(trimspace\(var\.langfuse_host\), "\/"\)/);
  // Cross-variable `validation` needs Terraform >= 1.9 and versions.tf allows 1.5,
  // so the guard is a precondition on the release (../terraform-flexprice/front.tf
  // makes the same choice for cert_email).
  assert.match(block(helmTf, 'resource "helm_release" "litellm"'), /precondition \{\s*\n\s*condition\s*=\s*!var\.langfuse_enabled \|\| trimspace\(var\.langfuse_host\) != ""/);
  assert.match(block(variablesTf, 'variable "langfuse_host"'), /^ {2}default\s*=\s*""$/m);
});

// --- CI face of the pool teardown (litellm-nodepools.yml + cleanup/recreate) -----

// Same discipline as the flexprice root's teardown tests: neither code graph parses YAML or
// shell, so these assertions are the only thing between a flag rename in a script `case` and a
// workflow that silently stops passing it.

test('the node-pool teardown workflow is manual-only and rehearses by default', () => {
  // One of these two scripts deletes the pool carrying the database THREE consumers dial
  // (FlexPrice metadata, Temporal schemas, LiteLLM spend rows). A push or cron trigger here
  // would make an unrelated merge a gateway-and-billing outage.
  const on = nodepoolWorkflow.match(/^on:\n([\s\S]*?)^\n/m)[1];
  assert.match(on, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(on, /^\s{2}(push|schedule|pull_request|workflow_call|repository_dispatch):/m,
    'litellm-nodepools.yml gained a non-manual trigger');
  assert.doesNotMatch(nodepoolWorkflow, /^\s+cron:/m);
  assert.match(nodepoolWorkflow, /dry_run:\n(?:.*\n){1,4}        default: true/,
    'dry_run defaulting to false is how a click becomes a teardown');
});

test('every flag the teardown workflow passes is one the script parses', () => {
  const run = nodepoolWorkflow.match(/- name: Run\n        run: \|\n([\s\S]*?)\n\n      - name:/)[1];
  const flags = [...new Set([...run.matchAll(/FLAGS\+=\((--[a-z-]+)/g)].map((m) => m[1]))];
  assert.ok(flags.length >= 5, `expected the flag matrix, saw ${flags.join(' ')}`);
  const accepts = (src) => new Set([...src.matchAll(/^\s*--([a-z-]+)[=*][^)]*\)|^\s*--([a-z-]+)\)/gm)]
    .map((m) => `--${m[1] || m[2]}`));
  const want = { '--dry-run': [cleanupScript, recreateScript], '--keep-pool': [cleanupScript],
    '--backup-only': [cleanupScript], '--destroy-pvc': [cleanupScript], '--yes': [cleanupScript],
    '--with-disk-snapshot': [cleanupScript], '--skip-backup': [cleanupScript],
    '--snapshot': [recreateScript] };
  for (const flag of flags) {
    const scripts = want[flag];
    assert.ok(scripts, `the workflow passes ${flag}, which nothing here declares — add it to the table`);
    for (const src of scripts) {
      assert.ok(accepts(src).has(flag.replace(/=$/, '')), `${flag} is not in that script's argument case`);
    }
  }
  // No --release-ip, and that absence is the claim about this root having no public front:
  // the substrate teardown needs it because substrate-ip is a named static address, and this
  // stack creates nothing of the kind (asserted above in the posture group).
  assert.doesNotMatch(run, /--release-ip/,
    'this pool has no static address to release; a flag naming one would be a phantom step');
});

test('the teardown workflow names the pool, both namespaces and cluster the module owns', () => {
  // The literals here are pinned to variables.tf because the chart placement (main.tf
  // litellm_placement) and stores.tf read the SAME defaults: a workflow pointing at another
  // pool or namespace tears down compute nothing selects and leaves the stores Pending.
  const pool = block(variablesTf, 'variable "node_pool_name"').match(/default\s*=\s*"([^"]+)"/)[1];
  const ns = block(variablesTf, 'variable "namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  const shared = block(variablesTf, 'variable "shared_stores_namespace"').match(/default\s*=\s*"([^"]+)"/)[1];
  assert.match(nodepoolWorkflow, new RegExp(`POOL: '${pool}'`), 'workflow pool literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`LL_NS: '${ns}'`), 'workflow gateway-namespace literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`PG_NS: '${shared}'`), 'workflow shared-stores literal is not the module default');
  // And the scripts must default to the same three, so a local run without the workflow's env
  // block cannot quietly aim at a different namespace.
  assert.match(cleanupScript, new RegExp(`POOL="\\$\{POOL:-${pool}\\}"`), 'cleanup pool default diverged from the module');
  assert.match(cleanupScript, new RegExp(`LL_NS="\\$\{LL_NS:-${ns}\\}"`));
  assert.match(cleanupScript, new RegExp(`PG_NS="\\$\{PG_NS:-${shared}\\}"`));
  assert.match(recreateScript, new RegExp(`POOL_NAME_DEFAULT=${pool}\\b`), 'recreate pool default diverged from the module');
  for (const key of ['CLUSTER', 'ZONE']) {
    const wf = nodepoolWorkflow.match(new RegExp(`${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`));
    const job = workflow.match(new RegExp(`^\\s+${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`, 'm'));
    assert.ok(wf && job, `${key} is not bound to a vars fallback in both workflows`);
    assert.equal(wf[1], job[1], `the teardown workflow and deploy.yml disagree on ${key}`);
  }
});

test('the teardown workflow serialises with its own Terraform owner, not the power group', () => {
  // The structural guarantee cuts both ways: naming litellm-pool in the substrate power
  // workflow is forbidden above, and JOINING its concurrency group here would queue a
  // gateway-and-database restore behind a 03:00 drain it must never wait for. The only other
  // writer of this pool is deploy.yml's litellm_reconcile job.
  assert.match(nodepoolWorkflow, /^\s+group: litellm-reconcile$/m);
  assert.match(nodepoolWorkflow, /cancel-in-progress: false/);
  assert.doesNotMatch(nodepoolWorkflow, /group: substrate-cluster-power/,
    'joining the power group makes a pool the power workflow must never see a shared resource');
});

test('the recreate defaults and cleanup abort-gates mirror the module design', () => {
  // The taint is what makes the pool dedicated rather than merely named; the module spells it
  // in HCL form and the script in the gcloud form. Equal values, or a restore leaves every
  // gateway and database pod Pending on a toleration mismatch.
  for (const part of ['fleet.dev/dedicated', 'litellm', 'NO_SCHEDULE']) {
    assert.ok(nodePoolTf.includes(part), `node_pool.tf no longer carries the taint part ${part}`);
  }
  assert.match(recreateScript, /POOL_TAINT_DEFAULT="fleet\.dev\/dedicated=litellm:NoSchedule"/);
  assert.match(recreateScript, /POOL_MIN_DEFAULT=1/, 'min 0 would violate the node_min_count validation');
  // The instance labels are the module's own local (main.tf gcp_labels) in its GCE-legal
  // underscore form; a restore that stamped another root's component would mislabel the node.
  assert.match(recreateScript, /POOL_LABELS_DEFAULT="fleet_dev_managed_by=terraform,fleet_dev_component=llm-gateway,fleet_dev_root=terraform-litellm"/);
  // The two abort gates of the substrate design, restated for Retain volumes: no clear unless
  // every PV is Retain, and the PVC tier needs the explicit --yes.
  assert.match(cleanupScript, /are NOT Retain/, 'the reclaim-policy gate left the cleanup script');
  assert.match(cleanupScript, /--destroy-pvc needs --yes/);
  // A live run is typed-consent gated, strongest word wins.
  const gate = nodepoolWorkflow.match(/- name: Check the inputs agree[\s\S]*?\n      - name: Run/)[0];
  for (const word of ['teardown', 'destroy-shared-db', 'restore']) {
    assert.match(gate, new RegExp(`REQUIRED=${word.replace(/-/g, '\\-')}`), `no gate word ${word}`);
  }
  assert.match(gate, /\[ "\$CONFIRM" = "\$REQUIRED" \]/);
});

test('the teardown names the neighbour whose database this pool carries', () => {
  // This is the difference between this pool and flexprice-pool, and the thing an operator
  // is most likely to forget: shared-stores/fleet-postgres is FlexPrice's database too, so the
  // cleanup must (a) inventory that namespace, (b) write the coupling down, and (c) refuse
  // a claim delete with no dump. A script edit that drops any one of the three still "works".
  assert.match(cleanupScript, /PG_NS="\$\{PG_NS:-shared-stores\}/);
  assert.match(cleanupScript, /PV_SOURCE_NS="\$PG_NS \$LL_NS"/, 'the Retain proof must cover the shared namespace, not just the gateway');
  assert.match(cleanupScript, /sharedPostgresConsumers:/, 'the blast radius has to be written down, not remembered');
  assert.match(cleanupScript, /--destroy-pvc would delete every claim in \$PG_NS with no dump taken/,
    'the dump is the precondition for a claim delete that reaches two stacks');
  assert.match(recreateScript, /rollout status statefulset\/\$PG_STS/, 'a restore that skips the database can report green while billing is down');
  // The neighbour is proved from OUR half of the boundary: the billing database on the shared
  // server, not a pod sweep of a namespace another root owns.
  assert.match(recreateScript, /SELECT datname FROM pg_database/, 'and it must still look at the neighbour');
  for (const [name, src] of [['cleanup', cleanupScript], ['recreate', recreateScript]]) {
    assert.doesNotMatch(src, /FP_NS/, `${name} must not reach into the flexprice namespace`);
    assert.doesNotMatch(src, /kubectl -n ['"]?flexprice/, `${name} must not query the flexprice namespace`);
  }
  // The workflow gate refuses skip_backup + destroy_pvc, the one combination that deletes the
  // shared claim with no copy anywhere.
  assert.match(nodepoolWorkflow, /skip_backup \+ destroy_pvc deletes the shared database's claim/,
    'the skip_backup + destroy_pvc refusal left the gate');
  // Nothing here may claim to restore the workloads: that is the Terraform apply's job, in the
  // order APPLY.md §1 records.
  assert.match(recreateScript, /does NOT restore: the workloads/);
});

// --- Secrets ------------------------------------------------------------------

test('three owned containers, two shared, zero versions, and no material committed', () => {
  const ids = localMap(secretsTf, 'litellm_secret_ids');
  for (const id of ['fleet-postgres-password', 'litellm-masterkey', 'litellm-fleet-secrets']) {
    assert.match(ids, new RegExp(`"${id}"`), `Secret Manager container ${id} is missing`);
  }
  // The Langfuse pair has ONE Secret Manager home: ../terraform's extra_secret_ids
  // containers, which the egress sidecar resolves for the /langfuse route. A
  // `litellm-langfuse-keys` container here would be the same credential on a second
  // rotation path — the invariant CLAUDE.md states, and the reason APPLY.md §8 exists.
  assert.doesNotMatch(ids, /litellm-langfuse-keys/,
    'this root must not create a container for a pair the root stack already owns');
  const shared = block(variablesTf, 'variable "langfuse_secret_ids"');
  assert.match(shared, /LANGFUSE_PUBLIC_KEY\s*=\s*"langfuse-public-key"/);
  assert.match(shared, /LANGFUSE_SECRET_KEY\s*=\s*"langfuse-secret-key"/);
  assert.match(secretsTf, /litellm_shared_secret_ids = var\.langfuse_enabled \? var\.langfuse_secret_ids : \{\}/,
    'the shared read must be gated on langfuse_enabled, matching the Secret the release mounts');
  assert.doesNotMatch(secretsTf, /resource "google_secret_manager_secret" "langfuse/,
    'reading a container is not declaring one');

  assert.doesNotMatch(readAllTf(), /resource "google_secret_manager_secret_version"/,
    'a version in state is the credential written into the state file');
  assert.match(secretsTf, /roles\/secretmanager\.secretVersionManager/);
  // The claim is about BINDINGS, not prose: the header names gh-deployer's own
  // project-level admin (bootstrap.sh grants it) as the reason no new IAM is needed
  // to READ the root stack's containers — which is not this root binding it.
  assert.doesNotMatch(secretsTf, /role\s*=\s*"roles\/secretmanager\.admin"/,
    'a writer role is the smallest grant the mirror step needs; admin here is over-privileged');

  // The keys CI must be able to fill, and the one that must never appear in a
  // committed file anywhere in this root.
  const fleetKeys = localMap(secretsTf, 'litellm_fleet_secret_keys');
  for (const key of ['OPENROUTER_API_KEY', 'FLEXPRICE_API_KEY', 'FLEXPRICE_API_URL', 'FLEXPRICE_ENVIRONMENT_ID', 'LITELLM_SALT_KEY']) {
    assert.match(fleetKeys, new RegExp(`"${key}"`), `litellm-fleet-secrets must declare ${key}`);
  }
  for (const file of fs.readdirSync(TF_DIR).filter((f) => !fs.statSync(path.join(TF_DIR, f)).isDirectory())) {
    const text = fs.readFileSync(path.join(TF_DIR, file), 'utf8');
    assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}|pk-lf-[A-Za-z0-9]{8,}/,
      `${file} looks like it carries key material`);
  }
  // fleet-admin is absent on purpose — the OpenRouter MANAGEMENT key can mint and
  // revoke every tenant's inference key, and the runtime provisioner clones every
  // container, so it must not sit next to model-generated code. secrets.tf's header
  // says so at length; what must be pinned is that no MOUNT list acquires it.
  assert.deepEqual(cloud.environmentSecrets, ['litellm-fleet-secrets'],
    'the values file mounts the fleet Secret only; litellm-fleet-admin has no cloud container by design');
  assert.doesNotMatch(localMap(helmTf, 'litellm_environment_secrets'), /fleet-admin/,
    'mounting the management key on the proxy inverts the egress boundary');
});

// --- CI wiring ----------------------------------------------------------------

test('the reconcile job exists, is path-scoped, and precedes the flexprice apply', () => {
  assert.match(workflow, /litellm:\s*\[[^\]]*deploy\/gcp\/terraform-litellm\/\*\*/);
  assert.match(workflow, /'fleet-local\/deploy\/litellm\/\*\*'/,
    'a callback edit must be able to roll the cloud proxy, not only the kind one');
  assert.match(workflow, /run_litellm/);
  for (const input of ['litellm_reconcile', 'litellm_plan_only', 'litellm_allow_destroy']) {
    assert.match(workflow, new RegExp(`^      ${input}:`, 'm'), `missing workflow_dispatch input ${input}`);
  }

  // Job-level (2-space indent), not the dispatch input of the same name.
  const job = workflow.match(/\n  litellm_reconcile:\n([\s\S]*?)\n      - name: Cluster credentials/)[0];
  assert.match(job, /if: needs\.changes\.outputs\.run_litellm == 'true'/);
  assert.match(job, /group: litellm-reconcile/);
  assert.match(job, /LL_TF_STATE_PREFIX: substrate\/litellm/, 'one state prefix per root, or two roots fight over one state');
  assert.match(job, /UPSTREAM_IMAGE: \$\{\{ vars\.LITELLM_UPSTREAM_IMAGE \|\| 'ghcr\.io\/berriai\/litellm' \}\}/,
    'the mirror must start from the same registry the chart defaults to');
  assert.match(job, /UPSTREAM_TAG: \$\{\{ vars\.LITELLM_UPSTREAM_TAG \|\| 'lts' \}\}/,
    'the default channel must equal values-base.yaml\'s, or cloud and local proxy different builds');
  assert.match(job, /SHARED_NAMESPACE: shared-stores/,
    'the job must know both namespaces: the database Secret it mirrors is not in the gateway namespace');

  // flexprice now depends on litellm: its database lives here.
  const fpJob = workflow.match(/\n  flexprice_reconcile:\n\s+needs: \[changes, litellm_reconcile\]/);
  assert.ok(fpJob, 'flexprice_reconcile must need litellm_reconcile, or a deploy_all can converge FlexPrice against a missing database');
});

test('CI mirrors the moving tag instead of trusting it', () => {
  const job = workflow.match(/- name: Mirror the upstream image into Artifact Registry([\s\S]*?)\n      - name: Smoke-render/)[0];
  assert.match(job, /docker buildx imagetools inspect/, 'the upstream digest must be resolved, not assumed');
  assert.match(job, /docker buildx imagetools create --tag/, 'the bytes must be re-published into Artifact Registry');
  assert.match(job, /SHORT_TAG="ci-\$\{DIGEST:7:12\}"/,
    'the mirror tag must be content-derived: this chart has no digest key, so the tag is the only pin available');
  assert.match(job, /if \[ "\$PUSHED" != "\$DIGEST" \]/, 'the mirror must be verified by reading the digest back');
  assert.match(workflow, /-var="image_tag=\$TAG"/, 'the plan must receive the mirror tag, not the channel');
});

test('CI mirrors every Secret the release reads, into both namespaces', () => {
  const step = workflow.match(/- name: Mirror the Secret Manager values into the cluster\n        env:\n          # Spelled from the module's own inventory([\s\S]*?)\n      - name: Validate configuration/);
  assert.ok(step, 'the litellm secret mirror step is missing or renamed');
  const body = step[1];
  assert.match(body, /kubectl -n "\$SHARED_NAMESPACE" create secret generic shared-postgres-credentials/);
  assert.match(body, /kubectl -n "\$LL_NAMESPACE" create secret generic litellm-postgres/);
  assert.match(body, /kubectl -n "\$LL_NAMESPACE" create secret generic litellm-masterkey/);
  assert.match(body, /kubectl -n "\$LL_NAMESPACE" create secret generic litellm-fleet-secrets/);
  // jq -j, not -r: a trailing newline inside an API key is invisible everywhere and
  // reads as a bad credential.
  assert.match(body, /jq -j --arg k/, 'fleet secret values must be written without a trailing newline');
  assert.match(body, /has\(\$k\) and \(\.\[\$k\] \| tostring \| length > 0\)/,
    'an empty key must fail the mirror step by name rather than boot a proxy that 500s later');

  // The langfuse half reads the root stack's containers — it does not read a
  // `litellm-langfuse-keys` Secret Manager container, which is the shape with two
  // rotation paths (secrets.tf, APPLY.md §8).
  assert.doesNotMatch(body, /access litellm-langfuse-keys/,
    'CI must read langfuse-public-key / langfuse-secret-key, not a second container for the same pair');
  assert.match(body, /access "\$\{LF_IDS\[\$i\]\}"/, 'the shared pair must be read through the id list');
  assert.match(body, /LANGFUSE_SECRET_IDS: langfuse-public-key langfuse-secret-key/);
  assert.match(body, /^          LANGFUSE_KEYS: LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY$/m,
    'LANGFUSE_HOST is not a Secret key any more: helm.tf ships it as envVars');
  assert.match(body, /LITELLM_LANGFUSE_HOST is empty/,
    'enabled-without-a-host must fail before the apply, naming the repo variable');
  assert.match(body, /create secret generic litellm-langfuse-keys/);
});

test('the verify step asserts the address consumers actually dial', () => {
  const step = workflow.match(/- name: Verify the gateway answers([\s\S]*?)\n      - name: What is still/)[0];
  assert.match(step, /rollout status statefulset\/fleet-postgres/);
  assert.match(step, /rollout status deploy\/litellm/);
  assert.match(step, /kubectl -n "\$LL_NAMESPACE" get svc litellm -o jsonpath='\{\.spec\.clusterIP\}'/);
  assert.match(step, /\/health\/liveliness/);
  // An authenticated surface that answers WITHOUT a key is the whole egress story
  // inverted, so the 401 is asserted rather than the 200 alone.
  assert.match(step, /case "\$UNAUTH" in\n\s+401\|403\) ;;/);
  assert.match(step, /flexprice_callback\.flexprice_logger/,
    'a gateway that lost the billing callback still proxies perfectly — assert it is mounted');
  // Same class of failure, one layer up: an unreachable LANGFUSE_HOST is invisible to
  // every probe above, because langfuse_logger exports asynchronously and swallows.
  assert.match(step, /LANGFUSE_ENABLED:-/, 'the verify step must know whether traces are wired');
  assert.match(step, /api\/public\/health/, 'and then probe the host from inside the pod');
});

// --- Docs ---------------------------------------------------------------------

test('every APPLY.md / README.md section a source comment cites actually exists', () => {
  // Three .tf comments and one CI failure message point at numbered sections of
  // APPLY.md (the immutable-store sequence, the mirror, the langfuse checks). Those
  // pointers are the operator's only route to the manual steps, and a renumbered
  // heading leaves a comment that reads confidently about a section nobody wrote.
  const applyMd = read('deploy', 'gcp', 'terraform-litellm', 'APPLY.md');
  const headings = new Set(
    applyMd.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.replace(/^##\s+(\d+)\..*$/, '$1')),
  );
  const cited = [readAllTf(), workflow].join('\n').match(/APPLY\.md[^A-Za-z0-9]{0,3}§(\d)/g) || [];
  assert.ok(cited.length >= 3, 'the sources are expected to cite APPLY.md at least three times');
  for (const cite of cited) {
    const num = cite.match(/§(\d)/)[1];
    assert.ok(headings.has(num), `a source cites APPLY.md §${num}, which has no heading`);
  }

  assert.match(applyMd, /^## 1\. Ordering/m, 'the cross-root apply order needs its own section');
  assert.match(applyMd, /terraform-litellm\s+→\s+shared-stores\/fleet-postgres exists/);
  // §2's seed block lists exactly what this root creates a container for. The langfuse
  // pair must appear in the file (it is mounted) but NOT as a `versions add` step here —
  // that is the two-homes bug, and §8 is where retiring it is written down.
  for (const container of ['fleet-postgres-password', 'litellm-masterkey', 'litellm-fleet-secrets']) {
    assert.ok(applyMd.includes(container), `APPLY.md §2 must list the container ${container}`);
  }
  const seeded = applyMd.match(/gcloud secrets versions add [a-z0-9-]+/g) || [];
  assert.deepEqual(seeded.sort(), [
    'gcloud secrets versions add fleet-postgres-password',
    'gcloud secrets versions add langfuse-public-key',
    'gcloud secrets versions add langfuse-secret-key',
    'gcloud secrets versions add litellm-fleet-secrets',
    'gcloud secrets versions add litellm-masterkey',
  ].sort(), 'the seed list names this root\'s three containers plus, in §8, the pair it only reads');
  assert.match(applyMd, /^## 8\. Retiring the `litellm-langfuse-keys` container$/m,
    'the one-home change needs the operator runbook, not a comment: the removal is a destroy CI refuses');
  assert.match(applyMd, /terraform state rm 'google_secret_manager_secret\.litellm\["litellm-langfuse-keys"\]'/);
  assert.match(applyMd, /^## 5\. Langfuse, if you turn it on$/m);
  assert.match(applyMd, /no default for `var\.langfuse_host`/);
  assert.match(applyMd, /jq -j/, 'the no-trailing-newline rule is operator-facing, not just a CI detail');
  assert.match(applyMd, /data-fleet-postgres-0/, 'the destroy sequence turns on the claim name being stable');
  assert.match(applyMd, /docker buildx imagetools create/, 'the mirror step must be written down, not inferred');
  assert.match(applyMd, /00000000-0000-0000-0000-000000000000/,
    'the seeded FlexPrice environment id appears in the seed block CI checks');

  const readme = read('deploy', 'gcp', 'terraform-litellm', 'README.md');
  assert.match(readme, /litellm\.litellm\.svc\.cluster\.local/, 'the FQDN this root produces is its reason to exist');
  assert.match(readme, /shared-stores/);
  assert.match(readme, /ClusterIP only/i, 'the exposure decision is the one a reviewer will try to undo');

  // The parity document is where the deviations are admitted; if it goes missing the
  // claim in variables.tf ("the local and cloud stacks render the same templates")
  // has no evidence behind it.
  const parity = read('docs', 'LITELLM_LOCAL_TO_GKE.md');
  assert.match(parity, /1\.109\.1/);
  assert.match(parity, /llm-mock/, 'the gap list must name the mock upstream this root does not install');
  assert.match(parity, /litellm-fleet-admin/, 'and the management key it deliberately does not create');
});

// --- Operator inputs ----------------------------------------------------------

// Both roots ship a terraform.tfvars.example an operator copies verbatim, so a
// stale line in either is not a documentation typo. Two failure modes: a value
// that no longer equals the module default (an operator copies the file and pins
// the exact artifact the last bump was meant to move — flexprice's example once
// carried the pre-1.12.1 chart), or a key the root stopped declaring (postgres_size
// moved to this root when the database did; Terraform answers such an input with a
// warning, so the plan runs without the value the operator believes they set).
test('both tfvars examples state inputs the module still accepts, at its defaults', () => {
  const literal = (raw) => {
    const value = raw.trim();
    if (value.startsWith('"')) return value.slice(1, value.indexOf('"', 1));
    return value.replace(/\s+#.*$/, '').trim();
  };

  for (const dir of ['terraform-litellm', 'terraform-flexprice']) {
    const tfDir = path.join(ROOT, 'deploy', 'gcp', dir);
    const sources = fs.readdirSync(tfDir).filter((f) => f.endsWith('.tf'))
      .map((f) => fs.readFileSync(path.join(tfDir, f), 'utf8')).join('\n');
    const example = fs.readFileSync(path.join(tfDir, 'terraform.tfvars.example'), 'utf8');
    const named = new Set();

    for (const line of example.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const assign = /^([a-z_0-9]+)\s*=\s*(.*)$/.exec(trimmed);
      assert.ok(assign, `${dir}/terraform.tfvars.example: not a tfvars assignment: "${trimmed}"`);
      const [, name, rawValue] = assign;
      const value = literal(rawValue);
      named.add(name);

      const declaration = new RegExp(`variable "${name}" \\{`).exec(sources);
      assert.ok(declaration,
        `${dir}/terraform.tfvars.example sets "${name}", which no .tf in ${dir} declares`);
      const body = block(sources, declaration[0]);
      const def = /^ {2}default\s*=\s*(.+)$/m.exec(body);
      if (!def) {
        assert.notEqual(value, '',
          `${dir}: "${name}" has no module default, so the example must show a value`);
        continue;
      }
      // An empty default is the operator-input case: the example is free to show the
      // dark state ("") or a sample, which is why only a non-empty default is pinned.
      const declaredValue = literal(def[1]);
      if (declaredValue !== '') {
        assert.equal(value, declaredValue,
          `${dir}/terraform.tfvars.example sets ${name} = "${value}" but the module default is "${declaredValue}"`);
      }
    }

    // Everything a plan cannot run without has to be in the file an operator copies.
    for (const required of sources.match(/^variable "[a-z_0-9]+" \{\n(?:.*\n)*?(?=^\})/gm) || []) {
      const name = /"([a-z_0-9]+)"/.exec(required)[1];
      if (/^ {2}default\s/m.test(required) || named.has(name)) continue;
      assert.fail(`${dir}: variable "${name}" has no default yet is absent from terraform.tfvars.example`);
    }
  }

  // The database handoff is the one input pair an operator can get wrong without a
  // plan complaining, so the example must carry both halves of it.
  const fpExample = read('deploy', 'gcp', 'terraform-flexprice', 'terraform.tfvars.example');
  assert.match(fpExample, /^postgres_host = "fleet-postgres\.shared-stores\.svc\.cluster\.local"$/m);
  assert.doesNotMatch(fpExample, /^postgres_size/m,
    'the shared volume is sized by this root, so a flexprice input named postgres_size is the retired shape');
});

// --- Helpers ------------------------------------------------------------------

function block(source, header) {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing ${header}`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(resource|variable|locals|moved|output|data|provider) /);
  return source.slice(start, next === -1 ? source.length : start + 1 + next);
}
