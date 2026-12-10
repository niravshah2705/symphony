'use strict';

// The shared tenant — the namespace, WorkerPool and ServiceAccount that every organisation
// created WITHOUT a dedicated pool runs in — plus the credential gate that lets actors there
// fetch credentials.
//
// Every invariant here is a cross-file agreement that no compiler checks, and each one fails
// at a distance:
//   - three spellings of one object name mean an onboarding that reports a provisioned tenant
//     as missing (or a teardown that deletes a pool its neighbours are running on);
//   - a gate read aimed at the wrong backend answers `release: not found` on GKE and every
//     shared actor loses its credentials.
//
// Style follows deploy/gcp/flexprice-infra.test.js: read the source, match the contract, and
// name the consequence in the failure message. Nothing runs terraform or helm.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const src = {
  names: read('fleet-local', 'apps', 'control-plane', 'src', 'onboarding', 'names.ts'),
  sharedTenant: read('fleet-local', 'apps', 'control-plane', 'src', 'onboarding', 'sharedTenant.ts'),
  namespaceStep: read('fleet-local', 'apps', 'control-plane', 'src', 'onboarding', 'steps', 'namespace.ts'),
  orgsRoute: read('fleet-local', 'apps', 'control-plane', 'src', 'routes', 'orgs.ts'),
  cpConfig: read('fleet-local', 'apps', 'control-plane', 'src', 'config.ts'),
  policyClient: read('fleet-local', 'apps', 'control-plane', 'src', 'clients', 'substratePolicy.ts'),
  sharedTf: read('deploy', 'gcp', 'terraform-substrate-gke', 'shared_tenant.tf'),
  subVars: read('deploy', 'gcp', 'terraform-substrate-gke', 'variables.tf'),
  rbacTf: read('deploy', 'gcp', 'terraform-substrate-gke', 'kagent_rbac.tf'),
  s07b: read('fleet-local', 'scripts', 'setup', 's07b-shared-tenant.sh'),
  nsManifest: read('fleet-local', 'deploy', 'tenant-common', 'namespace.yaml'),
  poolManifest: read('fleet-local', 'deploy', 'tenant-common', 'pool.yaml'),
  bffConfig: read('fleet-local', 'deploy', 'bff', 'configmap.yaml'),
  fleetMain: read('deploy', 'gcp', 'terraform-fleet', 'main.tf'),
};

const tsConst = (name) => {
  const m = new RegExp(`export const ${name} = '([^']+)'`).exec(src.names);
  assert.ok(m, `names.ts no longer declares ${name} as a literal, so nothing derives the shared tenant's names`);
  return m[1];
};

const tfDefault = (varName) => {
  const block = new RegExp(`variable "${varName}" \\{[\\s\\S]*?\\n\\}`).exec(src.subVars);
  assert.ok(block, `terraform-substrate-gke/variables.tf no longer declares ${varName}`);
  const def = /default\s*=\s*("(?:[^"]*)"|true|false)/.exec(block[0]);
  assert.ok(def, `${varName} carries no default, so every operator has to know the name the code assumes`);
  return def[1].replace(/^"|"$/g, '');
};

const shDefault = (varName) => {
  const m = new RegExp(`${varName}:-(\\S+?)\\}`).exec(src.s07b);
  assert.ok(m, `s07b no longer defaults ${varName} inline`);
  return m[1];
};

// ---------------------------------------------------------------------------
// One name, four producers
// ---------------------------------------------------------------------------

test('the shared tenant is the same three names in code, Terraform, kind, the manifests and the BFF', () => {
  const pairs = [
    ['SHARED_NAMESPACE', 'shared_tenant_namespace', 'tenant-common'],
    ['SHARED_WORKER_POOL', 'shared_tenant_pool', 'pool-common'],
    ['SHARED_SERVICE_ACCOUNT', 'shared_tenant_service_account', 'sa-common'],
  ];
  for (const [tsName, tfVar, expected] of pairs) {
    const spelled = tsConst(tsName);
    assert.equal(spelled, expected, `names.ts moved ${tsName} off the name cluster setup provisions`);
    assert.equal(tfDefault(tfVar), spelled, `${tfVar} defaults elsewhere: a GKE tenant shares nothing with the code's names`);
    assert.equal(shDefault(tsName), spelled, `s07b defaults ${tsName} elsewhere: on kind the probe reports a provisioned tenant as missing`);
  }

  assert.match(src.nsManifest, new RegExp(`name: ${tsConst('SHARED_NAMESPACE')}$`, 'm'), 'the kind namespace manifest is named differently from names.ts');
  assert.match(src.poolManifest, new RegExp(`name: ${tsConst('SHARED_WORKER_POOL')}$`, 'm'), 'the kind WorkerPool manifest is named differently from names.ts');
  assert.match(src.poolManifest, new RegExp(`name: ${tsConst('SHARED_SERVICE_ACCOUNT')}$`, 'm'), 'the kind ServiceAccount manifest is named differently from names.ts');
  assert.match(src.bffConfig, new RegExp(`FLEET_SHARED_NAMESPACE: ${tsConst('SHARED_NAMESPACE')}`), 'the BFF configmap points at another namespace');

  // The probe and the naming must read the same constants; a probe that guessed names would
  // report a provisioned tenant as missing.
  assert.match(src.sharedTenant, /getJson\('serviceaccount', SHARED_SERVICE_ACCOUNT/, 'the probe no longer shares names.ts for the shared service account');
  assert.match(src.sharedTenant, /getJson\('workerpool', SHARED_WORKER_POOL/, 'the probe no longer shares names.ts for the shared pool');
  // ...and resolveNaming's shared branch must resolve to them, which is the other half: the
  // Harness names the pool by reference, and kagent resolves that name inside the namespace.
  assert.match(src.names, /workerPool: SHARED_WORKER_POOL/, 'resolveNaming no longer names the shared pool from the constant');
  assert.match(src.names, /serviceAccount: SHARED_SERVICE_ACCOUNT/, 'resolveNaming no longer names the shared service account from the constant');
});

// ---------------------------------------------------------------------------
// Terraform owns the tenant, and deliberately not the gate
// ---------------------------------------------------------------------------

test('the shared tenant is opt-in cluster infrastructure, owned by one root', () => {
  assert.equal(tfDefault('shared_tenancy_enabled'), 'false', 'shared tenancy defaulting on would create a namespace no operator asked for');
  assert.match(src.sharedTf, /shared_tenancy_on = var\.shared_tenancy_enabled && var\.substrate_enabled/,
    'a shared pool on a cluster that cannot run agents is a namespace nothing schedules onto');
  // All three objects are gated together: a namespace without its pool would onboard orgs onto
  // a tenant that can never place a worker.
  assert.equal((src.sharedTf.match(/count = local\.shared_tenancy_on \? 1 : 0/g) ?? []).length, 3,
    'the shared namespace, service account and pool are no longer created as one unit');
  assert.match(src.sharedTf, /"ate\.dev\/api-access"\s*=\s*"true"/,
    'without the substrate gate label every shared-mode actor stalls at bootstrap');
  assert.match(src.sharedTf, /condition\s*=\s*var\.shared_tenant_worker_image != ""/,
    'a shared pool with a defaulted image places nothing: the operator names the image the cluster runs');
  assert.match(src.sharedTf, /wait = true/, 'the pool must be Ready before the next org is created in shared mode');
  assert.match(src.sharedTf, /"helm\.sh\/resource-policy" = "keep"/,
    'a destroy that took the pool while a shared org referenced it would strand that org actors');

  // The cloud WorkerPool shape, read from what it RENDERS rather than the whole file: the
  // header comment names configRef to say it is absent. configRef is fleet-local's kind
  // SandboxConfig name, and the gvisor toleration is added by ate-controller for the pool's own
  // sandbox class.
  const poolBody = /yaml_body = yamlencode\(\{([\s\S]*?)\n  \}\)/.exec(src.sharedTf);
  assert.ok(poolBody, 'the shared WorkerPool is no longer rendered through yamlencode, so the shape checks below assert nothing');
  assert.doesNotMatch(poolBody[1], /configRef/, 'the cloud pool references a SandboxConfig that only kind installs');
  assert.doesNotMatch(poolBody[1], /tolerations/, 'the root re-spells a toleration ate-controller already injects');
  assert.match(poolBody[1], /sandboxClasses/, 'the pool declares no sandbox class, so no actor can be placed on it');

  // The credential gate belongs to the substrate installer. Declaring it here would either
  // collide with ate-setup's field manager or reset fleet's grants on the next install.
  assert.doesNotMatch(src.sharedTf, /resource "kubernetes_config_map/, 'terraform-substrate-gke now owns a ConfigMap ate-setup installs and resets');
  assert.match(src.sharedTf, /k8s-credential-provider-namespace-policy/, 'the file no longer records why it declines to own the gate');
});

test('shared tenancy is granted the publisher Role without a CI argument', () => {
  // The namespace binds no organisation, so it appears in neither of the sets kagent_rbac.tf
  // builds; left out, every shared-mode publish would 403 on a plan that looks correct.
  assert.match(src.sharedTf, /shared_grant_space = local\.shared_tenancy_on \? \{ \(var\.shared_tenant_namespace\) = "" \} : \{\}/,
    'the shared grant no longer maps the namespace to an empty org id');
  assert.match(src.rbacTf, /local\.shared_grant_space,/
    , 'kagent_rbac.tf no longer merges the shared namespace, so publishing into it is a 403');
  assert.match(src.rbacTf, /kind:\s*Role\b/, 'the publisher grant widened past the namespace: shared tenancy is not a security boundary');
});

// ---------------------------------------------------------------------------
// Which backend holds the gate
// ---------------------------------------------------------------------------

test('each deployment names the credential-gate backend its substrate actually uses', () => {
  assert.match(src.fleetMain, /SUBSTRATE_POLICY_BACKEND = "configmap"/,
    'the cloud BFF would read the gate through a helm release that does not exist, and every shared org reports itself ungated');
  // kind keeps the release-shaped default, so the local flow is byte-identical to before.
  assert.match(src.cpConfig, /opt\('SUBSTRATE_POLICY_BACKEND', 'helm'\)/, 'the fleet-local default no longer matches the helm release kind installs');
  assert.match(src.cpConfig, /must be 'helm' or 'configmap'/, 'a misspelled backend must fail at boot, not silently pick one');
  assert.match(src.policyClient, /config\.substratePolicyBackend === 'configmap' \? configMapPolicies\(\) : helmPolicies\(\)/,
    'the gate client no longer dispatches on the configuration, so one backend is hardcoded');
});

test('no browser-facing error tells an operator to run a laptop script', () => {
  // The script is the honest owner ON kind. In the deployed SPA it is an instruction no user can
  // follow, and sharedTenant.ts is the one place that decides which owner to name.
  for (const [where, text] of [['the create route', src.orgsRoute], ['the namespace step', src.namespaceStep]]) {
    assert.doesNotMatch(text, /s07b-shared-tenant\.sh/, `${where} names a kind-only script to a browser`);
  }
  assert.match(src.sharedTenant, /terraform-substrate-gke with shared_tenancy_enabled=true/,
    'the cloud owner sentence no longer names the variable that provisions the tenant');
  assert.match(src.sharedTenant, /scripts\/setup\/s07b-shared-tenant\.sh/, 'kind lost the name of the step that provisions its shared tenant');

  // One probe, both call sites: the create route and the onboarding step must not disagree.
  assert.match(src.orgsRoute, /sharedTenantStatus\(\)/, 'the create route no longer asks the shared-tenant probe');
  assert.match(src.namespaceStep, /sharedTenantStatus\(\)/, 'the namespace step no longer asks the shared-tenant probe');
  // kubectl puts labels under metadata: reading namespace.labels made every shared org report
  // its own namespace as ungated.
  assert.match(src.sharedTenant, /metadata\?\.labels\?\.\['ate\.dev\/api-access'\]/, 'the probe stopped reading labels where kubectl writes them');
  // On the configmap backend nothing else appends the shared entry, so the step writes it.
  assert.match(src.namespaceStep, /setupOwnsSharedGate\(\)\) await ensureNamespacePolicy/,
    'shared mode no longer guarantees its own gate entry on the configmap backend');
});
