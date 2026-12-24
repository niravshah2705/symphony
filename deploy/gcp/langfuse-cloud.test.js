'use strict';

// Structural invariants for the Langfuse trace path on GKE.
//
// GKE has BOTH halves now, and that is what this suite is for. The hosted half is a
// client relationship: the egress sidecar's /langfuse route plus the
// `langfuse_base_url` / `langfuse_project_id` inputs, which stay required-input rather
// than guessed because `langfuse_logger` swallows a failed export (healthy probes, zero
// traces). The self-hosted half is deploy/gcp/terraform-observability/langfuse.tf, added
// 2026-12 on the shape docs/LANGFUSE_LOCAL_TO_GKE.md §5 recorded before the install
// existed. So the invariants here are the ones that survive having two conveyances: ONE
// install, in the ONE root that owns the trace plane; one Secret Manager home per
// credential; and no address for either half invented by a consumer.
//
// The route identity itself (prefix, auth family, key names, upstream default) is
// already pinned in packages/shared/src/egress.test.js, the injection and its
// fail-closed half in services/proxy/src/proxy.test.js, the four secret maps in
// packages/shared/src/egress-secret-parity.test.js, and the decision->metric binding in
// deploy/gcp/observability-config.test.js. Nothing here re-tests those.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const GCP = path.join(ROOT, 'deploy', 'gcp');

const litellmDir = path.join(GCP, 'terraform-litellm');
const obsDir = path.join(GCP, 'terraform-observability');
const obsTf = fs.readdirSync(obsDir).filter((f) => f.endsWith('.tf')).sort()
  .map((f) => read('deploy', 'gcp', 'terraform-observability', f)).join('\n');
/** Every other deploy/gcp terraform root, as `<name>\n<code>` pairs. */
function otherCloudTf() {
  return fs.readdirSync(GCP, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('terraform') && e.name !== 'terraform-observability')
    .map((e) => [e.name, allCloudTf(path.join(GCP, e.name))]);
}
const litellmTf = ['helm.tf', 'secrets.tf', 'variables.tf', 'outputs.tf']
  .map((f) => read('deploy', 'gcp', 'terraform-litellm', f)).join('\n');
const rootVars = read('deploy', 'gcp', 'terraform', 'variables.tf');
const rootLocals = read('deploy', 'gcp', 'terraform', 'locals.tf');
const deploySh = read('deploy', 'gcp', 'deploy.sh');
const bootstrapSh = read('deploy', 'gcp', 'bootstrap.sh');
const workflow = read('.github', 'workflows', 'deploy.yml');
const localScript = read('fleet-local', 'scripts', '20-langfuse.sh');
const localValues = read('fleet-local', 'deploy', 'langfuse', 'values.yaml');
const parityDoc = read('docs', 'LANGFUSE_LOCAL_TO_GKE.md');

/** Every .tf in every deploy/gcp root, as one string. */
function allCloudTf(dir = GCP, into = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) allCloudTf(full, into);
    else if (entry.name.endsWith('.tf')) into.push(fs.readFileSync(full, 'utf8'));
  }
  return into.join('\n');
}

/** Comments explain a decision; they are not evidence that code implements it. */
function codeOnly(source) {
  return source.split('\n').filter((line) => !/^\s*(#|\/\/|\*)/.test(line)).join('\n');
}

test('GKE installs exactly one Langfuse, and only the trace plane\'s root may own it', () => {
  // The rule is not "no self-hosting" — that was true until langfuse.tf landed, and docs/LANGFUSE_LOCAL_TO_GKE.md
  // §5 was written first precisely so the install would have constraints to satisfy. The rule is that
  // there is ONE install. Two would mean two chart versions, two `langfuse-web` Services, and
  // ../terraform's langfuse_base_url pointing at whichever one a plan happened to create last; a trace
  // store is only useful if every producer means the same one.
  const owners = [];
  for (const f of ['kps.tf', 'collector.tf', 'loki.tf', 'tempo.tf', 'agentevals.tf', 'langfuse.tf']) {
    const code = codeOnly(read('deploy', 'gcp', 'terraform-observability', f));
    if (/chart\s*=\s*"langfuse"/i.test(code)) owners.push(f);
  }
  assert.deepEqual(owners, ['langfuse.tf'], 'the Langfuse chart must be declared once, in the file whose Layout row claims it');

  const obsCode = codeOnly(obsTf);
  assert.match(obsCode, /repository\s*=\s*"oci:\/\/ghcr\.io\/langfuse\/langfuse-k8s\/charts"/,
    'the release must pull the chart Langfuse publishes, from the repository half only: the provider composes repository + chart, and a repository that already names the chart is refused at the GHCR token endpoint with a 403 that reads like a credentials problem');
  // Chart and app version are ONE decision, not two inputs an operator may set apart: chart 2.x is the
  // last line whose default appVersion still runs on the ClickHouse this fleet has (v4 needs >= 25.12).
  assert.match(obsCode, /version\s*=\s*var\.langfuse_chart_version/, 'the chart must be pinned by variable, like every other release here');
  assert.match(obsCode, /var\.langfuse_image_tag/, 'and so must the app image, which the chart would otherwise choose for itself');
  for (const [name, src] of otherCloudTf()) {
    const code = codeOnly(src);
    assert.doesNotMatch(code, /^resource\s+"[^"]+"\s+"[^"]*langfuse[^"]*"/m,
      `${name}: a Langfuse-named resource belongs in terraform-observability, the root that owns the trace plane`);
    assert.doesNotMatch(code, /chart\s*=\s*"[^"]*langfuse/i, `${name}: a second Langfuse helm release`);
  }

  // Nothing dials the in-cluster Service address of the KIND install (fleet-local/deploy/langfuse/
  // values.yaml, port-forwards.sh). It was the failure this suite existed for: a cloud deployment
  // aimed at localhost:3000 or at a kind Service exports into nothing, silently. terraform-observability
  // may name langfuse-web because it CREATES it; no other root may assume it.
  for (const [name, src] of otherCloudTf()) {
    assert.doesNotMatch(codeOnly(src), /langfuse-web/,
      `${name}: no deploy/gcp root but the one that installs the release may name the langfuse-web Service`);
  }
  assert.ok(/langfuse_web_service\s*=\s*"langfuse-web"/.test(obsCode),
    'the owning root states the Service name as a local, so the output and the values file cannot disagree about it');

  // The console half of the old "Langfuse gets no front of its own, not even an internal one"
  // rule, and it still holds: no browser ever reaches this install, and the access path stays
  // `kubectl port-forward`. The reachability half was relaxed in the same commit as
  // terraform-observability/front.tf's Langfuse section, because a Cloud Run orchestrator cannot
  // resolve a cluster Service name and the swallowed export failure made that a silent hole. What
  // replaced the blanket ban is the next test, which allows exactly one INTERNAL address.
  assert.doesNotMatch(obsCode, /kind\s*=\s*"(Ingress|Gateway|HTTPRoute|Certificate)"[^]{0,600}langfuse/is,
    'nothing here may expose a Langfuse console; the access path is kubectl port-forward');
  assert.match(localValues, /ingress:\s*\n\s*enabled: false/,
    'local stays unexposed too, or "same posture by construction" is a stale claim');
});

test('the Langfuse front is internal, on the collector\'s shape, and dark by default', () => {
  // RELAXED 2026-12, and this test is the replacement rather than a loosened regex. The rule that
  // died is "Langfuse gets no front of its own, not even an internal one": it assumed the OTLP sink
  // reaches Langfuse in-cluster, which is true for kagent pods and LiteLLM and false for the
  // orchestrator, a Cloud Run service that is both the exporter (packages/shared/src/agent/
  // langfuse.js) and the reader behind the Context Inspector
  // (services/orchestrator/src/routes/observability.js). A name it cannot resolve, plus a logger
  // that swallows failures, is a healthy deployment writing nothing.
  //
  // The rule that survived is the one worth more: no path from a browser to this install. So these
  // assertions are not "an internal address is allowed" — they are "ONLY an internal address, on
  // the same two values the collector's front already gates itself with".
  const frontTf = read('deploy', 'gcp', 'terraform-observability', 'front.tf');
  const frontCode = codeOnly(frontTf);
  const rootCode = codeOnly(obsTf);
  const block = (open) => {
    const found = new RegExp(open + '[\\s\\S]*?\\n}').exec(frontCode);
    assert.ok(found, `front.tf has no ${open.split('"').join(' ')}`);
    return found[0];
  };

  // (1) exactly two Langfuse-named Compute resources, and the address is a regional INTERNAL one.
  const compute = [...frontCode.matchAll(/resource\s+"(google_compute_[a-z_]+)"\s+"([a-z0-9_]*langfuse[a-z0-9_]*)"/gi)]
    .map((m) => `${m[1]}.${m[2]}`).sort();
  assert.deepEqual(compute, ['google_compute_address.langfuse_ilb', 'google_compute_firewall.langfuse_api'],
    `the Langfuse front is one address and one firewall rule; got ${compute.join(', ') || 'nothing'}`);
  const address = block('resource "google_compute_address" "langfuse_ilb"');
  assert.match(address, /address_type\s*=\s*"INTERNAL"/,
    'an EXTERNAL address_type here is a public trace sink — the exact thing the console rule exists to stop');
  assert.match(address, /purpose\s*=\s*"SHARED_LOADBALANCER_VIP"/,
    'a plain internal address (purpose "") is refused by the GKE controller for an ILB Service');
  assert.match(address, /name\s*=\s*"observability-langfuse-ilb"/,
    'the reserved name is what an operator adopts back through langfuse_ilb_ip after a pool teardown');
  // A global address or a target proxy is public by construction, in any root.
  assert.doesNotMatch(codeOnly(allCloudTf()), /resource\s+"google_compute_(global_address|target_tcp_proxy|ssl_certificate)"\s+"[^"]*langfuse/i,
    'no deploy/gcp root may give Langfuse a global or proxied front of any kind');

  // (2) the Service: a LoadBalancer with the Internal annotation, in the install's namespace,
  // selecting the WEB pods only, on the port the release actually listens on.
  const svc = block('resource "kubernetes_service_v1" "langfuse_front"');
  assert.match(svc, /type\s*=\s*"LoadBalancer"/, 'an ILB front is a LoadBalancer Service with the Internal annotation, not a ClusterIP one');
  assert.match(svc, /"cloud\.google\.com\/load-balancer-type"\s*=\s*"Internal"/,
    'without the annotation GKE provisions an EXTERNAL LB and the front is public whatever the address says');
  assert.match(svc, /networking\.gke\.io\/load-balancer-ip-addresses"\s*=\s*google_compute_address\.langfuse_ilb\[0\]\.name/,
    'the annotation takes the address NAME while loadBalancerIP takes the VALUE — an IP literal here is rejected at forwarding-rule create, so the front quietly keeps an ephemeral address');
  assert.match(svc, /namespace\s*=\s*var\.langfuse_namespace/,
    'the Service must live where the pods do; a front declared in `telemetry` selects nothing');
  assert.match(svc, /selector\s*=\s*local\.langfuse_web_pod_selector/,
    'one local for the pod labels, so the front and any future policy cannot drift from the chart');
  assert.match(svc, /port\s*=\s*local\.langfuse_web_port/,
    'the API port comes from the same local as langfuse_url, not a second literal 3000');
  // The selector's `app.kubernetes.io/name` is the CHART name. Asserted against the literal because
  // a front that selects no pod still binds its address and then refuses every connection.
  const selector = /langfuse_web_pod_selector\s*=\s*\{[\s\S]*?\n\s*\}/.exec(rootCode);
  assert.ok(selector, 'langfuse.tf must state the web pod labels as a local');
  assert.match(selector[0], /"app\.kubernetes\.io\/name"\s*=\s*"langfuse"/,
    'the chart labels its pods with the chart name, not the Service name — `langfuse-web` here selects no pod');
  assert.match(selector[0], /"app"\s*=\s*"web"/,
    'and `app=web` is the only axis separating web from worker; without it API traffic lands on a pod with no listener');

  // (3) one value on each axis of the grant — the pair the collector front already reads, so the two
  // fronts cannot disagree about who may dial this VPC.
  const rule = block('resource "google_compute_firewall" "langfuse_api"');
  assert.match(rule, /source_ranges\s*=\s*\[var\.cloud_run_egress_cidr\]/,
    'the SAME cidr the collector rule allows: two variables is how a front ends up admitting a range nothing else expects');
  assert.match(rule, /target_tags\s*=\s*\[local\.observability_node_tag\]/,
    'one local for the pool tag, shared with node_pool.tf — GKE\'s auto tag changes hash on auto-repair and the rule quietly stops matching');
  assert.match(rule, /ports\s*=\s*\[tostring\(local\.langfuse_web_port\)\]/,
    'the rule allows the port the Service exposes, from the same local');
  // And no pod-level half, deliberately — see front.tf's header. A policy naming namespaces this
  // root does not own is the outage that appears the day network_policy_config is enabled.
  assert.doesNotMatch(frontCode, /resource "kubernetes_manifest" "[^"]*langfuse/,
    'no NetworkPolicy for the Langfuse front: its in-cluster dialers are not all owned by this root, so a partial policy would be the only thing restricting traffic that is unrestricted today');

  // (4) dark on three flags, each with a reason to stay separate.
  assert.match(rootCode, /langfuse_front_enabled\s*=\s*var\.stack_enabled && var\.langfuse_enabled && var\.langfuse_front_enabled/,
    'the front needs the cluster, the release, and the operator saying so: one flag for all three would publish a trace store as a side effect of installing it');
  const frontVar = /variable "langfuse_front_enabled" \{[\s\S]*?\n\}/.exec(read('deploy', 'gcp', 'terraform-observability', 'variables.tf'));
  assert.ok(frontVar, 'langfuse_front_enabled must be declared');
  assert.match(frontVar[0], /default\s*=\s*false/, 'and it must default off, like every other front in this repo');

  // (5) what ../terraform may be given, and what it must still refuse.
  const urlVar = /variable "langfuse_base_url" \{[\s\S]*?\n\}/.exec(rootVars);
  assert.ok(urlVar, '../terraform must still declare langfuse_base_url');
  assert.ok(urlVar[0].includes('regex("^https?://[^/?#@[:space:]]+$"'),
    'the validation accepts an http origin now — the front address is one — and still rejects a path, query, fragment, credentials or space');
  assert.ok(!/regex\("\^https:\/\//.test(urlVar[0]),
    'the old https-only clause is gone rather than widened alongside, or the error message and the rule disagree');
  const pipelineCode = codeOnly(read('deploy', 'gcp', 'terraform', 'pipeline.tf'));
  assert.ok(pipelineCode.includes('regex("^http://", trimspace(var.langfuse_base_url))'),
    'pipeline.tf pairs an http origin with an egress flag: http on a service with no vpc_access is the silently-dead sink this whole section exists to avoid');
  assert.match(pipelineCode, /var\.telemetry_vpc_egress_enabled\n?\s*\|\|\s*var\.substrate_vpc_egress_enabled/,
    'either egress flag routes the orchestrator onto the VPC, matching local.orchestrator_vpc_access');

  // (6) the outputs are the only place an operator reads the address, and neither emits a value.
  const outs = codeOnly(read('deploy', 'gcp', 'terraform-observability', 'outputs.tf'));
  assert.match(outs, /output "langfuse_front_base_url" \{[\s\S]*?local\.langfuse_front_enabled \? "http:\//,
    'the Cloud Run-facing literal is emitted only when the front exists, so a dark flag yields "" and the consumer root keeps its hosted default');
  assert.match(outs, /output "langfuse_public_base_url" \{[\s\S]*?description = "The IN-CLUSTER web address/,
    'the in-cluster DNS output stays, and stays labelled as in-cluster: it is what ../terraform-litellm dials and what ../terraform must not');
});


test('the stores Secret the workflow mirrors is the map secrets.tf declares', () => {
  // secrets.tf's comment claims CI mirrors exactly its set; this is that claim, checked against the
  // workflow text. A key in the root but not in the step is a pod stuck in CreateContainerConfigError
  // with only a Secret name to read, and deploy.yml's own cross-check only runs once state has outputs
  // — which a greenfield run does not have.
  const obsCode = codeOnly(obsTf);
  assert.match(obsCode, /langfuse_k8s_secret_ids = merge\(/,
    'secrets.tf must merge the owned and shared langfuse maps into one langfuse_k8s_secret_ids');
  const inRoot = [];
  for (const map of ['langfuse_secret_keys', 'langfuse_shared_secret_keys']) {
    const body = obsCode.match(new RegExp(map + ' = var\\.langfuse_enabled \\? \\{([\\s\\S]*?)\\} : \\{\\}'));
    assert.ok(body, `secrets.tf declares no ${map}`);
    for (const m of body[1].matchAll(/"([^"]+)"\s*=\s*(?:"[^"]+"|var\.[a-z_]+)/g)) inRoot.push(m[1]);
  }
  assert.ok(inRoot.length >= 8, `secrets.tf lists ${inRoot.length} keys; the pair, the two shared store passwords and the four owned values must all be there`);
  const mirror = /LF_STORE_KEYS: >-([\s\S]*?)\n\s*working-directory/.exec(codeOnly(workflow));
  assert.ok(mirror, 'deploy.yml must fold the langfuse-stores mirror list into LF_STORE_KEYS');
  const inWorkflow = [...mirror[1].matchAll(/^\s*([a-z-]+)=[a-z0-9-]+\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(inWorkflow.sort(), [...new Set(inRoot)].sort(),
    'deploy.yml and secrets.tf disagree about what `langfuse-stores` holds');
  for (const key of ['langfuse-public-key', 'langfuse-secret-key']) {
    assert.ok(inRoot.includes(key) && inWorkflow.includes(key), `${key} must be mirrored into the Secret by both halves`);
  }
});

test('the Langfuse pair has one Secret Manager home, and terraform-litellm only reads it', () => {
  // CLAUDE.md: a credential lives in exactly one place. Two containers holding the same
  // pk/sk means two rotation paths and one audit gap — the same rule that retired
  // flexprice-postgres-password in favour of fleet-postgres-password.
  const owned = /litellm_secret_ids = \{([\s\S]*?)\}/.exec(litellmTf);
  assert.ok(owned, 'terraform-litellm must declare its owned container inventory');
  assert.doesNotMatch(owned[1], /langfuse/, 'this root must not create a container for a pair the root stack owns');
  assert.match(litellmTf, /litellm_shared_secret_ids = var\.langfuse_enabled \? var\.langfuse_secret_ids : \{\}/);
  for (const id of ['langfuse-public-key', 'langfuse-secret-key']) {
    assert.ok(rootVars.includes(`"${id}"`), `${id} must be created by ../terraform's extra_secret_ids`);
    assert.match(deploySh, new RegExp(`seed_secret ${id}`), `${id} needs a seeding path an operator can follow`);
    assert.match(bootstrapSh, new RegExp(`ensure_secret ${id}`), `${id} must survive a bootstrap re-run`);
  }
  // Reading a cross-root container is authorised by the project-level role bootstrap.sh
  // grants gh-deployer, so a second IAM binding in the litellm root would be a second
  // path to the same permission.
  assert.doesNotMatch(litellmTf, /google_secret_manager_secret\w*\.litellm_langfuse/,
    'no resource for a container this root does not own');

  // The Kubernetes Secret keeps its name (fleet-local/scripts/verify-e2e.sh:147 reads
  // the literal); only its source moved.
  assert.match(litellmTf, /default\s*=\s*"litellm-langfuse-keys"/);
  const mirror = /- name: Mirror the Secret Manager values into the cluster\n        env:\n          # Spelled from the module's own inventory([\s\S]*?)\n      - name: Validate configuration/.exec(workflow);
  assert.ok(mirror, 'the litellm mirror step is missing or renamed');
  assert.doesNotMatch(mirror[1], /access litellm-langfuse-keys/, 'CI must not read a retired container');
  assert.match(mirror[1], /LANGFUSE_SECRET_IDS: langfuse-public-key langfuse-secret-key/);
});

test('the callback host is required, never guessed, and never a duplicate of the Secret', () => {
  const host = /LANGFUSE_HOST = ([^\n]+)/.exec(codeOnly(litellmTf));
  assert.ok(host, 'helm.tf must render LANGFUSE_HOST for the callback');
  assert.match(host[1], /var\.langfuse_host/, 'the host comes from the operator input only');
  // LANGFUSE_HOST as a Secret key AND an envVars entry is two sources for one URL — the
  // shape fleet-local's --reuse-values patch left behind.
  const keys = /^          LANGFUSE_KEYS: ([^\n]*)$/m.exec(workflow);
  assert.ok(keys, 'the mirror step must declare its Langfuse key list');
  assert.ok(!/LANGFUSE_HOST/.test(keys[1]), 'the pair is the Secret; the host is envVars');
  assert.match(litellmTf, /precondition \{\s*\n\s*condition\s*=\s*!var\.langfuse_enabled \|\| trimspace\(var\.langfuse_host\) != ""/,
    'enabled-without-a-host must fail the plan; a precondition, because cross-variable validation needs Terraform >= 1.9');
});

test('the cloud trace surface is operator-settable and reaches every container', () => {
  // The point of the root-stack variables is that common_env forwards them; a variable
  // nothing emits is a setting that looks configurable and does nothing.
  for (const name of ['langfuse_environment', 'langfuse_service_name', 'langfuse_base_url', 'langfuse_project_id']) {
    assert.match(rootVars, new RegExp(`variable "${name}" \\{`), `terraform must declare var.${name}`);
    assert.match(deploySh, new RegExp(`-var="${name}=\\$\{LANGFUSE_[A-Z_]+\\}"`),
      `deploy.sh must forward ${name}, or the variable is unreachable from the documented path`);
  }
  const env = codeOnly(rootLocals);
  // Unconditional: both have non-empty defaults, so emitting them always is behaviour-
  // identical to the code default and visible in a plan.
  assert.match(env, /LANGFUSE_ENVIRONMENT\s*=\s*var\.langfuse_environment/);
  assert.match(env, /LANGFUSE_SERVICE_NAME\s*=\s*var\.langfuse_service_name/);
  // Conditional: an empty override must NOT ship as an empty env var, because the
  // consumer falls back on absence (langfuseUpstream / traceUrlFor).
  for (const name of ['LANGFUSE_BASE_URL', 'LANGFUSE_PROJECT_ID']) {
    assert.match(env, new RegExp(`trimspace\\(var\\.[a-z_]+\\) != "" \\? \\{ ${name} = trimspace\\(var\\.[a-z_]+\\) \\} : \\{\\}`),
      `${name} must be emitted only when set`);
  }
  // And the secret pair must stay out of the plaintext env, by the same rule that keeps
  // every other provider key out of an agent container's env.
  assert.doesNotMatch(env, /LANGFUSE_PUBLIC_KEY|LANGFUSE_SECRET_KEY/,
    'the pair is resolved by the settings service and injected by the sidecar, never rendered into common_env');
});

test('the parity doc is a record, not a prediction', () => {
  // The two literals the local installer actually runs, read from the script and the
  // values file rather than from prose: a local bump that forgets the doc is exactly how
  // "cloud matches local" becomes a stale claim.
  const chart = /--version ([0-9.]+)/.exec(localScript);
  const image = /tag:\s*"([^"]+)"/.exec(localValues);
  assert.ok(chart && image, 'the local installer must pin a chart version and an image tag');
  assert.ok(parityDoc.includes(chart[1]), `docs must state the chart version 20-langfuse.sh installs (${chart[1]})`);
  assert.ok(parityDoc.includes(image[1]), `docs must state the image tag values.yaml pins (${image[1]})`);
  assert.match(parityDoc, /v4 requires ClickHouse/, 'and the reason the pin stops at v3');

  // And the cloud install pins the SAME pair. This is the only place the two halves of the suite meet:
  // the doc records local's literals, the root reads its own variables, and if the two drift the cloud
  // release silently runs a schema the shared ClickHouse has never seen.
  const obsVars = read('deploy', 'gcp', 'terraform-observability', 'variables.tf');
  const cloudChart = /variable "langfuse_chart_version"[^{]*\{[^}]*default\s*=\s*"([^"]+)"/s.exec(obsVars);
  const cloudImage = /variable "langfuse_image_tag"[^{]*\{[^}]*default\s*=\s*"([^"]+)"/s.exec(obsVars);
  assert.ok(cloudChart && cloudImage, 'terraform-observability must pin the Langfuse chart and image in variables.tf');
  assert.equal(cloudChart[1], chart[1], 'the cloud chart version must equal the one 20-langfuse.sh installs');
  assert.equal(cloudImage[1], image[1], 'the cloud image tag must equal the one values.yaml pins');
  assert.ok(parityDoc.includes(cloudChart[1]) && parityDoc.includes(cloudImage[1]),
    'and the doc must state both, since it is the parity record for both halves');

  // The constraints a future install inherits, each recorded rather than rediscovered.
  for (const needed of [
    'shared-stores/fleet-postgres',
    'flexprice-clickhouse',
    'Blob store = GCS, not a sixth RustFS',
    'ClusterIP only',
    'One home for the pair, unchanged',
  ]) {
    assert.ok(parityDoc.includes(needed), `docs/LANGFUSE_LOCAL_TO_GKE.md §5 must record: ${needed}`);
  }
  // The APPLY.md pointers the operator follows from here.
  const applyMd = read('deploy', 'gcp', 'terraform-litellm', 'APPLY.md');
  assert.match(applyMd, /^## 5\. Langfuse, if you turn it on$/m);
  assert.match(applyMd, /^## 8\. Retiring the `litellm-langfuse-keys` container$/m);
  assert.match(applyMd, /terraform state rm 'google_secret_manager_secret\.litellm\["litellm-langfuse-keys"\]'/,
    'the removal is a destroy CI refuses, so the runbook has to name state rm');
});

test('no langfuse precondition fails its own default', () => {
  // A guard that its own shipped value violates is worse than no guard: the plan dies on the
  // first enable attempt, and the operator reads the error as a wrong input rather than as a bug
  // in the assertion. This caught `^24\.9` meeting `clickhouse/clickhouse-server:24.9-alpine` —
  // anchored at the string start, so it refused the default it was written to protect.
  const lf = read('deploy', 'gcp', 'terraform-observability', 'langfuse.tf');
  const vars = read('deploy', 'gcp', 'terraform-observability', 'variables.tf');
  const def = (name) => {
    const m = new RegExp(`variable "${name}"[^{]*\\{[^}]*default\\s*=\\s*"([^"]+)"`, 's').exec(vars);
    return m ? m[1] : null;
  };
  const image = def('langfuse_clickhouse_init_image');
  assert.ok(image, 'langfuse_clickhouse_init_image must carry a default, or the guard has nothing to run against');
  const guard = /condition\s*=\s*can\(regex\("([^"]+)", var\.langfuse_clickhouse_init_image\)\)/.exec(lf);
  assert.ok(guard, 'the db-init client version is no longer guarded at all');
  assert.ok(new RegExp(guard[1].replace(/\\\\/g, '\\')).test(image),
    `the ${guard[1]} guard rejects its own default ${image}: enabling the instance cannot plan`);
  // The other two pins, as the pair they are: the app image stops at v3 because the shared
  // ClickHouse is 24.9, and the init client is that same 24.9 line.
  assert.doesNotMatch(def('langfuse_image_tag'), /^4\./, 'langfuse v4 needs ClickHouse >= 25.12, which the shared server is not');
  assert.ok(/24\.9/.test(image), 'the init client must be the line the flexprice server runs');
});

// The shape a `terraform validate` passes and a targeted apply never reaches: a `locals` block is
// evaluated whether or not the resources it names exist, so an unguarded index on a
// `count = var.langfuse_enabled ? 1 : 0` resource makes the DEFAULT — flag off — refuse to plan.
// Live on main 2026-12: `@@GSA_EMAIL@@` indexed the GSA from inside the values substitution chain,
// and the fleet that never turned the feature on failed its telemetry deploy with
// `Invalid index … google_service_account.langfuse is empty tuple`. outputs.tf survives the same
// index because it guards inside one conditional expression, which Terraform short-circuits; a
// reference that crosses two graph nodes does not get that treatment.
test('a dark langfuse_enabled never indexes a gated resource from a local', () => {
  const lf = read('deploy', 'gcp', 'terraform-observability', 'langfuse.tf');
  const body = codeOnly(lf);
  const locals = body.slice(0, body.indexOf('\nresource '));
  assert.ok(locals.length > 400, 'the locals block was not found, so this test would pass on an empty slice');
  for (const line of locals.split('\n')) {
    if (!/[a-z_]+\.[a-z_]+\[0\]/.test(line)) continue;
    assert.ok(/var\.langfuse_enabled \?/.test(line),
      `langfuse.tf's locals index a gated resource without the flag guarding it: ${line.trim()}`);
  }
  assert.ok(/langfuse_gsa_email\s+= var\.langfuse_enabled \? google_service_account\.langfuse\[0\]\.email : ""/.test(locals),
    'the identity the values file substitutes must come from one guarded local, so the chain reads a local and never a resource');
  assert.ok(lf.includes('"@@GSA_EMAIL@@", local.langfuse_gsa_email'),
    'the @@GSA_EMAIL@@ token must still be substituted, from the guarded local');
  assert.ok(/storageProvider\s*=\s*"gcs"/.test(lf) || lf.includes('storageProvider'),
    'the blob store stays the chart-native gcs provider: Workload Identity is what makes the dark-flag rendering of an empty GSA email harmless');
});

// The install's first live failure, 2026-12: `langfuse-web` crash-looped on
// `failed to open database: code: 516, default: Authentication failed: password is incorrect, or
// there is no user with such name` while the mirrored ClickHouse password was correct in all three
// places it lives (Secret Manager, `flexprice-secrets`, `langfuse-stores`). The root was dialing the
// server as `default`, and the shared release's only user with a password is the one its own values
// file names. A credential that is right, presented under the wrong name, is an auth error — so the
// name is pinned to the other root's file rather than to a guess about the server.
test('the clickhouse identity is read from the root that owns the server', () => {
  const obsVars = read('deploy', 'gcp', 'terraform-observability', 'variables.tf');
  const defaultOf = (name) => {
    const m = new RegExp(`variable "${name}[^{]*\\{[^}]*default\\s*=\\s*"([^"]+)"`, 's').exec(obsVars);
    assert.ok(m, `variable ${name} has no readable default`);
    return m[1];
  };
  const flexValues = read('deploy', 'gcp', 'terraform-flexprice', 'values', 'base.yaml');
  const chBlock = flexValues.slice(flexValues.indexOf('\nclickhouse:'), flexValues.indexOf('\n  standalone:'));
  const user = /username:\s*(\S+)/.exec(chBlock);
  assert.ok(user, 'terraform-flexprice no longer names its clickhouse.username where this test can read it');
  assert.equal(defaultOf('langfuse_clickhouse_user'), user[1],
    'langfuse must connect as the user the shared release creates: `default` exists implicitly with no password, and a password sent for it is refused as bad auth');
  const tfvars = read('deploy', 'gcp', 'terraform-observability', 'terraform.tfvars.example');
  assert.ok(!/langfuse_clickhouse_user\s*=\s*"default"/.test(tfvars),
    'the example must not carry the user that crash-looped the web pod');
  // The same reasoning already held for Postgres; the two halves must not disagree about the server.
  assert.equal(defaultOf('langfuse_postgres_user'), user[1], 'postgres and clickhouse share one role name on the shared stores');
});

// A Job whose readiness probe includes its credentials cannot tell "not up yet" from "never will
// be": the unbounded `until SELECT 1` sat Running for the whole apply while `wait = true` held
// Terraform, and scrolled `waiting for clickhouse` — about a server that was up and answering.
test('the clickhouse db-init wait is bounded and prints the server error', () => {
  const lf = read('deploy', 'gcp', 'terraform-observability', 'langfuse.tf');
  const script = lf.slice(lf.indexOf('langfuse_ch_init_script = ['), lf.indexOf('langfuse_ch_init_image_ref'));
  assert.ok(script.length > 200, 'the clickhouse init script was not found');
  assert.ok(/-ge 30/.test(script), 'the wait must be bounded, or a permanent auth failure looks like a slow server forever');
  assert.ok(/sleep 2/.test(script), 'the bound is attempts times a sleep; both halves must be explicit');
  assert.ok(/>&2/.test(script), 'the exhausted case must say so on stderr');
  assert.ok(/ch \\"SELECT 1\\" \|\| true/.test(script),
    'the final attempt must run un-suppressed so `Authentication failed` reaches the Job log instead of /dev/null');
});

// The cutover runbook is the one part of the self-hosted path no precondition can enforce: every
// individual step is a legal plan, and doing them out of order splits the fleet's trace record in two
// with nothing reporting an error. So the section is tested against the code it tells an operator to
// run. A variable renamed in the workflow, an output dropped from the root, or a gate narrowed on one
// side turns §7 into instructions that fail halfway through a live migration, which is worse than no
// instructions — the operator has already re-keyed the pair by then.
test('the hosted → self-hosted cutover runbook matches the code it points at', () => {
  const at = parityDoc.indexOf('## 7. Cutover: hosted → self-hosted, in order');
  assert.ok(at > 0, 'docs/LANGFUSE_LOCAL_TO_GKE.md must carry §7, the ordered cutover');
  const section = parityDoc.slice(at);
  assert.ok(section.length > 3000, `§7 is ${section.length} chars: too short to be a runbook`);

  // (1) every repository variable §7 sets or deletes is one the workflow actually reads. The reverse
  // would be a dial an operator turns and nothing consumes.
  const set = [...new Set([...section.matchAll(/gh variable (?:set|delete) ([A-Z_]+)/g)].map((m) => m[1]))];
  assert.ok(set.length >= 10, `§7 should name the plane, install, front and consumer variables; found ${set.length}`);
  for (const name of set) {
    assert.ok(workflow.includes(`vars.${name}`),
      `§7 tells an operator to set ${name}, which .github/workflows/deploy.yml never reads`);
  }
  for (const must of ['OBSERVABILITY_STACK_ENABLED', 'OBSERVABILITY_LANGFUSE_ENABLED',
    'OBSERVABILITY_LANGFUSE_FRONT_ENABLED', 'LANGFUSE_BASE_URL', 'LITELLM_LANGFUSE_HOST',
    'SUBSTRATE_VPC_EGRESS_ENABLED']) {
    assert.ok(set.includes(must), `§7 must set ${must}: the cutover is these dials and no others`);
  }
  // The BFF is the consumer that must NOT need a dial: it resolves the in-cluster address from
  // OBSERVABILITY_LANGFUSE_ENABLED, and a runbook that sets FLEET_LANGFUSE_HOST anyway installs the
  // override nobody will remove when the install moves again.
  assert.match(section, /FLEET_LANGFUSE_HOST/, '§7 still has to name the override it refuses to set');
  assert.ok(!set.includes('FLEET_LANGFUSE_HOST'),
    'the fleet BFF keeps resolving the ClusterIP name itself; the runbook must not create a second source for it');

  // (2) every address §7 pastes is an output the emitting root declares.
  const obsOutputs = read('deploy', 'gcp', 'terraform-observability', 'outputs.tf');
  const outputs = [...new Set([...section.matchAll(/terraform output -raw ([a-z_]+)/g)].map((m) => m[1]))];
  assert.deepEqual(outputs.sort(), ['langfuse_front_base_url', 'langfuse_public_base_url'],
    'the two dialer-dependent addresses are the whole point of step 5; a third name means the runbook invented one');
  for (const name of outputs) {
    assert.ok(obsOutputs.includes(`output "${name}" {`),
      `§7 pastes ${name}, which terraform-observability/outputs.tf does not declare`);
  }

  // (3) the two origin gates accept and refuse the same set. They disagreed in the field: deploy.sh
  // still refused the plain-https origin after variables.tf was widened for the front address, so the
  // documented by-hand path rejected exactly what the module was changed to accept.
  const tfGate = /can\(regex\("(\^\S+)", trimspace\(var\.langfuse_base_url\)\)\)/.exec(rootVars);
  const shGate = /LANGFUSE_BASE_URL" =~ (\^\S+) \]\]/.exec(deploySh);
  assert.ok(tfGate && shGate, 'both langfuse_base_url gates must exist; the plan and the script refuse the same set');
  assert.equal(shGate[1], tfGate[1],
    'deploy.sh and terraform/variables.tf must validate the origin with ONE pattern, or a value passes the plan and dies in the script');
  // Go and bash honour a POSIX class inside a bracket expression; JavaScript reads [:space:] as the
  // letter set, so translate before testing the semantics of the shared pattern.
  const re = new RegExp(tfGate[1].replace(/\[:space:\]/g, '\\s'));
  for (const ok of ['https://cloud.langfuse.com', 'https://us.cloud.langfuse.com', 'http://10.10.20.21:3000']) {
    assert.ok(re.test(ok), `the widened gate must accept ${ok}`);
  }
  for (const bad of ['http://langfuse-web.langfuse.svc.cluster.local:3000/', 'https://host/path',
    'http://pub:sec@host', 'ftp://host', 'https://host x', 'cloud.langfuse.com']) {
    assert.ok(!re.test(bad), `the gate must still refuse ${bad}`);
  }
  // Empty is legal on both paths: it is the vendor default, not a missing value.
  assert.match(rootVars, /trimspace\(var\.langfuse_base_url\) == "" \|\|/, 'an empty origin stays legal in Terraform');
  assert.match(deploySh, /\[\[ -n "\$LANGFUSE_BASE_URL" &&/, 'and in the script');
  assert.match(deploySh, /langfuse_front_base_url/,
    'the message that refuses an origin must name the output that produces the self-hosted one');

  // (4) CI can reach every input §7 turns, or the next merge-to-main apply silently reverts an
  // operator's self-hosted fleet to the vendor — the bug that made half a fleet trace to one project.
  assert.match(workflow, /-var="langfuse_base_url=\$\{\{ vars\.LANGFUSE_BASE_URL \}\}"/,
    'the root stack must take langfuse_base_url from a repository variable');
  assert.match(workflow, /LANGFUSE_FRONT_ENABLED: \$\{\{ vars\.OBSERVABILITY_LANGFUSE_FRONT_ENABLED \}\}/);
  assert.match(workflow, /LANGFUSE_ILB_IP: \$\{\{ vars\.OBSERVABILITY_LANGFUSE_ILB_IP \}\}/);
  // Guarded, not unconditional: an empty -var=bool is a plan error, and the module default is the
  // thing that must survive an unset variable.
  assert.match(workflow, /\[ -n "\$\{LANGFUSE_FRONT_ENABLED:-\}" \] && ARGS="\$ARGS -var=langfuse_front_enabled=\$LANGFUSE_FRONT_ENABLED"/);
  assert.match(workflow, /\[ -n "\$\{LANGFUSE_ILB_IP:-\}" \]\s+&& ARGS="\$ARGS -var=langfuse_ilb_ip=\$LANGFUSE_ILB_IP"/);
  // One line, both halves: an operator reads the Mode echo to decide whether to trust the plan, so a
  // summary that prints the install flag and not the front flag is how a dark front goes unnoticed.
  assert.match(workflow, /Mode: .*langfuse .*LANGFUSE_ENABLED.*front .*LANGFUSE_FRONT_ENABLED/,
    'the Mode summary must print the front state too: an operator decides whether to trust the plan from that line');
  assert.match(workflow, /terraform output -raw langfuse_front_base_url/,
    'the job that installs the front must print the literal to paste into LANGFUSE_BASE_URL');
  assert.match(workflow, /docs\/LANGFUSE_LOCAL_TO_GKE\.md §7/, 'and point at the runbook for the rest of the order');
  assert.doesNotMatch(workflow, /Langfuse has no front, and that is the design/,
    'the echo that asserted no front is stale now that front.tf can add one; a stale certainty in a deploy log is how an operator talks themselves out of the flag that works');

  // (5) GCP_DEPLOY.md defers to §7 rather than restating an address rule it can get wrong (it did).
  const gcpDeploy = read('docs', 'GCP_DEPLOY.md');
  assert.match(gcpDeploy, /§7 is the order/, 'the operator doc must hand the order to §7');
  assert.doesNotMatch(gcpDeploy, /repoints\s*\n?`langfuse_base_url` at the root's `langfuse_public_base_url`/,
    'the in-cluster name is the wrong literal for the root stack; that sentence sent Cloud Run consumers a host they cannot resolve');
  assert.match(gcpDeploy, /langfuse_front_base_url[^.]*LANGFUSE_BASE_URL|LANGFUSE_BASE_URL[^.]*langfuse_front_base_url/s,
    'and it must name the two halves that belong together');

  // (6) the order itself, as positions rather than as prose.
  const step = (n) => section.indexOf(`**${n}.`);
  for (const n of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) assert.ok(step(n) > 0, `§7 is missing step ${n}`);
  assert.ok(step(4) < section.indexOf('gh variable set LANGFUSE_BASE_URL'),
    'no address moves before the pair is redeployed: a consumer holding a hosted key against an in-cluster URL is a 401 nobody prints');
  assert.ok(step(2) < step(3) && step(3) < step(4),
    'the pair and the install flags are one step, the headless result is the next, and the consumer redeploy follows them');
  assert.ok(step(8) > step(7), 'retention is last, because it is the only step that deletes');

  // (7) the pair is re-keyed as versions, never by destroying one, and never read into a terminal.
  assert.match(section, /versions add "\$S"/, 'a new key is a new version');
  assert.match(section, /versions disable "\$OLD"/, 'and the previous one is disabled');
  assert.match(section, /versions enable /, 'rollback is the inverse, so it must be written down while the old version still exists');
  assert.doesNotMatch(section, /versions delete/, 'deleting a version has no rollback and no second chance');
  assert.doesNotMatch(section, /versions access latest --secret=langfuse-(public|secret)-key/,
    'the pair is never printed; only langfuse-admin-password is read back, and only because it has no other path to the console');

  // (8) the pair is minted BEFORE the release boots, and the install is what puts it in the project.
  // Headless init creates on startup only what is absent, so this ordering is not housekeeping: boot with
  // the hosted pair still live in the containers and the self-hosted project is created with the SAME key
  // strings — one pair valid on two instances, which is the split trace record with every probe green.
  // Mint after the first boot instead and nothing rotates: the project keeps the key it was built with.
  const lfValues = read('deploy', 'gcp', 'terraform-observability', 'values', 'langfuse', 'base.yaml');
  for (const [env, key] of [['LANGFUSE_INIT_PROJECT_PUBLIC_KEY', 'langfuse-public-key'],
    ['LANGFUSE_INIT_PROJECT_SECRET_KEY', 'langfuse-secret-key']]) {
    assert.match(lfValues, new RegExp(`- name: ${env}\\s*\\n\\s*valueFrom:\\s*\\n\\s*secretKeyRef:\\s*\\n\\s*name: @@SECRET_NAME@@\\s*\\n\\s*key: ${key}\\b`),
      `§7 step 3 promises the install provisions ${key} from the mirrored Secret; base.yaml must still wire ${env} that way`);
  }
  const mint = section.indexOf('rekey langfuse-secret-key');
  const enable = section.indexOf('gh variable set OBSERVABILITY_LANGFUSE_ENABLED');
  assert.ok(mint > 0 && enable > 0 && mint < enable,
    '§7 must mint the pair before it turns the install on: a first boot copies whatever pair is live into the new project, and no later step can rotate it');
  assert.ok(section.indexOf('versions disable "$OLD"') < enable,
    'the hosted half is disabled before the apply too, so the mirror has exactly one enabled version to read');
  // The product requires the prefixes; a generated key without one is an install whose ingest is refused
  // for a reason no probe reports.
  assert.match(section, /rekey langfuse-public-key\s+pk-lf-/, 'the public half is minted with the pk-lf- prefix');
  assert.match(section, /rekey langfuse-secret-key\s+sk-lf-/, 'and the secret half with sk-lf-');
  assert.match(section, /printf '%s%s' "\$2" "\$\(openssl rand -hex 16\)" \| gcloud secrets versions add "\$S" --data-file=-/,
    'the generated value goes shell -> stdin -> Secret Manager: never an argv, never the terminal, and no trailing newline');
  assert.doesNotMatch(section, /--data-file=(?!-)/, 'a file argument would leave a plaintext key on disk');
  assert.doesNotMatch(section, /creat(?:e|ed) by hand|There is no CLI path/,
    'the install provisions the org, project and pair itself; a runbook that routes an operator through a console they may not be able to reach is the step that fails on a parked pool');
});
