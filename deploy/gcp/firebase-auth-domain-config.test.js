'use strict';

// Structural invariants for the Firebase auth domain — the host the sign-in popup
// runs on, and the label Google prints in "Choose an account to continue to ...".
//
// Every way to get this wrong is silent, and one of them already shipped: the
// gateway derives `<projectId>.firebaseapp.com` when FIREBASE_AUTH_DOMAIN is unset
// (packages/shared-core/src/config.js), so a deployment that mapped the custom
// Hosting domain but never forwarded the auth domain keeps serving the SPA at
// platform.archagentix.com while the consent prompt names the firebaseapp host.
// Nothing errors, because Terraform happily plans with an empty variable and
// Firebase accepts a popup on its default domain.
//
// So this file pins the chain end to end: the variable exists with an empty
// default, Terraform forwards it only when non-empty, both CI paths can reach it,
// and the name Terraform writes is the name the gateway actually reads.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const variablesTf = read('deploy', 'gcp', 'terraform', 'variables.tf');
const cloudRunTf = read('deploy', 'gcp', 'terraform', 'cloud_run.tf');
const deployYml = read('.github', 'workflows', 'deploy.yml');
const cloudbuild = read('cloudbuild.yaml');
const sharedConfig = read('packages', 'shared-core', 'src', 'config.js');

test('variables.tf declares firebase_auth_domain defaulting to empty', () => {
  const block = variablesTf.match(/variable "firebase_auth_domain" \{[\s\S]*?\n\}/);
  assert.ok(block, 'cloud_run.tf forwards firebase_auth_domain, so variables.tf must declare it');
  assert.match(block[0], /default\s*=\s*""/, 'a non-empty default would override the gateway fallback');
});

test('cloud_run.tf emits FIREBASE_AUTH_DOMAIN only when the variable is set', () => {
  assert.match(
    cloudRunTf,
    /var\.firebase_auth_domain != "" \? \{ FIREBASE_AUTH_DOMAIN = var\.firebase_auth_domain \} : \{\}/,
    'an unconditional env would publish an empty authDomain and break the popup',
  );
});

test('both CI paths pass firebase_auth_domain, with no hardcoded default', () => {
  // Unwired in CI = the variable exists but no deployment can ever set it.
  assert.match(
    deployYml,
    /-var="firebase_auth_domain=\$\{\{ vars\.FIREBASE_AUTH_DOMAIN \}\}"/,
    'deploy.yml never sets firebase_auth_domain',
  );
  assert.match(
    cloudbuild,
    /-var="firebase_auth_domain=\$\{_FIREBASE_AUTH_DOMAIN\}"/,
    'cloudbuild.yaml never sets firebase_auth_domain',
  );
  assert.match(cloudbuild, /^ {2}_FIREBASE_AUTH_DOMAIN: ""/m, 'the substitution must default to empty');
  // A `|| 'x.firebaseapp.com'` here would name a project this repo does not own.
  assert.doesNotMatch(deployYml, /-var="firebase_auth_domain=\$\{\{ vars\.FIREBASE_AUTH_DOMAIN \|\|/);
});

test('the forwarded env name is the one the gateway reads', () => {
  assert.match(sharedConfig, /boundedEnv\(env, 'FIREBASE_AUTH_DOMAIN'/);
});
