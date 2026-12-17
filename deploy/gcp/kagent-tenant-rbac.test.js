'use strict';

// Contract for the workflow-publishing RBAC in the substrate GKE root.
//
// This is the one deploy surface that fails silently. A missing grant does not stop a
// deploy, a plan, or a publish request: the designer shows the node, the operator presses
// Publish, and the API answers 403 Forbidden from Kubernetes — which reads like a broken
// CRD install rather than "terraform never gave this namespace's publisher the verbs".
// So the file is checked against the code that issues the calls, not against itself: the
// resource list comes from the adapter's PLURALS table, the verbs from the HTTP methods it
// actually sends, and the ConfigMap rule from the object renderAgentCrd emits beside the
// Agent. Add a kind to the adapter without a grant and this fails here instead of in a
// tenant's cluster.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const GKE_DIR = path.join('deploy', 'gcp', 'terraform-substrate-gke');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const rbac = read(GKE_DIR, 'kagent_rbac.tf');
const variables = read(GKE_DIR, 'variables.tf');
const outputs = read(GKE_DIR, 'outputs.tf');
const namespaces = read(GKE_DIR, 'namespaces.tf');
const substrate = read(GKE_DIR, 'substrate.tf');
const kagentJs = read('packages', 'shared-core', 'src', 'agent', 'kagent.js');
const materializeJs = read('packages', 'shared-core', 'src', 'workflow', 'materialize.js');
const deployYaml = read('.github', 'workflows', 'deploy.yml');

/** The `resources: [...]` / `verbs: [...]` lists inside one apiGroups rule. */
function rule(source, apiGroup) {
  // The literal dot in "api.kagent.dev" is the only metacharacter an apiGroup contains.
  const group = apiGroup.split('.').join('\\.');
  const block = source.match(new RegExp(
    `- apiGroups: \\["${group}"\\][\\s\\S]*?verbs: \\[([^\\]]*)\\]`,
  ));
  assert.ok(block, `no rule for apiGroup "${apiGroup}" in the Role`);
  const resources = [...block[0].matchAll(/resources: \[([^\]]*)\]/g)]
    .flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  const verbs = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  return { resources, verbs };
}

/** One job's text from deploy.yml, so an assertion cannot pass on another job's line. */
function jobSource(jobId) {
  const start = deployYaml.indexOf(`\n  ${jobId}:`);
  assert.ok(start >= 0, `job "${jobId}" is not in .github/workflows/deploy.yml`);
  const body = deployYaml.slice(start + 1);
  // Job ids are the only lines indented by exactly two spaces, so the next one ends
  // this job's text. (A job's own keys sit at four.)
  const next = body.slice(1).match(/\n {2}[a-z0-9_]+:/);
  return next ? body.slice(0, next.index + 1) : body;
}

/** The plural the adapter maps each kind to — its only REST surface. */
function adapterPlurals() {
  const block = kagentJs.match(/const PLURALS = Object\.freeze\(\{([\s\S]*?)\}\);/);
  assert.ok(block, 'kagent.js no longer declares the PLURALS table');
  return Object.fromEntries(
    [...block[1].matchAll(/(\w+):\s*'([^']+)'/g)].map(([, kind, plural]) => [kind, plural]),
  );
}

test('the grant covers every collection the kagent adapter can address', () => {
  const crd = rule(rbac, 'api.kagent.dev');
  const plural = adapterPlurals();
  for (const [kind, pluralName] of Object.entries(plural)) {
    assert.ok(crd.resources.includes(pluralName),
      `the adapter can address "${kind}" at ${pluralName}, but the Role does not grant it`);
  }
  // The other direction matters as much: a resource nobody can name is a standing
  // permission with no caller, and it will outlive the kind that motivated it.
  for (const granted of crd.resources) {
    assert.ok(Object.values(plural).includes(granted),
      `the Role grants "${granted}", which the adapter has no path for`);
  }
  // Every kind the materializer renders must be reachable, or a project's lane
  // materializes half and reports success for the objects it did write.
  const known = new Set(Object.keys(plural).map((kind) => kind.toLowerCase()));
  for (const [, kind] of materializeJs.matchAll(/kind: '([A-Za-z]+)'/g)) {
    assert.ok(known.has(kind.toLowerCase()) || kind === 'ConfigMap',
      `materialize.js renders a ${kind} that the adapter's PLURALS table cannot name`);
  }
});

test('verbs match the HTTP methods the client sends, on both rules', () => {
  const methods = [...kagentJs.matchAll(/request\(\s*'(GET|POST|PUT|PATCH|DELETE)'/g)].map((m) => m[1]);
  const expected = new Set();
  if (methods.includes('GET')) expected.add('get').add('list');
  if (methods.includes('POST')) expected.add('create');
  if (methods.includes('PUT')) expected.add('update');
  if (methods.includes('PATCH')) expected.add('patch');
  if (methods.includes('DELETE')) expected.add('delete');
  assert.ok(expected.size >= 5, 'expected the adapter to read, create, replace and delete');
  for (const apiGroup of ['api.kagent.dev', '']) {
    const { verbs } = rule(rbac, apiGroup);
    for (const verb of expected) {
      assert.ok(verbs.includes(verb), `the ${apiGroup || 'core'} rule is missing verb "${verb}"`);
    }
  }
});

test('the prompt ConfigMap is granted, because every Agent references one', () => {
  assert.match(kagentJs, /kind: 'ConfigMap'/, 'renderAgentCrd no longer emits a prompt ConfigMap');
  assert.match(materializeJs, /configMap/, 'the materializer no longer writes per-node prompt ConfigMaps');
  const core = rule(rbac, '');
  assert.deepEqual(core.resources, ['configmaps'],
    'the core-group rule should name configmaps only — pods, secrets and serviceaccounts stay ungranted');
  // Both rules belong to the SAME Role: two objects would mean two bindings, and a
  // publish that applies an Agent but cannot write its ConfigMap fails as a node
  // stuck on ResolvedRefs rather than a missing grant.
  const role = rbac.slice(
    rbac.indexOf('resource "kubectl_manifest" "kagent_publisher_role"'),
    rbac.indexOf('resource "kubectl_manifest" "kagent_publisher_role_binding"'),
  );
  assert.equal((role.match(/- apiGroups:/g) || []).length, 2, 'the Role must carry both the CRD rule and the ConfigMap rule');
});

test('one Role per tenant namespace, and nothing cluster-wide', () => {
  // The switch lives in ONE local that both objects fan over, so a publish can never
  // apply an Agent into a namespace whose RoleBinding was skipped (and vice versa).
  assert.match(rbac, /kagent_grant_spaces = var\.kagent_enabled \? merge\(/,
    'the grant set must be gated by kagent_enabled in a single local');
  assert.equal((rbac.match(/for_each = local\.kagent_grant_spaces/g) || []).length, 2,
    'both the Role and the RoleBinding must fan over the same computed set');
  assert.doesNotMatch(rbac, /for_each = var\.kagent_enabled \? local\.tenants/,
    'local.tenants alone misses every atespace the provisioner settles at login');
  assert.match(namespaces, /locals \{\s*tenants = \{ for org_id, atespace in var\.tenant_bindings : atespace => org_id \}/,
    'local.tenants is no longer atespace -> org, so the Role namespace and the org label disagree');
  assert.match(rbac, /namespace: \$\{each\.key\}/);
  assert.match(rbac, /depends_on = \[kubernetes_namespace_v1\.tenants\]/,
    'the Role must be applied after the namespace it lives in');
  // A ClusterRole would let one tenant's publisher identity reach every other
  // tenant's atespace, which is the whole point of the namespace boundary.
  assert.doesNotMatch(rbac, /kind: ClusterRole/, 'the publish grant must stay namespaced');
  // The prose explains why the key is absent; the grant itself must not carry it.
  assert.doesNotMatch(rbac, /resourceNames:/,
    'project prefixes are hashed at runtime, so an explicit name list cannot be rendered — do not fake one');
  assert.doesNotMatch(rbac, /apiVersionGroups|namespace\.metadata/, 'the grant must not reach the namespace object itself');
});

test('the subject is the federated user, and the binding names the local Role', () => {
  const binding = rbac.slice(rbac.indexOf('resource "kubectl_manifest" "kagent_publisher_role_binding"'));
  assert.match(binding, /kind: RoleBinding/);
  assert.match(binding, /name: \$\{local\.kagent_publisher_user\}/);
  // A `serviceAccount:` subject names a Kubernetes-native SA in the binding's own
  // namespace and matches a WIF identity not at all — the plan still looks right.
  assert.doesNotMatch(binding, /kind: ServiceAccount/);
  assert.match(binding, /roleRef:[\s\S]*kind: Role\b/);
  assert.match(rbac, /kagent_publisher_user = var\.kagent_publisher_user != "" \? var\.kagent_publisher_user : local\.substrate_token_creator_user/,
    'the derived identity must be the one the substrate workflow already federates as');
  assert.match(substrate, /substrate_token_creator_user = /,
    'local.substrate_token_creator_user is not defined in this root, so the fallback would be a plan error');
});

test('no credential appears in the grant, and the variables hold their documented defaults', () => {
  // A token mounted as a Secret is the whole design; terraform writing a value here
  // would put a cluster credential in state.
  assert.doesNotMatch(rbac, /(token|password|secret_key|api_key)\s*=\s*"[^$\\]/i);
  assert.doesNotMatch(rbac, /kubeconfig|client-key|-----BEGIN/);
  for (const [name, expected] of [['kagent_enabled', 'false'], ['kagent_publisher_user', '""']]) {
    const block = variables.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`));
    assert.ok(block, `variable "${name}" is not declared in the substrate root`);
    assert.match(block[0], new RegExp(`default\\s*=\\s*${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm'),
      `variable "${name}" no longer defaults to ${expected}: a root that enables publishing by default is a capability nobody asked for`);
  }
  assert.match(variables, /variable "kagent_publisher_role_name"/);
  for (const name of ['kagent_publisher_user', 'kagent_tenant_roles']) {
    assert.match(outputs, new RegExp(`output "${name}" \\{`), `${name} is not an output, so the value is unprintable after apply`);
  }
});

// ---------------------------------------------------------------------------
// The two things a regex on HCL cannot prove: that the grant set is the UNION
// people assume it is, and that a repo variable actually reaches a `-var=`.
// ---------------------------------------------------------------------------

/** Evaluate kagent_rbac.tf's locals in a backend-free copy of their own HCL. */
function renderGrantSpaces(vars) {
  const locals = rbac.match(/^locals \{[\s\S]*?^\}/m);
  assert.ok(locals, 'kagent_rbac.tf no longer declares its locals as one top-level block');
  const block = (name) => {
    const m = variables.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`));
    assert.ok(m, `variable "${name}" is not declared in the substrate root`);
    return m[0];
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kagent-grant-'));
  try {
    fs.writeFileSync(path.join(dir, 'main.tf'), [
      block('kagent_enabled'),
      block('kagent_publisher_user'),
      block('kagent_publisher_namespaces'),
      block('tenant_bindings'),
      // The subject's derivation is checked by the binding test; here it only has to exist.
      'locals { substrate_token_creator_user = "stub@example.iam.gserviceaccount.com" }',
      // local.shared_grant_space lives in shared_tenant.tf, which this scratch root does not
      // carry — restate it as the empty map, i.e. shared tenancy off. The shared-tenant test
      // pins that the real merge puts tenant-common into the same grant set.
      'locals { shared_grant_space = {} }',
      // local.tenants lives in namespaces.tf, which this scratch root does not carry —
      // restate its shape here (the fan-out test pins the real direction to a literal).
      'locals { tenants = { for org_id, atespace in var.tenant_bindings : atespace => org_id } }',
      locals[0],
    ].join('\n\n') + '\n');
    execFileSync('terraform', ['init', '-backend=false', '-input=false'], {
      cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], timeout: 180000,
    });
    const out = execFileSync('terraform', [
      'console', '-no-color',
      ...Object.entries(vars).map(([k, v]) => `-var=${k}=${v}`),
    ], {
      cwd: dir, input: 'jsonencode(local.kagent_grant_spaces)\n',
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 180000,
    });
    // console echoes the result as a Terraform string literal, so the JSON text arrives
    // double-encoded; the last line is the answer, anything before it is a diagnostic.
    const lines = out.toString().replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').filter(Boolean);
    const echoed = JSON.parse(lines[lines.length - 1]);
    return typeof echoed === 'string' ? JSON.parse(echoed) : echoed;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the grant set is the union of bound tenants and declared atespaces', (t) => {
  try {
    execFileSync('terraform', ['version'], { stdio: 'pipe', timeout: 30000 });
  } catch (_) {
    return t.skip('terraform is not installed');
  }
  // The case the deploy review found: a tenant onboarded at login has a namespace the
  // provisioner created over ateapi, so it is in neither tenant_bindings nor any list
  // terraform owns, and a Role fanned over local.tenants grants nothing there.
  const both = renderGrantSpaces({
    kagent_enabled: 'true',
    kagent_publisher_namespaces: 'tenant-orphan, tenant-acme',
    tenant_bindings: '{"org-1"="tenant-acme"}',
  });
  assert.deepEqual(Object.keys(both).sort(), ['tenant-acme', 'tenant-orphan'],
    'a declared atespace must be granted in even when no binding creates it');
  // The org label is provenance, not a claim: an unknown owner stays absent rather than
  // rendering an empty value that reads like a binding that was lost.
  assert.equal(both['tenant-acme'], 'org-1', 'a statically bound tenant must keep its organization id');
  assert.equal(both['tenant-orphan'], '');
  assert.deepEqual(renderGrantSpaces({
    kagent_enabled: 'false',
    kagent_publisher_namespaces: 'tenant-orphan',
    tenant_bindings: '{"org-1"="tenant-acme"}',
  }), {}, 'the switch must still close the whole grant, declared names included');
  // Declared names must not silently widen the org table they are merged over.
  assert.match(variables, /variable "kagent_publisher_namespaces" \{[\s\S]*?default\s*=\s*""\s*$/m,
    'a root that declares publish targets by default grants a namespace nobody asked for');
});

test('CI can turn publishing on, in both halves of the pair', () => {
  const gkeJob = jobSource('gke_reconcile');
  const appJob = jobSource('terraform');
  // Enabling this only by hand is the trap the review found: the next reconcile plans a
  // delete of those Roles, and the destroy gate below it fails the deploy run.
  assert.match(gkeJob, /-var="kagent_enabled=\$KAGENT_ENABLED"/);
  assert.match(gkeJob, /-var="kagent_publisher_user=\$KAGENT_PUBLISHER_USER"/);
  assert.match(gkeJob, /-var="kagent_publisher_namespaces=\$KAGENT_SPACES"/);
  assert.match(gkeJob, /KAGENT_ENABLED: \$\{\{ vars\.KAGENT_ENABLED \}\}/,
    'the grant must be driven by a repo variable, not an interpolated shell value');
  // The tenant list comes from the table the gateway resolves spaces from, projected to
  // its VALUES: an org id means nothing to a RoleBinding, and a name is enough.
  assert.match(gkeJob, /KAGENT_SPACES="\$\(printf '%s,%s' "\$\{SUBSTRATE_ATESPACE_BY_ORG:-\}" "\$\{KAGENT_PUBLISHER_NAMESPACES:-\}"/,
    'the grant must follow the atespaces the deployment declares, or a runtime tenant publishes into a 403');
  assert.match(gkeJob, /"\$\{kagent_args\[@\]\}"/, 'the computed kagent args must reach the plan command');
  // The env half, in the root that renders it. Without these four lines the switch flips
  // a permission nothing reads, and outputs.kagent keeps reporting configured=false.
  for (const name of ['kagent_api_url', 'kagent_token_file', 'kagent_ca_file']) {
    assert.match(appJob, new RegExp(`-var="${name}=\\$\{KAGENT_`), `the app root never forwards ${name}`);
  }
  for (const name of ['kagent_enabled', 'kagent_namespace', 'kagent_timeout_ms']) {
    assert.match(appJob, new RegExp(`-var="${name}=\\$\{KAGENT_`),
      `${name} has a non-empty Terraform default, so it must be appended only when the repo variable is set`);
  }
});

// `terraform fmt -check` on the whole root, not just this file: an unformatted file is
// the shape of change that makes the next operator's diff unreadable, and CI has no
// other reason to touch the HCL. Skipped when terraform is not installed, so the suite
// still runs on a machine without the binary.
test('the substrate root is formatted HCL', () => {
  try {
    execFileSync('terraform', [`-chdir=${path.join(ROOT, GKE_DIR)}`, 'fmt', '-check', '-recursive'], {
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 60000,
    });
  } catch (err) {
    const missing = err.code === 'ENOENT';
    if (missing) return;
    assert.fail(`terraform fmt reports drift:\n${err.stdout || ''}${err.stderr || ''}`);
  }
});
