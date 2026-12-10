'use strict';

// Contract test for the kagent platform root. Nothing here runs terraform, helm or kubectl:
// every assertion compares FILE TEXT to other FILE TEXT, because the ways this root can be
// wrong are names and numbers that two files must agree on and no compiler checks.
//
// The pairs with no compiler behind them:
//   * the two Helm values sources. Helm deep-merges maps and REPLACES lists, so a list key
//     written in base.yaml AND helm.tf is a key whose base.yaml entries silently vanish.
//   * the credential contract: one Secret Manager container with four keys, mirrored by CI into
//     four Kubernetes Secrets that the Job's secretKeyRef entries and the chart's two
//     SecretRefs name. A key spelled differently on either side is a Job that fails minutes
//     later, and a DSN mirror that uses `jq -r` carries a newline the driver rejects.
//   * the three places the namespace name is spelled (this root, terraform-observability's
//     guest scrape, the Cloud Run app root) plus the store seam: postgres_host must be
//     terraform-litellm's Service with the cluster domain removed, not a guessed host.
//   * the six objects README's table claims versus the six a plan actually creates, and the
//     eight CRDs CI waits for versus the API group the chart installs.
//   * the placement rule: this root creates no node pool, so a workload that tolerates the
//     gVisor taint would land model-adjacent on a pool that runs atelet.
//   * the exposure claim: README says this root fronts nothing, and
//     fleet-local/deploy/networkpolicy/kagent-controller.yaml is the file that states why.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '../..');
const KA_DIR = path.join('deploy', 'gcp', 'terraform-kagent');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const dir = (file) => read(KA_DIR, file);

// Source with the comment lines stripped. Every negative assertion here is about what the root
// DOES, and these files are deliberately prose-heavy: a header that says "no secret_version
// data source" would otherwise fail the test that forbids one.
const code = (source) => source.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

const variablesTf = dir('variables.tf');
const mainTf = dir('main.tf');
const namespacesTf = dir('namespaces.tf');
const secretsTf = dir('secrets.tf');
const storesTf = dir('stores.tf');
const helmTf = dir('helm.tf');
const outputsTf = dir('outputs.tf');
const versionsTf = dir('versions.tf');
const tfvars = dir('terraform.tfvars.example');
const apply = dir('APPLY.md');
const readme = dir('README.md');
const baseYaml = YAML.parse(dir(path.join('values', 'kagent', 'base.yaml')));
const allTf = [variablesTf, mainTf, namespacesTf, secretsTf, storesTf, helmTf, outputsTf, versionsTf].join('\n');
const allTfCode = code(allTf);

const deploy = read('.github', 'workflows', 'deploy.yml');
const s07 = read('fleet-local', 'scripts', 'setup', 's07-kagent.sh');
const gkeReadme = read('deploy', 'gcp', 'terraform-substrate-gke', 'README.md');
const gkeVariables = read('deploy', 'gcp', 'terraform-substrate-gke', 'variables.tf');
const obsVariables = read('deploy', 'gcp', 'terraform-observability', 'variables.tf');
const litellmStores = read('deploy', 'gcp', 'terraform-litellm', 'stores.tf');
const litellmVariables = read('deploy', 'gcp', 'terraform-litellm', 'variables.tf');
const appVariables = read('deploy', 'gcp', 'terraform', 'variables.tf');
const kagentNetpol = read('fleet-local', 'deploy', 'networkpolicy', 'kagent-controller.yaml');
const localValues = read('fleet-local', 'deploy', 'kagent', 'values-base.yaml');
const parityDoc = read('docs', 'KAGENT_LOCAL_TO_GKE.md');

// The job body, cut at the next top-level key so an assertion about "what the kagent job does"
// cannot be satisfied by a sentence in another job or in the header comment.
const jobStart = deploy.indexOf('\n  kagent_reconcile:');
assert.notEqual(jobStart, -1, 'kagent_reconcile is not a job in deploy.yml');
const jobNext = /\n {2}[a-z_]+:/.exec(deploy.slice(jobStart + 1));
const job = deploy.slice(jobStart, jobNext ? jobStart + 1 + jobNext.index : undefined);

function tfDefault(name) {
  const block = variablesTf.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`));
  assert.ok(block, `variable "${name}" is not declared in variables.tf`);
  const def = block[0].match(/default\s*=\s*("(?:[^"\n]*?)"|\[[^\]]*\]|[^"\n]+?)\s*$/m);
  if (!def) return undefined;
  return def[1].startsWith('"') ? def[1].slice(1, -1) : def[1].trim();
}

function tfvarsValue(name) {
  const line = tfvars.match(new RegExp(`^${name}\\s*=\\s*("[^"\n]*"|\\[[^#\n]*\\]|[^#\n]+?)(\\s*#.*)?$`, 'm'));
  assert.ok(line, `${name} is not restated in terraform.tfvars.example`);
  const raw = line[1].trim();
  return raw.startsWith('"') ? raw.slice(1, -1) : raw;
}

const variableNames = [...variablesTf.matchAll(/^variable "([a-z0-9_]+)" \{/gm)].map((m) => m[1]);

// --- inputs -------------------------------------------------------------------

test('every variable has a default restated verbatim in terraform.tfvars.example', () => {
  // The rule deploy/gcp/litellm-infra.test.js enforces for the roots beside this one. A default
  // that moves without the example file moving is a plan an operator cannot reproduce, and an
  // example that advertises a variable the module deleted is worse than no example.
  assert.ok(variableNames.length >= 35, `only ${variableNames.length} variables declared`);
  let withDefault = 0;
  for (const name of variableNames) {
    const block = variablesTf.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`))[0];
    if (!/\n\s*default\s*=/.test(block)) continue;
    withDefault += 1;
    assert.equal(
      tfvarsValue(name),
      tfDefault(name),
      `${name}: terraform.tfvars.example says ${tfvarsValue(name)}, the module default is ${tfDefault(name)}`,
    );
  }
  // project_id is the ONE variable with no default, so it is the one line an operator must edit.
  const noDefault = variableNames.filter((n) => !/\n\s*default\s*=/.test(variablesTf.match(new RegExp(`variable "${n}" \\{[\\s\\S]*?\\n\\}`))[0]));
  assert.deepEqual(noDefault, ['project_id'], 'exactly one input (project_id) should be required');
  assert.match(tfvars, /^project_id\s*=/m);
});

test('the module is dark by default, and no CI path turns it on implicitly', () => {
  assert.equal(tfDefault('kagent_enabled'), 'false');
  assert.equal(tfvarsValue('kagent_enabled'), 'false');
  assert.match(job, /KAGENT_ENABLED: \$\{\{ vars\.KAGENT_ENABLED \}\}/);
  // Every resource is gated, so `false` creates NOTHING rather than an empty namespace.
  for (const m of allTf.matchAll(/^resource "([a-z_0-9]+)" "([a-z_0-9]+)" \{/gm)) {
    const block = allTf.slice(m.index).match(new RegExp(`^\\}
`, 'm'));
    const body = allTf.slice(m.index, m.index + 900);
    assert.ok(
      /count\s*=\s*var\.kagent_enabled \? 1 : 0/.test(body) || /for_each\s*=\s*var\.kagent_enabled \?/.test(body),
      `${m[1]}.${m[2]} is not gated on var.kagent_enabled`,
    );
    assert.ok(block, `unterminated resource block near ${m[2]}`);
  }
});

// --- charts, images, posture ---------------------------------------------------

test('the OCI reference is composed the way the helm provider reads it', () => {
  // `<repository>/<chart>:<version>` — a chart name appended to the repository produces
  // oci://…/kagent/helm/kagent/kagent, which fails to pull with an error that reads like a
  // network problem.
  assert.equal(tfDefault('chart_repository'), 'oci://ghcr.io/kagent-dev/kagent/helm');
  assert.doesNotMatch(tfDefault('chart_repository'), /\/kagent(-crds)?$/, 'chart_repository must not end in a chart name');
  assert.match(variablesTf, /variable "chart_repository"[\s\S]*?validation/, 'the trailing-chart-name guard must be a validation');
  assert.match(helmTf, /repository = var\.chart_repository/);
  assert.match(helmTf, /name\s*=\s*var\.chart_name\s*\n\s*repository/);
  assert.match(helmTf, /chart\s*=\s*var\.crds_chart_name/);
  assert.match(helmTf, /chart\s*=\s*var\.chart_name/);
});

test('the chart pins are the versions fleet-local installs', () => {
  // s07-kagent.sh is the local oracle. Two literals for one chart is how a parity claim becomes
  // false without anything failing.
  assert.equal(tfDefault('chart_version'), '1.0.0');
  assert.equal(tfDefault('crds_chart_version'), '1.0.1');
  assert.match(s07, /--version 1\.0\.1[^\n]*\n?[^\n]*/);
  assert.match(s07, /helm[^\n]*kagent-crds[\s\S]{0,120}--version 1\.0\.1/);
  assert.match(s07, /helm[^\n]*(upgrade|install)[\s\S]{0,160}helm\/kagent[\s\S]{0,120}--version 1\.0\.0/);
  // And CI must not be able to shadow them with a repository variable: the pins are module-owned
  // so a plan cannot silently change a version (README, "The CI path").
  assert.doesNotMatch(job, /-var=chart_version/);
  assert.doesNotMatch(job, /-var=crds_chart_version/);
  assert.doesNotMatch(job, /vars\.KAGENT_CHART/);
});

test('the release posture is the fleet default, with one documented exception', () => {
  const helmCode = code(helmTf);
  for (const line of ['create_namespace  = false', 'atomic            = true', 'cleanup_on_fail   = true', 'wait              = true']) {
    assert.ok(helmTf.split('resource "helm_release" "kagent"')[1].includes(line) || helmTf.includes(line.replace(/\s+= /g, ' = ')), `parent release lost ${line}`);
  }
  // Counted on the stripped source: these names appear in the prose that explains the posture,
  // and a third `dependency_update = false` inside a comment is not a third release.
  assert.equal((helmCode.match(/create_namespace\s*=\s*false/g) || []).length, 2, 'both releases must refuse to own the namespace');
  assert.equal((helmCode.match(/atomic\s*=\s*true/g) || []).length, 2);
  assert.equal((helmCode.match(/cleanup_on_fail\s*=\s*true/g) || []).length, 2);
  assert.equal((helmCode.match(/max_history\s*=\s*5/g) || []).length, 2);
  assert.equal((helmCode.match(/force_update\s*=\s*false/g) || []).length, 2);
  assert.equal((helmCode.match(/dependency_update\s*=\s*false/g) || []).length, 2);
  // The exception: the migration budget. 900s is the fleet default, and the controller runs
  // migrations synchronously at startup against a store that may still be initializing.
  assert.match(helmTf, /timeout\s*=\s*900/);
  assert.match(helmTf, /timeout\s*=\s*1500/);
  assert.match(helmTf, /timeout = 1500\n\n\s*values/, 'the raised 1500s timeout must belong to the parent release, immediately above values');
  assert.match(s07, /--timeout 15m/, 'the 1500s must be the same arithmetic as the local --timeout 15m');
  // `set` blocks are the back door around a values file: forbidden fleet-wide.
  assert.doesNotMatch(code(helmTf), /^\s*set\s*\{/m);
});

test('the list keys live in exactly one of the two values sources', () => {
  for (const key of ['watchNamespaces', 'extraObjects', 'tolerations', 'podAllowVolumes', 'resources']) {
    const inTf = helmTf.includes(`${key} =`) || helmTf.includes(`${key}:`);
    const inBase = new RegExp(`^\\s*${key}:`, 'm').test(YAML.stringify(baseYaml));
    assert.ok(!(inTf && inBase), `${key} is a list/map key written in BOTH helm.tf and base.yaml — Helm replaces lists, so one side is silently dropped`);
  }
  assert.ok(helmTf.includes('watchNamespaces'), 'helm.tf must be the source of watchNamespaces (it is a variable)');
  assert.match(dir(path.join('values', 'kagent', 'base.yaml')), /^extraObjects: \[\]$/m);
  assert.doesNotMatch(code(helmTf), /extraObjects/, 'extraObjects is the operator-side list, so helm.tf must not write it');
});

// --- placement ---------------------------------------------------------------

test('the control plane selects the untainted pool and tolerates nothing', () => {
  assert.equal(tfDefault('node_pool_name'), 'substrate-system-node-pool');
  assert.equal(tfDefault('worker_node_pool_name'), 'substrate-worker-pool');
  assert.match(mainTf, /cloud\.google\.com\/gke-nodepool"\s*=\s*var\.node_pool_name/);
  assert.match(mainTf, /cloud\.google\.com\/gke-nodepool"\s*=\s*var\.worker_node_pool_name/);
  // This root creates no pool, so it declares no toleration: the substrate controller injects
  // the gVisor one onto worker pods, and a hand-written toleration on the CONTROL plane would
  // let model-adjacent pods schedule onto the pool that runs atelet.
  assert.doesNotMatch(code(mainTf), /tolerations/);
  assert.doesNotMatch(code(helmTf), /tolerations/);
  assert.doesNotMatch(YAML.stringify(baseYaml), /tolerations/);
  assert.doesNotMatch(code(allTf), /google_container_node_pool/, 'this root must not create a pool: terraform-substrate-gke owns both');
  // Every workload that lands on the control-plane pool gets the selector, from one local. The
  // tool-server key is quoted in the overlay (`"kagent-tools"`), so the quote is optional here.
  for (const key of ['controller', 'ui', 'kagent-tools']) {
    assert.match(helmTf, new RegExp(`"?${key.replace('-', '\\-')}"?\\s*=\\s*\\{[\\s\\S]{0,220}nodeSelector = local\\.control_plane_placement\\.nodeSelector`), `${key} lost its nodeSelector`);
  }
  assert.match(helmTf, /template = local\.worker_placement/);
});

test('the worker image is a full tagged reference and the parity doc records its provenance', () => {
  const image = tfDefault('worker_image');
  assert.match(image, /^ghcr\.io\/.+:[^:latest][^/]*$/, `worker_image is not a tagged reference: ${image}`);
  assert.doesNotMatch(image, /:latest$/);
  assert.match(variablesTf, /variable "worker_image"[\s\S]*?validation/, 'the untagged-image guard must be a validation');
  // fleet-local's kagent pool runs a DIFFERENT build of the same tag; docs §3 records why the
  // cloud follows the substrate install instead. The pin and the doc must not drift apart.
  assert.match(parityDoc, new RegExp(image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'docs/KAGENT_LOCAL_TO_GKE.md must name the pinned worker image');
});

// --- secrets and the credential contract -------------------------------------

test('no credential value enters state, HCL, or the rendered release', () => {
  assert.doesNotMatch(allTfCode, /google_secret_manager_secret_version/);
  assert.doesNotMatch(allTfCode, /random_password|random_string|bcrypt_hash/);
  assert.doesNotMatch(allTfCode, /postgresql:\/\//, 'a DSN literal in HCL is a credential in the plan output');
  assert.match(secretsTf, /google_secret_manager_secret\b/);
  assert.match(secretsTf, /for_each\s*=\s*var\.kagent_enabled \? local\.kagent_secret_ids : \{\}/);
  // The placeholder provider key is the one secret-shaped default, so it is guarded to stay a
  // placeholder rather than acquiring a real key by copy-paste.
  assert.match(variablesTf, /variable "provider_placeholder_key"[\s\S]*?validation/);
  assert.equal(tfDefault('provider_placeholder_key'), 'sk-kagent-placeholder');
});

test('the four container keys, the four mirrored Secrets, and the Job reads are one contract', () => {
  const credentialsLocal = mainTf.slice(mainTf.indexOf('credentials_keys = ['));
  const declared = [...credentialsLocal.slice(0, credentialsLocal.indexOf(']')).matchAll(/"([a-zA-Z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(declared, ['ownerPassword', 'readWritePassword', 'ownerConnectionString', 'readWriteConnectionString']);

  // CI's mirror loop must read exactly those keys out of exactly the container the module names.
  const mirrorStep = job.slice(job.indexOf('Phase 1a'), job.indexOf('Phase 1b'));
  for (const key of declared) {
    assert.ok(mirrorStep.includes(key), `kagent_reconcile no longer mirrors ${key}`);
  }
  assert.match(mirrorStep, /jq -j --arg k "\$key"/, 'the DSN mirror must use `jq -j`: -r appends a newline the driver rejects');
  assert.doesNotMatch(mirrorStep, /jq -r --arg k/, 'jq -r on a DSN is fleet-local T-15 (migration timeout on a healthy pod)');
  assert.match(deploy, /KA_CREDENTIALS_SECRET: \$\{\{ vars\.KAGENT_CREDENTIALS_SECRET_ID \|\| 'kagent-postgres-credentials' \}\}/);
  assert.equal(tfDefault('credentials_secret_id'), 'kagent-postgres-credentials', 'CI and the module must name one container');

  // The chart's two SecretRefs and the Job's refs must all be objects CI actually writes.
  assert.match(helmTf, /ownerConnectionStringSecretRef = \{\s*name = var\.owner_secret_name\s*key\s*=\s*"ownerConnectionString"/);
  assert.match(helmTf, /readWriteConnectionStringSecretRef = \{\s*name = var\.readwrite_secret_name\s*key\s*=\s*"readWriteConnectionString"/);
  for (const secret of ['kagent-postgres-owner', 'kagent-postgres-readwrite', 'shared-postgres-credentials']) {
    assert.ok(mirrorStep.includes(secret), `kagent_reconcile no longer writes ${secret}`);
  }
  assert.equal(tfDefault('owner_secret_name'), 'kagent-postgres-owner');
  assert.equal(tfDefault('readwrite_secret_name'), 'kagent-postgres-readwrite');
  // The Job reads the container-shaped Secret by var name, so a rename is a Job that CrashLoops.
  assert.match(storesTf, /name = var\.credentials_secret_id/);
  assert.match(storesTf, /name = "shared-postgres-credentials"/);
  assert.match(storesTf, /key\s*=\s*"postgres-password"/);
  assert.match(deploy, /KA_SHARED_PG_SECRET: fleet-postgres-password/);
});

test('the bootstrap Job reports the verdict CI reads, verbatim', () => {
  // Cross-file string equality: main.tf echoes it, deploy.yml greps for it. A reword on either
  // side makes the gate read a failure on a good install and a pass on nothing at all.
  const echo = mainTf.match(/echo \\"kagent db-init complete: ([^\\]+)\\/);
  assert.ok(echo, 'the Job completion line is not findable in main.tf');
  const claim = echo[1].trim();
  assert.match(job, new RegExp(`grep -q "both DSNs verified"`), 'the Phase 1c gate must grep the DSN verdict');
  assert.ok(claim.includes('both DSNs verified'), `the Job prints "${claim}", which does not contain the string CI greps`);
});

test('the bootstrap SQL is idempotent and never interpolates a credential into shell or SQL text', () => {
  const sql = mainTf.slice(mainTf.indexOf('db_init_sql = join('), mainTf.indexOf('db_init_script = join('));
  assert.match(sql, /format\('[^']*%I'/, 'identifiers must reach SQL through format(%I)');
  assert.match(sql, /format\('.*%L'/, 'the password must reach SQL through format(%L), not interpolation');
  assert.match(sql, /:'owner_password'/);
  assert.ok(!/\$\{/.test(sql), 'no Terraform interpolation inside the SQL body');
  assert.ok(!/OWNER_PASSWORD|READWRITE_PASSWORD/.test(sql.replace(/:'(owner|readwrite)_password'/g, '')), 'the SQL must reference psql variables, not env names');
  for (const stmt of ['CREATE ROLE %I LOGIN', 'ALTER ROLE %I LOGIN PASSWORD %L', 'CREATE DATABASE %I OWNER %I', 'CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I']) {
    assert.ok(sql.includes(stmt), `bootstrap SQL lost: ${stmt}`);
  }
  // The three default-privilege lines are the difference between a healthy controller and a 42501
  // on every runtime query (docs/SUBSTRATE_KAGENT_LOCAL.md §1b).
  assert.equal((sql.match(/ALTER DEFAULT PRIVILEGES/g) || []).length, 3, 'TABLES, SEQUENCES, FUNCTIONS');
  assert.ok((sql.match(/\\gexec/g) || []).length >= 10, '\\gexec is what keeps CREATE idempotent without a DO block');
  // And the DSN verification is the check fleet-local learned the hard way (T-15). The quotes are
  // backslash-escaped because this shell lives inside an HCL string.
  const script = mainTf.slice(mainTf.indexOf('db_init_script = join('));
  assert.match(script, /psql \\"\$OWNER_DSN\\"/);
  assert.match(script, /psql \\"\$READWRITE_DSN\\"/);
});

// --- the namespace label and the substrate seam -------------------------------

test('the namespace carries the label that admits the controller to the substrate API', () => {
  // No Helm release expresses this, and `create_namespace = false` is what stops a re-render
  // from recreating the object without it.
  assert.match(namespacesTf, /"ate\.dev\/api-access" = "true"/);
  // privileged, not the neighbours' baseline: the WorkerPool's ate-worker pods need
  // privileged-class securityContexts (hostPath, SYS_ADMIN/NET_RAW/NET_ADMIN, unconfined
  // apparmor/seccomp) and baseline refuses them silently and forever (namespaces.tf).
  assert.match(namespacesTf, /"pod-security\.kubernetes\.io\/enforce"\s*=\s*"privileged"/);
  assert.match(namespacesTf, /"pod-security\.kubernetes\.io\/audit"\s*=\s*"restricted"/);
  assert.match(namespacesTf, /"ai-fleet\.internal\/owner" = "deploy\/gcp\/terraform-kagent"/);
  assert.doesNotMatch(code(namespacesTf), /google_container_node_pool|toleration/);
});

test('the substrate endpoints are composed, never hardcoded to ate-system', () => {
  assert.equal(tfDefault('substrate_namespace'), 'ate-system');
  // The two TLS-dialed endpoints are the SHORT `.svc` form on purpose: the served
  // leaf at api.ate-system:443 carries exactly the DNS SAN `api.ate-system.svc`
  // (read live 2026-12-11), and an FQDN target passes TCP but fails grpc-go's
  // mandatory hostname verification on every retry — which presents as
  // `dial ate-api … context deadline exceeded`, not as a certificate error.
  // fleet-local's values-base.yaml dials the same form; this pins the parity.
  assert.match(mainTf, /substrate_api_endpoint = "dns:\/\/\/api\.\$\{var\.substrate_namespace\}\.svc:443"/);
  assert.match(mainTf, /substrate_router_url\s{2,}= "https:\/\/atenet-router\.\$\{var\.substrate_namespace\}\.svc:443"/);
  assert.match(mainTf, /substrate_jwt_issuer\s{2,}= "https:\/\/idp\.\$\{var\.substrate_namespace\}\.svc"/);
  // (anchored): the chart's own default issuer is the short form — an FQDN override
  // reproduces the x509 OIDC-discovery failure of 2026-12-11.
  assert.ok(!/substrate_jwt_issuer\s{2,}= "[^"]*svc\.\$\{var\.cluster_dns_domain\}"/.test(mainTf), 'idp issuer must not be the FQDN form');
  assert.match(localValues, /apiEndpoint: dns:\/\/\/api\.ate-system\.svc:443/);
  assert.match(localValues, /routerUrl: https:\/\/atenet-router\.ate-system\.svc:443/);
  assert.match(helmTf, /apiEndpoint    = local\.substrate_api_endpoint/);
  assert.match(helmTf, /routerUrl      = local\.substrate_router_url/);
  assert.match(helmTf, /actorJwtIssuer = local\.substrate_jwt_issuer/);
  // Slice on the raw source, then strip: a comment above `values` shifts every offset below it.
  const values = code(helmTf.slice(helmTf.indexOf('values = concat')));
  assert.ok(!/ate-system/.test(values), 'helm.tf values must not name a namespace directly');
  // The controller mounts the substrate podcerts: this cluster publishes all four signers as
  // live ClusterTrustBundles, which is what makes `true` defensible here and fleet-local's
  // postgres-client projection unnecessary.
  assert.equal(baseYaml.controller.substrateClientCertificate.enabled, true);
  assert.equal(baseYaml.database.postgres.clientCertificate.enabled, false, 'password auth: no podcert projection on the controller pod');
});

// --- the store seam ----------------------------------------------------------

test('postgres_host is terraform-litellm Service name minus the cluster domain', () => {
  const host = tfDefault('postgres_host');
  assert.equal(host, 'fleet-postgres.shared-stores.svc');
  const name = litellmVariables.match(/variable "postgres_name" \{[\s\S]*?default\s*=\s*"([^"]+)"/)[1];
  const ns = litellmVariables.match(/variable "shared_stores_namespace" \{[\s\S]*?default\s*=\s*"([^"]+)"/)[1];
  assert.match(litellmStores, /postgres_full_name = "\$\{var\.postgres_name\}\.\$\{var\.shared_stores_namespace\}\.svc\.cluster\.local"/);
  assert.equal(`${host}.${tfDefault('cluster_dns_domain')}`, `${name}.${ns}.svc.cluster.local`, 'the short DSN host and the FQDN litellm exports must be the same Service');
  assert.doesNotMatch(host, /ate-system/, 'NOT the substrate bundled store: its pg_hba admits substrate_* only');
  // The admin login must be the store's initdb superuser, or the Job reports role-does-not-exist.
  assert.equal(tfDefault('postgres_admin_user'), 'flexprice');
  assert.match(read('deploy', 'gcp', 'terraform-litellm', 'values', 'litellm', 'base.yaml'), /flexprice/);
});

// --- exposure and auth -------------------------------------------------------

test('this root fronts nothing, and the reason is the fleet-local policy it does not ship', () => {
  // A front is a resource or a manifest kind, so that is what is forbidden here. The word
  // "NetworkPolicy" itself appears in the precondition's error_message, which explains why this
  // root ships none — a bare word-match would fail on the sentence that states the intent.
  const forbidden = {
    'google_network_services_gateway': /google_network_services_gateway/,
    'google_dns_record_set': /google_dns_record_set/,
    'a LoadBalancer Service': /kubernetes_service\b[\s\S]{0,400}type\s*=\s*"LoadBalancer"/,
    'an Ingress/Gateway/HTTPRoute/BackendTLSPolicy/NetworkPolicy manifest': /kind\s*=\s*"(Ingress|Gateway|HTTPRoute|BackendTLSPolicy|NetworkPolicy)"/,
    'a kubernetes_* front resource': /resource "kubernetes_(ingress|ingress_v1|gateway|service|network_policy)/,
  };
  for (const [label, pattern] of Object.entries(forbidden)) {
    assert.ok(!pattern.test(allTfCode), `this root must not create ${label} (README, "Exposure")`);
  }
  assert.equal(baseYaml.ui.externalUrl, '');
  assert.equal(baseYaml['oauth2-proxy'].enabled, false, 'the local install fronts kagent with oauth2-proxy; this root does not');
  assert.match(allTfCode, /create_namespace\s*=\s*false/);
  // fleet-local contains :8083 with a NetworkPolicy whose header states the hazard. This root
  // ships no such policy, so it must ship no address either. Nothing in this repository tests the
  // kagent front decision, so the pin here is that the prose and the policy it cites have not
  // drifted apart.
  assert.match(kagentNetpol, /WITHOUT verifying its signature/);
  assert.match(readme, /WITHOUT verifying its signature/);
  assert.match(readme, /kagent-controller\.yaml/);
  assert.match(parityDoc, /WITHOUT verifying its signature/, 'the parity doc carries the same verbatim quote');
});

test('the auth posture is the recorded insecure default, with the refusal kept honest', () => {
  assert.equal(tfDefault('auth_mode'), 'insecure');
  assert.equal(tfDefault('auth_mode_acknowledged'), 'false');
  assert.match(helmTf, /condition\s*=\s*var\.auth_mode != "trusted-proxy" \|\| var\.auth_mode_acknowledged/);
  // The two residual risks README names must be present as text, because they are the reason a
  // reader cannot mistake `insecure` + "internal only" for a closed question.
  assert.match(readme, /substrate-credentials/);
  assert.match(readme, /watch_namespaces/);
  assert.match(readme, /No NetworkPolicy of its own/);
  assert.equal(tfDefault('watch_namespaces'), '[]');
  assert.match(outputsTf, /Consider var\.watch_namespaces/);
});

// --- cross-root name equality ------------------------------------------------

test('three roots and one Deployment say the same namespace', () => {
  assert.equal(tfDefault('namespace'), 'kagent');
  assert.equal(obsVariables.match(/variable "kagent_namespace" \{[\s\S]*?default\s*=\s*"([^"]+)"/)[1], 'kagent', 'terraform-observability scrapes kagent-ui by this name');
  assert.equal(appVariables.match(/variable "kagent_namespace" \{[\s\S]*?default\s*=\s*"([^"]+)"/)[1], 'kagent', 'the Cloud Run app root defaults KAGENT_NAMESPACE here');
  assert.match(deploy, /KA_NAMESPACE: \$\{\{ vars\.KAGENT_NAMESPACE \|\| 'kagent' \}\}/);
  // terraform-substrate-gke has NO kagent_namespace variable: its seam is a comma list whose
  // default is empty, so the namespace only reaches kagent_rbac.tf when an operator adds it.
  assert.doesNotMatch(gkeVariables, /variable "kagent_namespace"/);
  assert.match(gkeVariables, /variable "kagent_publisher_namespaces" \{[\s\S]*?default\s*=\s*""/);
  assert.match(outputsTf, /kagent_publisher_namespaces/, 'outputs must name the real seam, not a variable that does not exist');
  assert.match(readme, /kagent_publisher_namespaces|per-tenant/i, 'README must describe where the publish Roles actually bind');
});

test('the substrate-gke objection this root exists to answer is still quoted correctly', () => {
  // ../terraform-substrate-gke/README.md:232-239 says a Terraform owner for the kagent releases
  // "would fight helm upgrade on every reconcile". versions.tf answers it; if that README changes
  // its mind, this root's justification has to change too.
  assert.match(gkeReadme, /would fight `helm upgrade` on every reconcile/);
  assert.match(versionsTf, /helm upgrade|only owner/i);
});

// --- state and CI wiring -----------------------------------------------------

test('the state prefix CI uses is the one versions.tf documents', () => {
  assert.match(versionsTf, /backend "gcs" \{\}/);
  assert.match(versionsTf, /prefix=substrate\/kagent/);
  assert.match(deploy, /KA_TF_STATE_PREFIX: substrate\/kagent/);
  assert.match(deploy, /KA_TF_DIR: deploy\/gcp\/terraform-kagent/);
  assert.match(deploy, /-backend-config="prefix=\$KA_TF_STATE_PREFIX"/);
});

test('the k8s-side providers dial the cluster read, not an ambient kubeconfig', () => {
  // An unconfigured kubernetes provider falls back to its schema default host
  // http://localhost, so a runner without KUBE_CONFIG_PATH exported fails with
  // `dial tcp [::1]:80` at the first targeted apply. That is exactly how the
  // first kagent_reconcile run died (Phase 1a, 2026-12-11); the manual install
  // had hidden it because the operator's shell exported KUBE_CONFIG_PATH.
  // terraform-velero/main.tf:156-176 is the pattern this root now repeats.
  for (const providerName of ['kubernetes', 'helm', 'kubectl']) {
    assert.match(mainTf, new RegExp(`provider "${providerName}" [\\s\\S]*?host\\s+= local\\.cluster_host`),
      `provider "${providerName}" is not wired to the cluster read`);
  }
  assert.match(mainTf, /provider "kubectl"[\s\S]*?load_config_file\s+= false/);
  // The gate the disabled plan depends on: no k8s resource means the provider is
  // never instantiated, so the empty-string locals are inert, not an error.
  assert.match(mainTf, /cluster_host\s+= var\.kagent_enabled \? "https:\/\/\$\{data\.google_container_cluster\.substrate\[0\]\.endpoint\}" : ""/);
});

test('kagent_reconcile is path-filtered, ordered behind the shared Postgres, and never a schedule', () => {
  assert.match(deploy, /kagent:\s+\['deploy\/gcp\/terraform-kagent\/\*\*'/);
  const runKa = deploy.match(/run_ka=false\n\s*if ([^\n]+)/);
  assert.ok(runKa, 'run_ka is not initialised to false in the changes job');
  assert.doesNotMatch(runKa[1], /FORCE_ALL/, 'deploy_all must not imply a kagent reconcile');
  assert.match(job, /needs: \[changes, litellm_reconcile\]/, 'the shared store is created by terraform-litellm (APPLY.md §0.3)');
  assert.match(job, /group: kagent-reconcile/);
  // The publisher-RBAC seam this root's docs keep pointing at: gke_reconcile composes
  // kagent_publisher_namespaces from SUBSTRATE_ATESPACE_BY_ORG plus a repository variable, so the
  // namespace name is an operator input over there and not something terraform-kagent can export.
  assert.match(deploy, /KAGENT_PUBLISHER_NAMESPACES: \$\{\{ vars\.KAGENT_PUBLISHER_NAMESPACES \}\}/);
  assert.match(deploy, /KAGENT_SPACES="\$\(printf '%s,%s' "\$\{SUBSTRATE_ATESPACE_BY_ORG:-\}" "\$\{KAGENT_PUBLISHER_NAMESPACES:-\}"/);
  assert.match(deploy, /-var="kagent_publisher_namespaces=\$KAGENT_SPACES"/);
  assert.match(deploy, /^ {2}kagent_reconcile:\n {4}needs:/m);
  assert.doesNotMatch(job, /cron:|schedule:/, 'a reconcile that installs a platform must not be scheduled');
  for (const input of ['kagent_reconcile', 'kagent_plan_only', 'kagent_allow_destroy']) {
    assert.ok(deploy.includes(`      ${input}:`), `${input} is not a workflow_dispatch input`);
  }
});

test('the two-phase ordering CI applies is the ordering APPLY.md documents', () => {
  const order = ['Phase 1a', 'Phase 1b', 'Phase 1c', 'Plan', 'Apply'];
  let at = -1;
  for (const step of order) {
    const next = job.indexOf(step, at + 1);
    assert.ok(next > at, `kagent_reconcile must run ${step} after ${order[order.indexOf(step) - 1] || 'nothing'}`);
    at = next;
  }
  assert.match(job, /-target=kubernetes_namespace_v1\.kagent/);
  assert.match(job, /-target=helm_release\.kagent_crds/);
  assert.match(job, /-target=kubectl_manifest\.db_init_job/);
  // `wait = true` does not gate on Job Complete — the provider accepts an active
  // Job (measured on the first CI run, 2026-12-11: apply returned ~5s after
  // create, the pod needed ~20 more, and the verdict grep failed on a healthy
  // bootstrap). The explicit condition wait must stay before the log read.
  assert.match(job, /kubectl -n "\$KA_NAMESPACE" wait --for=condition=complete --timeout=600s "job\/\$JOB"/);
  assert.match(storesTf, /wait = true/);
  assert.match(apply, /kubectl -n kagent wait --for=condition=complete --timeout=600s "job\/\$JOB"/);
  assert.match(helmTf, /depends_on = \[\n\s*helm_release\.kagent_crds,\n\s*kubectl_manifest\.db_init_job,\n\s*\]/);
  assert.match(apply, /^## 4\. /m);
});

test('CI waits for all eight CRDs and spells the API group correctly', () => {
  const wait = job.match(/wait --for=condition=Established[\s\S]*?kagent\.dev/);
  assert.ok(wait, 'no CRD Established wait step');
  const names = [...job.matchAll(/crd\/([a-z]+\.api\.kagent\.dev)/g)].map((m) => m[1]);
  assert.equal(names.length, 8, `expected eight CRDs, found ${names.length}: ${names.join(' ')}`);
  // An `api.kagent.org` typo kills the job AFTER one of two releases is installed, which is the
  // worst possible place to discover it (APPLY.md §4 records the observability precedent).
  assert.doesNotMatch(code(job), /kagent\.org/, 'a wait step must name api.kagent.dev, not api.kagent.org');
  for (const crd of ['agents', 'agenttemplates', 'egresspolicies', 'harnesses', 'modelconfigs', 'modelproviderconfigs', 'remotemcpservers', 'sandboxtemplates']) {
    assert.ok(names.includes(`${crd}.api.kagent.dev`), `the wait step omits ${crd}.api.kagent.dev`);
  }
  assert.match(readme, /eight `api\.kagent\.dev` CRDs/);
});

test('CI re-asserts the label HCL cannot own, and prints what it did not do', () => {
  assert.match(job, /label remotemcpserver kagent-api[\s\S]{0,60}kagent\.dev\/discovery=disabled --overwrite/);
  assert.match(s07, /label remotemcpserver kagent-api kagent\.dev\/discovery=disabled --overwrite/);
  assert.match(outputsTf, /kubectl -n \$\{var\.namespace\} label remotemcpserver \$\{local\.remote_mcp_resource\} kagent\.dev\/discovery=disabled --overwrite/);
  assert.match(readme, /s07-kagent\.sh:129-137/);
  // Complex outputs go through -json + jq: `terraform output -raw` refuses a list, and the
  // velero job learned that mid-step.
  assert.match(job, /terraform output -json not_declarative/);
  assert.doesNotMatch(job, /output -raw not_declarative/);
  assert.match(job, /rollout status deploy\/kagent-controller/);
  assert.match(job, /rollout status deploy\/kagent-ui/);
});

test('the Job spec is the litellm precedent, and the db_init image is the store-majority one', () => {
  assert.equal(tfDefault('db_init_image'), 'postgres:15.3');
  assert.match(storesTf, /runAsUser\s*=\s*1000/);
  assert.match(storesTf, /fsGroup\s*=\s*1000/);
  assert.match(storesTf, /readOnlyRootFilesystem\s*=\s*true/);
  assert.match(storesTf, /drop = \["ALL"\]/);
  assert.match(storesTf, /backoffLimit\s*=\s*10/);
  assert.match(storesTf, /wait\s*=\s*true/);
  // The name is content-hashed, so a SQL edit re-creates the Job instead of leaving a completed
  // one that Terraform reports as "no change".
  assert.match(mainTf, /db_init_job_name\s*=\s*"kagent-db-init-\$\{local\.db_init_hash\}"/);
  assert.match(mainTf, /substr\(sha256\(join\("\\n", \[[\s\S]*?\]\)\), 0, 8\)/);
  const hashed = mainTf.match(/substr\(sha256\(join\("\\n", \[([\s\S]*?)\]\)\), 0, 8\)/)[1];
  assert.ok(!/OWNER_PASSWORD|READWRITE_PASSWORD|owner_password/.test(hashed), 'the hash must never include a secret value');
});

// --- docs contract -----------------------------------------------------------

test('every APPLY.md section a file cites actually exists', () => {
  const headings = new Set([...apply.matchAll(/^## (\d+)\./gm)].map((m) => m[1]));
  const sources = {
    'main.tf': mainTf, 'variables.tf': variablesTf, 'helm.tf': helmTf, 'stores.tf': storesTf,
    'namespaces.tf': namespacesTf, 'secrets.tf': secretsTf, 'outputs.tf': outputsTf,
    'versions.tf': versionsTf, 'README.md': readme, 'base.yaml': dir(path.join('values', 'kagent', 'base.yaml')),
    'terraform.tfvars.example': tfvars, 'deploy.yml kagent job': job,
  };
  for (const [file, source] of Object.entries(sources)) {
    for (const m of source.matchAll(/APPLY\.md §(\d+)/g)) {
      assert.ok(headings.has(m[1]), `${file} cites APPLY.md §${m[1]}, which is not a heading in APPLY.md`);
    }
  }
  // §0 through §10 exist, and the ordering chain in §1 is the one the CI job implements.
  for (const n of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']) {
    assert.ok(headings.has(n), `APPLY.md lost section ${n}`);
  }
  assert.match(apply, /terraform-litellm[\s\S]{0,80}terraform-kagent/);
});

test('the parity doc exists and answers the section numbers this root cites', () => {
  const headings = new Set([...parityDoc.matchAll(/^## (\d+)/gm)].map((m) => m[1]));
  for (const m of (readme + tfvars + dir(path.join('values', 'kagent', 'base.yaml')) + mainTf + variablesTf).matchAll(/KAGENT_LOCAL_TO_GKE\.md[^\n]{0,12}§(\d+)/g)) {
    assert.ok(headings.has(m[1]), `the root cites docs/KAGENT_LOCAL_TO_GKE.md §${m[1]}, which is not a section there`);
  }
  // §6 is the verification record: it must say plainly that this root has not been applied.
  assert.match(parityDoc, /never been applied|never applied|NOT verified/i);
});

test('every relative path the docs and HCL cite resolves', () => {
  // A `../../docs/...` from deploy/gcp/terraform-kagent/ is deploy/docs/... — a link that points
  // at nothing reads as a citation and is only checked by someone trying to follow it. Line-number
  // suffixes (`:12-34`) are stripped; the file itself must exist.
  const sources = {
    'README.md': [readme, KA_DIR],
    'APPLY.md': [apply, KA_DIR],
    'terraform.tfvars.example': [tfvars, KA_DIR],
    'values/kagent/base.yaml': [dir(path.join('values', 'kagent', 'base.yaml')), KA_DIR],
    // The parity doc writes its sibling-root paths in the frame of the root it documents
    // (`../terraform-substrate-gke/...`), which is how every file in that directory refers
    // to the neighbours; resolve it the same way rather than from docs/.
    'docs/KAGENT_LOCAL_TO_GKE.md': [parityDoc, KA_DIR],
  };
  for (const f of ['main.tf', 'variables.tf', 'helm.tf', 'stores.tf', 'secrets.tf', 'namespaces.tf', 'outputs.tf', 'versions.tf']) {
    sources[f] = [dir(f), KA_DIR];
  }
  const FILENAME = /\.(md|tf|tfvars|yaml|yml|js|sh|sql|json|lock)$/;
  for (const [file, [source, sourceDir]] of Object.entries(sources)) {
    for (const m of source.matchAll(/(?:\.\.\/)+[A-Za-z0-9_./-]+/g)) {
      const target = m[0].replace(/:[0-9]+(?:-[0-9]+)?$/, '').replace(/[).,`"]+$/, '');
      if (!target.includes('/') || !FILENAME.test(target)) continue;
      assert.ok(
        fs.existsSync(path.resolve(ROOT, sourceDir, target)),
        `${file} cites ${m[0]}, which does not resolve from ${sourceDir}/`,
      );
    }
  }
});

test('the line-numbered cites in other files still point where this root says they do', () => {
  // These are the cites with nothing behind them: a doc edit two hundred lines earlier shifts
  // `GCP_DEPLOY.md:540-544` into an unrelated paragraph, and the citation still reads as proof.
  // Check the window, not just the file.
  const lines = (text) => text.split('\n');
  const gcpDeploy = lines(read('docs', 'GCP_DEPLOY.md'));
  const window = (src, a, b) => src.slice(a - 1, b).join('\n');
  // The section's own bounds, computed rather than hardcoded: a cite that lands outside them after
  // an edit two hundred lines earlier is the drift this test exists to catch.
  const sectionStart = gcpDeploy.findIndex((l) => /^## Kagent runtime backend/.test(l)) + 1;
  const sectionEnd = sectionStart + gcpDeploy.slice(sectionStart).findIndex((l) => /^## /.test(l));
  assert.equal(sectionStart, 453, 'docs/GCP_DEPLOY.md:453 must stay the kagent section heading');
  for (const m of (readme + apply + outputsTf + variablesTf + tfvars + parityDoc + job).matchAll(/GCP_DEPLOY\.md:(\d+)(?:-(\d+))?/g)) {
    const from = Number(m[1]);
    const to = Number(m[2] || m[1]);
    assert.ok(from >= sectionStart && to <= sectionEnd, `a file cites docs/GCP_DEPLOY.md:${from}-${to}, outside the kagent section (${sectionStart}-${sectionEnd})`);
    assert.match(window(gcpDeploy, from, to), /kagent|publisher|Roles|destroy/i, `docs/GCP_DEPLOY.md:${from}-${to} no longer says what the citation claims`);
  }
  const gkeReadmeLines = lines(gkeReadme);
  assert.match(window(gkeReadmeLines, 232, 239), /would fight `helm upgrade` on every reconcile/, '../terraform-substrate-gke/README.md:232-239 is the objection this root answers');
  const deployLines = lines(deploy);
  // Anchor positions, not just window contents. #523 inserted 17 lines above both of these blocks,
  // and the window assertions here were the only thing that noticed — while the two prose cites of
  // the same ranges (terraform-kagent/outputs.tf, terraform-kagent/versions.tf) went silently stale,
  // because nothing compared them to the file. A failure below prints the line it found and names the
  // prose file to re-point, so the fix is mechanical instead of a hunt.
  const anchor = (re, what) => {
    const at = deployLines.findIndex((l) => re.test(l)) + 1;
    assert.ok(at > 0, `deploy.yml no longer contains ${what}`);
    return at;
  };
  const pubAt = anchor(/-var="kagent_publisher_namespaces=\$KAGENT_SPACES"/, 'the publisher-list composition');
  assert.ok(pubAt >= 1540 && pubAt <= 1543, `the publisher-list composition is now deploy.yml:${pubAt}, outside 1540-1543 — update this window and the cite in terraform-kagent/outputs.tf`);
  // Three jobs carry a step with this exact name, so search inside `gke_reconcile:` rather than
  // taking the first match in the file — the cite is about that job's gate.
  const jobOffset = deployLines.findIndex((l) => /^ {2}gke_reconcile:$/.test(l));
  assert.ok(jobOffset > 0, 'deploy.yml no longer declares the gke_reconcile job');
  const gateAt = deployLines.slice(jobOffset).findIndex((l) => /^\s*- name: Block a destroying apply\s*$/.test(l)) + 1 + jobOffset;
  assert.ok(gateAt > jobOffset, 'the gke_reconcile job no longer has a destroy gate step');
  assert.ok(gateAt >= 1594 && gateAt <= 1607, `the gke_reconcile destroy gate is now deploy.yml:${gateAt}, outside 1594-1607 — update this window and the cite in terraform-kagent/versions.tf`);
  const obsLines = lines(obsVariables);
  assert.match(window(obsLines, 336, 340), /variable "kagent_namespace"/, 'terraform-observability/variables.tf:336-340 must stay that variable');
});

test('README claims match the objects the root declares', () => {
  const resources = [...allTf.matchAll(/^resource "([a-z_0-9]+)" "([a-z_0-9]+)"/gm)].map((m) => `${m[1]}.${m[2]}`);
  assert.equal(resources.length, 6, `expected six resources, found ${resources.length}: ${resources.join(', ')}`);
  for (const r of resources) assert.ok(readme.includes(r) || readme.includes(r.replace(/\[\d\]$/, '')), `README does not mention ${r}`);
  // The six are exactly the objects APPLY.md §4 and the plan produce.
  for (const r of ['kubernetes_namespace_v1.kagent', 'helm_release.kagent_crds', 'helm_release.kagent', 'kubectl_manifest.db_init_config', 'kubectl_manifest.db_init_job', 'google_secret_manager_secret.kagent']) {
    assert.ok(resources.includes(r), `the root no longer declares ${r}`);
  }
  assert.match(readme, /`kagent_reconcile`|kagent_reconcile/);
  // The honesty row: the README must keep stating the hand-apply origin (2026-12-11),
  // the blockers it converged through, and that the CI job has since gone green —
  // a claim stated, not implied.
  assert.match(readme, /Applied and converged by hand/);
  assert.match(readme, /`kagent_reconcile` CI job went green/);
});
