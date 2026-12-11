'use strict';

// Contract test for deploy/gcp/terraform-fleet — the in-cluster fleet BFF.
//
// This pins the four ways the Cloud Run edge's shape was WRONG to copy, and the
// two shapes a future edit is most likely to undo:
//
//   * The front's static-IP annotation takes the address NAME; the deprecated
//     `loadBalancerIP` field takes the VALUE. substrate-ingress-config.test.js
//     already proves what an IP literal there costs (a green apply, an issued
//     cert, a Gateway stuck `Programmed=False / AddressNotAssigned`) — and that
//     test's FRONTS list does not cover this root, so the one file that could
//     still get it wrong is this one.
//   * `requestTimeout: 0s` on the streaming route. Without it a chat turn dies
//     at Envoy's default and reads as "the agent stopped".
//   * The telemetry defaults. config.ts's own defaults are the KIND namespace
//     and Service names (`prometheus.otel-system`,
//     `opentelemetry-collector.otel-system`); on GKE the observability root
//     installs `fleet-kps-prometheus` / `otel-collector` in `telemetry`. An
//     unresolvable scrape target is a MISSING SERIES, not an error — the silent
//     failure class this whole plan exists to avoid.
//   * Workload Identity replaces the kind JSON-key path. An ADC key file in a
//     cluster-admin pod is a credential with a copy and an expiry nobody watches.
//
// Plus the one boot-time consistency check: every value config.ts calls req()
// on must be reachable from this root — a `req()` added there without a home
// here is a pod that refuses to boot with a name in the error, not a plan error.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const FLEET_DIR = path.join('deploy', 'gcp', 'terraform-fleet');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const mainTf = read(FLEET_DIR, 'main.tf');
const varsTf = read(FLEET_DIR, 'variables.tf');
const secretsTf = read(FLEET_DIR, 'secrets.tf');
const workloadTf = read(FLEET_DIR, 'workload.tf');
const frontTf = read(FLEET_DIR, 'front.tf');
const iamTf = read(FLEET_DIR, 'iam.tf');
const dbInitTf = read(FLEET_DIR, 'db_init.tf');
const tfvarsExample = read(FLEET_DIR, 'terraform.tfvars.example');
const configTs = read('fleet-local', 'apps', 'control-plane', 'src', 'config.ts');

const lines = (source, needle) => source.split('\n').filter((line) => line.includes(needle));

// A file's code without its prose. The absences below are asserted against this:
// a comment that NAMES a removed path ("no GOOGLE_APPLICATION_CREDENTIALS here,
// Workload Identity replaces it") is the documentation that keeps it from coming
// back, and a test that fails on that sentence teaches the next editor to delete
// the comment instead of the behavior.
const codeOnly = (source) => source.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

function tfDefault(name) {
  const block = varsTf.match(new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`));
  assert.ok(block, `variable "${name}" is not declared in the fleet root`);
  const def = block[0].match(/default\s*=\s*"?([^"\n]+?)"?\s*$/m);
  assert.ok(def, `variable "${name}" declares no default`);
  return def[1];
}

test('the root is dark by default', () => {
  assert.equal(tfDefault('fleet_enabled'), 'false');
});

test('every resource is gated on fleet_enabled (directly or through the front local)', () => {
  const gated = ['main.tf', 'namespaces.tf', 'secrets.tf', 'workload.tf', 'front.tf', 'db_init.tf', 'iam.tf'];
  for (const file of gated) {
    const src = read(FLEET_DIR, file);
    const blocks = src.split('\n').filter((l) => /^resource\s|^data\s/.test(l));
    for (const _ of blocks) {
      const countLine = src.split('\n').find((l) => /^\s*count\s*=/.test(l));
      if (countLine) {
        assert.match(
          countLine,
          /var\.fleet_enabled|local\.fleet_front_enabled|google_secret_manager_secret\.fleet_owned/,
          `${file}: a count that does not gate on fleet_enabled is a resource that applies on a dark plan`,
        );
      }
    }
  }
});

test('the static-IP annotation wants the NAME and loadBalancerIP wants the VALUE', () => {
  const anno = lines(frontTf, 'networking.gke.io/load-balancer-ip-addresses');
  assert.equal(anno.length, 1, 'front.tf must render exactly one bind annotation');
  assert.match(anno[0], /google_compute_address\.fleet_ip(?:\[0\])?\.name\b/);
  assert.doesNotMatch(anno[0], /\.address\b/, 'an IP VALUE here is rejected by the forwarding-rule create');

  const lbip = lines(frontTf, 'loadBalancerIP');
  assert.ok(lbip.length >= 1);
  for (const line of lbip) {
    assert.match(line, /google_compute_address\.fleet_ip(?:\[0\])?\.address\b/);
    assert.doesNotMatch(line, /\.name\b/, 'an address NAME in loadBalancerIP is the mirror-image mistake');
  }
});

test('the streaming route carries requestTimeout 0s, and nothing else can miss it', () => {
  assert.match(frontTf, /kind\s*=\s*"BackendTrafficPolicy"/);
  assert.match(frontTf, /requestTimeout\s*=\s*"0s"/);
  // Targeted at the API route, not the Gateway and not the redirect: the
  // redirect never streams, and a policy on the wrong target is the substrate.tf
  // omission written backwards.
  assert.match(frontTf, /name\s*=\s*"fleet-bff-api"/);
});

test('the front owns its Issuer, because the cluster issuer names only the substrate Gateways', () => {
  const front = codeOnly(frontTf);
  assert.match(front, /kind\s*=\s*"Issuer"/);
  assert.doesNotMatch(front, /letsencrypt-prod|kind\s*=\s*"ClusterIssuer"/,
    'this hostname would hang a Pending Certificate on a solver whose parentRefs never include this Gateway');
});

test('no ADC key path survives into the GKE workload', () => {
  const workload = codeOnly(workloadTf);
  assert.doesNotMatch(workload, /GOOGLE_APPLICATION_CREDENTIALS|fleet-bff-gcp-creds/,
    'a mounted key file replaces Workload Identity and gives a cluster-admin pod a second identity to rotate');
  assert.match(workload, /iam\.gke\.io\/gcp-service-account/);
  assert.match(codeOnly(iamTf), /roles\/iam\.workloadIdentityUser/);
});

test('the BFF pod is pinned to the system pool, like every other singleton', () => {
  const workload = codeOnly(workloadTf);
  assert.match(workload, /node_selector\s*=\s*\{\s*\n\s*"cloud\.google\.com\/gke-nodepool"\s*=\s*var\.system_node_pool_name/,
    'an unpinned cluster-admin pod can be scheduled onto the tenant or substrate worker pool, and a pool scale-down moves the control plane');
  assert.doesNotMatch(workload, /tolerations/,
    'the system pool is untainted; a toleration only widens where this pod may land');
  // Same pool the front's Envoy pods use — one placement source for the whole root.
  assert.match(codeOnly(frontTf), /var\.system_node_pool_name/);
});

test('the in-cluster telemetry defaults name telemetry, never the kind otel-system', () => {
  const otlp = tfDefault('otlp_endpoint');
  const prom = tfDefault('prometheus_url');
  assert.match(otlp, /\.telemetry\.svc\.cluster\.local/);
  assert.match(prom, /\.telemetry\.svc\.cluster\.local/);
  assert.doesNotMatch(otlp, /otel-system|opentelemetry-collector/,
    'config.ts keeps the kind default for kind; this root must not inherit it');
  assert.doesNotMatch(prom, /otel-system/, 'fleet-kps-prometheus.telemetry is the GKE service');
});

test('the DSN host defaults to the shared stores Postgres, not the kind flexprice alias', () => {
  // fleet-local/scripts/50-bff-spa.sh:39 uses the kind-only name; a GKE DSN
  // against it is a crash-loop with a DNS error.
  assert.match(dbInitTf, /shared-postgres-credentials|var\.postgres_password_secret_name/);
  const dbUrlVar = varsTf.match(/variable "fleet_database_url_secret_id"[\s\S]*?\}/);
  assert.ok(dbUrlVar);
});

test('Terraform mints only the ownerless session key, and never the DSN', () => {
  assert.match(secretsTf, /resource "random_password" "fleet_session_secret"/);
  const minted = lines(secretsTf, 'resource "random_password"');
  assert.equal(minted.length, 1, 'exactly one random_password: a minted third-party key is permanently invalid');
  assert.doesNotMatch(secretsTf, /google_secret_manager_secret_version"?\s+\w*database/);
});

// The example file is the interface an operator copies, and nothing applied the
// root before discovering it was wrong: it named `.../ai-fleet/ai-fleet`, but
// `ai-fleet` is an Artifact Registry repository NAME inside project adlc-9e72f, so
// the path it advertises pulls nothing. An example that fails its own root's
// validation is worse than no example.
test('the tfvars example is a path that actually resolves', () => {
  assert.match(tfvarsExample, /project_id\s*=\s*"adlc-9e72f"/);
  assert.match(tfvarsExample, /image_repository\s*=\s*"asia-south1-docker\.pkg\.dev\/adlc-9e72f\/ai-fleet"/);
  assert.doesNotMatch(tfvarsExample, /pkg\.dev\/ai-fleet\/ai-fleet/, 'the registry repo name is not a project id');
});

// Measured on the first apply of this root (2026-12-09): the composed reference was
// `${var.image_repository}:${var.image_tag}`, i.e. `.../ai-fleet:<sha>`. `ai-fleet` is
// the Artifact Registry REPOSITORY and the image is the PACKAGE under it
// (`.../ai-fleet/fleet-bff`), so the Deployment booted a pod whose only symptom was
// ErrImagePull — a repository path is a well-formed string that names no object, and
// nothing in the plan can tell. Hence image_name, and hence BOTH branches of the
// ternary carrying the package: an `@digest` reference has the same missing segment.
test('the image reference composes repository + package, in both the digest and tag forms', () => {
  const composed = (workloadTf.match(/\$\{var\.image_repository\}\/\$\{var\.image_name\}/g) || []).length;
  assert.equal(composed, 2, 'digest and tag branches each name the package');
  assert.doesNotMatch(codeOnly(workloadTf), /\$\{var\.image_repository\}(:|@)/,
    'a repository followed by a tag or digest is not an image path');
  assert.equal(tfDefault('image_name'), 'fleet-bff');
  assert.match(tfvarsExample, /image_name\s*=\s*"fleet-bff"/, 'the example must show the segment that completes the path');
});

// The mounted Secret is mirrored out-of-band (APPLY.md steps 4-5), so waiting for the
// rollout is waiting on an operator. The provider default did exactly that on the first
// apply: ten minutes, then `Error: Waiting for rollout to finish: 1 replicas wanted; 0
// replicas Ready`, and the Deployment landed in state with a null identity that made
// every later plan fail on "Unexpected Identity Change" until the object was deleted and
// re-created. The flag is the fix; step 6 is where readiness is actually checked.
test('the Deployment creates without waiting for a Secret this root does not hold', () => {
  assert.match(workloadTf, /wait_for_rollout\s*=\s*false/);
});

// config.ts's FLEXPRICE_ENVIRONMENT_ID reaches the kind ConfigMap as the all-zeros
// placeholder, and the placeholder is a well-formed UUID: the old shape-only
// validation accepted it, so the stack booted, passed every precondition, and
// billed into an environment that does not exist. The literal is therefore the
// contract, in both files.
test('the all-zeros placeholder is rejected rather than merely shape-checked', () => {
  assert.match(varsTf, /lower\(var\.flexprice_environment_id\)\s*!=\s*"00000000-0000-0000-0000-000000000000"/);
  assert.doesNotMatch(tfvarsExample, /flexprice_environment_id\s*=\s*"00000000/,
    'an example cannot carry a value the validation refuses');
});

test('every config.ts req() has a home in this root', () => {
  const reqNames = [...configTs.matchAll(/req\('([A-Z_]+)'\)/g)].map((m) => m[1]);
  assert.ok(reqNames.length >= 6);

  // Owned + shared Secret Manager containers, parsed from variables.tf defaults.
  const owned = lines(varsTf, 'fleet_database_url_secret_id').length && lines(varsTf, 'fleet_session_secret_id').length;
  assert.ok(owned, 'both owned containers are declared');

  const sharedBlock = varsTf.match(/variable "shared_secret_ids"[\s\S]*?default\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(sharedBlock, 'shared_secret_ids must exist');
  const sharedKeys = [...sharedBlock[1].matchAll(/^\s*([A-Z_]+)\s*=/gm)].map((m) => m[1]);
  assert.deepEqual(sharedKeys.sort(), ['FLEXPRICE_API_KEY', 'LANGFUSE_SECRET_KEY', 'LITELLM_MASTER_KEY']);

  const configKeys = [...mainTf.matchAll(/^\s{6}([A-Z_]+)\s+=/gm)].map((m) => m[1]);
  const secretKeys = ['FLEET_DATABASE_URL', 'FLEET_SESSION_SECRET', ...sharedKeys];

  for (const name of reqNames) {
    const covered = secretKeys.includes(name) || configKeys.includes(name);
    assert.ok(covered, `${name} is req() at boot but has no home in terraform-fleet (ConfigMap or fleet-bff-env)`);
  }
});
