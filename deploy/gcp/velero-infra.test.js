'use strict';

// Contract test for the Velero backup plane. Nothing here runs terraform, helm or
// gcloud: every assertion compares FILE TEXT to other FILE TEXT, because the failure
// this root can actually have is a name or a number that two resources must agree on
// and only this file says they do.
//
// The pairs that have no compiler behind them:
//   * the Workload Identity triple — iam.tf's member string, velero.tf's KSA name and
//     its annotation. A KSA whose name drifted from the binding leaves the pod on the
//     NODE identity with its full cloud-platform scope, and the release stays green.
//   * the ttl / bucket-lifecycle inequality. A rule that fires before Velero's GC
//     deletes objects whose Backup still reads Completed.
//   * the cron vs. the power cycle. A weekend or after-hours cron is a backup that
//     silently never happens, because Velero does not backfill.
//   * the composed Schedule name. The chart prefixes the release, so `weekly-full` is
//     not an object anyone can query; a runbook that uses it reports an empty namespace.
//   * the two Helm-values files' list keys. Helm REPLACES lists, so a key spelled in
//     both base.yaml and velero.tf is one that silently loses half its entries.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '../..');
const VELERO_DIR = path.join('deploy', 'gcp', 'terraform-velero');
const GKE_DIR = path.join('deploy', 'gcp', 'terraform-substrate-gke');
const OBS_DIR = path.join('deploy', 'gcp', 'terraform-observability');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const dir = (file) => read(VELERO_DIR, file);

// Source with the comment lines stripped. Every negative assertion below is about what
// the root DOES, and these files are deliberately prose-heavy: a header that says "no
// google_service_account_key here" would otherwise fail the test that forbids one.
const code = (source) => source.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const variables = dir('variables.tf');
const mainTf = dir('main.tf');
const veleroTf = dir('velero.tf');
const iamTf = dir('iam.tf');
const bucketTf = dir('bucket.tf');
const rbacTf = dir('rbac.tf');
const kmsTf = dir('kms.tf');
const versionsTf = dir('versions.tf');
const outputsTf = dir('outputs.tf');
const tfvars = dir('terraform.tfvars.example');
const baseYaml = YAML.parse(dir(path.join('values', 'velero', 'base.yaml')));
const deploy = read('.github', 'workflows', 'deploy.yml');
const power = read('.github', 'workflows', 'substrate-cluster-power.yml');
const apply = dir('APPLY.md');
const readme = dir('README.md');
const gkeVars = read(GKE_DIR, 'variables.tf');
const gkeSubstrate = read(GKE_DIR, 'substrate.tf');
const obsVariables = read(OBS_DIR, 'variables.tf');

// The `variable "x" { ... }` block's scalar default, as written in Terraform. An
// empty-string default is a real value here (velero_image_tag = "" means "use the
// chart's own appVersion"), so it must not read back as absent.
function tfDefault(name) {
  const block = variables.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`));
  assert.ok(block, `variable "${name}" is not declared in the substrate root`);
  const def = block[0].match(/default\s*=\s*("(?:[^"\n]*?)"|[^"\n]+?)\s*$/m);
  if (!def) return undefined;
  return def[1].startsWith('"') ? def[1].slice(1, -1) : def[1].trim();
}

// The same default restated in terraform.tfvars.example, so the example file cannot
// advertise a shape the module no longer has.
function tfvarsValue(name) {
  const line = tfvars.match(new RegExp(`^${name}\\s*=\\s*("[^"\n]*"|[^#\n]+?)(\\s*#.*)?$`, 'm'));
  assert.ok(line, `${name} is not restated in terraform.tfvars.example`);
  const raw = line[1].trim();
  return raw.startsWith('"') ? raw.slice(1, -1) : raw;
}

function assertPinned(tfName, label = tfName) {
  assert.equal(
    tfvarsValue(tfName),
    tfDefault(tfName),
    `${label}: terraform.tfvars.example no longer matches the module default`,
  );
}

// The plugin's closed config allowlists (velero-plugin-for-gcp). A key outside these
// fails the location's Init and puts it in InvalidConfiguration, which presents as
// every Backup reading ValidationFailed while the Deployment is healthy.
const BSL_KEYS = ['kmsKeyName', 'serviceAccount', 'credentialsFile', 'storeEndpoint', 'universeDomain'];
const VSL_KEYS = ['snapshotLocation', 'snapshotType', 'project', 'credentialsFile', 'volumeProject'];

function configKeys(source, localName) {
  const block = source.match(new RegExp(`${localName}\\s*=\\s*\\{([\\s\\S]*?)\\n  \\}`));
  assert.ok(block, `${localName} is not defined as an object local`);
  return [...block[1].matchAll(/^\s*([A-Za-z_]+)\s*=/gm)].map((m) => m[1]);
}

test('the chart and image pins are ONE pairing, in three places', () => {
  // Chart 12.2.5's appVersion is the image tag it was cut against, so these three
  // files must not drift independently: the module default, the example tfvars, and
  // the comment that states the pairing.
  assert.equal(tfDefault('velero_chart_version'), '12.2.5');
  assertPinned('velero_chart_version');
  assertPinned('gcp_plugin_image');
  assertPinned('velero_image_repository');
  assert.match(veleroTf, /appVersion 1\.18\.2/, 'velero.tf no longer records the chart/appVersion pairing');
  // An empty tag means "the pairing the chart was tested with". A pinned tag here
  // would be the upgrade path, not the install default.
  assert.equal(tfDefault('velero_image_tag'), '', 'velero_image_tag must default to empty');
});

test('the OCI chart reference is the container path, not the pages host', () => {
  // The provider composes `${repository}/${chart}`, so the chart name must appear
  // exactly once. `…/helm-charts` answers 403 at the token endpoint on an anonymous
  // pull, which reads as missing registry credentials (collector.tf:23-32 trap).
  assert.match(veleroTf, /repository\s*=\s*"oci:\/\/ghcr\.io\/vmware-tanzu\/charts"/);
  assert.match(veleroTf, /^\s*chart\s*=\s*"velero"$/m);
  assert.doesNotMatch(code(veleroTf), /oci:\/\/[^\n"]*helm-charts/, 'the OCI repository must not name helm-charts');
  assert.doesNotMatch(code(veleroTf), /oci:\/\/[^\n"]*github\.io/, 'ghcr.io, not the GitHub Pages chart host');
});

test('the Workload Identity triple names one ServiceAccount, twice gated', () => {
  // iam.tf's member, velero.tf's serviceAccount.server.name, and the annotation. The
  // key path is serviceAccount.SERVER.name: serviceAccount.name does not exist in
  // chart 12.x and silently leaves the chart on its <release>-server default.
  const ksa = tfDefault('velero_ksa_name');
  assert.ok(ksa, 'velero_ksa_name has no default');
  assert.match(mainTf, new RegExp(`velero_ksa\\s*=\\s*var\\.velero_ksa_name`));
  assert.match(veleroTf, /server\s*=\s*\{[\s\S]*?name\s*=\s*local\.velero_ksa\b/);
  assert.match(veleroTf, /"iam\.gke\.io\/gcp-service-account"\s*=\s*local\.velero_gsa_email/);
  assert.match(iamTf, new RegExp(
    String.raw`serviceAccount:\$\{var\.project_id\}\.svc\.id\.goog\[\$\{var\.namespace\}/\$\{local\.velero_ksa\}\]`,
  ), 'the WI member does not name the same KSA the release creates');

  // Both halves gated on the same flag, or a plan with the plane off leaves a binding
  // pointing at a namespace/SA that was never created.
  assert.match(iamTf, /resource "google_service_account_iam_member" "velero_workload_identity"[\s\S]*?count = var\.velero_enabled/);
  assert.match(veleroTf, /resource "helm_release" "velero" \{\n\s*count = var\.velero_enabled/);
});

test('no credential file anywhere in the root', () => {
  // The repo's standing invariant: zero google_service_account_key resources. Chart
  // 12.x defaults useSecret to TRUE, which renders a Secret holding the key.
  assert.equal(baseYaml.credentials.useSecret, false);
  for (const [name, source] of Object.entries({ iamTf, veleroTf, bucketTf, kmsTf, mainTf, rbacTf })) {
    assert.doesNotMatch(code(source), /google_service_account_key/, `${name} declares a service account key`);
  }
  assert.doesNotMatch(code(dir(path.join('values', 'velero', 'base.yaml'))), /credentialsFile/, 'no plugin config may reference a credentials file');
});

test('the bucket lifecycle rule outlives the backup ttl', () => {
  const retentionDays = Number(tfDefault('backup_retention_days'));
  const expiryDays = Number(tfDefault('backup_object_expiry_days'));
  assert.ok(retentionDays >= 14 && retentionDays <= 365, 'backup_retention_days is outside its own validation range');
  assert.ok(
    expiryDays * 24 > retentionDays * 24,
    `backup_object_expiry_days (${expiryDays}) must exceed backup_retention_days (${retentionDays})`,
  );
  assert.equal(tfvarsValue('backup_object_expiry_days'), tfDefault('backup_object_expiry_days'));
  // bucket.tf must read the SAME variable the rule is asserted against, not a literal.
  assert.match(bucketTf, /age\s*=\s*var\.backup_object_expiry_days/);
  assert.match(bucketTf, /var\.backup_object_expiry_days \* 24 > local\.backup_ttl_hours/);
  // And ttl must be derived from retention in ONE place.
  assert.match(mainTf, /backup_ttl_hours\s*=\s*var\.backup_retention_days \* 24/);
  assert.match(veleroTf, /defaultBackupTTL = local\.backup_ttl/);
  assert.match(veleroTf, /ttl\s*=\s*local\.backup_ttl/);
});

test('the cron lands in the only window where the cluster has a node', () => {
  const cron = tfDefault('backup_cron');
  assert.ok(cron, 'backup_cron has no default');
  const fields = cron.trim().split(/\s+/);
  assert.equal(fields.length, 5, `${cron} is not a 5-field cron`);
  // .github/workflows/substrate-cluster-power.yml is the source of the constraint:
  // every pool (including the system pool this pod pins to) parks 18:30 UTC nightly
  // and restores 03:00 UTC Mon-Fri, and Velero does not backfill a missed window.
  const stop = power.match(/cron:\s*['"]30 18 \* \* \*['"]/);
  const start = power.match(/cron:\s*['"]0 3 \* \* 1-5['"]/);
  assert.ok(stop && start, 'the power-cycle window moved; re-derive the cron constraint in velero.tf');
  assert.deepEqual(fields[4].split(','), ['5'], 'day-of-week must be a single weekday: a list re-admits a weekend field');
  const hour = Number(fields[1]);
  assert.ok(Number.isInteger(hour), `hour field ${fields[1]} is not a plain integer`);
  assert.ok(hour >= 4 && hour <= 16, `${cron} falls outside the 04:00-17:00 UTC weekday window the precondition allows`);
  // velero.tf must enforce it structurally, not with a loose regex that lets "5,6" through.
  assert.match(veleroTf, /contains\(\["1", "2", "3", "4", "5"\], split\(" ", var\.backup_cron\)\[4\]\)/);
  // …and it must read the HOUR from field index 1. The first live plan died on
  // tonumber(split(...)[2]) — index 2 is the day-of-month `*`, and tonumber("*") is an
  // undiagnosed plan abort, not a false condition: the precondition that explains a
  // missed window instead destroyed the plan. try()-with-a-sentinel keeps the
  // comparison total; these pins are what would have caught the indexing offline.
  assert.match(veleroTf, /try\(tonumber\(split\(" ", var\.backup_cron\)\[1\]\), -1\) >= 4/);
  assert.doesNotMatch(veleroTf, /tonumber\(split\(" ", var\.backup_cron\)\[2\]\)/);
  assert.doesNotMatch(veleroTf, /can\(tonumber\(split\(" ", var\.backup_cron\)\[\d\]\)\)/, 'can() short-circuit is not the guard here — use try()');
});

test('the excluded namespaces are spelled as terraform-substrate-gke spells them', () => {
  const creds = gkeVars.match(/variable "substrate_credentials_namespace" \{[\s\S]*?default\s*=\s*"([^"]+)"/);
  assert.ok(creds, 'substrate-credentials has no default in the substrate root');
  assert.equal(tfDefault('credentials_namespace'), creds[1]);
  // substrate-snapshots is a hardcoded literal in substrate.tf, not a variable.
  assert.ok(
    new RegExp(`namespace[^\n]*"${tfDefault('actor_snapshot_namespace')}"`).test(gkeSubstrate) ||
    gkeSubstrate.includes(tfDefault('actor_snapshot_namespace')),
    'actor_snapshot_namespace does not match a namespace the substrate root actually creates',
  );
  assertPinned('credentials_namespace');
  assertPinned('actor_snapshot_namespace');
  // The exclusion list itself: credentials is conditional, the other two are not.
  assert.match(mainTf, /var\.exclude_credentials_namespace \? \[var\.credentials_namespace\] : \[\]/);
  assert.match(veleroTf, /excludedNamespaces = local\.excluded_namespaces/);
  // And the namespace this root runs in must be IN the list. An earlier version of this
  // assertion pinned the opposite ("out of scope by construction") and APPLY.md §2's live read
  // disproved it: `excludedNamespaces` was [kube-node-lease, substrate-snapshots,
  // substrate-credentials], and a Backup with no includedNamespaces takes everything else —
  // including the live BSL/VSL/Schedule, this release's own Helm Secret, and
  // velero-repo-credentials. There is no construction that excludes the controller's own
  // namespace; only this entry does.
  assert.match(
    mainTf,
    /excluded_namespaces = concat\(\s*\["kube-node-lease", var\.namespace, var\.actor_snapshot_namespace\]/,
    'the release namespace must be excluded from its own backup scope',
  );
  assert.doesNotMatch(veleroTf, /excludedNamespaces\s*=\s*\[\s*"kube-node-lease",\s*"substrate/, 'the Schedule must not hand-roll a list that drops var.namespace');
});

test('the pod never reaches a dedicated pool', () => {
  // node_pool_name defaults to the UNTAINTED system pool and this root declares no
  // tolerations; a fleet.dev/dedicated toleration would let the server land on a pool
  // the power workflow parks under a different name.
  assert.deepEqual(baseYaml.tolerations, []);
  assert.doesNotMatch(code(dir('namespaces.tf') + veleroTf + rbacTf + mainTf + iamTf), /fleet\.dev\/dedicated/);
  assert.match(veleroTf, /nodeSelector = local\.velero_placement\.nodeSelector/);
  assert.match(mainTf, /"cloud\.google\.com\/gke-nodepool" = var\.node_pool_name/);
  assert.equal(tfDefault('node_pool_name'), 'substrate-system-node-pool');
});

test('the plugin config keys are drawn only from the allowlists', () => {
  assert.deepEqual(configKeys(mainTf, 'bsl_config').sort(), ['serviceAccount']);
  assert.deepEqual(
    configKeys(mainTf, 'vsl_config').sort(),
    ['project', 'snapshotLocation', 'snapshotType', 'volumeProject'],
  );
  for (const key of configKeys(mainTf, 'bsl_config')) {
    assert.ok(BSL_KEYS.includes(key), `BSL config key ${key} is not accepted by the GCP plugin`);
  }
  for (const key of configKeys(mainTf, 'vsl_config')) {
    assert.ok(VSL_KEYS.includes(key), `VSL config key ${key} is not accepted by the GCP plugin`);
  }
  // `region` is what the chart README's generic example shows and the GCP plugin
  // rejects: the location travels as `snapshotLocation`, never as `region`.
  for (const localName of ['bsl_config', 'vsl_config']) {
    assert.ok(
      !configKeys(mainTf, localName).includes('region'),
      `${localName} carries a region key, which the GCP plugin rejects -> InvalidConfiguration`,
    );
  }
  // No VSL encryption key exists, so snapshot CMEK must stay an admitted gap rather than
  // a half-implementation an operator believes.
  assert.doesNotMatch(dir('README.md'), /snapshot[s]? (?:are|is) (?:encrypted|CMEK)/);
});

test('the Schedule is referenced by its composed name everywhere', () => {
  assert.match(mainTf, /schedule_key\s*=\s*"weekly-full"/);
  assert.match(mainTf, /schedule_name = "velero-\$\{local\.schedule_key\}"/);
  assert.match(veleroTf, new RegExp(`\\(local\\.schedule_key\\) = \\{`));
  // A `get schedule weekly-full` prints nothing and reads as an unconfigured namespace.
  for (const [name, source] of Object.entries({ deploy, apply, readme, outputsTf })) {
    assert.match(source, /velero-weekly-full/, `${name} never uses the composed Schedule name`);
    assert.doesNotMatch(source.replace(/#.*$/gm, ''), /(?:get|create|describe) schedule weekly-full/, `${name} queries the un-prefixed name`);
  }
  // `paused` (the object stays) rather than `disabled` (the object is omitted).
  assert.match(veleroTf, /paused\s*=\s*var\.backup_schedule_paused/);
  assert.doesNotMatch(code(veleroTf), /\bdisabled\s*=/);
  // The two booleans that decide whether the backup contains anything at all.
  assert.match(veleroTf, /snapshotVolumes = true/);
  assert.match(veleroTf, /includeClusterResources = var\.include_cluster_scoped/);
});

test('the list keys live in exactly one of the two values sources', () => {
  // Helm deep-merges maps and REPLACES lists, so a list key in base.yaml AND velero.tf
  // is a key whose base.yaml entries vanish.
  for (const key of ['initContainers', 'backupStorageLocation', 'volumeSnapshotLocation', 'excludedNamespaces', 'schedules']) {
    assert.ok(veleroTf.includes(key), `velero.tf no longer writes ${key}`);
    const dotted = YAML.stringify(baseYaml);
    assert.ok(
      !new RegExp(`^\\s*${key}:`, 'm').test(dotted),
      `values/velero/base.yaml restates the list key ${key}, which velero.tf also writes`,
    );
  }
  // The plugin contract: an initContainer copying to /target on the `plugins` volume.
  assert.match(veleroTf, /mountPath = "\/target"/);
  assert.match(veleroTf, /name\s*=\s*"plugins"/);
  assert.doesNotMatch(code(veleroTf), /configuration\.plugins|plugins\s*=\s*\[/, 'chart 12.x has no configuration.plugins list');
});

test('every values key is one chart 12.2.5 actually reads', () => {
  // Verified by rendering the pinned chart (helm template velero
  // oci://ghcr.io/vmware-tanzu/charts/velero --version 12.2.5 -f base.yaml -f <generated>)
  // and reading templates/deployment.yaml, templates/schedule.yaml and values.schema.json.
  // A chart bump that moves one of these keys is a SILENT failure: Helm accepts unknown
  // keys in a map, so the flag simply stops appearing in the rendered args while the
  // release stays deployed and every Backup still reads Completed.
  const generated = code(veleroTf).replace(/^.*yamlencode\(\{/s, '');

  // `configuration.defaultBackupTTL` / `defaultItemOperationTimeout` become the server
  // args --default-backup-ttl / --default-item-operation-timeout (deployment.yaml:118-122).
  assert.match(generated, /defaultBackupTTL = local\.backup_ttl/);
  assert.match(generated, /defaultItemOperationTimeout = var\.backup_item_operation_timeout/);
  // These two ARE schema-gated (configuration.controller and
  // .podVolumeOperationRequestTimeout have additionalProperties: false, and the chart
  // never reads either), so they must be absent rather than quietly ignored.
  assert.doesNotMatch(generated, /^\s*(controller|podVolumeOperationRequestTimeout)\s*=\s*\{/m);
  // serviceAccount.SERVER.name, not serviceAccount.name — the latter does not exist in
  // 12.x, so the chart falls back to <release>-server and iam.tf binds a KSA never created.
  assert.match(generated, /serviceAccount = \{\s*server = \{/);
  assert.doesNotMatch(generated, /^\s*serviceAccount\s*=\s*\{\s*create/m);
  // The top-level nodeSelector is what pins BOTH the Deployment and the upgrade-CRDs Job.
  assert.match(generated, /nodeSelector = local\.velero_placement\.nodeSelector/);
  // schedules.<key>.skipImmediately and .paused are ScheduleSpec fields in the pinned
  // CRD (crds/schedules.yaml carries skipImmediately); `disabled` is the chart's own key
  // and deletes the object, which is why var.backup_schedule_paused does not reach it.
  assert.match(generated, /skipImmediately = var\.backup_skip_immediately/);
  assert.match(generated, /paused\s+= var\.backup_schedule_paused/);
  assert.doesNotMatch(generated, /^\s*disabled\s*=/m);
  // An empty features is omitted by `{{- with .features }}` rather than rendered as
  // --features= ; EnableCSI would move snapshots out of the ttl -> DeleteSnapshot path.
  assert.match(generated, /features = ""/);
});

test('the release posture matches every other Helm root in the fleet', () => {
  for (const flag of ['create_namespace  = false', 'atomic            = true', 'cleanup_on_fail   = true', 'wait              = true', 'timeout           = 900', 'max_history       = 5']) {
    assert.ok(veleroTf.includes(flag.replace(/\s+/g, ' ')) || veleroTf.includes(flag), `velero.tf is missing ${flag}`);
  }
  // Disabling metrics deletes the liveness/readiness probes: they render INSIDE the
  // metrics.enabled guard, so `wait = true` would declare an unprobeable pod healthy.
  assert.equal(baseYaml.metrics.enabled, true);
  assert.equal(tfDefault('metrics_scrape_enabled'), 'true');
  // No PriorityClass object exists in this root, and the chart's helper falls back to
  // the release fullname — a name that does not exist is a pod refused at admission,
  // which presents as a Helm timeout.
  assert.equal(baseYaml.priorityClassName, '');
  // cleanUpCRDs deletes the BSL/VSL instances; the CRDs must survive an uninstall.
  assert.equal(baseYaml.cleanUpCRDs, false);
  assert.equal(baseYaml.upgradeCRDs, true);
  assert.equal(baseYaml.snapshotsEnabled, true);
  assert.equal(baseYaml.backupsEnabled, true);
  assert.equal(baseYaml.deployNodeAgent, false);
  assert.equal(tfDefault('deploy_node_agent'), 'false');
});

test('the monitors are labelled for the selector the fleet actually runs', () => {
  // Commit e91fb276: the telemetry plane selects monitors by LABEL, so an unlabelled
  // Velero rule is created, correct, and never evaluated.
  const selector = obsVariables.match(/variable "monitor_selector_labels" \{[\s\S]*?default\s*=\s*\{\s*"([^"]+)"\s*=\s*"([^"]+)"/);
  assert.ok(selector, 'could not read the observability monitor selector default');
  const pair = `${selector[1]}: ${selector[2]}`;
  for (const monitor of ['serviceMonitor', 'prometheusRule']) {
    assert.equal(baseYaml.metrics[monitor].enabled, true, `metrics.${monitor} is off`);
    assert.equal(baseYaml.metrics[monitor].autodetect, true);
    assert.deepEqual(
      baseYaml.metrics[monitor].additionalLabels,
      { [selector[1]]: selector[2] },
      `metrics.${monitor}.additionalLabels does not carry ${pair}`,
    );
  }
  assert.equal(baseYaml.metrics.nodeAgentPodMonitor.enabled, false, 'a PodMonitor for a DaemonSet that does not exist scrapes nothing');
  // The alert that matters for a weekly cadence measures elapsed time, because
  // backup_last_status stays 1 for the LAST run.
  //
  // `spec` is the RULES ARRAY, not a PrometheusRule spec: values.schema.json declares
  // it {"type":"array"} because templates/prometheusrule.yaml wraps the list itself in
  // groups: [{name: velero, rules: <spec>}]. Asserting the array type is the point —
  // the {groups:[…]} shape passes a naive read of this file and fails the chart schema
  // with "at '/metrics/prometheusRule/spec': got object, want array".
  const rules = baseYaml.metrics.prometheusRule.spec;
  assert.ok(Array.isArray(rules), 'metrics.prometheusRule.spec must be an array of rules, not a CR spec');
  assert.deepEqual(rules.map((r) => r.alert).sort(), ['VeleroBackupFailed', 'VeleroBackupPartialFailure', 'VeleroNoNewBackup']);
  const noNew = rules.find((r) => r.alert === 'VeleroNoNewBackup');
  assert.match(noNew.expr, /velero_backup_last_successful_timestamp/);
  assert.match(noNew.expr, /absent\(/, 'the absent case must fire too: a schedule that never ran has no series at all');
  // A warning COUNT is a gauge (the last backup's count), so increase() would read 0
  // across a reset — the alert must compare the gauge.
  const partial = rules.find((r) => r.alert === 'VeleroBackupPartialFailure');
  assert.doesNotMatch(partial.expr, /increase\(/, 'increase() over a gauge reports 0 across a reset');
  // Chart 12.x has no metrics.port key; the containerPort 8085 is hardcoded in
  // templates/deployment.yaml under the metrics.enabled guard. An unknown sibling is
  // dropped by the schema (metrics has additionalProperties: false) and a rejected
  // VALUES file would fail the whole release.
  assert.equal(baseYaml.metrics.port, undefined, 'metrics.port is not a chart 12.x key');
  assert.doesNotMatch(code(dir('values/velero/base.yaml')), /^\s*port:\s*\d+/m);
});

test('rbac.tf replaces the chart default rather than sitting beside it', () => {
  assert.equal(baseYaml.rbac.clusterAdministrator, false);
  assert.equal(tfDefault('restrictive_rbac'), 'true');
  // velero.tf can only check the file exists; the content is asserted here.
  assert.match(veleroTf, /fileexists\("\$\{path\.module\}\/rbac\.tf"\)/);
  assert.match(rbacTf, /resource "kubectl_manifest" "velero_cluster_role"/);
  assert.match(rbacTf, /resource "kubectl_manifest" "velero_cluster_role_binding"/);
  assert.match(rbacTf, /count = var\.velero_enabled && var\.restrictive_rbac/);
  assert.match(rbacTf, /name\s*=\s*local\.velero_ksa/);
  assert.match(rbacTf, /namespace = var\.namespace/);
  // The whole downgrade lives in the two WILDCARD-SCOPE verb lists, so those are what is
  // checked — not the file. The velero.io rule's own `verbs = ["*"]` is correct (one API
  // group, the controller's own objects), and rbac.tf's precondition has to name the
  // forbidden strings in order to refuse them.
  for (const local of ['velero_read_verbs', 'velero_write_verbs']) {
    const def = code(rbacTf).match(new RegExp(`${local}\\s*=\\s*\\[([^\\]]*)\\]`));
    assert.ok(def, `${local} is not defined as a verb list in rbac.tf`);
    for (const verb of ['*', 'bind', 'escalate', 'impersonate']) {
      assert.ok(
        !def[1].includes(`"${verb}"`),
        `${local} grants "${verb}" — that is cluster-admin's escalation graph`,
      );
    }
  }
});

test('CMEK is dark by default and the prerequisite is written down', () => {
  assert.equal(tfDefault('backup_cmek_enabled'), 'false');
  // kms.tf READS the keyring that ../terraform owns; it never creates one.
  assert.match(kmsTf, /data "google_kms_key_ring" "backup"/);
  assert.match(kmsTf, /prevent_destroy = true/);
  assert.equal(tfDefault('kms_keyring'), 'aifleet-secrets');
  assert.match(apply, /cloudkms\.admin/);
  // Only the bucket is encrypted. The plugin has no VSL encryption key at all.
  assert.match(bucketTf, /default_kms_key_name = google_kms_crypto_key\.backup\[0\]\.id/);
});

test('the bucket is a new one, and destroy cannot empty it', () => {
  assert.match(bucketTf, /force_destroy               = false|force_destroy\s*=\s*false/);
  assert.match(bucketTf, /public_access_prevention    = "enforced"|public_access_prevention\s*=\s*"enforced"/);
  assert.match(
    mainTf,
    /velero_bucket = var\.backup_bucket_name != "" \? var\.backup_bucket_name : "\$\{var\.project_id\}-substrate-velero"/,
  );
  // Never one of the four cleanup-script buckets: they have no retention owner.
  for (const name of ['substrate-backup', 'flexprice-backup', 'litellm-backup', 'observability-backup']) {
    assert.doesNotMatch(code(dir('bucket.tf') + mainTf), new RegExp(`"${name}"`), `${name} is the cleanup scripts' bucket`);
  }
});

test('the root is wired into CI as a path-filtered reconcile, not a schedule', () => {
  // The user chose the cluster Schedule as the only backup trigger, so CI must add no
  // cron and no `velero backup create` on a timer.
  // Anchored on the newline and bounded at the next job key: the leading two-space form
  // is a substring of the 6-space `velero_reconcile:` line in the workflow_dispatch
  // inputs block, and slicing from there would read the whole file's `cron:` absence as
  // this job's.
  const jobStart = deploy.indexOf('\n  velero_reconcile:');
  assert.ok(jobStart > deploy.indexOf('\njobs:'), 'the velero job must live under jobs:, not in the inputs block');
  const veleroJob = deploy.slice(jobStart);
  assert.ok(veleroJob.length > 100, 'deploy.yml has no velero_reconcile job');
  assert.doesNotMatch(veleroJob, /^\s*cron:/m);
  assert.doesNotMatch(deploy.slice(0, deploy.indexOf('jobs:')), /schedule:/, 'deploy.yml must not gain a scheduled trigger');
  assert.match(deploy, /velero:\s*\['deploy\/gcp\/terraform-velero\/\*\*'\]/);
  assert.match(deploy, /run_velero: \$\{\{ steps\.plan\.outputs\.run_velero \}\}/);
  assert.match(deploy, /VELERO:\s*\$\{\{ steps\.filter\.outputs\.velero \}\}/);
  assert.match(deploy, /VELERO_REQUESTED:\s*\$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.velero_reconcile \}\}/);
  // FORCE_ALL must NOT imply it: velero_enabled defaults false, so a forced run would
  // plan the deletion of an installed plane (same rule as run_observability).
  const runVelero = deploy.match(/run_velero=false\n\s*if ([^\n]+)/);
  assert.ok(runVelero, 'run_velero is not initialised to false');
  assert.doesNotMatch(runVelero[1], /FORCE_ALL/, 'deploy_all must not imply a backup-plane reconcile');
  // The state prefix must equal the one versions.tf documents.
  assert.match(deploy, /VELERO_TF_STATE_PREFIX: substrate\/velero/);
  assert.match(versionsTf, /prefix=substrate\/velero/);
  assert.match(deploy, /VELERO_TF_DIR: deploy\/gcp\/terraform-velero/);
});

test('the plan-only input can stop an apply, in every root that offers it', () => {
  // GitHub evaluates `inputs.foo != 'true'` by coercing BOTH sides to numbers when one is a
  // boolean, and Number('true') is NaN — so the comparison is true even when the operator ticked
  // plan-only. The first velero run was dispatched with velero_plan_only=true (the step env shows
  // PLAN_ONLY: true, and the shell branch took "plan only") and applied 11 resources anyway. The
  // gate has to read a step output, which arrives as a genuine string.
  for (const root of ['flexprice', 'litellm', 'observability', 'velero', 'kagent']) {
    assert.doesNotMatch(
      deploy,
      new RegExp(`if:[^\\n]*inputs\\.${root}_plan_only\\s*(!=|==)\\s*'true'`),
      `${root}_plan_only must not be string-compared in an if: — a boolean input never equals 'true' there`,
    );
  }
  // And the output it reads must exist. Without an `id:` on the step that writes it, the
  // `apply=` line is silently discarded and every downstream gate sees an empty string.
  for (const job of ['flexprice_reconcile', 'litellm_reconcile', 'observability_reconcile', 'velero_reconcile', 'kagent_reconcile']) {
    const start = deploy.indexOf(`\n  ${job}:`);
    assert.ok(start > deploy.indexOf('\njobs:'), `${job} is not a job in deploy.yml`);
    const next = /\n {2}[a-z_]+:/.exec(deploy.slice(start + 1));
    const body = deploy.slice(start, next ? start + 1 + next.index : undefined);
    assert.match(body, /^ {8}id: mode$/m, `${job} needs an "id: mode" step`);
    assert.match(body, /echo "apply=(false|true)" >> "\$GITHUB_OUTPUT"/, `${job}'s mode step must emit apply=`);
    assert.match(body, /steps\.mode\.outputs\.apply == 'true'/, `${job} must gate its apply on the step output`);
  }
});

test('the preflight proves what the first live run could not', () => {
  const start = deploy.indexOf('\n  velero_reconcile:');
  const next = /\n {2}[a-z_]+:/.exec(deploy.slice(start + 1));
  const job = deploy.slice(start, next ? start + 1 + next.index : undefined);

  // 1. The velero image is distroless: the binary is /velero and is NOT on PATH. `exec
  //    deploy/velero -- velero ...` fails with "executable file not found in $PATH", so the proof
  //    step never takes a backup.
  assert.match(job, /exec deploy\/velero -- \/velero backup create/, 'the CLI must be invoked as /velero');
  assert.doesNotMatch(job, /kubectl [^\n]*exec deploy\/velero -- velero /, 'bare `velero` is not on PATH in the server image');

  // 1b. The flag is `--labels` (a mapStringString). `--label` does not exist in 1.18.2, and because
  //     the create is piped into `sed` under `set -e`, the typo aborts the whole step with
  //     "An error occurred: unknown flag: --label" — no Backup is ever created, so the proof never
  //     happens. It hid behind the VSL gate above until that was fixed, then failed 3s later.
  assert.match(job, /--labels "fleet\.dev\/backup=preflight"/, 'velero backup create takes --labels, not --label');
  assert.doesNotMatch(job, /--label "/, 'there is no --label flag on velero backup create');
  assert.doesNotMatch(apply, /--label "/, 'the runbook must not carry the same unknown flag');

  // 2. Workload Identity needs ~minutes to propagate after the apply that creates the binding.
  //    The first run read the BSL phase once, saw Unavailable (getAccessToken 403), failed the
  //    job — and the same object was Available nine minutes later, unchanged.
  assert.match(
    job,
    /for _ in \$\(seq 1 40\); do\s*\n\s*PHASES="\$\(kubectl -n "\$VELERO_NAMESPACE" get backupstoragelocation -o json/,
    'the BSL check must poll the phase, not read once — and must poll the BSL alone',
  );
  assert.match(job, /never reached Available within 10 minutes/);

  // 3. The GCP plugin names a snapshot after the DISK (pvc-<uid>-<uuid>); the backup name only
  //    appears inside the snapshot's description JSON, and with features: "" the Backup records the
  //    COUNTS only — there is no status.volumeSnapshots map to read. So the description tag is the
  //    only join between a Backup and the disks it copied. `--filter="name~<stamp>"` matches nothing
  //    forever (the first live run proved it: 10 snapshots existed, the name filter listed none), and
  //    so does a jq on a field that is never set — both make the orphan assertion pass while blind.
  assert.doesNotMatch(job, /name~'\$\{STAMP\}'/, 'snapshot names never contain the backup name');
  assert.doesNotMatch(job, /\.status\.volumeSnapshots[^AC]/, 'the Backup reports no snapshot ID map in the native path');
  assert.match(
    job,
    /gcloud compute snapshots list --project "\$PROJECT_ID"[\s\S]{0,160}--filter="description~'\$\{STAMP\}'"/,
    'the reclaim list must be derived from the snapshot description tag',
  );
  assert.match(job, /but no compute snapshot carries/);

  // 4. `kubectl delete backup` removes the CR and LEAVES the snapshots and the tarball — only the
  //    CLI creates the DeleteBackupRequest that drives DeleteSnapshot.
  assert.doesNotMatch(job, /kubectl -n "\$VELERO_NAMESPACE" delete backup/, 'deletion must go through the velero CLI');
  assert.match(job, /\/velero backup delete "\$STAMP" --confirm/);

  // 5. A gate on changed != 0 alone means the proof backup can never be taken again once the
  //    plane converges — which is exactly when the evidence is needed.
  const preflightGate = /- name: Preflight the plane[\s\S]*?\n {8}if: ([\s\S]*?)\n {8}\w/.exec(job);
  assert.ok(preflightGate, 'the preflight step has no if: gate');
  assert.match(preflightGate[1], /needs\.changes\.outputs\.velero_preflight == 'true'/, 'an explicit preflight request must run even with a clean plan');
});

test('the preflight does not gate on a status velero never writes', () => {
  const start = deploy.indexOf('\n  velero_reconcile:');
  const next = /\n {2}[a-z_]+:/.exec(deploy.slice(start + 1));
  const job = deploy.slice(start, next ? start + 1 + next.index : undefined);

  // Velero 1.18.2 starts 17 controllers and none of them reconciles a VolumeSnapshotLocation, so
  // .status is never written: `kubectl get vsl` shows <none> PHASE forever. The gate used to demand
  // Available for it, and its own `// "Pending"` fallback rendered that silence as a state — then the
  // error text blamed the Workload Identity pair of a plane that had just snapshotted 10 disks.
  assert.doesNotMatch(job, /for kind in [^\n]*volumesnapshotlocation/, 'a VSL has no phase to wait for');
  assert.doesNotMatch(
    job,
    /get volumesnapshotlocation[\s\S]{0,200}status\.phase\s*\/\/\s*"Pending"/,
    'the missing status must not be presented as a Pending state',
  );

  // What CAN be seen about a VSL: that it exists, that the server registered the snapshotter it
  // names, and that its config keys are inside the plugin's allowlist. The third is the one that
  // matters — the plugin rejects an unknown key at backup time, so no object or release ever shows it.
  assert.match(job, /VSL="\$\(kubectl -n "\$VELERO_NAMESPACE" get volumesnapshotlocation -o json\)"/, 'the VSL must still be read and validated');
  assert.match(job, /\.items \| length/, 'an absent VSL must fail the preflight');
  assert.match(job, /\$2 == "VolumeSnapshotter"/, 'the registered VolumeSnapshotter rows are the snapshotter existence proof');
  assert.match(job, /grep -qx "\$PROVIDER" <<<"\$SNAP_PLUGINS"/, 'the VSL provider must match a registered snapshotter name exactly');
  for (const key of ['snapshotLocation', 'snapshotType', 'project', 'credentialsFile', 'volumeProject']) {
    assert.ok(job.includes(`"${key}"`), `the GCP VSL allowlist must name ${key}`);
  }
  assert.match(job, /provider=\$PROVIDER is not the gcp plugin|names provider=\$PROVIDER/, 'a provider that is not velero.io/gcp must be caught, not silently checked against GCP keys');

  // And the registry read must NOT come from the log stream. The `registering plugin` line the gate
  // used to grep is printed once, at process start; kubelet rotates the container log and `kubectl
  // logs` returns only the newest file, which velero's per-item backup chatter fills in hours.
  // Measured five hours after install: grep found 0 matches while `/velero plugin get` still listed
  // velero.io/gcp VolumeSnapshotter — a log-tail check is a timer, and it aborted the step before the
  // proof backup it exists to take.
  assert.doesNotMatch(job, /SNAP_PLUGINS="\$\(kubectl -n "\$VELERO_NAMESPACE" logs/, 'a log-tail grep cannot be a durable gate');
  assert.match(job, /SNAP_PLUGINS="\$\(kubectl -n "\$VELERO_NAMESPACE" exec deploy\/velero -- \/velero plugin get/, 'ask the running server for its plugin registry');
  assert.doesNotMatch(job, /logs deploy\/velero[^\n]*\|\s*grep/, 'a piped grep -q reports SIGPIPE under pipefail');
  assert.match(job, /\[ -z "\$SNAP_PLUGINS" \]/, 'an empty plugin list must be its own error, not a pass');

  // The runbook wrote the sentence the gate implemented (*both must read Available*), so the
  // correction belongs in APPLY.md as well — otherwise the next operator restores the gate.
  assert.match(apply, /A VSL never reads `Available`, and that is not a fault/);
  assert.doesNotMatch(apply, /BOTH must read Available/, 'the runbook must not demand a VSL phase');
  assert.match(apply, /until it proved itself a timer/, 'the runbook must say why check 2 left the logs');
  assert.match(apply, /\/velero plugin get \| awk/, 'the runbook must give the durable command');
  assert.match(apply, /exits \*\*141\*\*/, 'the pipefail + grep -q trap is documented');
});

test('the operator-summary step survives a list output and prints one claim per line', () => {
  const start = deploy.indexOf('\n  velero_reconcile:');
  const next = /\n {2}[a-z_]+:/.exec(deploy.slice(start + 1));
  const job = deploy.slice(start, next ? start + 1 + next.index : undefined);

  // `excluded_namespaces` is a list (and null when the plane is off). `terraform output -raw`
  // refuses non-primitives, so the step aborted the first run that reached it, after the preflight
  // had already succeeded — a green proof followed by a red job that teaches nothing.
  assert.match(mainTf, /excluded_namespaces = concat\(/, 'the output is a list, so -raw cannot print it');
  assert.doesNotMatch(job, /terraform output -raw excluded_namespaces/, 'a tuple output must not go through -raw');
  assert.match(job, /terraform output -json excluded_namespaces/, 'the list must be read as JSON');
  assert.match(job, /join\(" "\)/, 'and joined for one-line reading');
  assert.match(job, /== null then/, 'the velero_enabled=false null must be handled, not crash the step');

  // `terraform output -raw` writes no trailing newline, so piped seds concatenate the whole block:
  // the failing run printed `schedule object = velero-weekly-fullbucket = gs://…`.
  assert.match(job, /\{ terraform output -raw "\$1"; echo; \}/, 'each raw value needs its own newline');
  assert.doesNotMatch(job, /terraform output -raw [a-z_]+\s+\| sed/, 'a bare -raw | sed loses the line breaks');
});

test('the runbook keeps the two claims the code actually makes', () => {

  // skipImmediately true means applying never snapshots the whole cluster; README and
  // APPLY must not promise a first run the module refuses to schedule.
  assert.equal(tfDefault('backup_skip_immediately'), 'true');
  assert.match(apply, /backup_skip_immediately/);
  assert.match(readme, /velero-weekly-full/);
  // The node-agent is refused in two places (the values file and a precondition), and
  // native snapshots are the mechanism the reclaim path depends on.
  assert.match(veleroTf, /var\.deploy_node_agent == false/);
  assert.match(veleroTf, /features = ""/);
  assert.doesNotMatch(code(dir('values/velero/base.yaml')), /EnableCSI/);
  // Helm cannot see an IAM failure; every verify step exists because of that.
  assert.match(deploy, /volumeSnapshotsAttempted/);
  assert.match(deploy, /=Available/, 'the reconcile job must check the BSL PHASE, not mere presence');
  // The runbook's own commands must be runnable: same /velero path lesson as the CI step.
  assert.match(apply, /exec deploy\/velero -- \/velero backup create/, 'APPLY.md must use the in-image binary path');
  assert.doesNotMatch(apply, /kubectl [^\n]*exec deploy\/velero -- velero /, 'the runbook commands must use /velero');
  assert.doesNotMatch(apply, /kubectl -n "\$NAMESPACE" velero /, 'kubectl has no velero plugin here');
  // The doc must not teach the blind orphan check the first live run disproved (it may NAME the
  // bad filter while explaining why it is wrong, so pin the command form, not the substring).
  assert.doesNotMatch(apply, /snapshots list --filter="name~/, 'snapshot names never contain the backup name');
  // ...nor the snapshot map that the native path never writes (it may NAME the missing field while
  // explaining why it is absent, so pin the runnable form, as with the bad filter above).
  assert.doesNotMatch(apply, /\.status\.volumeSnapshots[ |]/, 'a native Backup records counts, never an iterable snapshot map');
  assert.match(apply, /--filter="description~/, 'the runbook must join a Backup to its snapshots by description');
});

test('the credentials reconciliation reads keys, and names the store that actually holds the data', () => {
  // APPLY.md §2 ran on the plane. Two things it must never go back to.
  // (1) Its own command used `KEYS:.data`, which prints the base64 of every Secret value into a
  //     temp file — a copy of every org credential, made by the command that claims to list keys.
  //     The repo's rule (litellm-cleanup.sh's secretsPolicy) is names and keys only.
  assert.doesNotMatch(apply, /custom-columns=[^\n]*\.data\b/, '§2 must not read Secret .data');
  assert.doesNotMatch(apply, /kubectl get secrets[^\n]*-o yaml/, 'nor a full-object dump');
  // (2) It used to say the counterpart is Secret Manager. It is a Firestore document, which no
  //     Velero configuration can back up — so the section has to point at the store instead of
  //     at a bucket that does not exist, and at the KMS fallback that makes "encrypted" nominal.
  assert.match(apply, /organizations\/\{org_id\}\/secrets\/vault/, 'names the vault doc');
  assert.match(apply, /Firestore/, 'names the store that actually holds the credentials');
  assert.match(apply, /InMemoryKms/, 'records that no Cloud KMS key exists on this plane');
  assert.match(apply, /POINT_IN_TIME_RECOVERY_DISABLED/, 'records the observed Firestore recovery state');
  // The defect §2 caught is fixed in code and named in the doc, so it cannot be re-lost.
  assert.match(apply, /excludedNamespaces/, 'the section reads the live exclusion list');
  assert.match(apply, /velero-repo-credentials|the release|own namespace/, 'names what the self-backup would have taken');
});

test('the restore drill documents the path that actually restores data', () => {
  // The drill was run on the plane (2026-12-09). Two things it disproved must stay disproved in
  // the runbook, and four things it hit must stay written down, because each one costs an hour of
  // "the backup is broken" when it is only the drill.
  assert.match(apply, /## 6\..*restore drill/, 'the drill section exists');
  // (1) `velero restore --namespace-mappings ... --include-resources persistentvolumeclaims`
  //     reported Completed and produced a claim bound by name to the LIVE PV: Pending forever.
  //     The runbook must say so rather than offer it as the drill.
  assert.match(apply, /Pending/, 'the in-place restore failure mode is documented');
  assert.match(apply, /fresh-cluster/, 'the scope of `velero restore` is stated where it can be found');
  // (2) the data path that works: gcloud disk --source-snapshot + a Retain static PV + volumeName.
  assert.match(apply, /gcloud compute disks create[\s\S]{0,200}--source-snapshot/);
  assert.match(apply, /persistentVolumeReclaimPolicy: Retain/, 'the drill disk must survive PVC deletion');
  assert.match(apply, /volumeName: drill-restored-pv/, 'static binding, so nothing provisions from the SC');
  // The four traps, each named by the exact string the operator sees.
  assert.match(apply, /parameters contains invalid option "data-source-type"/, 'the SC-parameter route is refused, with its error text');
  assert.match(apply, /SSD-TOTAL-GB-per-project-region/, 'the regional SSD quota that blocks a pd-balanced drill disk');
  assert.match(apply, /data directory .* has invalid permissions|has invalid permissions/, 'the fsGroup 2770 refusal');
  assert.match(apply, /postmaster\.pid/, 'the stale PID-1 lock file the snapshot carries');
  // And the proof lines that make the drill a drill.
  assert.match(apply, /automatic recovery in progress/, 'WAL crash recovery is the evidence');
  assert.match(apply, /redo done at/, 'recovery completed');
});
