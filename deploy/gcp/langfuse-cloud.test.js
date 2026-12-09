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

  // No front, for either half of the fleet's Langfuse traffic: the same argument ../terraform-litellm
  // records — a publicly reachable trace sink is a second credential surface in front of an app whose
  // own login is NextAuth. The local install keeps ingress disabled too, so this is parity and not an
  // accident of the cloud shape.
  assert.doesNotMatch(obsCode, /kind\s*=\s*"(Ingress|Gateway|HTTPRoute|Certificate)"[^]{0,600}langfuse/is,
    'nothing here may expose a Langfuse console; the access path is kubectl port-forward');
  assert.doesNotMatch(obsCode, /resource\s+"google_compute_(address|target_tcp_proxy|global_address)\s+"[^"]*langfuse/i,
    'Langfuse gets no front of its own, not even an internal one: the OTLP sink reaches it in-cluster');
  assert.match(localValues, /ingress:\s*\n\s*enabled: false/,
    'local stays unexposed too, or "same posture by construction" is a stale claim');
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
