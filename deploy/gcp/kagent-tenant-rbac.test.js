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
  assert.match(rbac, /for_each = var\.kagent_enabled \? local\.tenants : \{\}/,
    'the grant must fan out over the tenant bindings, gated on kagent_enabled');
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
