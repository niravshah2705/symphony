'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');

function variableBlock(source, name) {
  const start = source.indexOf(`variable "${name}"`);
  assert.notEqual(start, -1, `missing Terraform variable ${name}`);
  const next = source.indexOf('\nvariable "', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

function resourceBlock(source, type, name) {
  const start = source.indexOf(`resource "${type}" "${name}"`);
  assert.notEqual(start, -1, `missing Terraform resource ${type}.${name}`);
  const next = source.indexOf('\nresource "', start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

test('pipeline rollout is a fail-closed Terraform default', () => {
  const variables = read('deploy/gcp/terraform/variables.tf');
  assert.match(variableBlock(variables, 'pipeline_orchestrator_enabled'), /default\s*=\s*false/);
});

test('all Cloud Run services use the gen2 execution environment', () => {
  const servicesByFile = new Map([
    ['cloud_run.tf', ['gateway']],
    ['billing_service.tf', ['billing']],
    ['org_service.tf', ['org']],
    ['settings_service.tf', ['settings']],
    ['email_service.tf', ['email']],
    ['identity_service.tf', ['identity']],
    ['pipeline.tf', ['orchestrator']],
    ['provisioner.tf', ['provisioner']],
    ['stream_token_service.tf', ['stream_token_broker']],
    // Three containers, one service: LiteLLM + its Postgres/Redis sidecars share a
    // network namespace and must scale as a unit (see litellm.tf's header).
    ['litellm.tf', ['litellm']],
  ]);
  const expectedInventory = [...servicesByFile]
    .flatMap(([file, services]) => services.map((service) => [file, service]))
    .sort(([fileA, serviceA], [fileB, serviceB]) => `${fileA}:${serviceA}`.localeCompare(`${fileB}:${serviceB}`));
  assert.equal(expectedInventory.length, 10);

  const terraformDir = path.join(ROOT, 'deploy/gcp/terraform');
  const actualInventory = fs.readdirSync(terraformDir)
    .filter((file) => file.endsWith('.tf'))
    .flatMap((file) => {
      const source = read('deploy/gcp/terraform', file);
      return [...source.matchAll(/resource\s+"google_cloud_run_v2_service"\s+"([^"]+)"/g)]
        .map((match) => [file, match[1]]);
    })
    .sort(([fileA, serviceA], [fileB, serviceB]) => `${fileA}:${serviceA}`.localeCompare(`${fileB}:${serviceB}`));
  assert.deepEqual(actualInventory, expectedInventory, 'Cloud Run service inventory changed');

  for (const [file, expectedServices] of servicesByFile) {
    const source = read('deploy/gcp/terraform', file);
    for (const service of expectedServices) {
      assert.match(
        resourceBlock(source, 'google_cloud_run_v2_service', service),
        /^\s*execution_environment\s*=\s*"EXECUTION_ENVIRONMENT_GEN2"\s*$/m,
        `${file}: google_cloud_run_v2_service.${service} must explicitly use gen2`,
      );
    }
  }
});

test('no Cloud Run service defines the reserved PORT env variable', () => {
  const terraformDir = path.join(ROOT, 'deploy/gcp/terraform');
  for (const file of fs.readdirSync(terraformDir).filter((f) => f.endsWith('.tf'))) {
    const source = read('deploy/gcp/terraform', file);
    assert.doesNotMatch(
      source,
      /env\s*\{\s*name\s*=\s*"PORT"/,
      `${file}: Cloud Run v2 automatically manages the PORT env variable and rejects services that provide it`,
    );
  }
});

test('gateway sets an explicit long-lived request timeout for SSE streams', () => {
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const gateway = resourceBlock(cloudRun, 'google_cloud_run_v2_service', 'gateway');
  assert.match(
    gateway,
    /^\s*timeout\s*=\s*"3600s"\s*$/m,
    'gateway must set timeout = "3600s" so /api/agent/(workspace-)stream SSE connections outlive Cloud Run\'s 300s default',
  );
});

test('fixed-memory gen2 Cloud Run CPU variables reject incompatible allocations', () => {
  const variables = read('deploy/gcp/terraform/variables.tf');
  const supportedCpuValues = String.raw`\[\s*"1"\s*,\s*"2"\s*\]`;

  for (const name of ['cloud_run_service_cpu', 'cloud_run_proxy_cpu']) {
    const block = variableBlock(variables, name);
    assert.match(
      block,
      new RegExp(`condition\\s*=\\s*contains\\(\\s*${supportedCpuValues}\\s*,\\s*var\\.${name}\\s*\\)`),
      `${name} must reject CPU values incompatible with fixed 512 MiB containers`,
    );
    assert.match(block, /error_message\s*=\s*"[^"]*1 or 2 vCPU[^"]*"/);
  }
});

test('skills mounts preserve configured Cloud Run service and proxy CPUs', () => {
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  const variables = read('deploy/gcp/terraform/variables.tf');
  assert.doesNotMatch(
    pipeline,
    /local\.agent_(?:service|proxy)_cpu|agent_(?:service|proxy)_cpu\s*=/,
    'skills mounts must not replace configured CPU values with local clamps',
  );

  for (const service of ['orchestrator']) {
    const resource = resourceBlock(pipeline, 'google_cloud_run_v2_service', service);
    assert.match(resource, /cpu\s*=\s*var\.cloud_run_service_cpu/);
    assert.match(resource, /cpu\s*=\s*var\.cloud_run_proxy_cpu/);
  }

  assert.doesNotMatch(variableBlock(variables, 'skills_mount_enabled'), /\+ gen2 exec env/);
});

test('every Cloud Run egress sidecar explicitly opts into the wildcard bind', () => {
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  assert.match(
    cloudRun,
    /proxy_plain_env[\s\S]{0,800}?PROXY_BIND_HOST\s*=\s*"0\.0\.0\.0"/,
    'the shared sidecar env must carry the wildcard bind override',
  );

  const sidecars = [
    [pipeline, 'google_cloud_run_v2_service', 'orchestrator'],
  ];
  assert.equal(
    ((`${cloudRun}\n${pipeline}`).match(/name\s*=\s*"egress-proxy"/g) || []).length,
    sidecars.length,
    'Cloud Run egress sidecar inventory changed',
  );
  for (const [source, type, name] of sidecars) {
    const resource = resourceBlock(source, type, name);
    const sidecar = resource.indexOf('name  = "egress-proxy"');
    assert.ok(sidecar > 0, `${type}.${name} must include the egress sidecar`);
    assert.match(
      resource.slice(sidecar),
      /for_each\s*=\s*local\.proxy_plain_env/,
      `${type}.${name} must inherit the Cloud Run proxy bind override`,
    );
  }
});

test('deploy workflow fails closed when an unchanged live image tag cannot be resolved', () => {
  const workflow = read('.github/workflows/deploy.yml');
  const releaseStart = workflow.indexOf('release_tag()');
  const start = workflow.indexOf('live_tag()', releaseStart);
  const end = workflow.indexOf('resolve() {', start);
  const releaseTag = workflow.slice(releaseStart, start);
  const liveTag = workflow.slice(start, end);
  assert.ok(releaseStart >= 0 && start > releaseStart && end > start);
  assert.match(releaseTag, /\^\[0-9a-f\]\{40\}\$/);
  assert.match(releaseTag, /Refusing non-immutable image tag/);
  assert.match(liveTag, /gcloud run services describe/);
  assert.match(liveTag, /Unable to resolve immutable live image tag/);
  assert.match(liveTag, /release_tag "\$tag"/);
  assert.doesNotMatch(liveTag, /\|\| true/);
});

test('deploy workflow does not query disabled optional Cloud Run services', () => {
  const workflow = read('.github/workflows/deploy.yml');
  const start = workflow.indexOf('resolve_optional()');
  const end = workflow.indexOf('\n\n          {', start);
  const resolver = workflow.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.match(workflow, /PROVISIONING_ENABLED: \$\{\{ vars\.PROVISIONING_ENABLED \|\| 'false' \}\}/);
  assert.match(resolver, /true\) live_tag "\$2"/);
  assert.match(resolver, /false\)[\s\S]*release_tag "\$GITHUB_SHA" "disabled optional service \$2"/);
  assert.match(resolver, /Invalid enablement flag for optional service/);
  assert.match(workflow, /write_tag orchestrator resolve orchestrator pipeline-orchestrator/);
  assert.match(workflow, /write_tag provisioner resolve_optional provisioner provisioner "\$PROVISIONING_ENABLED"/);
  assert.match(workflow, /-var="provisioning_enabled=\$\{\{ vars\.PROVISIONING_ENABLED \|\| 'false' \}\}"/);

  for (const [id, service] of [
    ['gateway', 'gateway'],
    ['org', 'org-service'],
    ['settings', 'settings-service'],
    ['email', 'email-service'],
    ['identity', 'identity-verification'],
    ['billing', 'billing'],
  ]) {
    assert.match(workflow, new RegExp(`write_tag ${id} resolve ${id} ${service}`));
  }
});

// #405 retired the laya/clm inference deployments, and its apply failed: the same
// commit also deleted laya_models.tf while the bucket it owns was still in state with
// multi-GB of published checkpoints in it. Terraform planned a destroy, GCS refuses to
// delete a non-empty bucket with force_destroy = false, and the one error blocked every
// later infra apply. So the removal is intentionally asymmetric: services gone, archive
// retained. A future sweep that deletes the bucket must do it as its own step, with the
// contents explicitly given up.
test('laya inference is gone but its model archive stays Terraform-managed', () => {
  const terraformDir = path.join(ROOT, 'deploy/gcp/terraform');
  const sources = new Map(fs.readdirSync(terraformDir)
    .filter((file) => file.endsWith('.tf'))
    .map((file) => [file, read('deploy/gcp/terraform', file)]));

  for (const [file, source] of sources) {
    assert.equal(
      /resource\s+"google_cloud_run_v2_service"\s+"(laya|clm)"/.test(source),
      false,
      `${file} reintroduces a retired inference Cloud Run service`,
    );
    assert.equal(
      /google_service_account\.laya_inference/.test(source),
      false,
      `${file} grants to the laya_inference service account that #405 deleted`,
    );
  }

  const bucket = resourceBlock(sources.get('laya_models.tf') ?? '', 'google_storage_bucket', 'laya_models');
  assert.match(bucket, /force_destroy\s*=\s*var\.laya_models_bucket_force_destroy/);
  const variables = read('deploy/gcp/terraform/variables.tf');
  assert.match(variableBlock(variables, 'laya_models_enabled'), /default\s*=\s*true/);
  assert.match(variableBlock(variables, 'laya_models_bucket_force_destroy'), /default\s*=\s*false/,
    'deleting the checkpoint archive must stay an explicit operator choice');
});

test('identity verification is deployed as an internal Firestore-backed gateway dependency', () => {
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const identity = read('deploy/gcp/terraform/identity_service.tf');
  const locals = read('deploy/gcp/terraform/locals.tf');
  const variables = read('deploy/gcp/terraform/variables.tf');
  const workflow = read('.github/workflows/deploy.yml');
  const deploy = read('deploy/gcp/deploy.sh');
  const bootstrap = read('deploy/gcp/bootstrap.sh');

  const service = resourceBlock(identity, 'google_cloud_run_v2_service', 'identity');
  assert.match(variableBlock(variables, 'identity_service_name'), /default\s*=\s*"identity-verification"/);
  assert.match(locals, /identity_image\s*=\s*"\$\{local\.image_base\}\/\$\{var\.identity_service_name\}:\$\{local\.identity_tag\}"/);
  assert.match(locals, /identity_url\s*=\s*"https:\/\/\$\{var\.identity_service_name\}-\$\{local\.run_url_suffix\}"/);
  assert.match(cloudRun, /IDENTITY_URL\s*=\s*local\.identity_url/);
  assert.match(service, /ingress\s*=\s*var\.internal_ingress/);
  assert.match(service, /IDENTITY_STORE_BACKEND\s*=\s*"firestore"/);
  assert.match(service, /IDENTITY_PROVIDER\s*=\s*"digilocker"/);
  assert.match(service, /name\s*=\s*"IDENTITY_HASH_PEPPER"/);
  assert.match(identity, /resource\s+"google_cloud_run_v2_service_iam_member"\s+"gateway_invokes_identity"/);
  assert.match(identity, /role\s*=\s*"roles\/run\.invoker"/);
  assert.match(identity, /member\s*=\s*"serviceAccount:\$\{google_service_account\.gateway\.email\}"/);
  assert.match(identity, /role\s*=\s*"roles\/datastore\.user"/);
  assert.match(workflow, /identity: \['services\/identity-verification\/\*\*', 'deploy\/gcp\/Dockerfile\.identity-verification'\]/);
  assert.match(workflow, /write_tag identity resolve identity identity-verification/);
  assert.match(workflow, /identity_image_tag=\$\{\{ steps\.tags\.outputs\.identity \}\}/);
  assert.match(deploy, /build_push identity-verification Dockerfile\.identity-verification/);
  // seed_once (first-write-wins), NOT the converging seed_secret: rotating a pepper
  // that already hashed identity records would silently invalidate every stored hash.
  assert.match(deploy, /seed_once identity-hash-pepper "\$IDENTITY_HASH_PEPPER"/);
  assert.match(bootstrap, /seed identity-hash-pepper "\$IDENTITY_HASH_PEPPER"/);
  assert.match(bootstrap, /google_secret_manager_secret\.identity_hash_pepper/);
});

test('optional image resolver uses a SHA placeholder only while disabled', () => {
  const workflow = read('.github/workflows/deploy.yml');
  const start = workflow.indexOf('release_tag()');
  const end = workflow.indexOf('\n\n          {', start);
  const functions = workflow.slice(start, end);
  const sha = 'a'.repeat(40);
  const prefix = `
set -euo pipefail
GITHUB_SHA=${sha}
PROJECT=test-project
REGION=test-region
${functions}
`;

  const disabled = spawnSync('bash', ['-c', `${prefix}
built() { return 1; }
gcloud() { echo "disabled optional service was queried" >&2; return 70; }
resolve_optional orchestrator pipeline-orchestrator false
`], { encoding: 'utf8' });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.equal(disabled.stdout.trim(), sha);

  const built = spawnSync('bash', ['-c', `${prefix}
built() { return 0; }
gcloud() { echo "rebuilt optional service was queried" >&2; return 71; }
resolve_optional orchestrator pipeline-orchestrator true
`], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.stdout.trim(), sha);

  const liveSha = 'b'.repeat(40);
  const enabled = spawnSync('bash', ['-c', `${prefix}
built() { return 1; }
gcloud() { printf '%s\\n' "test.pkg/pipeline-orchestrator:${liveSha}"; }
resolve_optional orchestrator pipeline-orchestrator true
`], { encoding: 'utf8' });
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal(enabled.stdout.trim(), liveSha);

  const invalid = spawnSync('bash', ['-c', `${prefix}
built() { return 1; }
gcloud() { return 72; }
resolve_optional orchestrator pipeline-orchestrator unexpected
`], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Invalid enablement flag for optional service/);
});

test('required image resolution failure makes the tag output step fail', () => {
  const workflow = read('.github/workflows/deploy.yml');
  const start = workflow.indexOf('release_tag()');
  const end = workflow.indexOf('\n\n          {', start);
  const functions = workflow.slice(start, end);
  const failed = spawnSync('bash', ['-c', `
set -euo pipefail
GITHUB_SHA=${'a'.repeat(40)}
PROJECT=test-project
REGION=test-region
${functions}
built() { return 1; }
gcloud() { echo "required live service lookup failed" >&2; return 72; }
write_tag gateway resolve gateway gateway
echo "resolver failure was masked" >&2
`], { encoding: 'utf8' });

  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Unable to resolve immutable live image tag for gateway/);
  assert.match(failed.stderr, /Unable to resolve image tag output gateway/);
  assert.doesNotMatch(failed.stderr, /resolver failure was masked/);
  assert.equal(failed.stdout, '');
});

test('pipeline topology wires dedicated stage topics and enforces brokered agent egress', () => {
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const variables = read('deploy/gcp/terraform/variables.tf');
  assert.doesNotMatch(pipeline, /check "pipeline_topics_are_dedicated"/);
  assert.doesNotMatch(pipeline, /var\.planner_topic/);
  assert.doesNotMatch(`${pipeline}\n${variables}`, /var\.coder_topic\b/);
  for (const stage of ['plan', 'code', 'test', 'results']) {
    assert.match(pipeline, new RegExp(`google_pubsub_topic" "pipeline_${stage}"`));
  }
  for (const stage of ['plan', 'code', 'test']) {
    assert.match(variables, new RegExp(`variable "pipeline_${stage}_results_topic"`));
    assert.match(pipeline, new RegExp(`${stage}\\s*=\\s*var\\.pipeline_${stage}_results_topic`));
    assert.match(
      pipeline,
      new RegExp(`push_endpoint\\s*=\\s*"\\$\\{local\\.orchestrator_url\\}/pubsub/pipeline-stage-results/\\$\\{each\\.key\\}"`),
    );
  }
  assert.match(pipeline, /resource "google_pubsub_topic_iam_member" "pipeline_result_publish"/);
  assert.match(pipeline, /topic\s*=\s*google_pubsub_topic\.pipeline_results\[each\.key\]\.name/);
  // plan/code/test all execute inside the orchestrator (or its substrate actors),
  // so one publisher identity covers the three. The brokered deployer was
  // retired (2026-11): no deploy-stage wiring may reappear in pipeline.tf.
  assert.equal((pipeline.match(/= google_service_account\.orchestrator\.email/g) || []).length >= 3, true);
  assert.doesNotMatch(pipeline, /google_service_account\.deployer|google_cloud_run_v2_service\.deployer|pipeline_deploy_topic|pipeline-deployer/);
  assert.doesNotMatch(pipeline, /google_service_account\.(planner|coder|tester)/);
  assert.doesNotMatch(`${pipeline}\n${cloudRun}`, /PIPELINE_RESULTS_TOPIC\s*=/);
  assert.match(pipeline, /PUBSUB_PIPELINE_PLAN_RESULTS_TOPIC\s*=\s*var\.pipeline_plan_results_topic/);
  assert.match(pipeline, /PUBSUB_PIPELINE_CODE_RESULTS_TOPIC\s*=\s*var\.pipeline_code_results_topic/);
  assert.match(pipeline, /PUBSUB_PIPELINE_TEST_RESULTS_TOPIC\s*=\s*var\.pipeline_test_results_topic/);
  assert.equal((pipeline.match(/PIPELINE_STAGE_STORE_BACKEND\s*=\s*"firestore"/g) || []).length, 1);
  assert.equal((cloudRun.match(/PIPELINE_STAGE_STORE_BACKEND\s*=\s*"firestore"/g) || []).length, 0);
  assert.match(pipeline, /check "pipeline_agent_egress_is_brokered"/);
  assert.match(pipeline, /trimspace\(nonsensitive\(var\.internal_api_token\)\) != ""/);
  assert.doesNotMatch(variables, /variable "egress_proxy_enabled"/);
  assert.match(pipeline, /!local\.pipeline_on \|\| var\.min_instances <= 1/);
  assert.equal(
    (pipeline.match(/max_instance_count = local\.pipeline_on \? 1 : var\.max_instances/g) || []).length,
    1,
  );

});

test('stream-token broker owns the signing secret behind private IAM', () => {
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const brokerSource = read('deploy/gcp/terraform/stream_token_service.tf');
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  const provisioner = read('deploy/gcp/terraform/provisioner.tf');
  const iam = read('deploy/gcp/terraform/iam.tf');
  const variables = read('deploy/gcp/terraform/variables.tf');
  const outputs = read('deploy/gcp/terraform/outputs.tf');

  const gateway = resourceBlock(cloudRun, 'google_cloud_run_v2_service', 'gateway');
  const broker = resourceBlock(brokerSource, 'google_cloud_run_v2_service', 'stream_token_broker');
  const brokerSecret = resourceBlock(iam, 'google_secret_manager_secret_iam_member', 'stream_token_broker');
  const legacyGatewaySecret = resourceBlock(iam, 'google_secret_manager_secret_iam_member', 'gateway_stream_token_legacy');
  const brokerInvoker = resourceBlock(iam, 'google_cloud_run_v2_service_iam_member', 'gateway_invokes_stream_token_broker');

  assert.match(cloudRun, /STREAM_TOKEN_SERVICE_URL\s*=\s*google_cloud_run_v2_service\.stream_token_broker\.uri/);
  assert.match(provisioner, /STREAM_TOKEN_SERVICE_URL\s*=\s*google_cloud_run_v2_service\.stream_token_broker\.uri/);
  assert.doesNotMatch(gateway, /STREAM_TOKEN_SECRET|stream-token-proxy|127\.0\.0\.1:4030/);
  assert.match(gateway, /google_cloud_run_v2_service\.stream_token_broker/);
  assert.match(gateway, /google_cloud_run_v2_service_iam_member\.gateway_invokes_stream_token_broker/);

  assert.match(broker, /service_account\s*=\s*google_service_account\.stream_token_broker\.email/);
  assert.match(broker, /ingress\s*=\s*var\.internal_ingress/);
  assert.match(broker, /image\s*=\s*local\.proxy_image/);
  assert.match(broker, /command\s*=\s*\["node"\]/);
  assert.match(broker, /args\s*=\s*\["services\/proxy\/src\/stream-token-server\.js"\]/);
  assert.match(broker, /name\s*=\s*"STREAM_TOKEN_BIND_HOST"\s+value\s*=\s*"0\.0\.0\.0"/);
  const brokerPublicAuthEnv = [...broker.matchAll(
    /env\s*\{\s*name\s*=\s*"(AUTH_MODE|FIREBASE_[A-Z0-9_]+)"\s*value\s*=\s*("[^"]*"|[^\s}]+)\s*\}/g,
  )].map(([, name, value]) => [name, value]);
  assert.deepEqual(brokerPublicAuthEnv, [
    ['AUTH_MODE', '"firebase"'],
    ['FIREBASE_PROJECT_ID', 'var.project_id'],
    ['FIREBASE_API_KEY', 'data.google_firebase_web_app_config.default.api_key'],
  ]);
  assert.match(broker, /name\s*=\s*"STREAM_TOKEN_SECRET"/);
  assert.match(broker, /memory\s*=\s*"512Mi"/);
  assert.doesNotMatch(broker, /memory\s*=\s*"256Mi"/);
  assert.doesNotMatch(broker, /PROXY_CAPABILITIES|egress-proxy/);
  assert.doesNotMatch(gateway, /STREAM_TOKEN_BIND_HOST/);
  const brokerMinInstances = variableBlock(variables, 'stream_token_min_instances');
  assert.match(brokerMinInstances, /default\s*=\s*0/);
  assert.match(
    brokerMinInstances,
    /condition\s*=\s*var\.stream_token_min_instances\s*>=\s*0\s*&&\s*floor\(var\.stream_token_min_instances\)\s*==\s*var\.stream_token_min_instances/,
  );
  assert.match(broker, /min_instance_count\s*=\s*var\.stream_token_min_instances/);
  assert.match(broker, /condition\s*=\s*var\.stream_token_min_instances\s*<=\s*var\.max_instances/);

  assert.match(brokerSecret, /role\s*=\s*"roles\/secretmanager\.secretAccessor"/);
  assert.match(brokerSecret, /member\s*=\s*"serviceAccount:\$\{google_service_account\.stream_token_broker\.email\}"/);
  assert.match(
    variableBlock(variables, 'stream_token_legacy_gateway_secret_access'),
    /default\s*=\s*true/,
    'the first migration apply must preserve legacy tenant sidecars',
  );
  assert.match(
    legacyGatewaySecret,
    /count\s*=\s*var\.stream_token_legacy_gateway_secret_access\s*\?\s*1\s*:\s*0/,
    'setting the migration gate false must remove the gateway secret binding',
  );
  assert.match(legacyGatewaySecret, /member\s*=\s*"serviceAccount:\$\{google_service_account\.gateway\.email\}"/);
  assert.match(iam, /to\s*=\s*google_secret_manager_secret_iam_member\.gateway_stream_token_legacy\[0\]/);
  const streamSecretAccessors = [...iam.matchAll(
    /resource "google_secret_manager_secret_iam_member" "([^"]+)" \{([\s\S]*?)(?=\nresource "|\n# ---|$)/g,
  )]
    .filter(([, , body]) => /secret_id\s*=\s*google_secret_manager_secret\.stream_token_secret\.secret_id/.test(body))
    .map(([, name]) => name)
    .sort();
  assert.deepEqual(
    streamSecretAccessors,
    ['gateway_stream_token_legacy', 'stream_token_broker'],
    'the completed false-gate state must leave only the broker accessor',
  );
  assert.match(outputs, /output "stream_token_legacy_gateway_secret_access_enabled"/);
  assert.match(outputs, /value\s*=\s*var\.stream_token_legacy_gateway_secret_access/);
  assert.match(brokerInvoker, /role\s*=\s*"roles\/run\.invoker"/);
  assert.match(brokerInvoker, /member\s*=\s*"serviceAccount:\$\{google_service_account\.gateway\.email\}"/);
  assert.doesNotMatch(brokerInvoker, /allUsers/);
  const brokerIamBindings = [...iam.matchAll(
    /resource "google_cloud_run_v2_service_iam_member" "([^"]+)" \{([\s\S]*?)(?=\nresource "|\n# ---|$)/g,
  )].filter(([, , body]) => /google_cloud_run_v2_service\.stream_token_broker\.name/.test(body));
  assert.equal(brokerIamBindings.length, 1, 'the broker must have one explicit invoker binding');
  assert.doesNotMatch(brokerIamBindings[0][2], /allUsers/, 'the broker must never be publicly invokable');

  for (const service of ['orchestrator']) {
    const resource = resourceBlock(pipeline, 'google_cloud_run_v2_service', service);
    const proxy = resource.indexOf('name  = "egress-proxy"');
    assert.ok(proxy > 0);
    assert.doesNotMatch(resource.slice(0, proxy), /secret_key_ref|INTERNAL_API_TOKEN/);
    assert.match(resource.slice(proxy), /name\s*=\s*"INTERNAL_API_TOKEN"\s+value\s*=\s*var\.internal_api_token/);
  }

  assert.doesNotMatch(`${cloudRun}\n${pipeline}`, /egress_proxy_enabled/);
  assert.doesNotMatch(iam, /(?:gateway|planner|coder)[^\n]*linear|linear[^\n]*(?:gateway|planner|coder)/i);
  assert.doesNotMatch(`${cloudRun}\n${pipeline}`, /proxy_internal_token/);
});

test('proxy artifact retention preserves a multi-revision broker rollback window', () => {
  const variables = read('deploy/gcp/terraform/variables.tf');
  const artifactRegistry = read('deploy/gcp/terraform/artifact_registry.tf');
  assert.match(variableBlock(variables, 'artifact_retention_count'), /default\s*=\s*[3-9][0-9]*/);
  assert.match(artifactRegistry, /keep_count\s*=\s*var\.artifact_retention_count/);
});

test('OpenSWE upstream is trusted proxy-only deployment configuration', () => {
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const variables = read('deploy/gcp/terraform/variables.tf');
  const block = variableBlock(variables, 'openswe_proxy_upstream');
  assert.match(block, /default\s*=\s*""/);
  assert.match(block, /without credentials, query, or fragment/);

  const egressEnvStart = cloudRun.indexOf('egress_env =');
  const proxyEnvStart = cloudRun.indexOf('proxy_plain_env =', egressEnvStart);
  assert.ok(egressEnvStart >= 0 && proxyEnvStart > egressEnvStart);
  assert.doesNotMatch(cloudRun.slice(egressEnvStart, proxyEnvStart), /OPENSWE_(?:URL|PROXY_UPSTREAM)/);
  assert.match(
    cloudRun.slice(proxyEnvStart),
    /OPENSWE_PROXY_UPSTREAM\s*=\s*trimspace\(var\.openswe_proxy_upstream\)/,
  );
});

test('orchestrator image packages every workspace its own dependency list declares', () => {
  // #283 moved the retired planner's HTTP surface into
  // services/orchestrator/src/agent-surface.js and added @software-factory/shared to the
  // service's dependencies, but left the image packaging only shared-core. The
  // check that used to live here asserted that stale shape as if it were a
  // preference, so the mismatch built green and died at boot with
  // MODULE_NOT_FOUND — npm ci never resolves a local require, and Cloud Run had
  // no earlier revision of a service Terraform was still creating. Pairing is
  // the invariant now: whatever the package.json declares must be copied AND
  // selected, so the Dockerfile cannot drift from the dependency list again.
  const deps = JSON.parse(read('services/orchestrator/package.json')).dependencies || {};
  const dockerfile = read('deploy/gcp/Dockerfile.orchestrator');
  for (const name of ['shared-core', 'shared']) {
    const declared = deps[`@software-factory/${name}`] !== undefined;
    assert.equal(
      dockerfile.includes(`COPY packages/${name}/`),
      declared,
      `COPY packages/${name}/ must be present exactly when @software-factory/${name} is a dependency`,
    );
    assert.equal(
      dockerfile.includes(`--workspace=@software-factory/${name}`),
      declared,
      `@software-factory/${name} must be an npm ci workspace exactly when it is a dependency, `
      + 'otherwise the library ships with its own dependency tree missing',
    );
  }
  assert.match(dockerfile, /--workspace=@software-factory\/orchestrator/);

  // The half of the old rule that still means something: this is the durable
  // control plane, not the actor. Copying the whole workspace tree would turn it
  // into Dockerfile.substrate-actor, and no provider credential belongs in the
  // image or its environment — the egress sentinel is what the agents hold.
  assert.doesNotMatch(dockerfile, /COPY packages\/ \./);
  assert.doesNotMatch(dockerfile, /OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY/);
});

test('actor image installs the seccomp launcher for model-controlled commands', () => {
  // The retired deploy/gcp/Dockerfile.coder and Dockerfile.tester carried the
  // launcher; the substrate actor image is where model-generated code runs now,
  // so the guarantee moved with it.
  assert.equal(fs.existsSync(path.join(ROOT, 'deploy/gcp/Dockerfile.coder')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'deploy/gcp/Dockerfile.tester')), false);
  const dockerfile = read('deploy/gcp/Dockerfile.substrate-actor');
  const harness = read('packages/shared/src/agent/harnesses/deepagent.js');
  const runtime = read('packages/shared/src/agent/pipeline-stage-runtime.js');
  assert.match(dockerfile, /network-sandbox\.c/);
  assert.match(dockerfile, /-lseccomp/);
  assert.match(dockerfile, /apk add --no-cache git openssh-client ca-certificates bash libseccomp/);
  assert.match(dockerfile, /\/usr\/local\/bin\/ai-fleet-network-sandbox/);
  assert.match(harness, /NODE_ENV[\s\S]*production/);
  assert.match(harness, /EGRESS_PROXY_URL/);
  assert.match(harness, /exec[\s\S]*quoteShellArg\(launcher\)[\s\S]*quoteShellArg\(command\)/);
  assert.match(runtime, /isolateNetwork: process\.env\.NODE_ENV === 'production'/);
});

test('direct settings operator access is IAM-gated and never public', () => {
  const settings = read('deploy/gcp/terraform/settings_service.tf');
  assert.match(settings, /resource "google_cloud_run_v2_service_iam_member" "operator_invokes_settings"/);
  assert.match(settings, /trimspace\(var\.settings_operator_invoker\)/);
  assert.doesNotMatch(settings, /member\s*=\s*"allUsers"/);
});

test('tenant vault token derivation root is limited to settings and provisioner', () => {
  const settings = read('deploy/gcp/terraform/settings_service.tf');
  const provisioner = read('deploy/gcp/terraform/provisioner.tf');
  const cloudRun = read('deploy/gcp/terraform/cloud_run.tf');
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  assert.match(settings, /resource "google_secret_manager_secret" "org_s2s_signing_key"/);
  assert.match(settings, /member\s*=\s*"serviceAccount:\$\{google_service_account\.settings\.email\}"/);
  assert.match(provisioner, /provisioner_org_s2s_signing_key/);
  assert.doesNotMatch(cloudRun, /ORG_S2S_SIGNING_KEY/);
  assert.doesNotMatch(pipeline, /ORG_S2S_SIGNING_KEY/);
});

test('orchestrator can consume run-bound deployment approvals from settings', () => {
  const pipeline = read('deploy/gcp/terraform/pipeline.tf');
  const start = pipeline.indexOf('resource "google_cloud_run_v2_service" "orchestrator"');
  const end = pipeline.indexOf('\nresource "google_cloud_run_v2_service"', start + 1);
  const resource = pipeline.slice(start, end);
  assert.match(pipeline, /SETTINGS_URL\s*=\s*local\.settings_url/);
  assert.match(resource, /name\s*=\s*"INTERNAL_API_TOKEN"/);
  assert.match(pipeline, /pipeline_proxy_invokes_settings/);
  assert.doesNotMatch(pipeline, /pipeline_proxy_internal_token/);
});
