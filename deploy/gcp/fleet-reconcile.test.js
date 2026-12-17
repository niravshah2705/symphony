'use strict';

// Contract test for the `fleet_reconcile` job in .github/workflows/deploy.yml.
//
// This root was the only GCP stack in the repo with no CI job: the image was built
// by the generic `build` matrix and then nothing consumed it, so every change cost
// a manual apply and the `fleet-system/fleet-bff-env` Secret only existed because a
// human ran a mirror script. The job below closes that, and the assertions here are
// the shapes a future edit is most likely to undo:
//
//   * The image is built HERE, not by the matrix. Two writers of one image means a
//     tag CI never pushed reaching a Deployment — the failure measured on the first
//     manual apply of this root, where the plan rolled to a commit SHA with zero
//     images in Artifact Registry.
//   * A digest, never a bare tag. The BFF is the one workload in the cluster that
//     holds cluster-admin, so "which bytes" must not be a question a mutable tag can
//     answer differently after a re-push.
//   * The mirror writes values from Secret Manager and never mints one, never prints
//     one, and takes its key -> container map from the root's own output — a
//     hardcoded copy goes stale the day secrets.tf moves a credential, and a stale
//     copy is a pod that refuses to boot on a req().
//   * The destroy gate. This namespace holds a cluster-admin control plane and both
//     owned Secret Manager containers are prevent_destroy, so an unattended delete is
//     not a rollback, it is an outage plus a re-seed.
//
// It reads the workflow text and runs nothing, the same discipline as the other
// *-infra.test.js files.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

const deploy = read('.github', 'workflows', 'deploy.yml');
const fleetDir = path.join('deploy', 'gcp', 'terraform-fleet');
const outputsTf = read(fleetDir, 'outputs.tf');
const mainTf = read(fleetDir, 'main.tf');
const workloadTf = read(fleetDir, 'workload.tf');

// The job body, cut at the next top-level key so an assertion about "what the fleet job
// does" cannot be satisfied by a sentence in another job or in the header comment.
const jobStart = deploy.indexOf('\n  fleet_reconcile:');
assert.notEqual(jobStart, -1, 'fleet_reconcile is not a job in deploy.yml');
const jobNext = /\n {2}[a-z_]+:/.exec(deploy.slice(jobStart + 1));
const job = deploy.slice(jobStart, jobNext ? jobStart + 1 + jobNext.index : undefined);

// The `changes` job, cut the same way — the gate that decides whether this job runs at
// all is half the contract, and an assertion against the whole file would be satisfied by
// the job's own `if:`.
const changesStart = deploy.indexOf('\n  changes:');
assert.notEqual(changesStart, -1, 'the changes job is missing from deploy.yml');
const changesNext = /\n {2}[a-z_]+:/.exec(deploy.slice(changesStart + 1));
const changes = deploy.slice(changesStart, changesNext ? changesStart + 1 + changesNext.index : undefined);

// A file's code without its prose. The absences below are asserted against this: a comment
// that NAMES a removed path is the documentation that keeps it from coming back, and a test
// that fails on that sentence teaches the next editor to delete the comment instead of the
// behavior.
const codeOnly = (source) => source.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

test('the job exists, is gated on its own paths, and never runs two applies at once', () => {
  assert.match(job, /needs: changes/);
  assert.match(job, /if: needs\.changes\.outputs\.run_fleet == 'true'/);
  assert.match(job, /group: fleet-reconcile/);
  assert.match(job, /cancel-in-progress: false/);
});

test('the changes job decides the gate, and the build half is a separate answer', () => {
  assert.match(changes, /run_fleet: \$\{\{ steps\.plan\.outputs\.run_fleet \}\}/);
  assert.match(changes, /fleet_build: \$\{\{ steps\.plan\.outputs\.fleet_build \}\}/);
  // The root is reconciled when its own paths OR the image source changed; the image is
  // rebuilt only when a byte of it could have moved. Collapsing the two is how a
  // root-only edit rolls the Deployment to a tag nobody pushed. Asserted per line rather
  // than over a character window: the prose between the two gates is edited freely, and
  // a span assertion would fail on a comment rather than on a collapsed gate.
  const lines = changes.split('\n');
  const reconcileGate = lines.find((l) => l.includes('run_fleet=true; fi'));
  assert.ok(reconcileGate, 'the reconcile gate line is gone, so nothing decides run_fleet');
  for (const cond of ['"$FORCE_ALL" = "true"', '"$FLEET" = "true"', '"$FLEET_BFF" = "true"', '"$FLEET_REQUESTED" = "true"']) {
    assert.ok(reconcileGate.includes(cond), `the reconcile gate must read ${cond}`);
  }

  const buildGate = lines.find((l) => l.includes('if [ "$run_fleet" = "true" ]'));
  assert.ok(buildGate, 'the build half must be conditioned on run_fleet, not computed beside it');
  assert.match(changes, /^\s*fleet_build=false$/m);
  for (const cond of ['"$FORCE_ALL" = "true"', '"$FLEET_BFF" = "true"', '"$FLEET_REQUESTED" = "true"']) {
    assert.ok(buildGate.includes(cond), `the build gate must read ${cond}`);
  }
  // The whole point of the second answer: a root-only change reconciles without rebuilding.
  assert.ok(
    !buildGate.includes('"$FLEET" = "true"'),
    'a root-only change must not rebuild the image — that is how a commit-SHA tag nobody pushed reaches the Deployment',
  );
});

test('the root filter covers everything the plan reads, not just the .tf files', () => {
  // main.tf reads fleet-local's ConfigMap at plan time (`file()` + yamldecode). A filter
  // that missed it would leave the cluster on a model catalog nobody develops against,
  // with a green run reporting nothing.
  const readAtPlanTime = [...mainTf.matchAll(/file\("([^"]+)"\)/g)].map((m) =>
    m[1].replace(/^\$\{path\.module\}\//, ''),
  );
  assert.ok(readAtPlanTime.length > 0, 'main.tf no longer reads any file at plan time');
  for (const ref of readAtPlanTime) {
    const repoPath = path.normalize(path.join('deploy/gcp/terraform-fleet', ref)).split(path.sep).join('/');
    assert.ok(
      changes.includes(repoPath),
      `${repoPath} is read at plan time but no path filter matches it, so an edit to it never reconciles`,
    );
  }
  assert.match(changes, /fleet: \['deploy\/gcp\/terraform-fleet\/\*\*'/);
});

test('the image is built here and nowhere else', () => {
  // The generic matrix used to push it (`push fleet-bff fleet-bff ...`). Two writers of one
  // image is how a tag CI never pushed reaches a Deployment.
  assert.doesNotMatch(
    codeOnly(changes),
    /push fleet-bff/,
    'the generic build matrix must not build fleet-bff as well — fleet_reconcile owns it',
  );
  assert.match(job, /docker build -f "\$FLEET_DOCKERFILE" -t "\$IMG" "\$FLEET_BUILD_CONTEXT"/);
  assert.match(job, /FLEET_DOCKERFILE: fleet-local\/deploy\/bff\/Dockerfile/);
  assert.match(job, /FLEET_BUILD_CONTEXT: fleet-local/);
  // The repository is described-then-created before the push: no root in this repo declares
  // it, and iam.tf only grants the node pool read on it.
  assert.match(job, /artifacts repositories describe "\$FLEET_IMAGE_REPO"[\s\S]{0,400}artifacts repositories create/);
});

test('a root-only change plans against the image that is already running', () => {
  // The failure this job exists to prevent: a plan that rolls the Deployment to a commit
  // SHA with zero images in Artifact Registry.
  assert.match(job, /BUILD_PATHS: \$\{\{ needs\.changes\.outputs\.fleet_build \}\}/);
  assert.match(job, /kubectl -n "\$FLEET_NAMESPACE" get deploy fleet-bff/);
  assert.match(job, /artifacts docker images describe "\$ref"/);
  // Called from an `if`, so a failing lookup is a false answer rather than an exit: the
  // fallback is a build, which is always a correct outcome.
  assert.match(job, /&& DIGEST="\$\(resolve "\$LIVE"\)"/);
});

test('the image reference is a digest, and the repository is not the image', () => {
  assert.match(job, /-var="image_digest=\$DIGEST"/);
  assert.doesNotMatch(codeOnly(job), /-var="image_tag=/, 'a mutable tag is not an identity for a cluster-admin workload');
  assert.match(job, /-var="image_repository=\$AR_HOST\/\$PROJECT_ID\/\$FLEET_IMAGE_REPO"/);
  assert.match(job, /-var="image_name=\$FLEET_IMAGE_NAME"/);
  // Both branches of workload.tf's composition need the package, so a repository on its own
  // names nothing and the kubelet's only symptom is ErrImagePull.
  assert.match(workloadTf, /\$\{var\.image_repository\}\/\$\{var\.image_name\}/);
});

test('the state prefix is the one versions.tf documents', () => {
  assert.match(job, /FLEET_TF_STATE_PREFIX: substrate\/fleet/);
  assert.match(job, /-backend-config="prefix=\$FLEET_TF_STATE_PREFIX"/);
  assert.match(read(fleetDir, 'versions.tf'), /-backend-config="prefix=substrate\/fleet"/);
});

test('a destroying apply is refused unless an operator asked for it', () => {
  assert.match(job, /- name: Block a destroying apply/);
  assert.match(job, /ALLOW_DESTROY: \$\{\{ inputs\.fleet_allow_destroy \}\}/);
  assert.match(job, /DESTROY_COUNT" -gt 0 \] && \[ "\$ALLOW_DESTROY" != "true" \]/);
  // The plan is assessed from `terraform show -json`, never -detailed-exitcode: this file
  // uses no exit-code gate anywhere, and one added here would diverge from every other job.
  assert.doesNotMatch(codeOnly(job), /-detailed-exitcode/);
  assert.match(job, /terraform show -json fleet\.tfplan/);
});

test('the mirror writes Secret Manager values and never mints or prints one', () => {
  assert.match(job, /create secret generic fleet-bff-env/);
  assert.match(job, /--dry-run=client -o yaml \| kubectl apply -f -/);
  // Values go through 0600 files in a 0700 temp dir that is removed on exit, never through
  // --from-literal (which puts them in the process arguments) and never through an echo.
  assert.match(job, /mktemp -d/);
  assert.match(job, /chmod 700 "\$DIR"/);
  assert.match(job, /trap 'rm -rf "\$DIR"' EXIT/);
  assert.match(job, /chmod 600 "\$DIR\/\$2"/);
  assert.doesNotMatch(codeOnly(job), /--from-literal/, 'a value in process arguments is a value in the job log');
  assert.match(job, /values not printed/);
  // Fail closed: an empty container is indistinguishable from a seeded one until the pod
  // crash-loops on a req(), and this job must never invent a credential.
  assert.match(job, /Secret Manager has no enabled version for \$1/);
  assert.match(job, /never creates secret material/);
});

test('the mirror takes its key -> container map from the root, not from a copy', () => {
  assert.match(job, /terraform output -json fleet_bff_secret_sources/);
  assert.match(outputsTf, /output "fleet_bff_secret_sources"/);
  // FLEXPRICE_API_KEY lives inside the litellm-fleet-secrets JSON blob, so it is extracted
  // with jq -j: -r appends a newline, and a trailing newline inside an API key is an
  // invisible 401 that reads like a bad credential.
  assert.match(job, /litellm-fleet-secrets/);
  assert.match(job, /jq -j --arg k "\$key" '\.\[\$k\]'/);
  assert.doesNotMatch(codeOnly(job), /jq -r --arg k "\$key" '\.\[\$k\]'/);
});

test('readiness is asserted after the mirror, and the front is verified from outside', () => {
  // The Deployment is wait_for_rollout = false, so the apply returns before the pod is Ready;
  // the mirror is what makes it schedulable at all. Asserting readiness before the mirror
  // would fail every first apply on a Secret this root deliberately does not hold.
  const mirrorAt = job.indexOf('Mirror the Secret Manager values into the cluster');
  const waitAt = job.indexOf('Wait for the rollout and verify the front');
  assert.ok(mirrorAt > 0 && waitAt > mirrorAt, 'the rollout wait must come after the Secret mirror');
  assert.match(job, /rollout status deploy\/fleet-bff --timeout=600s/);
  assert.match(job, /condition=Ready --timeout=180s[\s\S]{0,120}certificate\/fleet-bff-server-tls/);
  // The three checks a green apply cannot prove by itself: the front answers, the browser's
  // preflight is granted, and the API still refuses an unauthenticated caller.
  assert.match(job, /healthz/);
  assert.match(job, /\[ "\$CODE" = "204" \]/);
  assert.match(job, /\[ "\$UNAUTH" = "401" \]/);
  // The chat preflight, which needs its own assertion because the CopilotKit mount registers a
  // route of its own: find-my-way prefers it over the CORS wildcard, so a mount that answers
  // OPTIONS sends a preflight (no Authorization) into requireAuth and gets a 401 — a browser
  // "Failed to fetch" on every chat turn with nothing in the BFF log. x-fleet-model is the same
  // failure from the other side, since the mount READS that header.
  assert.match(job, /api\/copilotkit\/orgs\/probe\/projects\/probe\/agent\/fleet\/run/);
  assert.match(job, /\[ "\$CK" = "204" \]/);
  assert.match(job, /access-control-allow-headers:\.\*x-fleet-model/);
});

test('the required inputs are repository variables the root already documents', () => {
  for (const name of [
    'FLEET_INGRESS_HOSTNAME', 'GOOGLE_ONE_TAP_CLIENT_ID', 'FLEET_BFF_AUTH_PROJECT_ID',
    'FLEET_BFF_ALLOWED_ORIGINS', 'FLEXPRICE_ENVIRONMENT_ID',
  ]) {
    assert.ok(job.includes(name), `the job must read ${name} — it is an input the root's preconditions require`);
  }
  // The repository variable is a JSON array and the root wants a comma-separated string
  // (variables.tf, allowed_origins). An unconverted array is a plan error at best.
  assert.match(job, /jq -r 'if type == "array" then join\(","\) else tostring end'/);
  // LANGFUSE_SECRET_KEY is req() at boot, so an empty host is refused rather than inherited.
  assert.match(job, /langfuse-web\.langfuse\.svc\.cluster\.local:3000/);
  assert.match(job, /secret=langfuse-public-key/);
});
