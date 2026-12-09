'use strict';

// Contract test for the Substrate node-pool plane: the three pools
// (substrate-node-pool / substrate-system-node-pool / substrate-worker-pool) whose bounds
// are written down four times — terraform-substrate-gke/variables.tf (the module),
// substrate-recreate.sh (the restore fallback), substrate-cluster-power.yml (the start
// half of the stop/start cycle), and the two shell scripts that park and restore them.
// Nothing here touches GCP.
//
// Unlike its siblings in this directory, part of this file EXECUTES. That is deliberate,
// not a flourish: the failure this row is about is a jq DEFAULTING RULE that reads
// correctly as text. `minNodeCount // .initialNodeCount // 0` is a perfectly legible
// "take the live bound, fall back to something" chain, and it is wrong, because GKE's
// JSON omits a zero-valued scalar — so a pool parked at 0/0 answers with neither bound,
// and the fallback resolves to the size the pool was CREATED at. Measured 2026-12-09 on
// substrate-multitenant: substrate-system-node-pool and substrate-worker-pool each report
// initialNodeCount 1, so a stop followed by a reconcile re-planned the add-on node the
// stop had just removed. Only running the step against a describe fixture proves the
// number that reaches $GITHUB_OUTPUT is 0.
//
// So: the bounds step is parsed out of deploy.yml and run with a gcloud shim, the
// cleanup's pool filter is extracted and run with a describe fixture, and the pools.json
// producer is checked against the recreate's read paths. The remaining assertions are the
// text kind, for the pairs that have no compiler behind them:
//   * every number in the parity table below, in three spellings that must agree.
//   * .workerPool.* in pools.json: three reads in the restore, and until this row the
//     snapshot's jq wrote pools only — so a restore silently used the baked
//     planner-pool / 2 / frozen tag instead of what was running.
//   * the worker image tag, which must be composed from SUBSTRATE_VERSION rather than
//     baked: the control plane's version and the ate worker's version are one answer.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '../..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const deploy = read('.github/workflows/deploy.yml');
const power = read('.github/workflows/substrate-cluster-power.yml');
const nodepools = read('.github/workflows/substrate-nodepools.yml');
const controlPlane = read('.github/workflows/substrate-control-plane.yml');
const cleanup = read('deploy/gcp/substrate-cleanup.sh');
const recreate = read('deploy/gcp/substrate-recreate.sh');
const moduleVars = read('deploy/gcp/terraform-substrate-gke/variables.tf');

// The executing tests need bash and jq (both are on the runner, and jq is a hard
// precondition of the scripts themselves). A machine without them skips rather than
// reports a green it did not earn.
const missing = ['bash', 'jq'].filter((c) => spawnSync(c, ['--version']).error);
if (missing.length) {
  console.log(`substrate-pool-bounds.test.js: skipping the executing cases (no ${missing.join(', ')})`);
}

/* ------------------------------------------------------------------ harness */

const gkeReconcile = YAML.parse(deploy).jobs.gke_reconcile;
const boundsStep = gkeReconcile.steps.find((s) => s.id === 'bounds');
assert.ok(boundsStep?.run, 'deploy.yml: gke_reconcile has a step with id: bounds');
// The step's outputs are what the Plan step consumes; assert the consumer is still wired
// to the keys this step writes, because a renamed output key resolves to '' in Actions and
// silently reverts the plan to the module defaults.
const planStep = gkeReconcile.steps.find((s) => s.name === 'Plan');
assert.ok(planStep, 'deploy.yml: gke_reconcile has a Plan step');

// describe-fixture pool JSON, in the shapes gcloud actually returns.
const STARTED_TENANT = {
  autoscaling: { enabled: true, locationPolicy: 'BALANCED', minNodeCount: 2, maxNodeCount: 8 },
};
// The measured live shape of a pool stopped by substrate-cluster-power.yml: enabled, and
// neither bound present in the JSON.
const PARKED = { autoscaling: { enabled: true, locationPolicy: 'BALANCED' } };
const PARKED_AT_CREATION_SIZE = {
  autoscaling: { enabled: true, locationPolicy: 'BALANCED' },
  initialNodeCount: 1,
};
const NO_AUTOSCALER = { initialNodeCount: 1 };

/**
 * Runs the deploy.yml bounds step with a gcloud shim that answers
 * `container node-pools describe <pool>` from a fixture map, and returns what it wrote to
 * $GITHUB_OUTPUT plus its stdout. `overrides` replaces one entry of that env — pass
 * `SUBSTRATE_NODE_POOL: ''` for the step's behaviour when the repository variable is unset.
 */
function runBoundsStep(pools, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'substrate-pool-bounds-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const fixtures = path.join(dir, 'fixtures.json');
    fs.writeFileSync(fixtures, JSON.stringify(pools));
    fs.writeFileSync(
      path.join(bin, 'gcloud'),
      [
        '#!/usr/bin/env bash',
        '# shim: gcloud container node-pools describe <pool> …',
        'pool="${4:-}"',
        '[ -n "$pool" ] || { echo "shim: unexpected argv: $*" >&2; exit 1; }',
        // The jq program is SINGLE-quoted: with double quotes the shim's own shell
        // expands $p (unset) before jq sees it, `.[$p]` collapses to `.[]`, and every
        // pool reads whichever fixture happens to be first in the map — a harness that
        // passes for the wrong reason.
        'json="$(jq -c --arg p "$pool" \'.[$p] // empty\' "$BOUNDS_FIXTURES")"',
        '[ -n "$json" ] || { echo "shim: no fixture for pool $pool" >&2; exit 1; }',
        'printf \'%s\\n\' "$json"',
      ].join('\n'),
    );
    fs.chmodSync(path.join(bin, 'gcloud'), 0o755);
    const script = path.join(dir, 'bounds.sh');
    fs.writeFileSync(script, boundsStep.run);
    const outputFile = path.join(dir, 'github_output');
    fs.writeFileSync(outputFile, '');
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        BOUNDS_FIXTURES: fixtures,
        GITHUB_OUTPUT: outputFile,
        // The job env of gke_reconcile, with the repo-variable defaults resolved.
        PROJECT_ID: 'adlc-test',
        CLUSTER: 'substrate-multitenant',
        ZONE: 'asia-south1-a',
        NODE_POOL: 'substrate-node-pool',
        SYSTEM_NODE_POOL: 'substrate-system-node-pool',
        SUBSTRATE_NODE_POOL: 'substrate-worker-pool',
        ...overrides,
      },
    });
    const outputs = Object.fromEntries(
      fs
        .readFileSync(outputFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    return { outputs, stdout: result.stdout, status: result.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Extracts a jq program from a script, so the test runs the filter the script runs
 *  instead of a copy of it that can drift. The closing delimiter is part of the pattern:
 *  a non-greedy `\}` alone would stop at the first brace inside the program. */
function jqProgram(source, pattern, label) {
  const found = source.match(pattern);
  assert.ok(found, `${label} is present as written here`);
  return found[1];
}

const poolFilter = jqProgram(
  cleanup,
  /jq '(\{name: \.name,[\s\S]*?\})' "\$out"/,
  "clean_pool's pool filter",
);
const workerPoolFilter = jqProgram(
  cleanup,
  /jq -c '(\{name: \.metadata\.name,[\s\S]*?\})' 2>\/dev\/null/,
  "the WorkerPool filter",
);

function runJq(program, input, args = []) {
  const result = spawnSync('jq', ['-c', ...args, program], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `jq failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

// Terraform: the default of a variable, read out of its own block (a description that
// merely contains the word "default" must not be mistaken for the argument).
function tfDefault(name) {
  const block = moduleVars.match(new RegExp(`variable "${name}" \\{([^]*?)\\n\\}`));
  assert.ok(block, `variables.tf declares ${name}`);
  const value = block[1].match(/^\s*default\s*=\s*(.+)$/m);
  assert.ok(value, `variables.tf: ${name} has a default`);
  return value[1].trim().replace(/^"|"$/g, '');
}

// A workflow env line of the form NAME: ${{ vars.SOMETHING || 'fallback' }}.
function workflowDefault(source, name) {
  const line = source.match(new RegExp(`^\\s*${name}: \\$\\{\\{[^}]*\\|\\|\\s*'([^']*)'`, 'm'));
  assert.ok(line, `${name} has an inline fallback in this workflow`);
  return line[1];
}

// A shell line of the form NAME=value or NAME="${VAR:-fallback}", with the inline comment
// stripped (SYSTEM_MACHINE_DEFAULT carries one).
function shellDefault(source, name) {
  const line = source.match(new RegExp(`^${name}=("\\$\\{[^:]*:-([^}]*)\\}"|(.*?))\\s*(#.*)?$`, 'm'));
  assert.ok(line, `${name} is not defaulted in this script`);
  return (line[2] ?? line[3] ?? '').trim();
}

/* ------------------------------------------------------------------- bounds */

test('a running pool has its bounds read back verbatim', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  const { outputs } = runBoundsStep({ 'substrate-node-pool': STARTED_TENANT });
  assert.equal(outputs.min, '2');
  assert.equal(outputs.max, '8');
});

test('a parked pool reads back 0, not the size it was created at', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // The regression: `minNodeCount // .initialNodeCount // 0`. Both add-on and worker
  // pools exist in exactly this shape (parked, enabled, initialNodeCount 1), so the old
  // chain resolved min to 1 and the reconcile bought the node back.
  const { outputs } = runBoundsStep({
    'substrate-node-pool': PARKED_AT_CREATION_SIZE,
    'substrate-system-node-pool': PARKED_AT_CREATION_SIZE,
    'substrate-worker-pool': PARKED_AT_CREATION_SIZE,
  });
  assert.deepEqual(
    [outputs.min, outputs.max, outputs.sysmin, outputs.sysmax, outputs.smin, outputs.smax],
    ['0', '0', '0', '0', '0', '0'],
    'an omitted bound under an enabled autoscaler is zero, whatever initialNodeCount says',
  );
});

test('the ceiling of a parked pool is 0 and never the old 1', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // The tenant pool was created autoscaled, so it has no initialNodeCount at all and fell
  // through the old `// 1`: a parked tenant pool came home capped at ONE node instead of
  // eight. That failure is quiet — the cluster looks healthy until the sixth actor cannot
  // schedule.
  const { outputs } = runBoundsStep({
    'substrate-node-pool': PARKED,
    'substrate-system-node-pool': { autoscaling: { enabled: true, minNodeCount: 1, maxNodeCount: 3 } },
    'substrate-worker-pool': { autoscaling: { enabled: true, minNodeCount: 1, maxNodeCount: 4 } },
  });
  assert.equal(outputs.max, '0');
  assert.equal(outputs.sysmax, '3');
  assert.equal(outputs.smax, '4');
});

test('a pool with no autoscaler is announced, not silently converted', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // This module always writes an autoscaling block, so such a pool is out of band (an
  // operator edited it in the console). initialNodeCount is the only size it has, and the
  // read is loud about what the apply will do with it.
  const { outputs, stdout } = runBoundsStep({
    'substrate-node-pool': NO_AUTOSCALER,
    'substrate-system-node-pool': STARTED_TENANT,
    'substrate-worker-pool': PARKED,
  });
  assert.equal(outputs.min, '1');
  assert.equal(outputs.max, '1');
  assert.match(stdout, /::warning::.*autoscaling off/);
  assert.match(stdout, /converts it to 1\/1/);
});

test('a pool with neither an autoscaler nor a creation size leaves the module defaults in plan', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  const { outputs, stdout } = runBoundsStep({
    'substrate-node-pool': { name: 'substrate-node-pool' },
    'substrate-system-node-pool': STARTED_TENANT,
    'substrate-worker-pool': PARKED,
  });
  assert.equal(outputs.min, undefined);
  assert.equal(outputs.max, undefined);
  assert.match(stdout, /no initialNodeCount/);
  // The other pools are unaffected: one bad read must not cost the whole reconcile its
  // live bounds.
  assert.equal(outputs.smin, '0');
});

test('a pool that does not exist yet does not fail the step', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // First reconcile of a fresh stack: the root is greenfield, and an unguarded describe
  // would abort the job before Terraform ever ran.
  const { outputs, status, stdout } = runBoundsStep({});
  assert.equal(status, 0, 'the step exits 0 even when every describe fails');
  assert.deepEqual(outputs, {});
  assert.match(stdout, /not found yet/);
});

test('an unconfigured worker pool writes no substrate bounds', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // SUBSTRATE_NODE_POOL is empty on a stack that has no worker pool (deploy.yml passes it
  // from a repo variable, unset by default). It must not be described under an empty name.
  const { outputs, stdout } = runBoundsStep(
    { 'substrate-node-pool': STARTED_TENANT, 'substrate-system-node-pool': STARTED_TENANT },
    { SUBSTRATE_NODE_POOL: '' },
  );
  assert.equal(outputs.smin, undefined);
  assert.equal(outputs.smax, undefined);
  assert.equal(outputs.min, '2');
  assert.match(stdout, /No substrate pool configured/);
});

test('the bounds read is one function called three times, with no creation-size fallback left', () => {
  const calls = boundsStep.run.match(/^\s*read_bounds /gm) || [];
  assert.equal(calls.length, 3, 'one read per pool: tenant, substrate worker, system');
  // The two chains that caused the drift, and the asymmetry between the three blocks that
  // let them differ per pool.
  assert.doesNotMatch(boundsStep.run, /minNodeCount\/\/\s*\.?initialNodeCount/s);
  assert.doesNotMatch(boundsStep.run, /maxNodeCount\/\/1/);
  assert.doesNotMatch(boundsStep.run, /minNodeCount\/\/0/);
  assert.match(boundsStep.run, /\.autoscaling\.minNodeCount \/\/ 0/);
  assert.match(boundsStep.run, /\.autoscaling\.maxNodeCount \/\/ 0/);
  // initialNodeCount survives only on the no-autoscaler branch.
  const elseBranch = boundsStep.run.split('else')[1] || '';
  assert.match(elseBranch, /\.initialNodeCount \/\/ ""/);
});

test('the Plan step still consumes every output key the bounds step writes', () => {
  // A renamed output key resolves to '' in Actions, so the Plan step silently reverts to
  // the module defaults — the exact bug this row is about, one hop further down.
  const written = [...boundsStep.run.matchAll(/^\s*read_bounds\s+\S+\s+\S+\s+(\w+)\s+(\w+)\s*$/gm)]
    .flatMap((m) => [m[1], m[2]]);
  assert.deepEqual(
    written.sort(),
    ['max', 'min', 'smax', 'smin', 'sysmax', 'sysmin'],
    'the step writes tenant, substrate and system bounds',
  );
  for (const key of written) {
    assert.match(
      JSON.stringify(planStep.env),
      new RegExp(`steps\\.bounds\\.outputs\\.${key}\\b`),
      `Plan reads steps.bounds.outputs.${key}`,
    );
  }
});

/* ------------------------------------------------------------------ cleanup */

test('the snapshot records a parked pool as 0/0, not null', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // A null bound means "the snapshot did not say", and the restore answers that with its
  // own default — so recording null for a parked pool un-parks it at restore time.
  const parked = runJq(poolFilter, {
    name: 'substrate-system-node-pool',
    config: { machineType: 'e2-standard-4', bootDisk: { diskType: 'pd-standard', sizeGb: 50 }, imageType: 'UBUNTU_CONTAINERD' },
    autoscaling: { enabled: true, locationPolicy: 'BALANCED' },
  });
  assert.equal(parked.minNodes, 0);
  assert.equal(parked.maxNodes, 0);

  const started = runJq(poolFilter, {
    name: 'substrate-worker-pool',
    config: { machineType: 'n4-standard-4', bootDisk: { diskType: 'hyperdisk-balanced', sizeGb: 100, provisionedIops: 3000, provisionedThroughput: 140 }, imageType: 'COS_CONTAINERD' },
    autoscaling: { enabled: true, minNodeCount: 1, maxNodeCount: 4 },
  });
  assert.equal(started.minNodes, 1);
  assert.equal(started.maxNodes, 4);
  assert.equal(started.machineType, 'n4-standard-4');
  assert.equal(started.diskType, 'hyperdisk-balanced');
  assert.equal(started.provisionedIops, 3000);

  // A pool with no autoscaler genuinely has no bounds. null is the honest record, and it
  // is the one case where the restore's default should win.
  const unmanaged = runJq(poolFilter, { name: 'stray', config: { machineType: 'e2-small' } });
  assert.equal(unmanaged.minNodes, null);
  assert.equal(unmanaged.maxNodes, null);
});

test('the snapshot filter never mistakes a creation size for a bound', () => {
  assert.doesNotMatch(poolFilter, /initialNodeCount/, 'initialNodeCount is not an autoscaling bound');
});

test('the snapshot document answers every read the restore makes', { skip: missing.length ? `no ${missing.join('/')}` : false }, () => {
  // Not a comparison of two key lists: this runs the cleanup's OWN filters — the pool
  // filter, the WorkerPool filter, and the jq that assembles pools.json — over describe and
  // CR fixtures, then walks every `snap '.x.y'` path the restore reads out of the resulting
  // document. A read with no writer is the failure (that is how .workerPool.* survived:
  // three reads, no writer, and a silent fallback to the baked defaults), and so is a
  // document whose shape changed under the reader.
  const describeFixture = (name) => ({
    name,
    config: {
      machineType: 'n4-standard-4',
      bootDisk: { diskType: 'hyperdisk-balanced', sizeGb: 100, provisionedIops: 3000, provisionedThroughput: 140 },
      imageType: 'COS_CONTAINERD',
      labels: { 'ate.dev/worker-pool': 'planner-pool' },
      taints: [{ key: 'ate.dev/sandboxClass', value: 'gvisor', effect: 'NO_SCHEDULE' }],
    },
    autoscaling: { enabled: true, minNodeCount: 1, maxNodeCount: 4 },
  });
  const workerPool = runJq(workerPoolFilter, {
    metadata: { name: 'planner-pool' },
    spec: { replicas: 2, workerImage: 'ghcr.io/agent-substrate/substrate/ateworker-gvisor:v1.0.1' },
  });
  assert.deepEqual(Object.keys(workerPool).sort(), ['name', 'replicas', 'workerImage']);

  // Run the script's OWN assembly command rather than a copy of its jq: the line mixes
  // shell interpolations ("'"$STAMP"'") with jq string literals, and rewriting them by
  // hand would test a paraphrase of the producer instead of the producer.
  const assemble = cleanup.match(/jq -n --slurpfile w[\s\S]*?"\$WORK\/pools\.json"/);
  assert.ok(assemble, 'the cleanup assembles pools.json with one jq call');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'substrate-pools-json-'));
  let doc;
  try {
    const write = (slot) => {
      fs.writeFileSync(
        path.join(dir, `pool-${slot}.clean.json`),
        JSON.stringify(runJq(poolFilter, describeFixture(slot))),
      );
    };
    ['worker', 'primary', 'system'].forEach(write);
    fs.writeFileSync(path.join(dir, 'assemble.sh'), `set -euo pipefail\nWORK='${dir}'\n${assemble[0]}\n`);
    const result = spawnSync('bash', [path.join(dir, 'assemble.sh')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        STAMP: '2026-12-09T000000Z',
        CLUSTER: 'substrate-multitenant',
        ZONE: 'asia-south1-a',
        WP_FACTS: JSON.stringify(workerPool),
      },
    });
    assert.equal(result.status, 0, `pools.json assembly failed: ${result.stderr}`);
    doc = JSON.parse(fs.readFileSync(path.join(dir, 'pools.json'), 'utf8'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(
    Object.keys(doc).sort(),
    ['capturedAt', 'cluster', 'pools', 'workerPool', 'zone'],
    'pools.json carries the cluster facts, the three pools, and the WorkerPool record',
  );

  const reads = [...recreate.matchAll(/snap '\.([^']+)'/g)].map((m) => m[1].split('.'));
  assert.ok(reads.length >= 28, `expected the restore's full set of snapshot reads, saw ${reads.length}`);
  for (const parts of reads) {
    let node = doc;
    for (const key of parts) {
      node = node?.[key];
      // `snap` is `jq -r "<path> // empty"`, so a null here is an empty string in the
      // restore and the baked `*_DEFAULT` silently wins over the recorded value.
      assert.notEqual(node, null, `pools.json has ${parts.join('.')}, as null`);
      assert.notEqual(node, undefined, `pools.json never writes ${parts.join('.')}`);
    }
  }
});

test('the WorkerPool record is captured while the object still exists', () => {
  // A dry run must not claim it read a CR it was never allowed to touch; `null` is what
  // makes the restore fall back to the script defaults, which is the documented behaviour.
  assert.match(cleanup, /WP_FACTS='null'\nif \[ "\$DRY_RUN" != 1 \]; then/);
  assert.match(cleanup, /workerPool: \$wp/, 'pools.json carries the WorkerPool record');
});

test('a dry run records nothing, because it saw nothing', () => {
  // The rehearsal writes {} for each pool, so a restore after a dry run falls back to the
  // script defaults rather than to a snapshot that looks real. Assert the ORDER: the two
  // lines are in the same function, and a reordering — describe first, short-circuit
  // second — would be invisible to a contains-check while leaving a rehearsed teardown
  // with a snapshot of a pool nobody removed.
  const body = cleanup.split('clean_pool() {')[1].split('\n}\n')[0];
  const dryRun = body.indexOf('[ "$DRY_RUN" = 1 ]');
  const describe = body.indexOf('gcloud container node-pools describe');
  assert.ok(dryRun >= 0 && describe >= 0, 'clean_pool has both a dry-run branch and a describe');
  assert.ok(dryRun < describe, 'clean_pool short-circuits before it describes');
  assert.match(body, /printf '\{\}\\n' > "\$WORK\/pool-\$slot\.clean\.json"/);
});

/* ------------------------------------------------------------------- parity */

test('the pool numbers agree across the module, the restore, and the power workflow', () => {
  const TABLE = [
    ['tenant min', 'min_nodes', 'START_MIN_NODES', 'PRIMARY_MIN_DEFAULT'],
    ['tenant max', 'max_nodes', 'MAX_NODES', 'PRIMARY_MAX_DEFAULT'],
    ['system min', 'system_min_nodes', 'SYSTEM_START_MIN_NODES', 'SYSTEM_MIN_DEFAULT'],
    ['system max', 'system_max_nodes', 'SYSTEM_MAX_NODES', 'SYSTEM_MAX_DEFAULT'],
    ['worker min', 'substrate_min_nodes', 'SUBSTRATE_START_MIN_NODES', 'WORKER_MIN_DEFAULT'],
    ['worker max', 'substrate_max_nodes', 'SUBSTRATE_MAX_NODES', 'WORKER_MAX_DEFAULT'],
    ['tenant pool name', 'node_pool_name', 'NODE_POOL', 'PRIMARY_NAME_DEFAULT'],
    ['system pool name', 'system_node_pool_name', 'SYSTEM_NODE_POOL', 'SYSTEM_NAME_DEFAULT'],
    ['worker pool name', 'substrate_node_pool_name', null, 'WORKER_NAME_DEFAULT'],
    ['tenant machine', 'machine_type', null, 'PRIMARY_MACHINE_DEFAULT'],
    ['system machine', 'system_machine_type', null, 'SYSTEM_MACHINE_DEFAULT'],
    ['worker machine', 'substrate_machine_type', null, 'WORKER_MACHINE_DEFAULT'],
  ];
  for (const [label, tfName, powerName, shellName] of TABLE) {
    const moduleValue = tfDefault(tfName);
    const restoreValue = shellDefault(recreate, shellName);
    assert.equal(restoreValue, moduleValue, `${label}: substrate-recreate.sh says ${shellName}=${restoreValue}, the module says ${moduleValue}`);
    if (powerName) {
      const powerValue = workflowDefault(power, powerName);
      assert.equal(powerValue, moduleValue, `${label}: substrate-cluster-power.yml starts at ${powerValue}, the module says ${moduleValue}`);
    }
  }
});

test('the power workflow starts the pools the module names', () => {
  // The stop half parks whatever $NODE_POOL holds; if the start half ever began from a
  // different name, the park would be permanent and nothing would report it.
  assert.match(power, /NODE_POOL: \$\{\{ vars\.SUBSTRATE_TENANT_NODE_POOL \|\| 'substrate-node-pool' \}\}/);
  assert.match(nodepools, /CLUSTER: \$\{\{ vars\.SUBSTRATE_CLUSTER_NAME \|\| 'substrate-multitenant' \}\}/);
  assert.match(deploy, /NODE_POOL: \$\{\{ vars\.SUBSTRATE_TENANT_NODE_POOL \|\| 'substrate-node-pool' \}\}/);
  // deploy.yml and the power workflow resolve the tenant and system pool names from the
  // same repo variables with the same fallbacks.
  for (const name of ['NODE_POOL', 'SYSTEM_NODE_POOL', 'CLUSTER', 'ZONE']) {
    const inDeploy = deploy.match(new RegExp(`\\n\\s*${name}: (\\$\\{\\{[^}]*\\}\\})`));
    const inPower = power.match(new RegExp(`\\n\\s*${name}: (\\$\\{\\{[^}]*\\}\\})`));
    assert.ok(inDeploy && inPower, `${name} is set in both workflows`);
    assert.equal(inDeploy[1].replace(/\s+/g, ' '), inPower[1].replace(/\s+/g, ' '), `${name} resolves differently in deploy.yml than in the power workflow`);
  }
});

test('the worker image tag follows SUBSTRATE_VERSION instead of a baked release', () => {
  // The restore pins the WorkerPool CR. With a literal tag here, an operator who moved
  // SUBSTRATE_VERSION to v1.0.1 and then restored the pools got a v1.0.1 control plane
  // supervising a v1.0.0 ate worker, and no output said so.
  assert.match(
    recreate,
    /^WORKER_IMAGE_TAG_DEFAULT="\$\{SUBSTRATE_IMAGE_REPO\}\/ateworker-gvisor:\$\{SUBSTRATE_VERSION\}"$/m,
    'the default composes from the same two inputs the installer uses',
  );
  assert.doesNotMatch(recreate, /ateworker-gvisor:v[0-9]/, 'no release is baked into the restore');
  // The fallback is only what a run with no version input means, and the run says which.
  assert.match(recreate, /VERSION_SOURCE="SUBSTRATE_VERSION"/);
  assert.match(recreate, /VERSION_SOURCE="no SUBSTRATE_VERSION was passed/);
  assert.match(recreate, /worker image version: .*VERSION_SOURCE/);
});

test('the image repository is one default across the installer, the restore, and the pool workflow', () => {
  const installer = workflowDefault(controlPlane, 'SUBSTRATE_IMAGE_REPO');
  assert.ok(installer, 'substrate-control-plane.yml defaults the repo');
  assert.equal(shellDefault(recreate, 'SUBSTRATE_IMAGE_REPO'), installer, 'substrate-recreate.sh assumes a different registry than the installer writes');
  assert.equal(workflowDefault(nodepools, 'SUBSTRATE_IMAGE_REPO'), installer, 'substrate-nodepools.yml passes a different registry than the installer writes');
});

test('the restore receives the version input the installer used', () => {
  // Without these two lines in the job env, a CI restore is always the fallback path.
  assert.match(nodepools, /^      SUBSTRATE_VERSION: \$\{\{ vars\.SUBSTRATE_VERSION \}\}$/m);
  assert.match(nodepools, /^      SUBSTRATE_IMAGE_REPO: \$\{\{ vars\.SUBSTRATE_IMAGE_REPO \|\| '[^']+' \}\}$/m);
});

test('the primary pool is reported as the module resource it still is', () => {
  // Nothing runs on it (measured 2026-12-09: substrate-node-pool has 0 nodes and 0 pods;
  // every running pod is on the system or worker pool) — but terraform-substrate-gke
  // declares primary_nodes, so an absent pool is drift an apply fixes. The skip branch
  // must say that instead of implying the pool is unmanaged.
  const branch = recreate.split('if [ "$WITH_PRIMARY" = 1 ]; then')[1] || '';
  assert.match(branch, /if pool_exists "\$PRIMARY_NAME"; then/, 'the absent branch ASKS the cluster');
  assert.match(branch, /is ABSENT/);
  assert.match(branch, /primary_nodes/, 'the report names the resource that wants it back');
  assert.doesNotMatch(recreate, /a terraform apply re-creates it anyway/, 'the old state-file claim is gone: the script has the cluster right there');
  // …and the probe is not faked by the create helper's rehearsal branch.
  assert.match(recreate, /pool_exists\(\) \{[^\n]*\n\s*gcloud container node-pools describe/, 'pool_exists is an unconditional describe');
});
