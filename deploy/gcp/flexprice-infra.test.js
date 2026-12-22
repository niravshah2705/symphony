'use strict';

// Structural invariants for the self-hosted FlexPrice stack on GKE.
//
// Nothing here runs Terraform or Helm: these are the facts a future edit can
// break silently, where "silently" means an apply that converges onto a stack
// that cannot bill. Each assertion therefore pins a decision whose failure mode
// is a Pending pod, a migration that never runs, or a tenant moving money
// before counsel cleared the AGPL memo — not a plan error.
//
// Style follows deploy/gcp/billing-infra.test.js: read the source, match the
// contract, and name the consequence in the failure message.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..', '..');
const TF_DIR = path.join(ROOT, 'deploy', 'gcp', 'terraform-flexprice');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readTf = (name) => fs.readFileSync(path.join(TF_DIR, name), 'utf8');
const readAllTf = () => fs.readdirSync(TF_DIR).filter((f) => f.endsWith('.tf')).map(readTf).join('\n');

function block(source, header, label = header) {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing ${label}`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(resource|variable|locals|moved|output|data|provider) /);
  return source.slice(start, next === -1 ? source.length : start + 1 + next);
}

const helmInfra = readTf('helm_infra.tf');
const helmMigration = readTf('helm_migration.tf');
const helmApp = readTf('helm_app.tf');
const variablesTf = readTf('variables.tf');
const extrasTf = readTf('extras.tf');
const namespacesTf = readTf('namespaces.tf');
const secretsTf = readTf('secrets.tf');
const outputsTf = readTf('outputs.tf');
const frontTf = readTf('front.tf');
const values = YAML.parse(read('deploy', 'gcp', 'terraform-flexprice', 'values', 'base.yaml'));
const workflow = read('.github', 'workflows', 'deploy.yml');
const rootVariables = read('deploy', 'gcp', 'terraform', 'variables.tf');
const rootBilling = read('deploy', 'gcp', 'terraform', 'billing_service.tf');
const stagingScript = read('scripts', 'flexprice-stage-chart.js');
const powerWorkflow = read('.github', 'workflows', 'substrate-cluster-power.yml');
const nodepoolWorkflow = read('.github', 'workflows', 'flexprice-nodepools.yml');
const cleanupScript = read('deploy', 'gcp', 'flexprice-cleanup.sh');
const recreateScript = read('deploy', 'gcp', 'flexprice-recreate.sh');
const nodePoolTf = readTf('node_pool.tf');
const valuesText = read('deploy', 'gcp', 'terraform-flexprice', 'values', 'base.yaml');
const readmeText = read('deploy', 'gcp', 'terraform-flexprice', 'README.md');
const seedScript = read('fleet-gcp', 'scripts', 'setup', 's08-flexprice-seed.sh');

// --- The gate that keeps this off the money path ------------------------------

test('the billing cutover is a second, closed gate — not the feature switch', () => {
  const v = block(rootVariables, 'variable "flexprice_billing_cutover_enabled"');
  assert.match(v, /default\s*=\s*false/, 'the cutover gate must default closed');

  // Both halves required. `true && cutover` is the whole design: infra can be
  // built and probed while no organization's money moves.
  assert.match(rootBilling, /FLEXPRICE_ENABLED\s*=\s*tostring\(var\.flexprice_enabled && var\.flexprice_billing_cutover_enabled\)/,
    'FLEXPRICE_ENABLED must be the conjunction of the feature switch and the cutover gate');
});

test('the three FlexPrice root variables are optional but still format-checked', () => {
  for (const [name, pattern] of [
    ['flexprice_base_url', /https/],
    ['flexprice_environment_id', /UUID|[0-9a-f]/],
    ['flexprice_supplier_state_code', /0\[1-9\]|state/],
  ]) {
    const v = block(rootVariables, `variable "${name}"`);
    assert.match(v, /default\s*=\s*""/, `${name} must accept "" so an apply with no repo variables converges`);
    assert.match(v, /validation/, `${name} must still validate a non-empty value against ${pattern}`);
    assert.match(v, /==\s*""/, `${name}'s validation must exempt the empty value`);
  }
});

test('docs and CI name the gate instead of implying the stack is billing anyone', () => {
  const readme = readTf.bind(null, 'README.md');
  assert.match(readme(), /NOT CLEARED|gate/i, 'the module README must state the AGPL gate');
  assert.match(workflow, /FLEXPRICE_BILLING_CUTOVER_ENABLED/,
    'deploy.yml must pass the cutover gate from a repo variable, defaulting false');
});

// --- Release shape ------------------------------------------------------------

test('three releases, one namespace, each with a stable enablement story', () => {
  for (const [source, name] of [[helmInfra, 'flexprice_infra'], [helmMigration, 'flexprice_migration'], [helmApp, 'flexprice_app']]) {
    const r = block(source, `resource "helm_release" "${name}"`);
    assert.match(r, /create_namespace\s*=\s*false/, `${name}: the module owns the namespace and its labels`);
    assert.match(r, /atomic\s*=\s*true/);
    assert.match(r, /cleanup_on_fail\s*=\s*true/);
    assert.match(r, /wait\s*=\s*true/);
    assert.match(r, /force_update\s*=\s*false/);
    assert.match(r, /max_history\s*=\s*5/);
    assert.match(r, /version\s*=\s*var\.chart_version/, `${name} must install the pinned chart, never a range`);
  }

  // Disjoint enablement, which is what keeps three releases in one namespace from
  // fighting over one object.
  assert.match(helmInfra, /retainStorage = true/);
  assert.match(helmMigration, /enabled = true\s*\n\s*asHook\s+= false/);
  assert.match(helmApp, /migration = \{ enabled = false \}/);
  assert.doesNotMatch(helmApp, /retainStorage = true/, 'only the infra release may create the cluster-scoped StorageClass');
  assert.doesNotMatch(helmInfra, /api = \{ enabled = true \}/, 'the infra release must not render app Deployments');
});

test('the migration release waits for its Jobs, and the ordering is expressed', () => {
  const r = block(helmMigration, 'resource "helm_release" "flexprice_migration"');
  // `wait` alone is `--wait`, which does not treat a completed Job as ready. This
  // release IS Jobs, so `--wait-for-jobs` is the difference between an apply that
  // means "migrated" and one that means "the pods started".
  assert.match(r, /wait_for_jobs = true/);
  assert.match(r, /depends_on = \[[\s\S]*helm_release\.flexprice_infra[\s\S]*kubectl_manifest\.flexprice_db_init[\s\S]*kubectl_manifest\.flexprice_temporal/,
    'the migration Job cannot wait on Services that do not exist yet');
});

test('non-infra releases point every store at the release that owns it', () => {
  for (const [source, label] of [[helmMigration, 'migration'], [helmApp, 'app']]) {
    assert.ok(/local\.flexprice_stores_elsewhere/.test(source), `${label} must render zero infrastructure objects`);
  }
  const elsewhere = block(helmInfra, 'flexprice_stores_elsewhere = {');
  for (const [key, want] of [
    ['postgres', /external = \{ enabled = true \}/],
    ['clickhouse', /mode\s*=\s*"external"/],
    ['kafkaConfig', /external = \{ enabled = true \}/],
    ['redisConfig', /external = \{ enabled = true \}/],
  ]) {
    assert.match(block(elsewhere, `${key} = {`, `stores_elsewhere.${key}`), want);
  }
  // The addresses, not just the toggles: values.yaml's external-mode defaults are
  // `kafka-service:9092` and `redis-service`, which exist nowhere on this cluster.
  assert.match(elsewhere, /"flexprice-clickhouse:9000"/);
  assert.match(elsewhere, /"flexprice-kafka:9092"/);
  assert.match(elsewhere, /host\s+= "flexprice-redis"/);
  assert.match(elsewhere, /"flexprice-temporal-frontend:7233"/);
});

test('only the migration release registers the Temporal namespace', () => {
  // The bootstrap Job's name is unhashed, so a second release setting
  // bootstrapNamespaces would render the same Job twice.
  assert.match(helmMigration, /bootstrapNamespaces = \[\{/);
  assert.doesNotMatch(helmApp, /bootstrapNamespaces/, 'two releases would own one bootstrap Job');
  assert.doesNotMatch(helmInfra, /bootstrapNamespaces = /);
});

// --- The two imperative-shaped gaps ------------------------------------------

test('the chart is staged, not pulled, and staging does three named things', () => {
  // Pinned at the call sites, not the identifiers: the script's own comments and
  // function names mention every one of these strings, so matching a name alone
  // stays green while the behaviour it describes is deleted.
  assert.match(stagingScript, /^\s*files\.delete\('Chart\.lock'\);$/m, 'the lock names the deps that were just removed');
  assert.match(stagingScript, /files\.set\('Chart\.yaml', stripDependencies\(files\.get\('Chart\.yaml'\)\)\)/,
    'Helm refuses to install a chart with un-vendored deps');
  assert.match(stagingScript, /if \(removed !== 4\) throw/, 'a fifth dependency, or a renamed one, must stop the build rather than be guessed past');
  assert.match(stagingScript, /timeoutSeconds: 20/);
  assert.match(stagingScript, /failureThreshold: 6/);
  // Two chart shapes reach the same live state: literals, which staging rewrites, and a
  // chart whose probes read .Values.infra.probes (1.12.1+), which staging must leave alone
  // and merely assert. Without the second branch the script throws on a chart that is
  // already correct, and the temptation is to delete the check rather than the literals.
  assert.match(stagingScript, /infraProbeTimings/,
    'staging must detect the infra.probes seam instead of text-editing past it');
  assert.match(stagingScript, /hardcoded probe timing\(s\) remain/,
    'a literal left beside the seam silently outranks the values key');
  assert.match(stagingScript, /nodeSelector/, 'postgres/kafka/redis templates expose no placement keys; the patch injects them');
  assert.match(stagingScript, /sha256/, 'a patched chart must be identified by a recorded digest');
  // The files it must touch, and the one that already has placement keys.
  for (const c of ['postgres', 'kafka', 'clickhouse', 'redis']) {
    assert.ok(stagingScript.includes(`'${c}'`), `staging must handle ${c} probe windows`);
  }
  // And the local counterpart: with the seam present, the widening is a values edit.
  const kindValues = read('deploy', 'flexprice', 'helm', 'values-kind.yaml');
  assert.match(kindValues, /^infra:\n {2}probes:/m, 'values-kind must own the probe windows');
  for (const c of ['postgres', 'kafka', 'redis', 'clickhouse']) {
    for (const p of ['liveness', 'readiness']) {
      // Comment lines and the sibling probe keys may sit between the service key and the
      // one being asserted, so a strict "next line" match would depend on prose.
      const shape = `${c}:\\n`
        + `(?: {6}(?:#.*|(?:liveness|readiness|startup): .*)\\n)*`
        + ` {6}${p}: \\{ timeoutSeconds: 20, failureThreshold: 6 \\}`;
      assert.match(kindValues, new RegExp(shape), `values-kind does not widen ${c} ${p}`);
    }
  }
  assert.match(read('scripts', 'flexprice-helm.js'), /function assertInfraProbes/,
    'the local path must verify the rendered windows, not patch them onto live objects');
  assert.doesNotMatch(read('scripts', 'flexprice-helm.js'), /patch', 'sts'/,
    'relaxInfraProbes is gone: re-patching probes is what made every upgrade restart four databases');
  const placement = stagingScript.match(/const PLACEMENT_FILES = \[[^\]]*\]/);
  assert.ok(placement, 'no placement injection list');
  assert.doesNotMatch(placement[0], /clickhouse/, 'clickhouse already reads .Values.clickhouse.standalone.nodeSelector');
});

test('the temporal database and the temporal server are owned here', () => {
  assert.match(extrasTf, /resource "kubectl_manifest" "flexprice_db_init"/);
  assert.match(extrasTf, /resource "kubectl_manifest" "flexprice_temporal"/);
  assert.match(extrasTf, /resource "kubectl_manifest" "flexprice_temporal_service"/);
  assert.match(extrasTf, /createdb[^\n]*temporal/);
  // The name the chart's own helper and the env block resolve to.
  assert.match(extrasTf, /flexprice-temporal-frontend/);
  // A finished Job's pod template is immutable, so the identity moves into the
  // name rather than being patched in place.
  assert.match(extrasTf, /flexprice-db-init-\$\{local\.db_init_hash\}/);
  assert.match(extrasTf, /db_init_hash = substr\(sha256/);
});

test('the front is gated on a hostname and owns its own solver', () => {
  assert.match(frontTf, /flexprice_front_enabled = var\.flexprice_enabled && var\.ingress_hostname != ""/);
  const kinds = [...frontTf.matchAll(/resource "kubectl_manifest" "([a-z_]+)"/g)].map((m) => m[1]);
  for (const need of ['flexprice_issuer', 'flexprice_certificate', 'flexprice_gateway', 'flexprice_api_route']) {
    assert.ok(kinds.includes(need), `front.tf must render ${need}`);
  }
  // The shared ClusterIssuer's solvers name only the substrate fronts, so a
  // certificate owned here would sit Pending forever with nothing erroring.
  assert.match(frontTf, /kind\s*=\s*"Issuer"/);
  assert.match(frontTf, /name\s*=\s*"flexprice-ingress"/, 'the solver parentRef must name this front\'s own Gateway');
  // HTTP-01 arrives on port 80, and Envoy Gateway will not Program a Gateway whose
  // certificate Secret is missing — hence both listeners.
  assert.match(frontTf, /protocol\s*=\s*"HTTP"/);
  assert.match(frontTf, /protocol\s*=\s*"HTTPS"/);
  assert.match(frontTf, /sectionName\s*=\s*"http"/, 'the redirect must claim only the port 80 listener');
  assert.match(frontTf, /sectionName\s*=\s*"https"/, 'the API route pinned to both listeners would contend with its own redirect');
});

// --- Placement, storage, images ----------------------------------------------

test('the node pool is never one the substrate power workflow parks', () => {
  const pool = block(variablesTf, 'variable "node_pool_name"').match(/default\s+=\s+"([^"]+)"/)[1];
  assert.equal(pool, 'flexprice-pool');
  // The power workflow scales exactly the pools its env block names. A pool it
  // never names is a pool it cannot park — which is the whole reason this stack
  // has its own. Naming it there would stop a ClickHouse or Kafka quorum at
  // 03:00 and bring it back as a database that has to recover.
  assert.doesNotMatch(powerWorkflow, new RegExp(pool.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')),
    `${pool} must never appear in the power workflow`);
  const parked = [...powerWorkflow.matchAll(/vars\.SUBSTRATE[A-Z_]*NODE_POOL[^}]*\|\|\s*'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.ok(parked.length >= 2, 'expected the power workflow to name the pools it parks');
  assert.ok(!parked.includes(pool), `${pool} must not be a pool the power workflow parks`);
  assert.match(block(variablesTf, 'variable "node_min_count"'), /condition\s+= var\.node_min_count >= 1/,
    'min 1: a parked pool cannot serve a cold quorum and the StatefulSets have nowhere else');
});

// --- CI face of the pool teardown (flexprice-nodepools.yml + cleanup/recreate) ---
// Neither graph indexes YAML or shell, so these assertions are the only thing between a
// flag rename in a script `case` and a workflow that silently stops passing it — the
// same failure class substrate-workflow-config.test.js guards for the substrate pools.

test('the node-pool teardown workflow is manual-only and rehearses by default', () => {
  // One of these two scripts deletes the pool holding every FlexPrice database. A push
  // or cron trigger here would make an unrelated merge a teardown.
  const on = nodepoolWorkflow.match(/^on:\n([\s\S]*?)^\n/m)[1];
  assert.match(on, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(on, /^\s{2}(push|schedule|pull_request|workflow_call|repository_dispatch):/m,
    'flexprice-nodepools.yml gained a non-manual trigger');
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
});

test('the teardown workflow names the pool, namespace and cluster the module owns', () => {
  // The literals here are pinned to variables.tf because the staged chart's placement
  // (helm_infra.tf flexprice_placement) reads the SAME names: a workflow pointing at
  // another pool recreates compute nothing selects, and the stores stay Pending.
  const pool = block(variablesTf, 'variable "node_pool_name"').match(/default\s+=\s+"([^"]+)"/)[1];
  const ns = block(variablesTf, 'variable "namespace"').match(/default\s+=\s+"([^"]+)"/)[1];
  assert.match(nodepoolWorkflow, new RegExp(`POOL: '${pool}'`), 'workflow pool literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`FP_NS: '${ns}'`), 'workflow namespace literal is not the module default');
  for (const key of ['CLUSTER', 'ZONE']) {
    const wf = nodepoolWorkflow.match(new RegExp(`${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`));
    const job = workflow.match(new RegExp(`^\\s+${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`, 'm'));
    assert.ok(wf && job, `${key} is not bound to a vars fallback in both workflows`);
    assert.equal(wf[1], job[1], `the teardown workflow and deploy.yml disagree on ${key}`);
  }
});

test('the teardown workflow serialises with its own Terraform owner, not the power group', () => {
  // The structural guarantee cuts both ways: naming flexprice-pool in the substrate
  // power workflow is forbidden above, and JOINING its concurrency group here would
  // queue a billing restore behind a 03:00 drain it must never wait for (and vice
  // versa). The only other writer of this pool is deploy.yml's flexprice_reconcile job.
  assert.match(nodepoolWorkflow, /^\s+group: flexprice-reconcile$/m);
  assert.match(nodepoolWorkflow, /cancel-in-progress: false/);
  assert.doesNotMatch(nodepoolWorkflow, /group: substrate-cluster-power/,
    'joining the power group makes a pool the power workflow must never see a shared resource');
});

test('the recreate defaults and cleanup abort-gates mirror the module design', () => {
  // The taint is what makes the pool dedicated rather than merely named; the module
  // spells it in HCL form and the script in the gcloud form. Equal values, or a restore
  // leaves every flexprice pod Pending on a toleration mismatch.
  for (const part of ['fleet.dev/dedicated', 'flexprice', 'NO_SCHEDULE']) {
    assert.ok(nodePoolTf.includes(part), `node_pool.tf no longer carries the taint part ${part}`);
  }
  assert.match(recreateScript, /POOL_TAINT_DEFAULT="fleet\.dev\/dedicated=flexprice:NoSchedule"/);
  assert.match(recreateScript, /POOL_MIN_DEFAULT=1/, 'min 0 would violate the node_min_count validation');
  // The two abort gates of the substrate design, restated for Retain volumes: no clear
  // unless every PV is Retain, and the PVC tier needs the explicit --yes.
  assert.match(cleanupScript, /are NOT Retain/, 'the reclaim-policy gate left the cleanup script');
  assert.match(cleanupScript, /--destroy-pvc needs --yes/);
  // A live run is typed-consent gated, strongest word wins.
  const gate = nodepoolWorkflow.match(/- name: Check the inputs agree[\s\S]*?\n      - name: Run/)[0];
  for (const word of ['teardown', 'destroy-pvc', 'restore']) {
    assert.match(gate, new RegExp(`REQUIRED=${word.replace(/-/g, '\\-')}`), `no gate word ${word}`);
  }
  assert.match(gate, /\[ "\$CONFIRM" = "\$REQUIRED" \]/);
});

test('storage is chart-owned Retain/pd-balanced, and Terraform does not also declare the class', () => {
  assert.match(helmInfra, /provisioner\s*=\s*"pd\.csi\.storage\.gke\.io"/);
  assert.match(helmInfra, /type\s*=\s*"pd-balanced"/);
  assert.match(helmInfra, /name\s*=\s*var\.storage_class_name/);
  assert.doesNotMatch(readAllTf(), /resource "kubernetes_storage_class_v1"/,
    'one StorageClass with two owners is a conflicting field manager');
  // base.yaml keeps the local shape's opt-out: per-component storageClass "" so
  // the chart's helper resolves to the Retain class rather than the pool default.
  // Postgres has no such key any more — with the store external, the chart renders
  // neither the StatefulSet nor its claim, so the class here serves ClickHouse,
  // Kafka and Redis only (and the shared Postgres has its own, in the litellm root).
  assert.equal(values.clickhouse.standalone.persistence.storageClass, '');
  assert.equal(values.kafkaConfig.internal.persistence.storageClass, '');
  assert.equal(values.redisConfig.internal.persistence.storageClass, '');
  assert.doesNotMatch(readAllTf(), /fleet-retained/,
    'flexprice must not reference the litellm root\'s StorageClass: an out-of-namespace class name is how a claim waits on a provisioner nobody installed here');
});

test('every image is pulled, never assumed present', () => {
  assert.match(helmInfra, /pullPolicy = "IfNotPresent"/);
  assert.doesNotMatch(readAllTf(), /pullPolicy\s*=\s*"Never"/, 'Never is a kind-cluster answer');
  // The pull policy rides on the shared image ref, so all three releases must use
  // that ref rather than spelling an image block of their own: the one that did
  // not would inherit base.yaml's `repository` — a ghcr.io path nothing here can
  // pull — and its pods would sit at ErrImagePull with the reason buried a
  // `kubectl describe` away from the registry that refused.
  for (const [source, label] of [[helmInfra, 'infra'], [helmMigration, 'migration'], [helmApp, 'app']]) {
    assert.match(source, /image\s*=\s*local\.flexprice_image_ref/, `${label} must use the Artifact Registry ref`);
  }
});

test('the image tag is not merely cosmetic next to a digest', () => {
  // The migration Job hashes `<repository>:<tag | .Chart.AppVersion>` into its
  // name; this chart's appVersion is the constant "1.0.0", so an empty tag lets a
  // new image reuse a completed Job name and skip its migrations.
  assert.match(block(variablesTf, 'variable "image_tag"'), /migration Job|name hash/i);
  assert.match(workflow, /image_tag=\$TAG|SHORT_TAG/, 'CI must pass a content-derived tag');
});

test('chart and digest inputs are pinned and validated', () => {
  const chartVar = block(variablesTf, 'variable "chart_version"');
  assert.match(chartVar, /validation/);
  assert.match(chartVar, /regex\("\^\[0-9\]/, 'exact SemVer, not a range');
  assert.match(block(variablesTf, 'variable "image_digest"'), /\^sha256:\[0-9a-f\]\{64\}\$/);
  assert.match(block(variablesTf, 'variable "cluster_name"'), /default\s+=\s+"substrate-multitenant"/);
  assert.doesNotMatch(readAllTf(), /resource "google_container_cluster"/, 'this root reads the cluster, never creates it');

  // The staged chart is not the upstream chart, so what was built from which
  // commit is a record rather than an inference. A chart_version that drifted
  // from VERSION means the module and the supply-chain note describe two
  // different artifacts, and only one of them is installable.
  const pinned = read('deploy', 'flexprice', 'VERSION');
  const chartVersion = chartVar.match(/default\s+=\s+"([^"]+)"/)[1];
  assert.match(pinned, new RegExp(`patched_chart_version=${chartVersion.replace(/[+.]/g, '\\$&')}`),
    `VERSION must record the chart this module installs (${chartVersion})`);
  assert.match(pinned, /patched_chart_sha256=[0-9a-f]{64}/,
    'VERSION must record the digest of the patched tree, or the patch is unauditable');
  assert.match(pinned, /patched_chart_source=flexprice\/infrastructure\/helm\/flexprice/,
    'the cloud chart must be staged from the repo-tracked copy — the chart the kind install runs');
  assert.match(workflow, /record this in deploy\/flexprice\/VERSION/i,
    'CI prints the sha it pushed; the record has to be updated in the same change');
});

// The format of the recorded digest is checkable anywhere; its VALUE is only
// checkable against the tree it was derived from. That tree is now the
// repo-tracked chart — always present — so this test never skips, and a chart
// edit that forgets to re-record the sha fails on the spot.
const CHART_SRC = path.join(ROOT, 'flexprice', 'infrastructure', 'helm', 'flexprice');
test('the recorded patched-chart digest reproduces from the tracked chart', () => {
    const chartVersion = block(variablesTf, 'variable "chart_version"').match(/default\s+=\s+"([^"]+)"/)[1];
    const recorded = read('deploy', 'flexprice', 'VERSION').match(/patched_chart_sha256=([0-9a-f]{64})/)[1];
    const out = execFileSync('node', [path.join(ROOT, 'scripts', 'flexprice-stage-chart.js'),
      '--source', CHART_SRC, '--out', path.join(os.tmpdir(), `fp-stage-${process.pid}`),
      '--version', chartVersion, '--dry-run'], { encoding: 'utf8' });
    const derived = out.match(/chart sha256: ([0-9a-f]{64})/);
    assert.ok(derived, `staging printed no digest:\n${out}`);
    assert.equal(derived[1], recorded,
      `VERSION records ${recorded} but the tracked chart stages to ${derived[1]}`);
});

// --- Volume ownership ---------------------------------------------------------

// ClickHouse and Kafka run as non-root against PVCs that survive with `Retain`, and
// a retained volume comes back attached root-owned. The only thing that makes such a
// volume writable is a POD-level fsGroup — `fsGroup` is a PodSecurityContext field,
// so the container securityContext that both of these already had cannot carry it.
// That gap cost a 15-minute `helm --atomic` timeout: the pods crashlooped, the infra
// release never converged, and `cleanup_on_fail` uninstalled it, leaving orphaned
// StatefulSets behind. redis and postgres hardcoded theirs from the start, which is
// why exactly those two pods stayed healthy while these two looped — the useful
// control in a future diagnosis, and the reason this pins all four.
test('clickhouse (standalone) and kafka declare a pod-level fsGroup matching their container uid', () => {
  const infra = (f) => fs.readFileSync(path.join(CHART_SRC, 'templates', 'infra', f), 'utf8');
  const chartValues = YAML.parse(fs.readFileSync(path.join(CHART_SRC, 'values.yaml'), 'utf8'));
  const podBlock = (yaml) => yaml.split('\n')
    .filter((l) => !/^\s*#/.test(l) && l.trim() !== '')
    .join('\n');

  // Pin the branch that is installed, not the file: clickhouse has an altinity mode
  // whose podTemplate carried an fsGroup long before standalone did, so a whole-file
  // match would pass with the branch we deploy still empty.
  assert.match(read('deploy', 'gcp', 'terraform-flexprice', 'values', 'base.yaml'),
    /^\s+mode: standalone$/m,
    'this stack installs the standalone clickhouse branch — if that changed, re-read which pod spec needs the fsGroup');

  const ch = infra('clickhouse.yaml');
  const altinity = ch.indexOf('{{- else if eq .Values.clickhouse.mode "altinity" }}');
  assert.notEqual(altinity, -1, 'clickhouse.yaml lost its mode branches — re-derive this slice');
  const standalone = ch.slice(0, altinity);
  const chGroup = [...standalone.matchAll(/^ +fsGroup: (\d+)$/gm)];
  assert.equal(chGroup.length, 1,
    `the standalone branch must render exactly one pod-level fsGroup, found ${chGroup.length}`);
  const chUser = chartValues.clickhouse.standalone.securityContext.runAsUser;
  assert.equal(Number(chGroup[0][1]), chUser,
    `fsGroup ${chGroup[0][1]} does not match the container runAsUser ${chUser}: the group kubelet grants is `
    + 'not the group the server runs under, so the retained mount stays unwritable');
  assert.match(standalone, /^ +fsGroupChangePolicy: OnRootMismatch$/m,
    'without OnRootMismatch every upgrade re-chowns the whole data volume before ClickHouse is allowed to start');
  // A fsGroup in the CONTAINER block is invalid input that Helm renders without complaint.
  assert.ok(!('fsGroup' in chartValues.clickhouse.standalone.securityContext),
    'clickhouse.standalone.securityContext renders at container level, where fsGroup does nothing — it belongs on the pod');

  // kafka has no pod-securityContext values hook at all, so this block is literal and
  // its POSITION is load-bearing twice over: fsGroup must sit under the pod `spec:`
  // (not `containers:`), and scripts/flexprice-stage-chart.js splices nodeSelector and
  // tolerations at that same spot by finding the component label immediately followed
  // by a 4-space `spec:` — anything inserted between them breaks staging outright.
  const kf = infra('kafka.yaml').split('\n');
  const anchor = kf.findIndex((l, i) => l.trim() === 'app.kubernetes.io/component: kafka'
    && /^ {4}spec:\s*$/.test(kf[i + 1] || ''));
  assert.notEqual(anchor, -1,
    'kafka pod-spec anchor moved — flexprice-stage-chart.js finds the placement block by the component label being '
    + 'immediately followed by a 4-space spec:, so staging now throws');
  const containers = kf.findIndex((l, i) => i > anchor && /^ {6}containers:\s*$/.test(l));
  // The securityContext BLOCK, not everything between `spec:` and `containers:`: #468
  // added an initContainers section in that span (the lost+found clear), and a slice that
  // runs to the container list compares the chart's startup wiring as if it were the pod
  // securityContext — which fails the assertion while the field it guards is intact.
  const podHead = kf.slice(anchor + 1, containers);
  const scStart = podHead.findIndex((l) => /^ {6}securityContext:\s*$/.test(l));
  assert.notEqual(scStart, -1,
    'the kafka pod spec has no 6-space securityContext before its container list — 6 spaces is what makes fsGroup '
    + 'a child of the pod spec rather than of a container, which is the whole point of the field');
  const scEndRel = podHead.slice(scStart + 1).findIndex((l) => /^ {6}\S/.test(l));
  const kafkaPod = podBlock(podHead.slice(scStart, scEndRel === -1 ? undefined : scStart + 1 + scEndRel).join('\n'));
  assert.equal(kafkaPod, '      securityContext:\n        fsGroup: 1000\n        fsGroupChangePolicy: OnRootMismatch',
    'kafka needs a pod-level securityContext with fsGroup 1000 (the appuser gid the cp-kafka image runs under) and '
    + 'OnRootMismatch — without it its `dub path /var/lib/kafka/data writable` preflight fails and the pod never starts');
  assert.ok(!/^ {10,}fsGroup:/m.test(kf.join('\n')),
    'fsGroup below container indent is not a valid field and will not fix the mount');

  // The two stores that were never broken, pinned so a chart bump that quietly drops
  // one of them is caught here rather than by a third crashlooping StatefulSet.
  assert.match(infra('redis.yaml'), /^ +fsGroup: 1000$/m, 'redis lost its pod-level fsGroup');
  assert.match(infra('postgres.yaml'), /^ +fsGroup: 999$/m, 'postgres lost its pod-level fsGroup');
});

// --- Secrets ------------------------------------------------------------------

test('four owned secret containers plus one shared, no versions, no material in state', () => {
  const owned = [
    ['clickhouse-password', 'flexprice-clickhouse-password'],
    ['auth-secret', 'flexprice-auth-secret'],
    ['encryption-key', 'flexprice-encryption-key'],
    ['api-key-keys', 'flexprice-api-key-keys'],
  ];
  const shared = [['postgres-password', 'fleet-postgres-password']];
  // Sliced by brace rather than by block(): both maps sit in the same `locals`, so
  // block()'s next-top-level-paragraph cut would run to the end of the file and the
  // "not owned here" assertion below would match the shared map against itself.
  const mapOf = (name) => {
    const m = secretsTf.match(new RegExp(`${name} = \\{([\\s\\S]*?)\\n {2}\\}`));
    assert.ok(m, `secrets.tf has no local.${name}`);
    return m[1];
  };
  const ids = mapOf('flexprice_secret_ids');
  for (const [key, id] of owned) {
    assert.match(ids, new RegExp(`${key}\\s*=\\s*"${id}"`), `missing secret container ${key} -> ${id}`);
  }
  // The Postgres password is created and IAM-granted by ../terraform-litellm, so it
  // is READ here and never declared: a second container for one database is two
  // rotation paths and one audit gap, and a `google_secret_manager_secret` in this
  // root would be two owners of one object.
  const sharedIds = mapOf('flexprice_shared_secret_ids');
  for (const [key, id] of shared) {
    assert.match(sharedIds, new RegExp(`${key}\\s*=\\s*"${id}"`), `missing shared secret reference ${key} -> ${id}`);
    assert.doesNotMatch(ids, new RegExp(`\\b${key}\\s*=`), `${key} must not be owned by this root`);
  }
  assert.match(secretsTf, /flexprice_k8s_secret_ids = merge\(\s*local\.flexprice_secret_ids,\s*local\.flexprice_shared_secret_ids/);
  assert.doesNotMatch(readAllTf(), /"flexprice-postgres-password"/,
    'the retired container must not survive anywhere in this root: CI would read an empty Secret and the pod would fail on an unset env var');

  // CI iterates an explicit `key=id` list, because the Kubernetes key name is what the
  // chart's templates reference literally and one id no longer follows the `<prefix><key>`
  // shape. The old `${id#flexprice-}` derivation produced `postgres-password` from a
  // container that does not exist — a silently empty file into --from-file.
  // Anchored to the key position, not a substring: an unanchored match can land on any
  // env line that ends in `SECRET_KEYS`, and a mirror assertion that is quietly reading a
  // different job's variable proves nothing.
  const ciPairs = workflow.match(/^\s+SECRET_KEYS:\s*([^\n]+)$/m)[1].trim().split(/\s+/);
  assert.deepEqual(ciPairs, [...shared, ...owned].map(([key, id]) => `${key}=${id}`),
    'deploy.yml must mirror exactly the key→id map this root reads, shared id first');
  for (const [, id] of [...shared, ...owned]) {
    assert.match(workflow, new RegExp(id.replace(/-/g, '\\-')), `CI never reads ${id}`);
  }
  assert.match(secretsTf, /resource "google_secret_manager_secret" "flexprice"/);
  assert.doesNotMatch(readAllTf(), /resource "google_secret_manager_secret_version"/,
    'a version in state is the secret written into the state file');
  assert.doesNotMatch(readAllTf(), /secret_version/);
  // The writer role that is actually bindable at the secret level.
  assert.match(secretsTf, /roles\/secretmanager\.secretVersionManager/);
  assert.doesNotMatch(secretsTf, /roles\/secretmanager\.admin/);

  // The literals the app authenticates with must agree with the chart's own
  // defaults; a divergence is a connection that fails later, not now.
  assert.equal(values.env.FLEXPRICE_POSTGRES_USER, 'flexprice');
  assert.equal(values.env.FLEXPRICE_CLICKHOUSE_USER, 'flexprice');
  assert.equal(values.env.FLEXPRICE_ALLOW_INSECURE_DEFAULTS, 'false',
    'true is upstream compose\'s dev default and it accepts the public demo key');

  // secretEnv is the chart's env→Secret-key map, and the Kubernetes Secret is
  // built out-of-band by CI. Every target key must be one CI actually writes:
  // a name that appears on only one side renders a pod whose env var is unset,
  // which FlexPrice reports as an authentication failure rather than as config.
  assert.deepEqual(values.secretEnv, {
    FLEXPRICE_POSTGRES_PASSWORD: 'postgres-password',
    FLEXPRICE_CLICKHOUSE_PASSWORD: 'clickhouse-password',
    FLEXPRICE_AUTH_SECRET: 'auth-secret',
    FLEXPRICE_SECRETS_ENCRYPTION_KEY: 'encryption-key',
    FLEXPRICE_AUTH_API_KEY_KEYS: 'api-key-keys',
  });
  for (const key of Object.values(values.secretEnv)) {
    assert.ok(workflow.includes(`--from-file="${key}=`), `deploy.yml never writes the Secret key ${key}`);
  }
});

test('the API key map is pointed at the seeded tenant, in docs and in CI', () => {  const TENANT = '00000000-0000-0000-0000-000000000000';
  assert.match(read('deploy', 'gcp', 'terraform-flexprice', 'APPLY.md'), new RegExp(TENANT));
  assert.match(workflow, new RegExp(TENANT), 'CI must refuse a key map that names no existing tenant');
});

test('flexprice-api-key-keys is keyed by sha256(raw key) in the seed, the chart and CI', () => {
  const TENANT_ID = '00000000-0000-0000-0000-000000000000';
  // A map keyed by tenant id authenticates nothing: the server hashes the incoming x-api-key
  // and looks the digest up, so a perfectly healthy stack answers 401 to every meter write.
  // This shipped until these assertions existed, and the tenant-literal grep above passed it.
  assert.match(seedScript, /shasum -a 256/, 'the seed stopped hashing the key it is mapping, so the API would look up a digest and find nothing');
  assert.match(seedScript, /tenant_id\\": \\"\$TENANT/, 'the seeded entry no longer carries the tenant id the server reads back');
  assert.match(seedScript, /is_active\\": true/, 'a seeded key that is not active authenticates nothing');

  // The chart documents the same map, and points at the section that explains it.
  assert.match(valuesText, /sha256\(raw key\) -> \{tenant_id, user_id, name, is_active\}/,
    'the values comment no longer describes the shape the seed produces');
  assert.match(readmeText, /# Where the keys come from/, 'the section the values comment points at is gone');

  // CI: the assertion is a shape check, not a grep for one tenant literal.
  const gate = /jq -e '(.+?)' "\$DIR\/api-key-keys"/.exec(workflow);
  assert.ok(gate, 'the seed job no longer asserts the api-key-keys shape');
  assert.match(gate[1], /\^\[0-9a-f\]\{64\}\$/, 'the CI shape check no longer requires 64-hex keys, so a tenant-id-keyed map passes again');
  assert.match(gate[1], /is_active == true/, 'CI stopped requiring an active key');

  // Prove the filter with the data: what the seed now produces passes, and the shape that
  // shipped by mistake is refused.
  const rawKey = 'fk-0123456789abcdef0123456789abcdef';
  const digest = crypto.createHash('sha256').update(rawKey).digest('hex');
  assert.equal(digest.length, 64, 'the recipe assumes sha256 renders as 64 hex characters');
  const good = JSON.stringify({ [digest]: { tenant_id: TENANT_ID, user_id: TENANT_ID, name: 'fleet-ingest', is_active: true } });
  const wrong = JSON.stringify({ [TENANT_ID]: rawKey });

  let jq = null;
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' });
    jq = true;
  } catch {
    jq = false;
  }
  if (!jq) {
    // A pattern-only fallback: weaker, but the invariant above is the one a future edit breaks.
    const keyPattern = /\^\[0-9a-f\]\{64\}\$/;
    assert.ok(keyPattern.test(Object.keys(JSON.parse(good))[0]), 'the seeded key does not match the CI pattern');
    assert.ok(!keyPattern.test(Object.keys(JSON.parse(wrong))[0]), 'the old shape would still satisfy the CI pattern');
    return;
  }
  const run = (doc) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'api-key-keys-')), 'doc.json');
    fs.writeFileSync(file, doc);
    try {
      execFileSync('jq', ['-e', gate[1], file], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(run(good), true, 'the seed recipe produces a document CI rejects — the two derivations disagree');
  assert.equal(run(wrong), false, 'CI accepts the tenant-id-keyed shape that authenticates nothing');
});

// --- Values: the cloud twin of the kind file -----------------------------------

test('base.yaml disables the apps and renders the stores itself, in-cluster', () => {
  assert.equal(values.api.enabled, false);
  assert.equal(values.consumer.enabled, false);
  assert.equal(values.worker.enabled, false);
  assert.equal(values.migration.enabled, false);
  assert.equal(values.dataProtection.retainStorage, false, 'only the infra release may turn retention on');
  assert.equal(values.secrets.existingSecret, 'flexprice-secrets');
  // The Bitnami/temporal subcharts are NOT toggled off here, because the staged
  // chart has no `dependencies:` block to toggle: scripts/flexprice-stage-chart.js
  // strips them, so `postgresql.enabled` is not even a key the chart reads. What
  // must be pinned instead is which store resolves to the chart's own hand-rolled
  // in-cluster templates and which one does not.
  //
  // Postgres is the exception, and it is a deliberate break from values-kind.yaml:
  // `templates/infra/postgres.yaml` renders NOTHING under this setting, so the
  // metadata database is the shared fleet-postgres that ../terraform-litellm owns.
  // The gate is `external.enabled`, and the address that gate leaves unresolved
  // comes from var.postgres_host (see the env-twin test below).
  assert.equal(values.postgres.external.enabled, true,
    'postgres must be external: the shared fleet-postgres has one owner (terraform-litellm), and a chart-rendered second database is the split-brain this change removes');
  assert.equal(values.postgres.internal, undefined,
    'the internal block must be gone, not merely disabled — its persistence/image keys are what an enabled gate would still read');
  assert.equal(values.kafkaConfig.external.enabled, false, 'kafka must render internally');
  assert.equal(values.redisConfig.external.enabled, false, 'redis must render internally');
  assert.equal(values.clickhouse.mode, 'standalone', 'altinity would render a CRD the operator for which nothing installs');
  assert.equal(values.temporal.enabled, false, 'the official subchart needs vendored deps');
  assert.equal(values.temporalConfig.enabled, true, 'it gates the namespace bootstrap Job');
  assert.equal(values.temporalConfig.external.enabled, true, 'extras.tf owns the server, not the chart');
  assert.equal(values.serviceAccount.perComponent, false, 'no per-component Google SAs without event storage');
  assert.equal(values.serviceAccount.name, 'flexprice');
  assert.equal(values.temporalConfig.address, 'flexprice-temporal-frontend:7233');
  assert.equal(values.ingress.enabled, false);
  assert.equal(values.networkPolicy.enabled, false);
});

test('base.yaml is the env-identical cloud twin of values-kind.yaml', () => {
  const kindValues = YAML.parse(read('deploy', 'flexprice', 'helm', 'values-kind.yaml'));

  // The env block IS the application configuration: one FLEXPRICE_* key per leaf
  // of the baked config, and a key missing on one side does not fail — it
  // silently takes the image default (FLEXPRICE_BULK_METER_USAGE_TRACKING_ENABLED
  // is exactly that shape of failure: the rollup consumer never subscribes,
  // meter_usage stays empty, usage invoices read zero, /health stays green).
  // So the two env maps are pinned key-for-key and value-for-value; anything
  // genuinely environment-specific must be a values key elsewhere in the file
  // (sizes, images, storage), not an env divergence.
  const kindEnv = kindValues.env;
  const cloudEnv = values.env;

  // The one sanctioned divergence: the two Postgres HOSTS. Locally the chart owns
  // the database, so the hosts are literal Service names and belong in the values
  // file. On GKE the database is the SHARED fleet-postgres that
  // ../terraform-litellm/stores.tf creates, and its address is an input of this
  // root — so the host pair is injected from var.postgres_host via
  // local.flexprice_postgres_env into all three releases rather than written here.
  // Injected, not templated into the file, because a values file the module reads
  // and a variable the operator overrides are two sources for one address, and the
  // failure mode is an app booting against a database the migration never waited on.
  // Everything else must still match key-for-key.
  const PG_HOST_KEYS = ['FLEXPRICE_POSTGRES_HOST', 'FLEXPRICE_POSTGRES_READER_HOST'];
  for (const key of PG_HOST_KEYS) {
    assert.ok(key in kindEnv, `values-kind lost ${key}; the allowlist below is now stale`);
    assert.ok(!(key in cloudEnv),
      `${key} must come from var.postgres_host, not from base.yaml — a second spelling of the host is how the app and the migration Job end up on different servers`);
  }
  for (const [source, label] of [[helmInfra, 'infra'], [helmMigration, 'migration'], [helmApp, 'app']]) {
    assert.match(source, /env\s*=\s*local\.flexprice_postgres_env/,
      `${label} must inject the shared host pair; without it the release falls back to the chart's in-cluster name and reaches nothing`);
  }
  const pgEnv = readTf('main.tf').match(/flexprice_postgres_env = \{([\s\S]*?)\n {2}\}/);
  assert.ok(pgEnv, 'main.tf no longer defines local.flexprice_postgres_env');
  for (const key of PG_HOST_KEYS) {
    assert.match(pgEnv[1], new RegExp(`${key}\\s*=\\s*var\\.postgres_host`),
      `${key} must resolve to var.postgres_host — one variable for one address`);
  }
  assert.match(block(variablesTf, 'variable "postgres_host"'),
    /default\s*=\s*"fleet-postgres\.shared-stores\.svc\.cluster\.local"/,
    'the default must equal ../terraform-litellm/outputs.tf shared_postgres_host, or FlexPrice boots against a Postgres with no billing rows in it');

  const cloudKeys = Object.keys(cloudEnv).sort();
  const kindKeys = Object.keys(kindEnv).filter((k) => !PG_HOST_KEYS.includes(k)).sort();
  assert.deepEqual(cloudKeys, kindKeys,
    'kind and cloud env key sets diverged — a missing key silently takes the image default');
  for (const key of kindKeys) {
    assert.equal(cloudEnv[key], kindEnv[key], `env value drift on ${key}`);
  }

  // The load-bearing trio this parity exists to keep.
  assert.equal(cloudEnv.FLEXPRICE_BULK_METER_USAGE_TRACKING_ENABLED, 'true',
    'without the bulk rollup switch every fleet event (all via /v1/events/bulk) is metered as zero');
  assert.equal(values.meterUsageTracking.enabled, true);
  assert.equal(kindValues.meterUsageTracking.enabled, true);

  // Both files widen the same probe windows through the chart's values seam,
  // so an upgrade renders what is already running instead of cold-restarting
  // four databases.
  for (const [name, v] of [['values-kind', kindValues], ['base.yaml', values]]) {
    for (const c of ['postgres', 'kafka', 'redis', 'clickhouse']) {
      for (const p of ['liveness', 'readiness']) {
        assert.deepEqual(v.infra.probes[c][p], { timeoutSeconds: 20, failureThreshold: 6 },
          `${name} does not widen ${c} ${p} to 20/6`);
      }
    }
  }

  // Same secret channel on both sides, so a renamed Secret key is a plan-time
  // failure rather than a pod with an unset env var.
  assert.deepEqual(values.secretEnv, kindValues.secretEnv);
});

test('PodSecurity enforces baseline, because restricted refuses the databases', () => {
  assert.match(namespacesTf, /pod-security\.kubernetes\.io\/enforce"?\s*=\s*"baseline"/);
  assert.match(namespacesTf, /pod-security\.kubernetes\.io\/audit"?\s*=\s*"restricted"/);
  assert.doesNotMatch(namespacesTf, /enforce"?\s*=\s*"restricted"/,
    'postgres/redis/kafka/temporal pods cannot run under restricted — they would not schedule');
});

// --- Outputs the operator acts on ----------------------------------------------

test('the DNS obligation is surfaced in one line a human can hand a registrar', () => {
  const o = block(outputsTf, 'output "flexprice_dns_hint"');
  assert.match(o, /A record:/);
  assert.match(o, /-> /);
  assert.match(o, /google_compute_address\.flexprice_ip/, 'the hint must carry the address itself, not a placeholder');
  assert.match(outputsTf, /output "flexprice_ingress_ip"/, 'the address must also be output on its own, for the record-creation step');
  assert.match(outputsTf, /flexprice_base_url = local\.flexprice_front_enabled \? "https:\/\/\$\{var\.ingress_hostname\}"/,
    'the URL is https and only exists with a hostname');
  assert.match(block(outputsTf, 'output "flexprice_api_service"'), /value\s+= var\.flexprice_enabled \?/,
    'the in-cluster address exists whether or not a public front was asked for');
  const docs = read('deploy', 'gcp', 'terraform-flexprice', 'README.md');
  assert.match(docs, /archagentix\.com/, 'the README must name the record, not just describe it');
  assert.match(docs, /Nothing in this repo writes Cloud DNS/i);
});

// --- CI wiring -------------------------------------------------------------------

test('the reconcile job exists, is path-scoped, and does not join the power group', () => {
  assert.match(workflow, /flexprice:\s*\[[^\]]*deploy\/gcp\/terraform-flexprice\/\*\*/);
  assert.match(workflow, /'deploy\/flexprice\/\*\*'/);
  assert.match(workflow, /'scripts\/flexprice-\*'/);
  assert.match(workflow, /run_flexprice/);

  // Slice from the JOB (2-space indent), not the workflow_dispatch input of the
  // same name (6-space indent) — slicing on the bare string finds the input
  // first and then asserts against the whole file.
  const at = workflow.search(/^ {2}flexprice_reconcile:/m);
  assert.notEqual(at, -1, 'no flexprice_reconcile job');
  const job = workflow.slice(at);
  assert.match(job, /group: flexprice-reconcile/);
  assert.doesNotMatch(job, /group: substrate-cluster-power/,
    'this job must not serialise with the pool-parking workflow it deliberately stays out of');
  assert.match(job, /FP_TF_STATE_PREFIX: substrate\/flexprice/);
  assert.match(job, /flexprice_plan_only/);
  assert.match(job, /flexprice_allow_destroy/);
  assert.match(job, /helm registry login/, 'OCI chart push needs the registry login, not just docker');
  assert.match(job, /helm push/);
  assert.match(job, /-target=google_artifact_registry_repository/, 'the repos must exist before the chart can be pushed');
  assert.match(job, /rollout status/, 'a green apply that never checked the pods is not a verified stack');
});

// The build gate is a shell decision whose two branches each have a distinct failure
// mode: rebuilding when nothing moved mints a new content tag — and the migration Job
// hashes `<repository>:<tag>`, so a no-op config commit restarts the stack — while
// reusing something the pin never named installs an image CI did not build. Regex
// would not catch the `${ref##*@}` class of bug, so this runs the step for real
// against stubbed kubectl + gcloud, the way the staging test runs the script.
test('the flexprice build gate rebuilds on artifact-input changes and reuses only a CI-built image', () => {
  const doc = YAML.parse(workflow);
  const changes = doc.jobs.changes;
  const filters = YAML.parse(
    changes.steps.find((step) => String(step.uses || '').startsWith('dorny/paths-filter')).with.filters,
  );

  // What the artifacts are BUILT from. deploy/flexprice/VERSION is the image's commit,
  // the tracked top-level flexprice/ tree is the chart's templates, and the stage
  // script is the patch. Nothing else can change a byte of either.
  assert.deepEqual(filters.flexprice_build,
    ['deploy/flexprice/VERSION', 'flexprice/**', 'scripts/flexprice-stage-chart.js'],
    'the build filter must name the artifact inputs, and only those');
  assert.ok(!filters.flexprice.includes('flexprice/**'),
    'the reconcile filter stays as it was: a tracked-chart edit re-records VERSION, which is already in it');
  assert.equal(changes.outputs.flexprice_build, '${{ steps.plan.outputs.flexprice_build }}');
  const planEnv = changes.steps.find((step) => step.id === 'plan').env;
  assert.equal(planEnv.FLEXPRICE_BUILD_PATHS, '${{ steps.filter.outputs.flexprice_build }}');
  assert.ok(doc.on.workflow_dispatch.inputs.flexprice_build,
    'without a dispatch override there is no way to rebuild upstream on an unchanged pin');

  const steps = doc.jobs.flexprice_reconcile.steps;
  const gate = steps.find((step) => step.id === 'artifact');
  assert.ok(gate, 'the reconcile job lost its build gate');
  for (const id of ['src', 'image']) {
    assert.equal(steps.find((step) => step.id === id).if, "steps.artifact.outputs.build == 'true'",
      `the ${id} step must not run on a reconcile that did not need a rebuild`);
  }
  assert.equal(steps.find((step) => step.id === 'chart').if, undefined,
    'the chart is staged on every reconcile: helm lint against values/base.yaml is the check a terraform-only edit needs');
  assert.ok(steps.indexOf(gate) < steps.indexOf(steps.find((step) => step.id === 'src')),
    'the gate must decide before the steps it gates');
  const planStep = steps.find((step) => step.name === 'Plan');
  assert.match(planStep.env.DIGEST, /steps\.image\.outputs\.digest \|\| steps\.artifact\.outputs\.digest/);
  assert.match(planStep.env.TAG, /steps\.image\.outputs\.tag \|\| steps\.artifact\.outputs\.tag/);
  assert.match(planStep.run, /No image identity for this plan/,
    'both producers are conditional now, so the plan must refuse an empty digest rather than render :tag references');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-gate-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'kubectl'),
    '#!/usr/bin/env bash\n[ "${STUB_KUBECTL_FAIL:-}" = 1 ] && { echo NotFound >&2; exit 1; }\nprintf \'%s\\n\' "$STUB_LIVE"\n');
  fs.writeFileSync(path.join(bin, 'gcloud'),
    '#!/usr/bin/env bash\nif [ "$3" = tags ]; then printf \'%s\\n\' "$STUB_TAGS"; exit 0; fi\n'
    + 'if [ "$3" = images ] && [ "$4" = describe ]; then printf \'%s\\n\' "${STUB_DESCRIBE:-sha256:bad}"; exit 0; fi\nexit 2\n');
  fs.chmodSync(path.join(bin, 'kubectl'), 0o755);
  fs.chmodSync(path.join(bin, 'gcloud'), 0o755);
  fs.writeFileSync(path.join(dir, 'gate.sh'), gate.run);
  const IMG = 'asia-south1-docker.pkg.dev/adlc-9e72f/flexprice-app/flexprice-app';
  const HEX = 'a'.repeat(64);
  const CI_TAG = `v2.1.48-ci${HEX.slice(0, 12)}`;
  const runGate = (over = {}) => {
    const out = path.join(dir, 'out');
    fs.writeFileSync(out, '');
    execFileSync('bash', [path.join(dir, 'gate.sh')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        AR_HOST: 'asia-south1-docker.pkg.dev',
        PROJECT_ID: 'adlc-9e72f',
        FP_IMAGE_REPO: 'flexprice-app',
        FP_NAMESPACE: 'flexprice',
        CHART_SRC: 'flexprice/infrastructure/helm/flexprice',
        REF: 'v2.1.48',
        BUILD_PATHS: 'false',
        STUB_LIVE: '', STUB_TAGS: '', STUB_DESCRIBE: '', STUB_KUBECTL_FAIL: '',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: path.join(dir, 'sum'),
        ...over,
      },
    });
    return Object.fromEntries(fs.readFileSync(out, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  };
  const reuse = (live, tags, extra = {}) => runGate({ STUB_LIVE: live, STUB_TAGS: tags, ...extra });

  assert.equal(runGate({ BUILD_PATHS: 'true' }).build, 'true', 'a moved artifact input must rebuild');
  const reused = reuse(`${IMG}@sha256:${HEX}`, `sha256:${HEX} ${CI_TAG}\nsha256:${HEX} ci-4242`);
  assert.deepEqual([reused.build, reused.tag, reused.digest], ['false', CI_TAG, `sha256:${HEX}`],
    'the live digest must resolve back to the CI tag, ignoring the run-numbered one the build also pushes');
  assert.equal(reuse(`${IMG}:v2.1.48-fleet1`, '').build, 'true',
    'a hand-runbooked image (APPLY.md) is not this job\'s artifact: build the pinned commit instead');
  assert.equal(reuse('ghcr.io/flexprice/flexprice:v2.1.48', '').build, 'true',
    'an image outside the module\'s repository cannot be adopted as a terraform var');
  assert.equal(runGate({ STUB_KUBECTL_FAIL: '1' }).build, 'true',
    'a stack that has never been applied has nothing to reuse, so the gate builds rather than fails');
  assert.equal(reuse(`${IMG}@sha256:${HEX}`, `sha256:${HEX} ${CI_TAG}\nsha256:${HEX} v2.1.48-cideadbeef01`).build, 'true',
    'two CI tags on one digest is the pin-moved-under-an-unchanged-ref case: refuse to guess');
  assert.equal(reuse(`${IMG}@sha256:${HEX}`, `sha256:${HEX} ci-9999`).build, 'true',
    'a digest with no CI-shaped tag is not a reusable identity');
  const byTag = reuse(`${IMG}:${CI_TAG}`, '', { STUB_DESCRIBE: `sha256:${HEX}` });
  assert.deepEqual([byTag.build, byTag.digest], ['false', `sha256:${HEX}`],
    'a live ref rendered as a tag still needs its digest read back: var.image_digest is what the chart installs');
  fs.rmSync(dir, { recursive: true, force: true });
});
