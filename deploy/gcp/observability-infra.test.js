'use strict';

// Structural invariants for the fleet telemetry plane on GKE
// (deploy/gcp/terraform-observability).
//
// Same discipline as deploy/gcp/{flexprice,litellm}-infra.test.js: nothing here runs
// terraform or helm. Each assertion pins a decision whose failure mode is SILENT — an
// unsubstituted @@TOKEN@@ that renders a panel as "no data" rather than as a render
// error, a monitor whose label the operator's selector never matches, a firewall whose
// target tag stopped matching the pool, an exporter endpoint one path segment off so
// Loki 404s while `up` stays green. A plan cannot raise any of these, which is why this
// file is the third of the three gates in that root's APPLY.md §3.
//
// The tests split into eleven groups:
//   1. the @@TOKEN@@ contract, in both directions, per artifact file,
//   2. release identity and pod placement,
//   3. the kube-prometheus-stack shape (Grafana-as-code, Alertmanager, the selectors),
//   4. the collector config that the metric vocabulary depends on,
//   5. the two stores,
//   6. the scrape contract and the series names it is allowed to read,
//   7. least privilege, the front, and secrets-as-names,
//   8. variables, the tfvars example, and the docs the source cites by section,
//   9. the CI job that makes groups 1–8 convergable,
//  10. the pool-power workflow that must never park this pool,
//  11. the CI face of the pool teardown (observability-nodepools.yml + cleanup/recreate).
//
// Substitutions are resolved from the repository's own inputs rather than from stubs:
// a token replaced by `var.x` is rendered with variables.tf's DEFAULT, and one replaced
// by `local.y` with main.tf's local. So an assertion that a monitor's targetPort is
// 9090 is really an assertion that monitors.yaml, variables.tf and the CI -var list
// still agree — the class of drift that leaves a job missing from /targets.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const YAML = require('yaml');

const ROOT = path.resolve(__dirname, '..', '..');
const TF_DIR = path.join(ROOT, 'deploy', 'gcp', 'terraform-observability');
const FLEET_LOCAL_MANIFEST = path.join(ROOT, 'fleet-local', 'deploy', 'observability', 'otel-system.json');

const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const readTf = (name) => fs.readFileSync(path.join(TF_DIR, name), 'utf8');
const tfFiles = () => fs.readdirSync(TF_DIR).filter((f) => f.endsWith('.tf')).sort();
const allTf = () => tfFiles().map(readTf).join('\n');

// This root documents its own refusals in prose ("no nodes/proxy anywhere"), so a
// must-not-appear assertion has to look at code. Line comments only: HCL `#` style is
// the only comment form this directory uses.
const codeOf = (src) => src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const codeOfAllTf = () => tfFiles().map((f) => codeOf(readTf(f))).join('\n');

const variablesTf = readTf('variables.tf');
const mainTf = readTf('main.tf');
const kpsTf = readTf('kps.tf');
const collectorTf = readTf('collector.tf');
const tempoTf = readTf('tempo.tf');
const lokiTf = readTf('loki.tf');
const agentevalsTf = readTf('agentevals.tf');
const alertsTf = readTf('alerts.tf');
const dashboardsTf = readTf('dashboards.tf');
const frontTf = readTf('front.tf');
const nodePoolTf = readTf('node_pool.tf');
const namespacesTf = readTf('namespaces.tf');
const secretsTf = readTf('secrets.tf');
const iamTf = readTf('iam.tf');
const outputsTf = readTf('outputs.tf');
const readmeMd = readTf('README.md');
const applyMd = readTf('APPLY.md');
const tfvarsExample = readTf('terraform.tfvars.example');
const workflow = read('.github', 'workflows', 'deploy.yml');
const powerWorkflow = read('.github', 'workflows', 'substrate-cluster-power.yml');
const nodepoolWorkflow = read('.github', 'workflows', 'observability-nodepools.yml');
const cleanupSh = read('deploy', 'gcp', 'observability-cleanup.sh');
const recreateSh = read('deploy', 'gcp', 'observability-recreate.sh');
const deploySh = read('deploy', 'gcp', 'deploy.sh');
const bootstrapSh = read('deploy', 'gcp', 'bootstrap.sh');
const metricsDoc = read('docs', 'SUBSTRATE_METRICS.md');
const kindPromConfig = read('deploy', 'flexprice', 'kind', 'prometheus-configmap.yaml');

// --- HCL readers -------------------------------------------------------------

// The block whose header matches `header`, balanced by brace depth. Searching for the
// next top-level keyword (the litellm suite's trick) is wrong here: these files nest
// `lifecycle { precondition { … } }` several deep, and a paragraph cut would then run
// past the end of the resource and match a "must not appear" against the rest of the file.
function blockOf(source, header, source_name = 'source') {
  const at = source.indexOf(header);
  assert.notEqual(at, -1, `${header} is missing from ${source_name}`);
  let i = source.indexOf('{', at);
  assert.notEqual(i, -1, `${header} has no opening brace in ${source_name}`);
  let depth = 0;
  let inStr = false;
  for (; i < source.length; i += 1) {
    const c = source[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return source.slice(source.indexOf(header), i + 1);
    }
  }
  assert.fail(`${header} never closes in ${source_name}`);
}

function everyBlock(source, kind, name, source_name) {
  const re = new RegExp(`^\\s*resource\\s+"${kind}"\\s+"${name}"\\s*\\{`, 'gm');
  const out = [];
  let m;
  while ((m = re.exec(source))) out.push(blockOf(source.slice(m.index), m[0].trim(), source_name));
  return out;
}

// variables.tf: name -> { type, default (JS value | undefined | raw text) }.
function parseVariables(src) {
  const out = new Map();
  const re = /^variable "([a-z0-9_]+)" \{/gm;
  let m;
  while ((m = re.exec(src))) {
    const body = blockOf(src.slice(m.index), m[0], 'variables.tf');
    const typeMatch = body.match(/\n\s*type\s*=\s*([^\n]+)/);
    const defAt = body.search(/\n\s*default\s*=/);
    let value;
    if (defAt !== -1) {
      const parsed = readHclValue(body, body.indexOf('=', defAt) + 1);
      value = parsed.value;
    }
    out.set(m[1], { type: typeMatch ? typeMatch[1].trim() : null, default: value, body });
  }
  return out;
}

// Read one HCL value at `i`, skipping whitespace, honouring quoted strings (including
// `${…}` interpolation, which must survive verbatim) and balanced containers.
function readHclValue(src, i) {
  while (i < src.length && /\s/.test(src[i])) i += 1;
  const c = src[i];
  if (c === '"') {
    let j = i + 1;
    let text = '';
    while (j < src.length) {
      if (src[j] === '\\') { text += src[j + 1]; j += 2; continue; }
      if (src[j] === '"') break;
      text += src[j];
      j += 1;
    }
    return { value: text, end: j + 1, quoted: true };
  }
  if (c === '[' || c === '{') {
    let depth = 0;
    let j = i;
    let inStr = false;
    for (; j < src.length; j += 1) {
      const ch = src[j];
      if (inStr) {
        if (ch === '\\') j += 1;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    return { value: hclContainer(src.slice(i, j + 1)), end: j + 1, quoted: false };
  }
  const nl = src.indexOf('\n', i);
  const raw = src.slice(i, nl === -1 ? src.length : nl).trim().replace(/,$/, '');
  return { value: scalar(raw), end: nl === -1 ? src.length : nl, quoted: false };
}

function scalar(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (/^".*"$/.test(raw)) return raw.slice(1, -1);
  return raw; // an expression: `var.x`, a conditional, a reference — resolved elsewhere or left raw
}

function hclContainer(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const parts = trimmed.slice(1, -1).split(',').map((p) => p.trim()).filter(Boolean);
    return parts.map((p) => scalar(p));
  }
  const out = {};
  for (const m of trimmed.matchAll(/"([^"]+)"\s*=\s*("[^"]*"|[^\n,}]+)/g)) {
    out[m[1]] = scalar(m[2].trim());
  }
  return out;
}

const VARS = parseVariables(variablesTf);
const varDefault = (name) => {
  assert.ok(VARS.has(name), `variables.tf does not declare "${name}"`);
  return VARS.get(name).default;
};

// Every .tf file's `locals` maps, shallowly: name -> RAW value text, so a quoted
// string keeps its quotes and resolveExpr() can tell a literal from a reference.
// main.tf is merged FIRST and a name is never overwritten: a component file's local
// (`langfuse.tf`'s placement and address locals) resolves exactly like main.tf's, and
// a duplicate name is a bug the plan would refuse anyway.
function parseLocals(src, source_name) {
  const out = new Map();
  for (const m of src.matchAll(/^locals \{/gm)) {
    const body = blockOf(src.slice(m.index), m[0], source_name);
    for (const line of body.split('\n')) {
      const kv = line.match(/^ {2}([a-z0-9_]+)\s*=\s*(.+)$/);
      if (kv) out.set(kv[1], kv[2].trim());
    }
  }
  return out;
}
const LOCALS = new Map();
for (const f of ['main.tf', ...tfFiles().filter((x) => x !== 'main.tf')]) {
  for (const [k, v] of parseLocals(readTf(f), f)) if (!LOCALS.has(k)) LOCALS.set(k, v);
}

// A top-level `cond ? a : b` split, ignoring anything nested in quotes or brackets — the shape a
// "fall back to a derived default" input uses (`var.x != "" ? var.x : local.y`), which resolveExpr
// has to actually evaluate: picking the wrong branch renders an artifact with a value no plan
// would produce.
function splitTernary(e) {
  let depth = 0;
  let inStr = false;
  let quest = -1;
  let colon = -1;
  for (let i = 0; i < e.length; i += 1) {
    const c = e[i];
    if (inStr) {
      if (c === '\\') i += 1;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (depth === 0 && c === '?' && quest === -1) quest = i;
    else if (depth === 0 && c === ':' && quest !== -1) {
      colon = i;
      break;
    }
  }
  if (quest === -1 || colon === -1) return null;
  return [e.slice(0, quest).trim(), e.slice(quest + 1, colon).trim(), e.slice(colon + 1).trim()];
}

function truthy(cond, depth) {
  const m = cond.match(/^([\s\S]*?)\s*(==|!=)\s*([\s\S]+)$/);
  if (m) {
    const left = resolveExpr(m[1], depth + 1);
    const right = resolveExpr(m[3], depth + 1);
    if (left === null || right === null) return null;
    const equal = asText(left) === asText(right);
    return m[2] === '==' ? equal : !equal;
  }
  const v = resolveExpr(cond, depth + 1);
  if (v === null) return null;
  if (typeof v === 'boolean') return v;
  return asText(v) !== '';
}

// Resolve the expression a token is replaced with, so the rendered artifact carries the
// repository's real defaults rather than a placeholder.
function resolveExpr(expr, depth = 0) {
  if (depth > 6) return null;
  const e = String(expr).trim();
  let m;
  if ((m = e.match(/^tostring\(([\s\S]*)\)$/))) return asText(resolveExpr(m[1], depth + 1));
  if ((m = e.match(/^trimspace\(([\s\S]*)\)$/))) {
    const inner = resolveExpr(m[1], depth + 1);
    return inner === null ? null : asText(inner).trim();
  }
  if ((m = e.match(/^jsonencode\(([\s\S]*)\)$/))) return JSON.stringify(resolveExpr(m[1], depth + 1));
  if ((m = e.match(/^local\.([a-z0-9_]+)$/))) return resolveExpr(LOCALS.get(m[1]) ?? null, depth + 1);
  if ((m = e.match(/^var\.([a-z0-9_]+)$/))) return varDefault(m[1]);
  // A value that only exists once Terraform has applied something — a resource attribute, a data
  // read. The substitution contract this file exists to hold is about WIRING: which expression feeds
  // which token. Rendering it under a name that says so keeps "the token is substituted" and "the
  // token is a source-readable default" two different assertions instead of collapsing the first
  // into a failure.
  if (/^(google_[a-z0-9_]+|data\.[a-z0-9_.]+|kubernetes_[a-z0-9_]+|helm_release|random_[a-z0-9_]+)\.[A-Za-z0-9_.[\]-]+$/.test(e)) {
    return `<apply-time ${e}>`;
  }
  if ((m = splitTernary(e))) {
    const branch = truthy(m[0], depth);
    if (branch === null) return null;
    return resolveExpr(branch ? m[1] : m[2], depth + 1);
  }
  if (e.startsWith('"') && e.endsWith('"')) {
    return e.slice(1, -1).replace(/\$\{([^}]+)\}/g, (_, inner) => asText(resolveExpr(inner, depth + 1)));
  }
  if (/^"[\s\S]*"$/.test(e)) return e.slice(1, -1);
  return null;
}
const asText = (v) => (v === null || v === undefined ? '' : Array.isArray(v) || (typeof v === 'object' && v !== null) ? JSON.stringify(v) : String(v));

// A local resolved to text: LOCALS holds raw HCL, so `"otel-collector"` and
// `${local.x}.${var.y}` both have to pass through resolveExpr before they can be compared.
const localText = (name) => {
  assert.ok(LOCALS.has(name), `no .tf file in the root declares a local named "${name}"`);
  const v = resolveExpr(LOCALS.get(name));
  assert.notEqual(v, null, `local.${name} is not resolvable from this file alone: ${LOCALS.get(name)}`);
  return asText(v);
};

// --- the @@TOKEN@@ contract ---------------------------------------------------

const artifactsByOwner = {
  'values/kps/base.yaml': ['kps.tf'],
  'values/kps/monitors.yaml': ['kps.tf'],
  'values/otel-collector/base.yaml': ['collector.tf'],
  'values/otel-collector/agentevals.yaml': ['collector.tf'],
  'values/otel-collector/cloud-trace.yaml': ['collector.tf'],
  'values/otel-collector/strip-content.yaml': ['collector.tf'],
  'values/loki/base.yaml': ['loki.tf'],
  'values/tempo/base.yaml': ['tempo.tf'],
  'values/langfuse/base.yaml': ['langfuse.tf'],
  'alerts/fleet-agentic.yaml': ['alerts.tf'],
  'alerts/fleet-evals.yaml': ['alerts.tf'],
  'dashboards/fleet-telemetry-plane.json': ['dashboards.tf'],
  'dashboards/fleet-actor-sessions.json': ['dashboards.tf'],
  'dashboards/fleet-agent-traces.json': ['dashboards.tf'],
  'dashboards/fleet-agent-evaluations.json': ['dashboards.tf'],
};

const PROSE_TOKEN = '@@TOKEN@@'; // the spelling used in comments to talk about the contract

const tokensIn = (text) => new Set([...text.matchAll(/@@([A-Z0-9_]+)@@/g)].map((m) => m[1]));

// token -> the raw expression it is replaced with, from `"@@X@@", <expr>` in `src`.
function substitutionMap(src, source_name) {
  const out = new Map();
  const re = /"@@([A-Z0-9_]+)@@"\s*,/g;
  let m;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    let j = i;
    let depth = 0;
    let inStr = false;
    for (; j < src.length; j += 1) {
      const c = src[j];
      if (inStr) {
        if (c === '\\') j += 1;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '(' || c === '[' || c === '{') depth += 1;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break;
        depth -= 1;
      } else if (depth === 0 && (c === ',' || c === '\n')) break;
    }
    const expr = src.slice(i, j).trim();
    assert.ok(expr, `${source_name}: "@@${m[1]}@@" has no replacement expression`);
    if (!out.has(m[1])) out.set(m[1], expr);
  }
  return out;
}

const renderCache = new Map();

// An artifact with every token replaced by the value its owning .tf chain feeds it.
function renderArtifact(rel) {
  if (renderCache.has(rel)) return renderCache.get(rel);
  const owners = artifactsByOwner[rel];
  const text = fs.readFileSync(path.join(TF_DIR, rel), 'utf8');
  const unresolved = [];
  let out = text;
  for (const token of tokensIn(text)) {
    let expr;
    for (const owner of owners) {
      expr = substitutionMap(readTf(owner), owner).get(token);
      if (expr !== undefined) break;
    }
    if (expr === undefined) {
      unresolved.push(token);
      continue;
    }
    const value = resolveExpr(expr);
    if (value === null) {
      unresolved.push(token);
      continue;
    }
    out = out.split(`@@${token}@@`).join(asText(value));
  }
  const rendered = { rel, text: out, raw: text, unresolved };
  renderCache.set(rel, rendered);
  return rendered;
}

const parsedArtifact = (rel) => {
  const r = renderArtifact(rel);
  assert.deepEqual(r.unresolved, [], `${rel}: these @@TOKEN@@s are never substituted with a value this test can resolve: ${r.unresolved.join(', ')}`);
  return rel.endsWith('.json') ? JSON.parse(r.text) : YAML.parse(r.text);
};

// --- 1. the token contract ----------------------------------------------------

test('every artifact file in the root is registered with the .tf that substitutes it', () => {
  const onDisk = [];
  for (const dir of ['values', 'alerts', 'dashboards']) {
    for (const f of fs.readdirSync(path.join(TF_DIR, dir), { recursive: true })) {
      const rel = path.posix.join(dir, f.toString());
      if (/\.(ya?ml|json)$/.test(rel)) onDisk.push(rel);
    }
  }
  assert.deepEqual(
    onDisk.sort(),
    Object.keys(artifactsByOwner).sort(),
    'a values/alert/dashboard file was added (or renamed) without registering it, so its tokens would be un-inventoried',
  );
  for (const [rel, owners] of Object.entries(artifactsByOwner)) {
    assert.ok(
      owners.some((o) => readTf(o).includes(rel)),
      `${rel} is registered to ${owners.join('/')}, which never references that path — the file would ship and nothing would load it`,
    );
  }
});

test('every token in an artifact is substituted by its owning .tf, in both directions', () => {
  const artifactTokens = new Set();
  for (const [rel, owners] of Object.entries(artifactsByOwner)) {
    const map = new Map();
    for (const owner of owners) {
      for (const [k, v] of substitutionMap(readTf(owner), owner)) if (!map.has(k)) map.set(k, v);
    }
    for (const token of tokensIn(renderArtifact(rel).raw)) {
      artifactTokens.add(token);
      assert.ok(map.has(token), `${rel} uses @@${token}@@ but ${owners.join('/')} does not replace it`);
    }
  }
  // The reverse half: a replace() for a token no artifact contains is a substitution
  // chain that silently stopped mattering (the token was renamed in one file only).
  const tfTokens = new Set();
  for (const f of tfFiles()) {
    for (const token of substitutionMap(readTf(f), f).keys()) tfTokens.add(token);
  }
  for (const token of tfTokens) {
    assert.ok(artifactTokens.has(token), `a replace() chain substitutes @@${token}@@ but no artifact contains it`);
  }
});

test('no artifact carries the prose placeholder spelling, and no token is left in a rendered artifact', () => {
  for (const rel of Object.keys(artifactsByOwner)) {
    const r = renderArtifact(rel);
    assert.ok(!r.raw.includes(PROSE_TOKEN), `${rel} contains the literal @@TOKEN@@ prose marker, which is a comment convention for .tf files only`);
    const leftover = r.text.match(/@@[A-Z0-9_]*@@/g) || [];
    assert.equal(leftover.length, 0, `${rel} still has an unsubstituted token: ${leftover.join(', ')}`);
  }
});

test('the substitution chains stay plain replace() nesting — Terraform has no lambdas', () => {
  const code = codeOfAllTf();
  assert.ok(!/\breduce\s*\(/.test(code), 'a reduce() appears in .tf code: Terraform native syntax has no lambda argument, so this fails to parse, not to plan');
  // `)` followed by `=>` is the lambda shape a fold needs. `name => spec` (dashboards.tf)
  // and `"k" => v` (secrets.tf) are legal HCL for-expressions and must not trip this.
  assert.ok(!/\)\s*=>/.test(code), 'a lambda-shaped arrow appears in .tf code, which is JSON-syntax-only');
});

test('every artifact parses after substitution', () => {
  for (const rel of Object.keys(artifactsByOwner)) {
    assert.doesNotThrow(() => parsedArtifact(rel), `${rel} does not parse once its tokens are replaced with this root's own defaults`);
  }
});

// --- 2. release identity and placement ---------------------------------------

test('the five releases are named for the locals every address is built from', () => {
  const expected = {
    kps: 'fleet-kps',
    collector: 'otel-collector',
    loki: 'loki',
    tempo: 'tempo',
    agentevals: 'agentevals',
  };
  for (const [name, want] of Object.entries(expected)) {
    const blocks = [...tfFiles()].flatMap((f) => everyBlock(readTf(f), 'helm_release', name, f));
    assert.equal(blocks.length, 1, `helm_release.${name} should be declared exactly once`);
    const expr = blocks[0].match(/\n\s*name\s*=\s*([^\n]+)/)[1].trim();
    const resolved = resolveExpr(expr);
    assert.equal(resolved, want, `helm_release.${name} names itself ${JSON.stringify(resolved)} (from ${expr}), not "${want}"`);
    // 26 characters is what kube-prometheus-stack truncates fullnameOverride to, and a
    // name that reaches past it makes the chart's addresses disagree with main.tf's locals.
    assert.ok(want.length <= 26, `${want} is longer than the 26-char fullname truncation`);
  }
  // The one place the truncation is a live constraint: KPS builds every service except
  // Grafana from fullnameOverride, and the grafana SUBCHART builds its own from
  // .Release.Name. If the two differ, a datasource URL points at nothing.
  assert.equal(resolveExpr(substitutionMap(kpsTf, 'kps.tf').get('KPS_FULLNAME')), localText('kps_release_name'));
  assert.equal(parsedArtifact('values/otel-collector/base.yaml').fullnameOverride, localText('collector_service'));
  assert.equal(parsedArtifact('values/loki/base.yaml').fullnameOverride, localText('loki_service'));
  assert.equal(parsedArtifact('values/tempo/base.yaml').fullnameOverride, localText('tempo_service'));
  assert.ok(agentevalsTf.includes(`fullnameOverride = local.agentevals_service`), 'agentevals.tf must pin fullnameOverride: the chart renders <release>-agentevals unless the release name already contains the chart name');
});

test('every release in the root is Helm-gated the same way', () => {
  for (const f of ['kps.tf', 'collector.tf', 'loki.tf', 'tempo.tf', 'agentevals.tf']) {
    for (const block of everyBlock(readTf(f), 'helm_release', '[a-z_]+', f)) {
      for (const flag of ['atomic            = true', 'cleanup_on_fail   = true', 'wait              = true', 'timeout           = 900', 'create_namespace  = false']) {
        assert.ok(block.includes(flag), `${f}: a helm_release without ${flag.trim()} — atomic+wait is what turns a Pending pod into a rollback instead of a half-installed plane`);
      }
      assert.ok(block.includes('force_update      = false'), `${f}: force_update would replace a release out from under the state that says it is healthy`);
      assert.ok(block.includes('dependency_update = false'), `${f}: dependency_update reaches for transitive charts this root never declares`);
      assert.ok(block.includes('max_history       = 5'), `${f}: unbounded release history in a namespace with three stores`);
    }
  }
  // Nothing installs into a namespace it did not create: both namespaces are this root's own objects.
  for (const f of ['kps.tf', 'collector.tf', 'loki.tf', 'tempo.tf', 'agentevals.tf']) {
    assert.ok(readTf(f).includes('kubernetes_namespace_v1.telemetry') || f === 'agentevals.tf', `${f} installs a release without depending on the namespace`);
  }
});

test('every workload that lands on the pool carries both halves of the placement local', () => {
  const placement = blockOf(mainTf, 'observability_placement = {', 'main.tf');
  assert.ok(placement.includes('cloud.google.com/gke-nodepool'), 'main.tf must pin placement to the node pool label');
  assert.ok(placement.includes('fleet.dev/dedicated'), 'main.tf must tolerate the pool taint');
  for (const f of [kpsTf, collectorTf, tempoTf, lokiTf, agentevalsTf]) {
    const name = tfFiles().find((x) => readTf(x) === f);
    assert.ok(f.includes('local.observability_placement.nodeSelector'), `${name} sets no nodeSelector: with a NO_SCHEDULE taint the pod sits Pending until the 900s rollback`);
    assert.ok(f.includes('local.observability_placement.tolerations'), `${name} sets no toleration`);
  }
  // kps.tf is the five-pod case the header comment calls out.
  assert.equal([...kpsTf.matchAll(/local\.observability_placement\.nodeSelector/g)].length, 5,
    'kube-prometheus-stack has no top-level nodeSelector: the chart places prometheusSpec, alertmanagerSpec, the operator, grafana and kube-state-metrics individually, and a missing one is a Pending pod');
});

test('the node pool, the placement selector and the firewall tag all name one pool', () => {
  const pool = blockOf(nodePoolTf, 'resource "google_container_node_pool" "observability" {', 'node_pool.tf');
  assert.ok(pool.includes('name     = var.node_pool_name'), 'the pool must take var.node_pool_name, the same input placement selects on');
  assert.ok(pool.includes('tags = [local.observability_node_tag]'), 'the pool must carry the root-owned network tag the firewall targets');
  assert.ok(/taint \{\s*\n\s*key\s+= "fleet\.dev\/dedicated"/.test(pool), 'the pool taint key changed shape; placement tolerations must follow');
  assert.ok(pool.includes('value  = "observability"'));
  assert.ok(pool.includes('effect = "NO_SCHEDULE"'));
  assert.ok(pool.includes('image_type = "COS_CONTAINERD"'), 'every pool in this repo runs COS: node auto-repair and the container-optimised tooling assume it');
  assert.ok(pool.includes('mode = "GKE_METADATA"'), 'Workload Identity without GKE_METADATA means the collector has no pod identity to read');
  assert.ok(pool.includes('condition     = var.node_min_count >= 1'), 'min_node_count 0 would place three zonal RWO stores on a node the autoscaler has not made');
  assert.ok(/substr\(var\.zone, 0, length\(var\.region\)\) == var\.region/.test(pool), 'the zonal pool and the regional ILB address must be refused in different regions');
  assert.ok(mainTf.includes('observability_node_tag = "fleet-observability"'), 'the tag is one local, and it must stay RFC1035-shaped');
  assert.equal(resolveExpr('var.node_pool_name'), varDefault('node_pool_name'), 'placement must select the pool the root creates');
  assert.ok(!pool.includes('prometheus.dev/'), 'the pool is labelled with the root-owned tag/label set, not a blog-invented node label');
});

// The failure mode a plan cannot see: GKE accepts an autoscaling block on a cluster whose
// autoscaler is off, reads it back as configured, and leaves the instance group at zero. The pool
// is then RUNNING, every pod is Pending on a taint that matches perfectly, and `atomic` spends
// 900s per release discovering it. So the static shape is the default, and the job's pool step
// waits for a Ready node rather than assuming one.
test('the pool reserves a node whether or not the cluster runs an autoscaler', () => {
  const pool = blockOf(nodePoolTf, 'resource "google_container_node_pool" "observability" {', 'node_pool.tf');
  assert.equal(varDefault('node_autoscaling_enabled'), false, 'sizing a pool through an autoscaler that may not exist cannot be the default');
  assert.ok(/dynamic "autoscaling" \{\s*\n\s*for_each = var\.node_autoscaling_enabled \? \[1\] : \[\]/.test(pool),
    'the autoscaling block must be gated on var.node_autoscaling_enabled');
  assert.ok(pool.includes('node_count = var.node_autoscaling_enabled ? null : var.node_min_count'),
    'a pool is autoscaled OR statically sized; declaring both is the shape the API rejects');
  assert.ok(!/\n  autoscaling \{/.test(pool), 'a bare autoscaling block is the silent zero-node pool');
  assert.equal(varDefault('node_min_count'), 1, 'the static shape reserves node_min_count, so it must reserve at least one');
  assert.ok(tfvarsExample.includes('node_autoscaling_enabled = false'), 'the example must show the static default');
  assert.ok(variablesTf.includes("value(autoscaling.enabled)"), 'the variable description must carry the gcloud check that decides the flag');
  const poolStep = obsJob.slice(obsJob.indexOf('- name: Create the pool, namespaces and Secret containers'),
    obsJob.indexOf('- name: Mirror the Secret Manager values'));
  assert.ok(/terraform state show 'google_container_node_pool\.observability\[0\]'/.test(poolStep),
    "the pool step reads the name out of the state: a -targeted apply may leave outputs unrefreshed, and `terraform output` then prints its warning on stdout with exit 0");
  assert.ok(!/terraform output -(raw|json) node_pool_name/.test(obsJob),
    'no step may read an output after the targeted apply — the state is the only reliable source there');
  assert.ok(!outputsTf.includes('output "node_pool_name"'), 'an output nothing reads is a second spelling of var.node_pool_name');
  assert.ok(/gke-nodepool=\$POOL/.test(poolStep) && /"Ready" and \.status == "True"/.test(poolStep),
    'the job must wait for a Ready node in the pool, not for the pool to report RUNNING');
  assert.ok(/node_autoscaling_enabled = false/.test(poolStep) && /autoscaling\.enabled/.test(poolStep),
    'the failure message must name both the check and the flag that fixes it');
  assert.ok(applyMd.includes("--format='value(autoscaling.enabled)'"), 'APPLY.md §4 is where an operator learns the pool may be sized by an autoscaler that is not running');
});

// --- 3. the kube-prometheus-stack shape ---------------------------------------

test('Grafana arrives as code: no persistence, a bounded emptyDir, Recreate, and a namespaced role', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  assert.equal(kps.grafana.persistence.enabled, false, 'the dashboards are files in this repository; a Grafana PVC is a second stateful thing to back up');
  assert.equal(kps.grafana.persistence.emptyDir?.sizeLimit, '100Mi', 'with persistence off the chart mounts an emptyDir, and an unbounded one under a sqlite writer is a node-pressure eviction');
  assert.equal(kps.grafana.deploymentStrategy.type, 'Recreate', 'RollingUpdate with no persistence lets two Grafanas bind two sqlite files');
  assert.equal(kps.grafana.rbac.namespaced, true, 'the subchart default binds a ClusterRole reading configmaps and secrets in every namespace');
  assert.equal(kps.grafana.admin.existingSecret, resolveExpr(substitutionMap(kpsTf, 'kps.tf').get('GRAFANA_ADMIN_SECRET')));
  assert.equal(kps.grafana.admin.existingSecret, varDefault('grafana_admin_secret_name'), 'Grafana must read the container this root declares in secrets.tf');
  assert.equal(kps.grafana.ingress.enabled, false);
});

test('the dashboard sidecar label is the same contract dashboards.tf stamps', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  assert.equal(kps.grafana.sidecar.dashboards.enabled, true);
  assert.equal(kps.grafana.sidecar.dashboards.label, 'grafana_dashboard');
  assert.equal(kps.grafana.sidecar.dashboards.labelValue, '1');
  const label = dashboardsTf.match(/grafana_dashboard = "([^"]+)"/);
  assert.ok(label, 'dashboards.tf no longer labels its ConfigMaps with grafana_dashboard — the sidecar would import nothing');
  assert.equal(label[1], kps.grafana.sidecar.dashboards.labelValue, 'a ConfigMap labelled "true" against a sidecar watching "1" is four dashboards that exist and never appear');
  assert.equal(kps.grafana.sidecar.dashboards.searchNamespace, varDefault('namespace'), 'the sidecar must watch the namespace the plane owns, not all namespaces');
  assert.equal(kps.grafana.sidecar.dashboards.provider.folder, 'Fleet');
});

test('the Grafana datasources are the same strings outputs.tf prints', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  const byName = Object.fromEntries(kps.grafana.additionalDataSources.map((d) => [d.name, d]));
  assert.deepEqual(Object.keys(byName).sort(), ['Loki', 'Tempo']);
  assert.equal(byName.Tempo.url, localText('tempo_url'));
  assert.equal(byName.Loki.url, localText('loki_url'));
  assert.equal(byName.Tempo.type, 'tempo');
  assert.equal(byName.Loki.type, 'loki');
  assert.ok(outputsTf.includes('local.tempo_url') && outputsTf.includes('local.loki_url'), 'outputs.tf must print the locals, not restate the URLs');
});

test('the operator runs without the cluster-scoped writes, and Alertmanager pages nobody by default', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  assert.equal(kps.prometheusOperator.admissionWebhooks.enabled, false, 'the validating webhook is a ValidatingWebhookConfiguration plus a ClusterRole-binding Job');
  assert.equal(kps.prometheusOperator.tls.enabled, false, 'with the webhooks off the chart refuses to render unless tls is off too');
  assert.equal(kps.alertmanager.config.route.receiver, 'blackhole');
  assert.deepEqual(kps.alertmanager.config.receivers, [{ name: 'blackhole' }], 'a dark Alertmanager must still name a receiver, or the config is invalid and nothing routes');
  assert.ok(kpsTf.includes('var.alertmanager_receiver_url != ""'), 'the webhook receiver block may only be merged in when an operator set a URL');
  assert.ok(kpsTf.includes('receiver = "fleet-webhook"'));
});

test('every Alertmanager route names a receiver that exists, in both shapes', () => {
  // The live failure this pins: kube-prometheus-stack's default route carries a child that silences
  // Watchdog into a receiver NAMED "null", declared in the chart's default `receivers` list. This
  // root replaces that list with `blackhole` — Helm merges lists by replacement, not append — so the
  // inherited child route pointed at a name that no longer existed. Alertmanager refuses to load
  // such a config, the operator logged `undefined receiver "null" used in route` on every sync, and
  // the Alertmanager CR stayed RECONCILED=false with no StatefulSet, no pod, and no Helm error.
  const kps = parsedArtifact('values/kps/base.yaml');
  const cfg = kps.alertmanager.config;
  const declared = new Set(cfg.receivers.map((r) => r.name));
  assert.ok(!declared.has('null'), 'the chart\'s placeholder receiver name must not be inherited as a real one');
  const referenced = [cfg.route.receiver, ...(cfg.route.routes || []).map((r) => r.receiver)];
  for (const name of referenced) {
    assert.ok(declared.has(name),
      `route references receiver ${JSON.stringify(name)}, which this root does not declare: Alertmanager will not load the config and the operator never creates the StatefulSet`);
  }
  assert.ok((cfg.route.routes || []).length > 0,
    'the chart\'s default child routes are inherited unless this file declares its own — that inheritance is what carried the dangling "null"');

  // The wired shape replaces `receivers` again, so it has to keep naming blackhole for the same
  // child route; a one-element list there reproduces the failure only when an operator sets a URL.
  const wired = kpsTf.slice(kpsTf.indexOf('var.alertmanager_receiver_url != ""'));
  const wiredNames = [...wired.slice(0, wired.indexOf('])')).matchAll(/name\s*=\s*"([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(wiredNames.includes('fleet-webhook') && wiredNames.includes('blackhole'),
    `the webhook override declares [${wiredNames}]: a list merge replaces base.yaml's receivers, so any name a route still cites has to appear here too`);
});

test('the scrape scope is the GKE-correct subset, and kube-state-metrics watches no credentials', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  assert.equal(kps.kubeApiServer.enabled, true);
  assert.equal(kps.kubelet.enabled, true, 'container_*/kubelet_* are what the resource panels read');
  for (const off of ['nodeExporter', 'kubeProxy', 'kubeEtcd', 'kubeControllerManager']) {
    assert.equal(kps[off].enabled, false, `${off} on GKE is a permanently down target whose upstream alert fires the moment the release lands`);
  }
  const collectors = kps['kube-state-metrics'].collectors;
  assert.ok(!collectors.includes('configmaps') && !collectors.includes('secrets'), 'kube_configmap_info/kube_secret_info would be a cluster-wide watch of the two resource types holding credentials');
  assert.ok(collectors.includes('pods') && collectors.includes('nodes') && collectors.includes('persistentvolumes'));
});

test('the three selectors come from one variable, and the nil-uses-helm-values defaults stay on', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  for (const key of ['serviceMonitorSelector', 'podMonitorSelector', 'ruleSelector']) {
    assert.deepEqual(kps.prometheus.prometheusSpec[key], {}, `${key} is hard-filled in base.yaml instead of arriving from kps.tf's generated block`);
    assert.equal(kps.prometheus.prometheusSpec[`${key}NilUsesHelmValues`], true, `${key}NilUsesHelmValues: false is the blog's cluster-wide scrape, which on a multi-tenant plane bills every namespace's cardinality`);
    assert.ok(new RegExp(key + '\\s*=\\s*\\{\\s*matchLabels\\s*=\\s*local\\.monitor_selector\\s*\\}').test(kpsTf),
      `${key} must be a metav1.LabelSelector ({ matchLabels = … }), not the bare label map: the chart emits the value verbatim and the CRD prunes the unknown keys, so a flat map applies green and lands as an empty serviceMonitorSelector — which matches every monitor in the namespace, the opposite of the bound`);
  }
  assert.equal(kps.commonLabels['fleet.dev/telemetry'], asText(varDefault('monitor_selector_labels')['fleet.dev/telemetry']),
    "commonLabels must carry the selector's own label, or the built-in monitors do not match the selector");
  // commonLabels stops at the parent chart: a subchart's own objects never receive it, and two
  // monitors in this release come from subcharts. If either lacks the label, narrowing the
  // selector deletes a scrape job with no error anywhere — the failure this root keeps hitting.
  const grafanaBlock = kpsTf.slice(kpsTf.indexOf('grafana = {'), kpsTf.indexOf('"kube-state-metrics"'));
  assert.ok(/serviceMonitor\s*=\s*\{\s*labels\s*=\s*local\.monitor_selector/.test(grafanaBlock),
    'the grafana subchart must put the selector label on its ServiceMonitor (serviceMonitor.labels), or the grafana job disappears when the selector is honoured');
  const ksmBlock = kpsTf.slice(kpsTf.indexOf('"kube-state-metrics" = {'));
  assert.ok(/prometheus\s*=\s*\{\s*monitor\s*=\s*\{\s*additionalLabels\s*=\s*local\.monitor_selector/.test(ksmBlock),
    'the kube-state-metrics subchart must put it on prometheus.monitor.additionalLabels, or every kube_* series the node panels use stops arriving');
});

test('the plane is durable: three RWO PVCs on the retained class', () => {
  const kps = parsedArtifact('values/kps/base.yaml');
  assert.deepEqual(kps.prometheus.prometheusSpec.storageSpec.volumeClaimTemplate.spec.accessModes, ['ReadWriteOnce']);
  assert.deepEqual(kps.alertmanager.alertmanagerSpec.storage.volumeClaimTemplate.spec.accessModes, ['ReadWriteOnce']);
  for (const [field, variable] of [['prometheus_pvc_size', 'prometheus_pvc_size'], ['alertmanager_pvc_size', 'alertmanager_pvc_size']]) {
    assert.ok(kpsTf.includes(variable), `kps.tf must size ${variable} from the variable, not from a literal`);
  }
  assert.ok(kpsTf.includes('storageClassName = var.storage_class'), 'without the retained class a destroy deletes the TSDB with the release');
  assert.equal(varDefault('storage_class'), 'fleet-retained');
  const tempo = parsedArtifact('values/tempo/base.yaml');
  const loki = parsedArtifact('values/loki/base.yaml');
  assert.equal(tempo.persistence.enabled, true);
  assert.equal(loki.singleBinary.persistence.enabled, true);
  assert.ok(tempoTf.includes('var.storage_class') && lokiTf.includes('var.storage_class'), 'both stores must take the class from the variable');
});

test('prometheus_retention_size is a size the Prometheus CRD accepts, not a fraction of the volume', () => {
  // The live failure this pins: the API server refused the Prometheus object with
  // `spec.retentionSize: Invalid value: "80%": ... should match
  // (^0|([0-9]*[.])?[0-9]+((K|M|G|T|E|P)i?)?B)`, helm's atomic=true uninstalled the whole
  // fleet-kps release, and the job stopped before the plan step. Nothing was ever scheduled, so
  // there is no pod to describe — the only legible form of this error is a plan-time refusal.
  const CRD_PATTERN = /^((0)|([0-9]*[.])?[0-9]+((K|M|G|T|E|P)i?)?B)$/;
  const kps = parsedArtifact('values/kps/base.yaml');
  const size = kps.prometheus.prometheusSpec.retentionSize;
  assert.ok(CRD_PATTERN.test(size),
    `rendered retentionSize ${JSON.stringify(size)} is a shape the CRD rejects: the release renders, applies, and is rolled back by atomic=true`);
  assert.ok(CRD_PATTERN.test(asText(varDefault('prometheus_retention_size'))),
    'variables.tf must default prometheus_retention_size to a byte quantity (40GiB, 2TB, 0)');
  assert.doesNotMatch(readTf('terraform.tfvars.example'), /prometheus_retention_size\s*=\s*"[^"]*%/,
    'the tfvars example must not teach the percentage form the CRD refuses');
  const guard = kpsTf.split('\n').find((l) => l.includes('can(regex(') && l.includes('K|M|G|T|E|P'));
  assert.ok(guard && guard.includes('var.prometheus_retention_size'),
    'kps.tf has no precondition refusing a bad retentionSize, so the refusal happens at apply and costs the whole release');

  // And the ceiling has to sit under the volume it truncates: a size above the PVC makes the
  // time window the only limit again, which is the restart-loop this field exists to prevent.
  // One helper reads both spellings: the CRD wants 40GiB, a Kubernetes quantity is 50Gi.
  const bytes = (value) => {
    const m = /^([0-9]+(?:\.[0-9]+)?)\s*([KMGTPE])?(i?)B?$/.exec(String(value).trim());
    if (!m) return Number.NaN;
    return parseFloat(m[1]) * (m[3] ? 1024 : 1000) ** (m[2] ? 'KMGTPE'.indexOf(m[2]) + 1 : 0);
  };
  const [sizeBytes, pvcBytes] = [bytes(size), bytes(asText(varDefault('prometheus_pvc_size')))];
  assert.ok(Number.isFinite(sizeBytes) && Number.isFinite(pvcBytes),
    'retentionSize and prometheus_pvc_size must both parse as byte quantities for this comparison to mean anything');
  assert.ok(sizeBytes > 0 && sizeBytes <= pvcBytes,
    'retentionSize must be a positive ceiling no larger than prometheus_pvc_size (0 is the CRD\'s "no size ceiling" shape, which puts the restart-loop back); got ' + size + ' against ' + asText(varDefault('prometheus_pvc_size')));
});

test('loki retention uses the 3.x key, because a removed field crashes the binary', () => {
  // The live failure this pins: loki-0 CrashLoopBackOff with
  // `failed parsing config: ... field max_look_back_period not found in type
  // validation.plain`. Loki 3.x dropped that field from limits_config, so the pod never
  // passes the chart's /ready probe and helm holds the release at pending-install until its
  // wait times out — a config error that presents as a slow install.
  const raw = readTf('values/loki/base.yaml');
  const loki = parsedArtifact('values/loki/base.yaml');
  assert.match(raw, /limits_config:[\s\S]*?\n {4}retention_period:\s*@@LOKI_RETENTION@@/,
    'the window must come from the token for var.loki_retention, not from a literal in the values file');
  assert.ok(/^[0-9]+[smhdwy]$/.test(String(loki.loki.limits_config.retention_period)),
    'limits_config.retention_period is the Loki 3.x key (CLI -store.retention) that compactor.retention_enabled acts on, and must render to a duration');
  assert.doesNotMatch(raw, /limits_config:[\s\S]{0,900}?\n[ ]{0,4}max_look_back_period\s*:/,
    'max_look_back_period is not a limits_config field in Loki 3.x — carrying it makes the binary exit at parse');
  assert.ok(loki.loki.structuredConfig.compactor.retention_enabled === true,
    'retention_period is inert unless the compactor is told to apply it');
  for (const text of [raw, lokiTf]) {
    assert.doesNotMatch(text, /limits?_config[^\n]*max_look_back_period/,
      'the root still documents the retention window under the field name Loki 3.x removed');
  }
});

// --- 4. the collector ---------------------------------------------------------

test('the collector binary is read from fleet-local, not restated', () => {
  const manifest = JSON.parse(fs.readFileSync(FLEET_LOCAL_MANIFEST, 'utf8'));
  const item = manifest.items.find((i) => i.kind === 'Deployment' && i.metadata.name === 'opentelemetry-collector');
  assert.ok(item, 'fleet-local no longer has an opentelemetry-collector Deployment for the image local to read');
  const image = item.spec.template.spec.containers[0].image;
  const [repoTag, digest] = image.split('@');
  const [repo, tag] = repoTag.split(':');
  assert.ok(mainTf.includes('fleet_local_otel = jsondecode(file('), 'main.tf must derive the collector image by decoding fleet-local\'s manifest, not by restating a literal');
  assert.ok(mainTf.includes('== "opentelemetry-collector"'), 'the image must be read from the collector Deployment specifically');
  assert.ok(/split\("@", local\.fleet_local_collector\)/.test(mainTf) && /split\(":", local\.fleet_local_collector_repo_tag\)/.test(mainTf), 'the repo/tag/digest split is what keeps the parity claim about the reference form');
  for (const v of ['collector_image_repository', 'collector_image_tag', 'collector_image_digest']) {
    assert.equal(varDefault(v), '', `${v} must default to "" so cloud inherits exactly what kind runs`);
  }
  // The chart's image.digest wins over the tag, so all three have to be forwarded.
  const imageBlock = blockOf(mainTf, 'collector_image = {', 'main.tf');
  assert.ok(imageBlock.includes('repository = var.collector_image_repository != ""'));
  assert.ok(imageBlock.includes('tag        = var.collector_image_tag != ""') || imageBlock.includes('tag = var.collector_image_tag != ""'));
  assert.ok(imageBlock.includes('digest     = var.collector_image_digest != ""') || imageBlock.includes('digest = var.collector_image_digest != ""'));
  const base = parsedArtifact('values/otel-collector/base.yaml');
  assert.ok(!('registry' in (base.image || {})), 'the chart never reads image.registry — only global.imageRegistry — so a registry line is a no-op that looks like a mirror');
  assert.ok(image.includes('@sha256:'), 'fleet-local pins the collector by digest; the split above only has a digest half if that stays true');
  assert.ok(digest.startsWith('sha256:') && tag && repo.includes('/'), 'the reference form the repo/tag/digest splits assume');
});

test('the collector is a single-replica deployment with the OTLP pair and no debug surface', () => {
  const base = parsedArtifact('values/otel-collector/base.yaml');
  assert.equal(base.mode, 'deployment');
  assert.equal(base.replicaCount, 1, 'two replicas split deltatocumulative stream state and make every cumulative series non-monotonic');
  assert.equal(base.enableConfigChecksumAnnotation, false, 'a ConfigMap-triggered restart resets every counter in the window');
  assert.deepEqual(Object.keys(base.ports).sort(), ['jaeger-compact', 'jaeger-grpc', 'jaeger-thrift', 'metrics', 'metrics-export', 'otlp', 'otlp-http', 'pprof', 'zipkin']);
  for (const p of ['jaeger-compact', 'jaeger-grpc', 'jaeger-thrift', 'zipkin', 'pprof']) assert.equal(base.ports[p].enabled, false, `ports.${p} must stay disabled`);
  assert.equal(base.ports.otlp.enabled, true);
  assert.equal(base.ports['otlp-http'].enabled, true);
  for (const p of ['metrics', 'metrics-export']) {
    assert.equal(base.ports[p].appProtocol, 'prometheus', `_config.tpl only emits appProtocol when set, and the scrape contract matches on the port name`);
  }
  assert.ok(!codeOfAllTf().includes('hostPort'), 'a hostPort is a scheduling constraint; in deployment mode the chart renders none, so none may be asked for');
  assert.equal(base.serviceAccount.automountServiceAccountToken, false, 'a token mounted into the pod that also holds the Cloud Trace identity, for a workload that calls no API');
  assert.equal(base.serviceAccount.create, true);
  assert.equal(base.clusterRole.create, false);
  assert.equal(base.serviceMonitor.enabled, false, 'the monitor lives with the Prometheus release so one selector decides what survives');
  assert.equal(base.podMonitor.enabled, false);
});

test('the collector config keeps local vocabulary and deletes the chart defaults nobody uses', () => {
  const base = parsedArtifact('values/otel-collector/base.yaml');
  const cfg = base.config;
  for (const dead of ['jaeger', 'zipkin', 'prometheus']) assert.equal(cfg.receivers[dead], null, `receivers.${dead} must be deleted, not left declared-and-unreferenced`);
  assert.equal(cfg.receivers.otlp.protocols.grpc.endpoint, '0.0.0.0:4317');
  assert.equal(cfg.receivers.otlp.protocols.http.endpoint, '0.0.0.0:4318');
  assert.equal(cfg.exporters.debug, null);
  assert.equal(cfg.exporters.prometheus.endpoint, '0.0.0.0:8889');
  assert.equal(cfg.exporters.prometheus.metric_expiration, '60m', 'the chart default expires bursty actor series between scrapes');
  assert.equal(cfg.exporters.prometheus.resource_to_telemetry_conversion.enabled, true);
  assert.deepEqual(Object.keys(cfg.connectors.count).sort(), ['datapoints', 'logs', 'spans']);
  assert.deepEqual(Object.values(cfg.connectors.count).flatMap((g) => Object.keys(g)).sort(),
    ['substrate_actor_state_changes', 'substrate_datapoints', 'substrate_spans'],
    'renaming a connector metric renames a published series');
  for (const group of Object.values(cfg.connectors.count)) {
    for (const metric of Object.values(group)) {
      assert.ok(metric.attributes.some((a) => a.key === 'service.name' && a.default_value === 'unknown') || metric.attributes.some((a) => a.key === 'ate.actor.state'),
        'a connector with no service.name default drops every item that lacks it, so the total reads low rather than unknown');
    }
  }
  assert.deepEqual(cfg.processors.deltatocumulative, { max_streams: 10000 });
  assert.equal(cfg.service.pipelines['metrics/count-out'].processors.includes('deltatocumulative'), true);
  assert.deepEqual(cfg.service.pipelines['metrics/count-out'].exporters, ['prometheus']);
  // Nothing in this root may point a pipeline at Langfuse: Langfuse is a client of the
  // hosted SaaS, and an exporter here would be a second, unsupervised trace sink.
  assert.ok(!JSON.stringify(base).includes('langfuse'), 'a langfuse exporter in the collector config would put a second sink behind the same traces');
});

test('every pipeline is memory-limited except the counter paths, and the counters never restart silently', () => {
  const base = parsedArtifact('values/otel-collector/base.yaml').config.service.pipelines;
  for (const signal of ['traces', 'metrics', 'logs']) {
    assert.deepEqual(base[signal].processors[0], 'memory_limiter', `${signal}: the documented order is limiter first`);
  }
  for (const countPath of ['traces/count', 'metrics/count', 'logs/count', 'metrics/count-out']) {
    assert.ok(base[countPath], `pipeline ${countPath} is gone — the connector's series would stop being exported`);
    assert.ok(!base[countPath].processors?.includes('memory_limiter'), `${countPath}: shedding a cumulative stream reads as a counter reset, which is the failure the limiter exists to prevent`);
  }
});

test('the three overlays restate different keys of the same pipeline, in the order collector.tf loads them', () => {
  const order = collectorTf.slice(collectorTf.indexOf('values = concat('));
  assert.ok(order.indexOf('values/otel-collector/base.yaml') < order.indexOf('yamlencode({'), 'base.yaml must be first: merge() is shallow');
  assert.ok(order.indexOf('strip-content.yaml') < order.indexOf('cloud-trace.yaml'), 'redaction restates traces.processors and cloud-trace restates traces.exporters; the order is load-bearing');
  assert.ok(order.indexOf('cloud-trace.yaml') < order.indexOf('agentevals.yaml'));
  assert.ok(collectorTf.includes('var.capture_content ? [] : [file('), 'strip-content must load when content capture is OFF');
  assert.ok(collectorTf.includes('var.cloud_trace_enabled ? [file('));
  assert.ok(collectorTf.includes('var.agentevals_enabled ? ['));

  const strip = parsedArtifact('values/otel-collector/strip-content.yaml');
  const deletes = strip.config.processors['transform/redact_prompt_content'].trace_statements[0].statements.join('\n');
  for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.prompt', 'gen_ai.completion', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']) {
    assert.ok(deletes.includes(`"${key}"`), `redaction must delete ${key}`);
  }
  const cloud = parsedArtifact('values/otel-collector/cloud-trace.yaml');
  assert.equal(cloud.config.exporters.googlecloud.sending_queue.enabled, true);
  // The googlecloud exporter at this binary declares TimeoutSettings and QueueSettings
  // beside the squashed collector.Config, and `retry_on_failure` is not among its keys — it
  // left when retry moved into the Google client libraries. Asserting it existed here pinned
  // the crash: the collector refuses to start, and wait + atomic fails the release.
  assert.deepEqual(Object.keys(cloud.config.exporters.googlecloud).sort(), ['sending_queue'],
    'the googlecloud exporter may only carry keys the pinned binary declares; an unknown one is a config-parse error, not a warning');
  const cloudRaw = codeOf(readTf('values/otel-collector/cloud-trace.yaml'));
  assert.doesNotMatch(cloudRaw.slice(cloudRaw.indexOf('googlecloud:')).match(/^[\s\S]*?\n  service:/m)?.[0] || '', /retry_on_failure/,
    'retry_on_failure under the googlecloud exporter is an invalid key at this binary (exporter/googlecloudexporter/config.go)');
  assert.deepEqual(cloud.config.service.pipelines.traces.exporters, ['otlp_grpc/tempo', 'googlecloud']);
  const judge = parsedArtifact('values/otel-collector/agentevals.yaml');
  assert.deepEqual(Object.keys(judge.config.service.pipelines).sort(), ['logs/agentevals', 'traces/agentevals']);
  assert.equal(judge.config.exporters['otlp_http/agentevals'].endpoint, localText('agentevals_otlp'));
});

test('the judge export, the judge Service and the ingress all read one agent address', () => {
  const collectorEndpoint = resolveExpr(substitutionMap(collectorTf, 'collector.tf').get('AGENTEVALS_ENDPOINT'));
  assert.ok(collectorEndpoint.includes(`.${varDefault('agentevals_namespace')}.svc.cluster.local`), 'the collector must dial the judge in ITS namespace, not the plane’s');
  const av = blockOf(agentevalsTf, 'resource "helm_release" "agentevals" {', 'agentevals.tf');
  const portExpr = av.match(/port\s+= var\.([a-z_]+)/)[1];
  assert.equal(portExpr, 'agentevals_otlp_port', 'the judge Service port must come from the variable the collector endpoint interpolates');
  assert.equal(collectorEndpoint, `http://${localText('agentevals_service')}.${varDefault('agentevals_namespace')}.svc.cluster.local:${varDefault('agentevals_otlp_port')}`);
  assert.ok(agentevalsTf.includes('storage = { backend = "memory" }'), 'the judge is the one component this root installs stateless; the parity doc records it as a gap');
  assert.ok(agentevalsTf.includes('rbac = { create = false }'));
  assert.ok(agentevalsTf.includes('automount = false'));
});

// --- 5. the stores ------------------------------------------------------------

test('Loki runs one single-binary with filesystem storage and no cache tiers', () => {
  const loki = parsedArtifact('values/loki/base.yaml');
  assert.equal(loki.deploymentMode, 'SingleBinary');
  assert.equal(loki.singleBinary.replicas, 1);
  assert.equal(loki.loki.storage.type, 'filesystem');
  assert.equal(loki.minio.enabled, false);
  assert.equal(loki.gateway.enabled, false);
  assert.deepEqual([loki.backend.replicas, loki.read.replicas, loki.write.replicas], [0, 0, 0]);
  assert.equal(loki.chunksCache.enabled, false, 'memcached would add two StatefulSets to a single-binary deployment that cannot use them');
  assert.equal(loki.resultsCache.enabled, false);
  assert.equal(loki.rbac.namespaced, true);
  assert.equal(loki.sidecar.rules.enabled, false, 'the alert rules this root ships arrive as one PrometheusRule from alerts.tf');
  assert.equal(loki.loki.auth_enabled, false);
  assert.ok(lokiTf.includes('var.loki_chart_version') && /chart\s*=\s*"loki"/.test(lokiTf) && lokiTf.includes('oci://ghcr.io/grafana/helm-charts'),
    'the loki chart must be pinned by variable and pulled from the grafana repository, not the kube-prometheus-stack one');
});

test('Tempo meters no ballast and keeps its blocks on a retained volume', () => {
  const tempo = parsedArtifact('values/tempo/base.yaml');
  assert.equal(tempo.tempo.memBallastSizeMbs, 0, 'a ballast sized for a large-ingest deployment on a small node is memory this pool does not have');
  assert.equal(tempo.persistence.enabled, true);
  assert.equal(tempo.service.type, 'ClusterIP');
  assert.ok(tempoTf.includes('var.tempo_chart_version'));
  assert.equal(tempo.tempo.retention, asText(varDefault('trace_retention')));
});

test('every OCI chart reference is a container path plus the chart, never the chart twice', () => {
  // The live failure this pins: the helm provider composes an OCI reference as
  // `${repository}/${chart}`, so a `repository` that already names the chart asks the
  // registry for `open-telemetry/opentelemetry-helm-charts/opentelemetry-collector/
  // opentelemetry-collector`. An anonymous pull of a path that does not exist is refused at
  // the TOKEN endpoint, which surfaces as `could not download chart: failed to authorize:
  // unexpected status from GET request to https://ghcr.io/token…: 403 Forbidden` — a wrong URL
  // wearing an credentials error, and the one release this root had wrong was the one
  // component it reuses from fleet-local.
  const pairs = [];
  for (const rel of tfFiles()) {
    const src = readTf(rel);
    const repos = [...src.matchAll(/^[ \t]*repository[ \t]*=[ \t]*"(oci:\/\/[^"]+)"[ \t]*$/gm)];
    const charts = [...src.matchAll(/^[ \t]*chart[ \t]*=[ \t]*"([^"]+)"[ \t]*$/gm)];
    assert.equal(repos.length, charts.length, `${rel}: every oci:// repository needs exactly one chart name beside it`);
    repos.forEach((r, i) => pairs.push({ rel, repo: r[1], chart: charts[i][1] }));
  }
  assert.ok(pairs.length >= 5, `found ${pairs.length} OCI release(s); the five plane components must all be declared this way`);
  for (const { rel, repo, chart } of pairs) {
    assert.ok(!repo.endsWith('/' + chart),
      `${rel}: repository ${repo} already ends in the chart name, so the composed reference doubles it and GHCR answers 403 at the token endpoint`);
    assert.match(repo, /^oci:\/\/ghcr\.io\/[^/]+\/[^/]+(\/[^/]+)*$/, `${rel}: ${repo} is not a ghcr.io org/repo path`);
  }
  const composed = pairs.map((p) => `${p.repo}/${p.chart}`);
  assert.ok(composed.includes('oci://ghcr.io/open-telemetry/opentelemetry-helm-charts/opentelemetry-collector'),
    'the collector chart must still resolve to the path the OpenTelemetry project publishes');
});

// --- 6. the scrape contract and the metric vocabulary -------------------------

test('the monitors are three objects inside the release that reads them', () => {
  const monitors = parsedArtifact('values/kps/monitors.yaml');
  const sms = monitors.prometheus.additionalServiceMonitors;
  assert.equal(sms.length, 1);
  assert.equal(sms[0].name, 'otel-collector');
  assert.deepEqual(Object.keys(sms[0].selector.matchLabels).sort(), ['app.kubernetes.io/instance', 'app.kubernetes.io/name']);
  assert.equal(sms[0].selector.matchLabels['app.kubernetes.io/instance'], localText('collector_service'), 'the Service selector labels are built from the collector fullnameOverride');
  const ports = sms[0].endpoints.map((e) => e.port).sort();
  assert.deepEqual(ports, ['metrics', 'metrics-export'], 'one endpoint per listener: 8889 is the pushed series, 8888 the collector\'s own');
  for (const ep of sms[0].endpoints) assert.equal(ep.interval, asText(varDefault('scrape_interval')));
  const keeps = sms[0].endpoints.map((e) => e.metricRelabelings[0].regex);
  assert.deepEqual(keeps, ['(substrate|otelcol|gen_ai)_.*', '(substrate|otelcol)_.*'],
    'the exporter-listener keep list adds gen_ai_ (actors expose no metrics port); the self-telemetry listener keeps local\'s list verbatim');
  for (const ep of sms[0].endpoints) assert.equal(ep.metricRelabelings[0].action, 'keep');

  const pms = monitors.prometheus.additionalPodMonitors;
  assert.deepEqual(pms.map((p) => p.name).sort(), ['agentgateway', 'substrate-control-plane']);
  const control = pms.find((p) => p.name === 'substrate-control-plane');
  assert.deepEqual(control.selector.matchExpressions[0].values, varDefault('substrate_scrape_apps'));
  const gateway = pms.find((p) => p.name === 'agentgateway');
  assert.deepEqual(gateway.selector.matchExpressions[0].values, varDefault('gateway_scrape_apps'));
  assert.deepEqual(gateway.podMetricsEndpoints.map((e) => e.targetPort), [varDefault('gateway_router_port'), varDefault('gateway_stats_port')],
    'targetPort must be numeric: a PodMonitor naming a container port of a pod it does not own silently produces no target');
  for (const pm of pms) assert.deepEqual(pm.namespaceSelector.matchNames, [varDefault('substrate_namespace')]);
});

test('the retention contract is the local one, quoted from its source of truth', () => {
  const monitorsText = renderArtifact('values/kps/monitors.yaml').text;
  assert.ok(kindPromConfig.includes('(substrate|otelcol)_.*'), 'fleet-local\'s keep list is the contract this root claims to port');
  assert.ok(metricsDoc.includes('(substrate|otelcol)_.*'), 'docs/SUBSTRATE_METRICS.md must still state the contract in one place');
  assert.ok(monitorsText.includes('(substrate|otelcol)_.*'), 'the local half of the keep list must survive verbatim on the self-telemetry listener');
  assert.ok(monitorsText.includes('(substrate|otelcol|gen_ai)_.*'));
});

test('nothing in this root invents a metric name', () => {
  const exprs = [];
  for (const rel of ['alerts/fleet-agentic.yaml', 'alerts/fleet-evals.yaml']) {
    for (const group of parsedArtifact(rel).spec.groups) {
      for (const rule of group.rules) exprs.push({ rel, alert: rule.alert, expr: rule.expr });
    }
  }
  for (const rel of Object.keys(artifactsByOwner).filter((r) => r.startsWith('dashboards/'))) {
    JSON.parse(renderArtifact(rel).text.replace(/@@[A-Z0-9_]+@@/g, 'telemetry'), (k, v) => {
      if ((k === 'expr' || k === 'query') && typeof v === 'string') exprs.push({ rel, alert: null, expr: v });
      return v;
    });
  }
  assert.ok(exprs.length > 20, 'the extraction found almost nothing; this test would be vacuous');

  const LABELS = new Set(['agent_id', 'ate_actor_state', 'exported_job', 'fleet_component', 'fleet_org_id', 'persistentvolumeclaim', 'service_name', 'substrate_tier']);
  const found = new Set();
  for (const { expr } of exprs) {
    // Quoted literals and `{...}` selector bodies are message text and label matchers,
    // not series; a LogQL line filter would otherwise read as an invented metric name.
    const withoutLabels = expr.replace(/\{[^{}]*\}/g, '').replace(/"[^"]*"/g, '""');
    for (const m of withoutLabels.matchAll(/[a-z][a-z0-9_]{3,}/g)) {
      const name = m[0];
      const before = withoutLabels[m.index - 1];
      const after = withoutLabels[m.index + name.length];
      if (after === '(') continue; // a PromQL/LogQL function, not a series
      if (before === '.' || after === '.') continue; // one component of a dotted attribute (gen_ai.*)
      if (['count_over_time', 'last_over_time', 'min_over_time', 'max_over_time', 'sum_over_time', 'avg_over_time', 'label_values', 'rate', 'increase', 'irate', 'vector', 'time', 'abs', 'clamp_min', 'round', 'by', 'without', 'offset', 'bool', 'and', 'or', 'unless', 'Inf', 'Nan', 'topk', 'bottomk', 'quantile', 'histogram_quantile', 'delta', 'idelta', 'deriv', 'predict_linear', 'fqdn', 'job', 'instance', 'cluster', 'namespace', 'pod', 'service', 'node', 'container'].includes(name)) continue;
      if (/^(rate|increase|sum|max|min|avg|count|last|first)_?/.test(name) && !name.includes('_')) continue;
      if (LABELS.has(name)) continue;
      found.add(name);
    }
  }
  const documented = {
    substrate_spans_total: 'connector',
    substrate_datapoints_total: 'connector',
    substrate_actor_state_changes_total: 'connector',
    substrate_actor_running_seconds_total: 'push',
    substrate_actor_first_seen_timestamp_seconds: 'push',
    // Named in the actor-sessions panel DESCRIPTION (the three pushed gauges the exporter
    // receives) but queried by neither rule nor panel, so it is not in the inverse check.
    substrate_actor_start_timestamp_seconds: 'doc',
  };
  for (const name of [...found].sort()) {
    if (name in documented) {
      if (documented[name] === 'push') {
        assert.ok(metricsDoc.includes(name), `${name} is read by a panel but is not in docs/SUBSTRATE_METRICS.md`);
      } else {
        assert.ok(renderArtifact('values/otel-collector/base.yaml').text.includes(name.replace(/_total$/, '')), `${name} is not produced by the connector in base.yaml`);
      }
      continue;
    }
    assert.ok(
      /^(otelcol|kubelet|kube|prometheus|tempo|loki|grafana|alertmanager|node)_[a-z0-9_]+$/.test(name),
      `${name} is neither one of this fleet's measured series nor an upstream exporter/operator series — it would be a name invented here, which README.md §"The metric vocabulary" forbids`,
    );
  }
  // And the inverse: every documented name that IS used must have been found.
  for (const name of Object.keys(documented).filter((n) => documented[n] !== 'doc')) {
    assert.ok(found.has(name), `${name} is in the expected set but no longer referenced — a panel or rule dropped it`);
  }
});

test('a pushed series is aggregated by exported_job and a connector series by service_name, never the reverse', () => {
  const CONNECTOR = ['substrate_spans_total', 'substrate_datapoints_total', 'substrate_actor_state_changes_total'];
  const PUSHED = ['substrate_actor_running_seconds_total', 'substrate_actor_start_timestamp_seconds', 'substrate_actor_first_seen_timestamp_seconds'];
  const queries = [];
  for (const rel of ['alerts/fleet-agentic.yaml', 'alerts/fleet-evals.yaml']) {
    for (const g of parsedArtifact(rel).spec.groups) for (const r of g.rules) queries.push(`${rel}#${r.alert}: ${r.expr}`);
  }
  for (const rel of Object.keys(artifactsByOwner).filter((r) => r.startsWith('dashboards/'))) {
    JSON.parse(renderArtifact(rel).text.replace(/@@[A-Z0-9_]+@@/g, 'telemetry'), (k, v) => {
      if ((k === 'expr' || k === 'query') && typeof v === 'string') queries.push(`${rel}: ${v}`);
      return v;
    });
  }
  for (const q of queries) {
    for (const s of CONNECTOR) if (q.includes(s)) assert.ok(!q.includes('exported_job'), `${q} aggregates a count-connector series by exported_job, which returns zero rows (docs/SUBSTRATE_METRICS.md §4)`);
    for (const s of PUSHED) if (q.includes(s) && q.includes('by (')) assert.ok(!q.includes('service_name'), `${q} aggregates a pushed series by service_name, which returns zero rows`);
  }
  assert.ok(queries.some((q) => q.includes('exported_job')), 'no query uses exported_job at all: the pushed-vs-scraped distinction has stopped being exercised');
});

test('no alert or panel reads a fleet_* series, and the log-based money path stays out of PromQL', () => {
  const text = Object.keys(artifactsByOwner)
    .map((rel) => renderArtifact(rel).text)
    .join('\n');
  for (const m of text.matchAll(/fleet_[a-z0-9_]+/g)) {
    assert.ok(['fleet_org_id', 'fleet_component'].includes(m[0]), `${m[0]} looks like a metric name; fleet_* is the money path in ../terraform/observability.tf, never read from this plane`);
  }
  const ruleText = ['alerts/fleet-agentic.yaml', 'alerts/fleet-evals.yaml'].flatMap((rel) => parsedArtifact(rel).spec.groups.flatMap((g) => g.rules.map((r) => r.expr))).join('\n');
  assert.ok(!/flexprice|billing_|settlement/.test(ruleText), 'a settlement series in an alert would make PromQL the oracle rather than the twin');
});

// --- 7. least privilege, the front, and secrets -------------------------------

test('the root never asks for nodes/proxy or a cluster-admin', () => {
  const code = codeOfAllTf();
  assert.ok(!code.includes('nodes/proxy'), 'nodes/proxy turns Prometheus into a proxy that can execute arbitrary HTTP against every pod');
  assert.ok(!code.includes('cluster-admin'), 'nothing here needs cluster-admin');
  for (const rel of Object.keys(artifactsByOwner)) {
    const text = renderArtifact(rel).text;
    assert.ok(!text.includes('nodes/proxy'), `${rel} grants nodes/proxy`);
    assert.ok(!text.includes('cluster-admin'), `${rel} binds cluster-admin`);
  }
  // rbac.tf's whole argument is that the chart's own ClusterRole is the grant.
  assert.ok(!/^\s*(resource|data)\s+"(kubernetes_cluster_role|kubectl_manifest)"/m.test(readTf('rbac.tf')), 'rbac.tf was planned to write no RBAC of its own; a second ClusterRole is a duplicate grant with two owners');
});

test('the OTLP firewall targets this root\'s pool tag and one source range', () => {
  const fw = blockOf(frontTf, 'resource "google_compute_firewall" "telemetry_otlp" {', 'front.tf');
  assert.ok(fw.includes('direction = "INGRESS"'));
  assert.ok(/priority\s*=\s*1000/.test(fw));
  assert.ok(fw.includes('target_tags = [local.observability_node_tag]'), 'an untargeted rule opens the OTLP ports on every node in the fabric');
  assert.ok(fw.includes('source_ranges = [var.cloud_run_egress_cidr]'), 'an empty source_ranges is a rule that permits nothing');
  assert.ok(!/source_ranges\s*=\s*\[\s*"0\.0\.0\.0\/0"/.test(fw));
  assert.ok(!fw.includes('source_tags') && !fw.includes('source_service_accounts'));
  assert.ok(fw.includes('local.otel_otlp_ports'), 'the firewall must read the port pair from the one local the Service and the policy read');
  assert.ok(/condition\s+=\s*!local\.telemetry_front_enabled \|\| \(var\.vpc_network != "" && var\.cloud_run_egress_cidr != ""\)/.test(fw));
  assert.ok(/can\(cidrhost\(var\.cloud_run_egress_cidr, 0\)\)/.test(fw), 'the value feeds both a firewall range and an ipBlock, so it must be a CIDR rather than a <subnet>/<range-name> pair');
  assert.ok(nodePoolTf.includes('tags = [local.observability_node_tag]') && frontTf.includes('target_tags = [local.observability_node_tag]'), 'the rule and the tag are one fact with two halves');
});

test('the collector NetworkPolicy narrows pods on the same var and never restricts egress', () => {
  const pol = blockOf(frontTf, 'resource "kubernetes_manifest" "collector_network_policy" {', 'front.tf');
  assert.ok(!/\n\s*egress\s*=/.test(codeOf(pol)), 'the collector egress set is dynamic (tempo, loki, Cloud Trace); restricting it breaks a path with no signal');
  assert.ok(pol.includes('policyTypes = ["Ingress"]'));
  assert.ok(pol.includes('ipBlock = { cidr = var.cloud_run_egress_cidr }'), 'the pod layer must admit the SAME source range the firewall allows, or the front fails closed');
  assert.ok(pol.includes('local.otel_otlp_policy_ports'));
  for (const ns of ['var.namespace', 'var.substrate_namespace', 'var.kagent_namespace']) {
    assert.ok(pol.includes(ns), `the policy must name ${ns}: a producer in an unnamed namespace is refused with no error`);
  }
  assert.ok(pol.includes('"kubernetes.io/metadata.name"'), 'namespaceSelector must match on the reserved name label');
  assert.ok(pol.includes('helm_release.collector'), 'a policy created before the collector has no pods to select');
  assert.ok(!pol.includes('0.0.0.0/0'));
});

test('the front is dark unless the plane and the flag are both on, and the address is a real resource', () => {
  const l = blockOf(frontTf, 'locals {', 'front.tf');
  assert.ok(l.includes('telemetry_front_enabled = var.stack_enabled && var.telemetry_front_enabled'));
  assert.ok(frontTf.includes('var.telemetry_ilb_ip != "" ? var.telemetry_ilb_ip : google_compute_address.telemetry_ilb[0].address'));
  const svc = blockOf(frontTf, 'resource "kubernetes_service_v1" "otlp_front" {', 'front.tf');
  assert.ok(svc.includes('"cloud.google.com/load-balancer-type" = "Internal"'));
  assert.ok(svc.includes('internal_traffic_policy = "Cluster"'));
  assert.ok(svc.includes('local.collector_service'), 'the front must select the collector this root releases, by the same local');
  for (const port of [4317, 4318]) assert.ok(svc.includes(`port        = ${port}`), `the front Service must expose ${port}`);
  assert.ok(/otel_otlp_ports = \[4317, 4318\]/.test(mainTf), 'the OTLP port pair is ONE local: the front Service, the firewall and both NetworkPolicy entries must read it');
});

test('Workload Identity is one pair: the annotation and the binding appear and disappear together', () => {
  const collectorBlock = blockOf(collectorTf, 'resource "helm_release" "collector" {', 'collector.tf');
  assert.ok(collectorBlock.includes('serviceAccount = var.cloud_trace_enabled ? {'), 'the SA annotation must be gated on var.cloud_trace_enabled');
  const wi = blockOf(iamTf, 'resource "google_service_account_iam_member" "collector_workload_identity" {', 'iam.tf');
  assert.ok(wi.includes('count = var.stack_enabled && var.cloud_trace_enabled ? 1 : 0'));
  assert.ok(wi.includes('roles/iam.workloadIdentityUser'));
  const proj = blockOf(iamTf, 'resource "google_project_iam_member" "collector_cloudtrace" {', 'iam.tf');
  assert.ok(proj.includes('count = var.stack_enabled && var.cloud_trace_enabled ? 1 : 0'));
  assert.ok(proj.includes('roles/cloudtrace.agent'));
  assert.ok(!codeOf(iamTf).includes('roles/monitoring.metricWriter'), 'metricWriter is not this root\'s grant: the plane\'s Prometheus is not Cloud Monitoring');
  assert.ok(!codeOf(iamTf).includes('roles/editor'), 'editor on the collector identity would be the whole project');
  assert.ok(!codeOf(secretsTf).includes('roles/secretmanager.secretAccessor'), 'CI writes values; it does not read them from Terraform');
});

test('secrets are declared as names, and the only value path is a seeded container', () => {
  const code = codeOfAllTf();
  assert.ok(!code.includes('google_secret_manager_secret_version'), 'writing a secret version from Terraform puts the value in state');
  assert.ok(!code.includes('random_password'), 'a generated password here would exist only in state');
  assert.ok(!code.includes('secret_data'));
  assert.ok(secretsTf.includes('roles/secretmanager.secretVersionManager'), 'CI needs to write values, not read them');
  assert.ok(secretsTf.includes('gh-deployer@'));
  const ids = new Set([...secretsTf.matchAll(/= "(grafana-[a-z-]+|agentevals-[a-z-]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...ids].sort(), ['agentevals-judge-openai-api-key', 'grafana-admin-password', 'grafana-admin-user']);
  assert.ok(secretsTf.includes('"admin-user"') && secretsTf.includes('"admin-password"'), 'the grafana subchart reads BOTH keys from existingSecret, so seeding one is a crashloop');
  const outputsCode = codeOf(outputsTf);
  assert.ok(!/secret_version|secret_data|random_password/.test(outputsCode), 'an output must never carry a secret value: ids and addresses only');
  assert.ok(!/value\s*=\s*google_secret_manager_secret/.test(outputsCode), 'an output must never print a secret value (nor even a container id that reads like one)');
  assert.ok(outputsTf.includes('observability_secret_ids'), 'deploy.sh and the CI mirror step read the pairing from one map output');
});

test('both namespaces carry the same PodSecurity posture and an owner annotation', () => {
  for (const ns of ['telemetry', 'agentevals']) {
    const b = blockOf(namespacesTf, `resource "kubernetes_namespace_v1" "${ns}" {`, 'namespaces.tf');
    assert.ok(b.includes('"pod-security.kubernetes.io/enforce"       = "baseline"') || b.includes('"pod-security.kubernetes.io/enforce" = "baseline"'), `${ns}: enforce must be baseline`);
    assert.ok(b.includes('"pod-security.kubernetes.io/warn"') && b.includes('"pod-security.kubernetes.io/audit"'));
    assert.ok(b.includes('"ai-fleet.internal/owner" = "deploy/gcp/terraform-observability"'), `${ns} must name the root that owns it`);
  }
  assert.ok(namespacesTf.includes('local.monitor_selector'), 'the telemetry namespace must carry the selector label so monitors in it are found');
});

// --- 8. variables, tfvars, and the docs the source cites ---------------------

test('terraform.tfvars.example covers every variable, once, with the module default', () => {
  const example = new Map();
  for (const line of tfvarsExample.split('\n')) {
    const m = line.replace(/#.*$/, '').trim().match(/^([a-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    assert.ok(!example.has(m[1]), `${m[1]} appears twice in terraform.tfvars.example`);
    example.set(m[1], m[2].trim());
  }
  assert.deepEqual([...example.keys()].sort(), [...VARS.keys()].sort(), 'the example and variables.tf describe different input sets');
  for (const [name, meta] of VARS) {
    if (meta.default === undefined) continue;
    assert.equal(example.get(name), renderDefaultText(meta.default), `${name}: the example shows a value the module does not default to — an operator copying it silently changes the plan`);
  }
});

function renderDefaultText(v) {
  if (typeof v === 'string') {
    return JSON.stringify(v).replace(/\\/g, '\\\\').replace(/\\"/g, '"').replace(/\\n/g, '\\n');
  }
  if (Array.isArray(v)) return `[${v.map((x) => renderDefaultText(x)).join(', ')}]`;
  if (v && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `"${k}" = ${renderDefaultText(x)}`).join(', ')} }`;
  return String(v);
}

test('every flag the plane keys on defaults to the shape APPLY.md calls the dark one', () => {
  assert.equal(varDefault('stack_enabled'), false, 'stack_enabled must default off: a root nobody opted into may not create a node pool');
  assert.equal(varDefault('telemetry_front_enabled'), false);
  assert.equal(varDefault('telemetry_vpc_egress_enabled'), false);
  assert.equal(varDefault('agentevals_enabled'), false);
  assert.equal(varDefault('capture_content'), false, 'content capture is off until an operator turns it on');
  assert.equal(varDefault('cloud_trace_enabled'), true, 'the trace mirror to Cloud Trace is the one flag that defaults on');
  assert.equal(varDefault('cluster_name'), 'substrate-multitenant');
  assert.equal(varDefault('region'), 'us-central1');
  assert.equal(varDefault('zone'), 'us-central1-c');
  for (const v of ['vpc_network', 'vpc_subnet', 'cloud_run_egress_cidr', 'alertmanager_receiver_url', 'telemetry_ilb_ip']) {
    assert.equal(varDefault(v), '', `${v} must default to the empty string so a precondition can refuse it`);
  }
  for (const v of ['stack_enabled', 'telemetry_front_enabled', 'telemetry_vpc_egress_enabled', 'agentevals_enabled', 'capture_content', 'cloud_trace_enabled']) {
    assert.match(VARS.get(v).body, /type\s*=\s*bool/);
  }
});

test('the chart pins in variables.tf are the pins README.md publishes', () => {
  const table = new Map();
  for (const m of readmeMd.matchAll(/\|\s*`([a-z-]+)`\s*\|\s*`[a-z-]+`?\s*([0-9][0-9A-Za-z.+-]*)/g)) table.set(m[1], m[2]);
  const pairs = {
    'otel-collector': 'collector_chart_version',
    'fleet-kps': 'kps_chart_version',
    tempo: 'tempo_chart_version',
    loki: 'loki_chart_version',
    agentevals: 'agentevals_chart_version',
  };
  for (const [release, variable] of Object.entries(pairs)) {
    assert.ok(table.has(release), `README.md no longer has a row for the ${release} release, so its pin is unpinned in the docs`);
    assert.equal(table.get(release), varDefault(variable), `README publishes ${release} ${table.get(release)} while variables.tf installs ${varDefault(variable)}`);
  }
  for (const [release, variable] of Object.entries(pairs)) {
    const f = { 'otel-collector': collectorTf, 'fleet-kps': kpsTf, tempo: tempoTf, loki: lokiTf, agentevals: agentevalsTf }[release];
    assert.ok(f.includes(`version    = var.${variable}`), `${release}: the release must take the pinned version from the variable`);
  }
});

test('README.md ends with the Layout table and every file it lists exists', () => {
  const headings = [...readmeMd.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.equal(headings[headings.length - 1], 'Layout', 'the standing convention: README ends with ## Layout');
  const layout = readmeMd.slice(readmeMd.lastIndexOf('## Layout'));
  const listed = new Set();
  for (const m of layout.matchAll(/`([^`]+)`/g)) {
    const rel = m[1].split(' ')[0].replace(/\/$/, '');
    if (!rel || !/[\w-]/.test(rel)) continue;
    // A Layout row may name a brace set ({a,b}.yaml), a glob (*.json), or a path.
    const candidates = rel.includes('{')
      ? (() => {
        const m = rel.match(/^([^{]*)\{([^}]*)\}(.*)$/);
        return m[2].split(',').map((x) => m[1] + x.trim() + m[3]);
      })()
      : rel.includes('*')
        ? (() => {
          const dir = path.posix.dirname(rel);
          const re = new RegExp('^' + path.posix.basename(rel).replace(/[.]/g, '\\$&').replace(/\*/g, '.*') + '$');
          const base = path.join(TF_DIR, dir);
          return fs.existsSync(base) && fs.statSync(base).isDirectory() ? fs.readdirSync(base).filter((f) => re.test(f)).map((f) => path.posix.join(dir, f)) : [];
        })()
        : [rel];
    let present = false;
    for (const c of candidates) {
      for (const base of [TF_DIR, ROOT]) {
        const q = path.join(base, c.trim());
        if (fs.existsSync(q) && fs.statSync(q).isFile()) { listed.add(c.trim()); present = true; break; }
      }
      const d = path.join(TF_DIR, c.trim());
      if (fs.existsSync(d) && fs.statSync(d).isDirectory()) { present = true; }
    }
    if (present) continue;
    assert.ok(candidates.some((c) => c.includes('../')) || !/\.[a-z]{2,}$/.test(candidates[0]),
      `README's Layout lists ${m[1]}, which is not a file in this root and is not a cross-root reference`);
  }
  for (const f of tfFiles()) assert.ok(listed.has(f), `${f} is a Terraform file that no Layout row claims`);
  for (const rel of Object.keys(artifactsByOwner)) {
    const dir = rel.split('/')[0];
    assert.ok(layout.includes(`${dir}/`), `README's Layout never mentions ${dir}/, so ${rel} is an unattributed file`);
  }
});

test('every APPLY.md section the source cites actually exists', () => {
  const sections = new Set([...applyMd.matchAll(/^## (\d+)\./gm)].map((m) => m[1]));
  assert.ok(sections.size >= 10, `APPLY.md now has ${sections.size} numbered sections; the source cites §${[...sections].join(', §')}`);
  const cited = [...allTf().matchAll(/APPLY\.md §(\d+)/g)].map((m) => m[1]);
  assert.ok(cited.length >= 1, 'no .tf file cites an APPLY.md section any more — the runbook stopped being referenced from the source');
  for (const n of new Set(cited)) assert.ok(sections.has(n), `a .tf file cites APPLY.md §${n}, which no longer exists`);
  for (const n of new Set([...workflow.matchAll(/APPLY\.md §(\d+)/g)].map((m) => m[1]))) {
    assert.ok(sections.has(n), `.github/workflows/deploy.yml cites APPLY.md §${n}, which no longer exists`);
  }
});

test('the docs this root leans on still state the facts its comments assert', () => {
  assert.ok(metricsDoc.includes('exported_job'), 'docs/SUBSTRATE_METRICS.md §4 is the source of the pushed-vs-scraped label rule');
  assert.ok(metricsDoc.includes('substrate_actor_running_seconds_total'));
  assert.ok(/substrate_actor_state_changes/.test(renderArtifact('values/otel-collector/base.yaml').text));
  assert.ok(read('docs', 'OBSERVABILITY_LOCAL_TO_GKE.md').includes('## '), 'the parity map must exist — README.md links to it, and docs/OBSERVABILITY_LOCAL_TO_GKE.md is where every deliberate divergence is recorded');
});

// The plane is live on the reference fleet (OBSERVABILITY_STACK_ENABLED=true, 2026-12-08), so the
// two facts that make that sentence safe have to stay true: the enable switch is a repository
// variable, and the module default is still off. If either moves, every fleet that pulls this
// repository either silently inherits a tainted always-on pool plus three stateful stores, or loses
// the plane on a run whose operator meant to update it.
test('enablement is a repository variable, and the module default stays off', () => {
  assert.equal(varDefault('stack_enabled'), false, 'var.stack_enabled must default to false: enablement is the operator\'s variable, not a value in this repository');
  const forwarded = obsJob.match(/\[ -n "\$\{STACK_ENABLED:-\}" \] +&& ARGS="\$ARGS -var=stack_enabled=\$STACK_ENABLED"/);
  assert.ok(forwarded, 'the job must forward stack_enabled only when the variable is set, so an unset one leaves the module default authoritative');
  assert.ok(!/STACK_ENABLED: \$\{\{ vars\.OBSERVABILITY_STACK_ENABLED \|\|/.test(obsJob), 'no workflow-side default for the master gate: `|| true` would enable the plane in every fleet that never set the variable');
  assert.ok(applyMd.includes('OBSERVABILITY_STACK_ENABLED=true'), 'APPLY.md §10 must record that this fleet has opened the gate — an operator reading the runbook cannot otherwise tell a dark fleet from a live one');
  assert.ok(/telemetry_front_enabled[\s\S]{0,200}?agentevals_enabled/.test(applyMd.slice(applyMd.indexOf('OBSERVABILITY_STACK_ENABLED=true'))), 'APPLY.md must also name what stays unset (front, egress pair, judge): those are the rows §5 still has to pair');
  assert.ok(read('deploy', 'gcp', 'terraform-observability', 'README.md').includes('OBSERVABILITY_STACK_ENABLED'), 'README points at the variable rather than at a default');
  assert.ok(!/ALERTMANAGER/.test(obsJob), 'the job does not forward var.alertmanager_receiver_url; if that changes, APPLY.md §10 and the dark-Alertmanager sentence in README both need editing');
});

// --- 9. the CI job ------------------------------------------------------------

// Bounded at the next top-level job key, not at end-of-file. The velero_reconcile job
// was appended after this one, and an unbounded slice made the NEXT root's
// `terraform output -raw <name>` reads fail this root's "the job only reads outputs this
// root declares" assertion — a false positive that arrives the moment a second reconcile
// job exists, so the boundary belongs here rather than in a comment in the other file.
const OBS_JOB_START = workflow.indexOf('\n  observability_reconcile:');
const OBS_JOB_NEXT = /\n {2}[a-z_]+:/.exec(workflow.slice(OBS_JOB_START + 1));
const obsJob = workflow.slice(
  OBS_JOB_START,
  OBS_JOB_NEXT ? OBS_JOB_START + 1 + OBS_JOB_NEXT.index : undefined,
);

test('the plane has its own job, gated on its own paths and its own dispatch input', () => {
  assert.ok(obsJob.length > 2000, 'the observability_reconcile job is missing from deploy.yml');
  assert.ok(/needs: \[changes, litellm_reconcile\]/.test(obsJob), 'the job must run after litellm: the retained Postgres and the fleet-retained class it produces are that root\'s');
  assert.ok(obsJob.includes("needs.changes.outputs.run_observability == 'true'"));
  assert.ok(obsJob.includes('group: observability-reconcile'));
  assert.ok(workflow.includes('run_observability: ${{ steps.plan.outputs.run_observability }}'));
  const filter = workflow.slice(workflow.indexOf('paths-filter'), workflow.indexOf('run_observability:'));
  assert.ok(/observability: \['deploy\/gcp\/terraform-observability\/\*\*'\]/.test(workflow), 'the filter must watch the root and nothing else');
  assert.ok(!/observability: \[[^\]]*fleet-local/.test(workflow), 'fleet-local is the read-only oracle; a kind-side edit must not be able to roll four GKE Helm releases');
  void filter;
});

test('deploy_all does not imply the plane, because every flag in the root defaults off', () => {
  // Bounded at the NEXT gate, not at the final echo. The fleet gate appended below this one
  // reads $FORCE_ALL legitimately (a forced run must rebuild its image), so a slice running to
  // `echo "Plan →` now spans two stacks' gates and fails on a neighbour's behaviour rather
  // than on this plane's.
  const gateStart = workflow.indexOf('run_obs=');
  const gateEnd = workflow.indexOf('run_velero=', gateStart);
  const gate = workflow.slice(gateStart, gateEnd === -1 ? workflow.indexOf('echo "Plan →') : gateEnd);
  assert.ok(gate.includes('$OBSERVABILITY') && gate.includes('$OBSERVABILITY_REQUESTED'));
  assert.ok(!/FORCE_ALL|DEPLOY_ALL|deploy_all/.test(gate), 'a forced full deploy must not plan the plane\'s deletion when the repository variables never named its flags');
  assert.ok(/OBSERVABILITY_REQUESTED: \$\{\{ github.event_name == 'workflow_dispatch' && inputs\.observability_reconcile \}\}/.test(workflow));
  for (const input of ['observability_reconcile', 'observability_plan_only', 'observability_allow_destroy']) {
    assert.ok(workflow.includes(`      ${input}:`), `workflow_dispatch is missing the ${input} input`);
  }
  assert.ok(/OBSERVABILITY_STACK_ENABLED/.test(obsJob) && obsJob.includes('STACK_ENABLED'), 'the job must read the stack flag from a repository variable, not a workflow-side copy of the default');
});

test('the job builds one -var list, and every name in it is a declared variable', () => {
  const build = obsJob.slice(obsJob.indexOf('- name: Build the -var list'), obsJob.indexOf('- name: Create the pool'));
  const unconditional = build.match(/^          ARGS="([^"]+)"/m)[1];
  assert.deepEqual([...unconditional.matchAll(/-var=([a-z0-9_]+)=/g)].map((m) => m[1]).sort(),
    ['cluster_name', 'project_id', 'region', 'zone'], 'the unconditional vars are the four the root cannot plan without');
  const conditional = [...build.matchAll(/\[ -n "\$\{([A-Z_]+):-\}"? \] +&& ARGS="\$ARGS -var=([a-z0-9_]+)=/g)];
  assert.ok(conditional.length >= 7, 'the -var list stopped forwarding the operator flags');
  for (const [, envName, varName] of conditional) {
    assert.ok(VARS.has(varName), `-var=${varName} is not a variable of this root`);
    assert.ok(obsJob.includes(envName + ': ${{ vars.'), `${envName} is read from the environment but never set in the job's env block`);
  }
  // Values with a module default stay module-owned: the ${VAR:+…} shape, never `${VAR:-false}`.
  assert.ok(!/:-false\}/.test(build), 'a workflow-side copy of a module default: an unset variable would start asserting false instead of inheriting it');
  // One forwarded name is not optional-with-a-default: langfuse.tf's precondition refuses the plan
  // with an empty admin email, so a fleet that turns the instance on without this variable gets a red
  // job rather than a console nobody can log into — but only if the name is forwarded at all.
  assert.ok(build.includes('-var=langfuse_admin_email=$LANGFUSE_ADMIN_EMAIL'),
    'OBSERVABILITY_LANGFUSE_ADMIN_EMAIL must reach var.langfuse_admin_email, or enabling the instance is unachievable from CI');
  assert.ok(build.includes('echo "args=$ARGS" >> "$GITHUB_OUTPUT"'), 'the plan and the targeting step must consume one list or they can plan two different stacks');
});

test('the greenfield order is containers, then secrets, then the operator, then the plan', () => {
  const order = ['Create the pool, namespaces and Secret containers', 'Mirror the Secret Manager values into the cluster', 'Install the operator and wait for its CRDs', '- name: Plan', '- name: Apply'];
  let at = -1;
  for (const step of order) {
    const next = obsJob.indexOf(step, at + 1);
    assert.ok(next > at, `the job no longer runs "${step}" in order — the CRD-dependent steps must follow the operator and the mirrors must follow the containers`);
    at = next;
  }
  const targets = obsJob.slice(obsJob.indexOf('- name: Create the pool'), obsJob.indexOf('- name: Mirror'));
  for (const addr of ['google_container_node_pool.observability', 'kubernetes_namespace_v1.telemetry', 'google_secret_manager_secret.observability']) {
    assert.ok(targets.includes(`-target=${addr}`), `${addr} must be created before the mirror step can write into it`);
  }
  assert.ok(targets.includes('-target=kubernetes_namespace_v1.agentevals'), 'the judge namespace is created only when the judge is enabled');
  assert.ok(!/helm_release\.(kps|collector|tempo|loki|agentevals)/.test(targets.split('\n').filter((l) => l.includes('TARGETS=(')).join('\n')), 'no Helm release may be targeted in the pre-mirror step: a failure there must leave the plane absent, not half-released');
});

test('the CRD wait names the group the releases actually register', () => {
  // The live failure this pins: helm_release.kps reported `Creation complete`, and the step died on
  // `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io
  // "prometheusrules.monitoring.coreos.org" not found` — the kube-prometheus-stack API group is
  // monitoring.coreos.COM. A ".org" cannot fail any apply, only this wait, so the job stops between
  // the operator pass and the plan pass and leaves one release installed and four absent with
  // nothing wrong reported about the release itself.
  const install = obsJob.slice(obsJob.indexOf('- name: Install the operator'), obsJob.indexOf('- name: Plan'));
  const wait = install.slice(install.indexOf('kubectl wait'));
  const wanted = ['prometheusrules', 'servicemonitors', 'podmonitors'];
  for (const plural of wanted) {
    assert.ok(wait.includes(`crd/${plural}.monitoring.coreos.com`),
      `the Established wait must name ${plural}.monitoring.coreos.com — the group alerts.tf's PrometheusRule and every monitor in values/kps/monitors.yaml already spell`);
  }
  assert.doesNotMatch(wait, /monitoring\.coreos\.org/, 'a .coreos.org CRD name is NotFound by construction: no such group exists');
  assert.doesNotMatch(wait, /-n\s+"?\$?\{?OBS_NAMESPACE/, 'CRDs are cluster-scoped: a namespace flag here is a wait that reads as scoped but is not');
  assert.ok(alertsTf.includes('monitoring.coreos.com'), 'the group this wait asserts must be the group alerts.tf creates the PrometheusRule in');
});

test('the mirror step writes into the keys secrets.tf declares, and fails loud on an empty container', () => {
  const mirror = obsJob.slice(obsJob.indexOf('- name: Mirror the Secret Manager values'), obsJob.indexOf('- name: Install the operator'));
  assert.ok(mirror.includes('GRAFANA_KEYS: admin-user=grafana-admin-user admin-password=grafana-admin-password'), 'the grafana subchart reads both keys from one Secret');
  assert.ok(mirror.includes('JUDGE_KEYS: OPENAI_API_KEY=agentevals-judge-openai-api-key'));
  const declared = new Set([...secretsTf.matchAll(/= "([a-z0-9-]+)"/g)].map((m) => m[1]));
  for (const m of mirror.matchAll(/(?:GRAFANA_KEYS|JUDGE_KEYS): [^\n]*/g)) {
    for (const pair of m[0].slice(m[0].indexOf(':') + 1).trim().split(/\s+/)) {
      const [, container] = pair.split('=');
      assert.ok(declared.has(container), `${pair}: the CI mirrors into ${container}, which secrets.tf does not create — the mirror would fail with ALREADY_EXISTS-free 404s`);
    }
  }
  assert.ok(/gcloud secrets versions access latest/.test(mirror) && mirror.includes('has no enabled version'),
    'an existing container with no enabled version must stop the job rather than create an empty Secret');
  assert.ok(mirror.includes('--dry-run=client -o yaml | kubectl apply -f -'), 'create-or-update, so a re-run converges instead of erroring on an existing Secret');
  assert.ok(mirror.includes('0600') || mirror.includes('umask 077'), 'the value must land in a file no other user can read');
});

// The one place in this root where CI is allowed to CREATE a credential, so it is pinned hard.
// `langfuse_enabled = true` used to be unreachable from CI for the second half of the same reason
// the first half was: the four install-time containers arrive empty (secrets.tf declares names), the
// mirror step refuses an empty container, and nothing mints a value — so a greenfield enable died in
// the mirror with a message telling the operator to seed four values by hand. These four have no
// issuer: no external system holds them, and no workload outside this install ever presents them, so
// unlike every mirrored key they may be generated here. That is the entire justification, and it is
// why the step mints EXACTLY this set and nothing the mirrors table names.
test('CI mints the four ownerless Langfuse credentials, absent-only, and never a mirror', () => {
  const mintStart = obsJob.indexOf('- name: Mint the install-time Langfuse credentials');
  const mirrorStart = obsJob.indexOf('- name: Mirror the Secret Manager values');
  const containersStart = obsJob.indexOf('- name: Create the pool, namespaces and Secret containers');
  assert.ok(mintStart > 0, 'the reconcile job must mint the langfuse-stores values it is about to mirror, or enabling the instance from CI is impossible');
  assert.ok(containersStart < mintStart && mintStart < mirrorStart,
    'the mint runs between the container pass and the mirror: before the containers exist there is nothing to write a version to, and after the mirror the Secret it fills is already built from empty values');
  const mint = obsJob.slice(mintStart, mirrorStart);

  assert.ok(mint.includes("if: env.STACK_ENABLED == 'true' && env.LANGFUSE_ENABLED == 'true'"),
    'a fleet that does not run the instance must not mint four credentials it never reads');

  // The mintable set is derived from secrets.tf, not restated here: a fifth key added to
  // `langfuse_secret_keys` must arrive with a mint, and a key moved to the shared map must leave one.
  const ownedBlock = secretsTf.slice(secretsTf.indexOf('langfuse_secret_keys = var.langfuse_enabled'),
    secretsTf.indexOf('langfuse_shared_secret_keys = var.langfuse_enabled'));
  const owned = [...ownedBlock.matchAll(/=\s*"([a-z0-9-]+)"/g)].map((m) => m[1]);
  assert.equal(owned.length, 4, `the owned set must stay the four install-time values, found: ${owned.join(', ')}`);
  for (const container of owned) {
    assert.ok(mint.includes(`mint_if_absent ${container} `), `${container} is owned by this root but nothing seeds it`);
  }
  for (const mirror of ['fleet-postgres-password', 'flexprice-clickhouse-password', 'langfuse-public-key', 'langfuse-secret-key', 'grafana-admin-user', 'grafana-admin-password', 'agentevals-judge-openai-api-key']) {
    assert.ok(!mint.includes(mirror), `${mirror} is issued by another root or another system: minting it here creates a credential its real owner has never heard of, and the workload that dials it fails as an unreachable host, not as a bad password`);
  }

  // Absent-only, forever. Langfuse derives stored payloads with the salt and encrypts with the
  // encryption key on first boot, so a re-mint does not rotate anything — it makes existing data
  // unreadable while every probe keeps passing.
  assert.ok(/gcloud secrets versions access latest --secret="\$name"/.test(mint),
    'the guard must read the container before it writes a version; an unconditional mint silently destroys the trace store on the second reconcile');
  assert.ok(/printf '%s' "\$\("\$@"\)"/.test(mint) && mint.includes('--data-file=/dev/stdin'),
    'the value goes from the generator straight into the API: no variable that a later echo could print');
  assert.equal((mint.match(/gcloud secrets versions add/g) || []).length, 1,
    'one write site only — a second path is a second set of shapes to keep aligned with fleet-local');
  // The shapes are fleet-local's, so kind and GKE hold the same formats (20-langfuse.sh:17-20).
  assert.ok(/mint_if_absent langfuse-encryption-key openssl rand -hex 32/.test(mint),
    'the encryption key must be -hex 32 like the local installer\'s, not -base64: Langfuse derives an AES key from its length');
  for (const [container, shape] of [['langfuse-salt', 'openssl rand -base64 32'], ['langfuse-nextauth-secret', 'openssl rand -base64 32'], ['langfuse-admin-password', 'openssl rand -base64 24']]) {
    assert.ok(mint.includes(`mint_if_absent ${container} ${shape}`), `${container} must mint ${shape}, the shape fleet-local/scripts/20-langfuse.sh uses`);
  }
  assert.ok(/Mint the install-time Langfuse\s+credentials/.test(applyMd),
    'APPLY.md §11 must name the step, or a hand-operator applies the root and waits forever for the Secret to fill itself');
});

test('the job verifies the plane rather than reporting a green apply', () => {
  const verify = obsJob.slice(obsJob.indexOf('- name: Verify the plane answers'));
  assert.ok(verify.includes('deploy/fleet-kps-operator'), 'the operator Deployment is <fullnameOverride>-operator, and the fullnameOverride is fleet-kps');
  assert.ok(verify.includes('statefulset/prometheus-fleet-kps-prometheus'),
    'the StatefulSet the operator builds is prometheus-<cr-name>, not <fullnameOverride>-prometheus: that name belongs to the Prometheus CR and its Service, so asking for it is a NotFound on a healthy plane');
  assert.ok(!verify.includes('statefulset/fleet-kps-prometheus'),
    'statefulset/fleet-kps-prometheus is the name that made a green plane fail the verify step');
  assert.ok(verify.includes('deploy/otel-collector'));
  assert.ok(/wait alertmanager\/fleet-kps-alertmanager/.test(verify) && /--for=condition=Available/.test(verify),
    'Alertmanager must be asked about its own CR condition: helm waits on the CR, the operator builds the StatefulSet afterwards, so a refused config is a green apply with no pager');
  assert.ok(/serviceMonitorSelector/.test(verify) && verify.includes('monitor_selector_labels'), 'the selector-vs-monitor label contract is the silent failure this root is most exposed to');
  assert.ok(/grafana_dashboard/.test(verify), 'the dashboards must be counted, not assumed');
  assert.ok(verify.includes('terraform output -raw otel_otlp_front_ip') || verify.includes('otel_otlp_front_ip'), 'the front is only real once the Service has bound an IP');
  assert.ok(/port-forward/.test(verify) && verify.includes('/ready'), 'a per-Service /ready probe, not a workload name, is what tells an operator a store is up');
  const outputsCode = outputsTf;
  for (const m of verify.matchAll(/terraform output -(?:json|raw) ([a-z_]+)/g)) {
    assert.ok(outputsCode.includes(`output "${m[1]}"`), `the job reads output ${m[1]}, which this root does not declare`);
  }
  assert.ok(!/0\.0\.0\.0\/0/.test(obsJob));
});

test('the operator\'s remaining steps are printed, not assumed done', () => {
  const tail = obsJob.slice(obsJob.indexOf('- name: What is still the operator'));
  for (const claim of ['otel_collector_otlp_http_base_url', 'observability_node_tag', 'grafana_url']) {
    assert.ok(tail.includes(claim), `the job must print ${claim}: it is the value an operator has to paste somewhere this root cannot reach`);
  }
  assert.ok(/Nothing samples|no sampling/i.test(tail), 'the absence of a sampling knob is the most expensive thing an operator will assume exists');
});

test('deploy.sh seeds the plane\'s containers and refuses to mint them; bootstrap.sh never sees them', () => {
  assert.ok(deploySh.includes('seed_plane_secret()'), 'deploy.sh must own the plane\'s seeding, gated on the container existing');
  assert.ok(/gcloud secrets describe/.test(deploySh.slice(deploySh.indexOf('seed_plane_secret()'), deploySh.indexOf('seed_plane_secret()') + 900)));
  for (const id of ['grafana-admin-user', 'grafana-admin-password', 'agentevals-judge-openai-api-key']) {
    assert.ok(deploySh.includes(id), `deploy.sh no longer seeds ${id}`);
    assert.ok(!bootstrapSh.includes(id), `bootstrap.sh must not ensure ${id}: this root creates the container in secrets.tf, and pre-creating it makes the plane's first apply fail with ALREADY_EXISTS`);
  }
  assert.ok(deploySh.includes('GRAFANA_CONTAINERS'), 'the half-seeded Grafana pair must be refused before deploy, not after');
  assert.ok(!/ensure_secret (grafana-admin|agentevals-judge)/.test(deploySh) && !/ensure_secret (grafana-admin|agentevals-judge)/.test(bootstrapSh), 'nothing in the deploy path may create these containers: Terraform owns them');
});

// A notice is a claim about the plan, and an empty state is a claim about the state;
// only the two together say what a run will do. The first dark apply of this root plans
// 0 create / 0 update / 0 delete, so a message that derived "everything is a create"
// from the empty prefix described an install that was never going to happen.
test('the greenfield claim is gated on the plan, not on an empty state', () => {
  assert.ok(!/::(notice|warning)::[^\n]*everything in (the )?plan is a create/i.test(workflow),
    'a workflow message still concludes that everything is a create from the empty state alone');
  for (const marker of ['gke', 'fp', 'll', 'obs']) {
    assert.ok(workflow.includes(`echo "$GREENFIELD" > /tmp/${marker}-greenfield`),
      `the init step no longer records the empty-state fact for ${marker}`);
    const gated = workflow.includes(`[ "$(cat /tmp/${marker}-greenfield)" = "true" ]`);
    assert.ok(gated, `the ${marker} job no longer reads its greenfield marker before claiming a first apply`);
    assert.ok(/\[ "\$ADD" -gt 0 \]/.test(workflow.slice(workflow.indexOf(`cat /tmp/${marker}-greenfield`), workflow.indexOf(`cat /tmp/${marker}-greenfield`) + 900)),
      `the ${marker} greenfield notice is not gated on the plan's create count`);
  }
  // The substring an operator greps the annotations for, kept honest by the count in it.
  assert.match(workflow, /::notice::[^\n]*greenfield first apply[^\n]*\$ADD/);
  // This root is the one whose default shape is an empty plan, so it says so.
  assert.ok(/Remote state is empty and the plan creates nothing/.test(obsJob),
    'a dark first run must name the flag that leaves the plane uninstalled instead of announcing a greenfield install');
});

// --- 10. the pool-power workflow ---------------------------------------------

test('the night scale-down cannot park this pool or its namespaces', () => {
  assert.ok(!powerWorkflow.includes('observability-node-pool'), '.github/workflows/substrate-cluster-power.yml stops the pools it knows by name; a stopped pool under a zonal PVC is a corrupted TSDB, not a paused workload');
  const pools = [...powerWorkflow.matchAll(/(?:NODE_POOL|node_pool)[^\n]*'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.ok(pools.every((p) => p !== varDefault('node_pool_name')), `the power workflow would scale "${varDefault('node_pool_name')}" to zero`);
  const parked = powerWorkflow.slice(powerWorkflow.indexOf('NAMESPACES=('), powerWorkflow.indexOf('NAMESPACES=(') + 300);
  for (const ns of [varDefault('namespace'), varDefault('agentevals_namespace')]) {
    assert.ok(!parked.includes(ns), `the power workflow drains ${ns}, which would evict the stores onto nodes that cannot host them`);
  }
});

// --- 11. CI face of the pool teardown (observability-nodepools.yml + cleanup/recreate) ---

// Same discipline as deploy/gcp/{litellm,flexprice}-infra.test.js for their roots: neither code graph
// parses YAML or shell, so these assertions are the only thing between a flag rename in a script
// `case` and a workflow that silently stops passing it. The teardown here is the one where the
// recovery path is singular — there is no dump of a TSDB, a Tempo block store or a Loki chunk store —
// so the gates below are mostly about whether the run can still prove it kept the data.

test('the node-pool teardown workflow is manual-only and rehearses by default', () => {
  // This pool is the only machine the fleet's metrics, traces and logs live on. A push or cron trigger
  // here would make an unrelated merge a telemetry-plane outage — and, with destroy_pvc, an
  // unrecoverable history loss.
  const on = nodepoolWorkflow.match(/^on:\n([\s\S]*?)^\n/m)[1];
  assert.match(on, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(on, /^\s{2}(push|schedule|pull_request|workflow_call|repository_dispatch):/m,
    'observability-nodepools.yml gained a non-manual trigger');
  assert.doesNotMatch(nodepoolWorkflow, /^\s+cron:/m);
  assert.match(nodepoolWorkflow, /dry_run:\n(?:.*\n){1,4}        default: true/,
    'dry_run defaulting to false is how a click becomes a teardown');
});

test('every flag the teardown workflow passes is one the script parses', () => {
  const run = nodepoolWorkflow.match(/- name: Run\n        run: \|\n([\s\S]*?)\n\n      - name:/)[1];
  const flags = [...new Set([...run.matchAll(/FLAGS\+=\((--[a-z-]+)/g)].map((m) => m[1]))];
  assert.ok(flags.length >= 6, `expected the flag matrix, saw ${flags.join(' ')}`);
  const accepts = (src) => new Set([...src.matchAll(/^\s*--([a-z-]+)[=*][^)]*\)|^\s*--([a-z-]+)\)/gm)]
    .map((m) => `--${m[1] || m[2]}`));
  const want = { '--dry-run': [cleanupSh, recreateSh], '--keep-pool': [cleanupSh],
    '--backup-only': [cleanupSh], '--destroy-pvc': [cleanupSh], '--yes': [cleanupSh],
    '--release-ip': [cleanupSh], '--with-disk-snapshot': [cleanupSh], '--snapshot': [recreateSh] };
  for (const flag of flags) {
    const scripts = want[flag];
    assert.ok(scripts, `the workflow passes ${flag}, which nothing here declares — add it to the table`);
    for (const src of scripts) {
      assert.ok(accepts(src).has(flag.replace(/=$/, '')), `${flag} is not in that script's argument case`);
    }
  }
  // --release-ip IS here, and that presence is the claim about this root having an address to
  // release: litellm-nodepools.yml forbids the flag because that root creates no front, while
  // front.tf reserves observability-otlp-ilb and it survives the pool as a billable, referenced name.
  assert.ok(flags.includes('--release-ip'),
    'this root owns observability-otlp-ilb; a teardown with no release path is a half-removal');
  // --skip-backup is NOT here, and that absence is the other deliberate divergence from the trio:
  // the siblings let an operator skip a pg_dump because the Retain PD is a second copy. Here the
  // Retain PD is the FIRST and only copy, so there is no optional backup step to disarm.
  assert.doesNotMatch(nodepoolWorkflow, /^\s{6}skip_backup:/m,
    'there is no logical dump for these stores, so an input skipping one would be a lie');
  assert.doesNotMatch(nodepoolWorkflow, /SKIP_BACKUP/,
    'the run step must not grow a SKIP_BACKUP env: the backup half of this script is unconditional');
  const cleanupArgs = cleanupSh.match(/for arg in "\$@"; do\n\s*case "\$arg" in\n([\s\S]*?)\n\s*esac/)[1];
  assert.doesNotMatch(cleanupArgs, /skip-backup/,
    'the cleanup must not grow a backup-skipping branch: the reclaim-policy gate is the whole safety design');
});

test('the teardown workflow names the pool, both namespaces, the tag and the release the module owns', () => {
  // The literals here are pinned to the module because main.tf's observability_placement and every
  // values/*.yaml fullnameOverride read the SAME defaults: a workflow pointing at another pool or
  // namespace tears down compute nothing selects and leaves the stores Pending.
  const pool = varDefault('node_pool_name');
  const ns = varDefault('namespace');
  const avNs = varDefault('agentevals_namespace');
  const tag = mainTf.match(/observability_node_tag = "([^"]+)"/)[1];
  const kps = mainTf.match(/kps_release_name = "([^"]+)"/)[1];
  assert.match(nodepoolWorkflow, new RegExp(`POOL: '${pool}'`), 'workflow pool literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`OBS_NS: '${ns}'`), 'workflow telemetry-namespace literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`AV_NS: '${avNs}'`), 'workflow judge-namespace literal is not the module default');
  assert.match(nodepoolWorkflow, new RegExp(`TAG: '${tag}'`), 'workflow network-tag literal is not main.tf\'s observability_node_tag');
  // outputs.tf publishes that same tag as an output, so both the CI literal and the module's own
  // consumer read one value; a second spelling is how the firewall target and the restore diverge.
  assert.match(outputsTf, /output "observability_node_tag" \{[\s\S]*?value\s+= local\.observability_node_tag/);
  assert.match(nodepoolWorkflow, new RegExp(`KPS: '${kps}'`), 'workflow release-name literal is not main.tf\'s kps_release_name');
  // The master gate is only READ here and never defaulted: `vars.X || 'false'` would be a workflow-side
  // copy of a module default, which group 9 forbids for the Terraform job for the same reason.
  assert.match(nodepoolWorkflow, /STACK_ENABLED: \$\{\{ vars\.OBSERVABILITY_STACK_ENABLED \}\}/,
    'the teardown run no longer reports whether the plane is enabled at all');
  assert.doesNotMatch(nodepoolWorkflow, /OBSERVABILITY_STACK_ENABLED \|\|/,
    'a workflow-side default for the master gate is a second spelling a rename forgets');
  // And the scripts must default to the same five, so a local run without the workflow's env block
  // cannot quietly aim at a different namespace or a different firewall target.
  assert.match(cleanupSh, new RegExp(`POOL="\\$\\{POOL:-${pool}\\}"`), 'cleanup pool default diverged from the module');
  assert.match(cleanupSh, new RegExp(`OBS_NS="\\$\\{OBS_NS:-${ns}\\}"`));
  assert.match(cleanupSh, new RegExp(`AV_NS="\\$\\{AV_NS:-${avNs}\\}"`));
  assert.match(cleanupSh, new RegExp(`TAG="\\$\\{TAG:-${tag}\\}"`), 'cleanup tag default diverged from main.tf');
  assert.match(cleanupSh, new RegExp(`KPS="\\$\\{KPS:-${kps}\\}"`), 'the store claim names are built from the release name');
  assert.match(cleanupSh, new RegExp(`STORE_SC="\\$\\{STORE_SC:-${varDefault('storage_class')}\\}"`),
    'cleanup targets another StorageClass than the retained one the module declares');
  assert.match(recreateSh, new RegExp(`POOL_NAME_DEFAULT=${pool}\\b`), 'recreate pool default diverged from the module');
  // The cluster / zone / region the pool actually lives in, identical to deploy.yml's Terraform job:
  // a restore into another zone strands every zonal Retain PV unreattachable.
  for (const key of ['CLUSTER', 'ZONE', 'REGION']) {
    const wf = nodepoolWorkflow.match(new RegExp(`${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`));
    const job = obsJob.match(new RegExp(`^\\s+${key}: \\$\\{\\{ vars\\.[A-Z0-9_]+ \\|\\| '([^']+)' \\}\\}`, 'm'));
    assert.ok(wf && job, `${key} is not bound to a vars fallback in both the teardown workflow and observability_reconcile`);
    assert.equal(wf[1], job[1], `the teardown workflow and deploy.yml disagree on ${key}`);
  }
});

test('the teardown workflow serialises with its own Terraform owner, not the power group', () => {
  // The structural guarantee cuts both ways: naming this pool in the substrate power workflow is
  // forbidden in group 10, and JOINING its concurrency group here would queue a telemetry restore
  // behind a 03:00 substrate drain it must never wait for. The only other writer of this pool is
  // deploy.yml's observability_reconcile job.
  assert.match(nodepoolWorkflow, /^\s+group: observability-reconcile$/m);
  assert.match(nodepoolWorkflow, /cancel-in-progress: false/);
  assert.doesNotMatch(nodepoolWorkflow, /group: substrate-cluster-power/,
    'joining the power group makes a pool the power workflow must never see a shared resource');
});

test('the restore reproduces the sizing shape and the network tag, not the siblings\' assumptions', () => {
  // The taint is what makes the pool dedicated rather than merely named; the module spells it in HCL
  // form and the script in the gcloud form. Equal values, or a restore leaves every store Pending on a
  // toleration mismatch.
  for (const part of ['fleet.dev/dedicated', 'observability', 'NO_SCHEDULE']) {
    assert.ok(nodePoolTf.includes(part), `node_pool.tf no longer carries the taint part ${part}`);
  }
  assert.match(recreateSh, /POOL_TAINT_DEFAULT="fleet\.dev\/dedicated=observability:NoSchedule"/);
  assert.match(recreateSh, /POOL_MIN_DEFAULT=1/, 'min 0 would violate the node_min_count precondition');
  assert.match(recreateSh, new RegExp(`POOL_MACHINE_DEFAULT=${varDefault('node_machine_type')}\\b`));
  assert.match(recreateSh, new RegExp(`POOL_DISK_GB_DEFAULT=${varDefault('node_disk_gb')}\\b`));
  // The instance labels are main.tf's own local (gcp_labels) in its GCE-legal underscore form; a
  // restore that stamped another root's component would mislabel the node and break the billing split.
  assert.match(recreateSh, /POOL_LABELS_DEFAULT="fleet_dev_managed_by=terraform,fleet_dev_component=observability,fleet_dev_root=terraform-observability"/);
  // node_pool.tf declares disk_size_gb and NO disk_type, and the live pool reads back pd-balanced —
  // GKE's choice for the machine type, not the compute default of pd-standard. So the restore bakes no
  // type and omits the flag when the snapshot had none; a literal here would change the class of the
  // disk the stores land on, silently, on the no-snapshot path only.
  assert.match(nodePoolTf, /disk_size_gb = var\.node_disk_gb/);
  assert.ok(!/^\s*disk_type\s*=/m.test(nodePoolTf), 'node_pool.tf now declares a disk_type; POOL_DISK_TYPE_DEFAULT must name the same one');
  assert.match(recreateSh, /^POOL_DISK_TYPE_DEFAULT=$/m,
    'the restore baked a boot-disk type the module never declares');
  assert.match(recreateSh, /\[ -n "\$POOL_DISK_TYPE" \] && args\+=\(--disk-type "\$POOL_DISK_TYPE"\)/,
    '--disk-type is no longer conditional on the capture');
  // --tags is the field substrate/flexprice/litellm-recreate.sh all omit and this pool cannot do
  // without: node_pool.tf sets it precisely so front.tf's firewall survives a pool recreation.
  assert.match(nodePoolTf, /tags = \[local\.observability_node_tag\]/);
  const tag = mainTf.match(/observability_node_tag = "([^"]+)"/)[1];
  assert.match(recreateSh, new RegExp(`POOL_TAG_DEFAULT=${tag}\\b`));
  assert.match(recreateSh, /--tags "\$POOL_TAGS"/, 'the restore no longer passes the network tag to node-pools create');
  assert.match(recreateSh, /tags\.items=/, 'the restore no longer verifies the tag on the RUNNING instance, which is what the firewall matches');
  // The sizing branch. variables.tf's node_autoscaling_enabled defaults to false because this
  // cluster's autoscaler is off, where an autoscaling block is accepted, read back as configured, and
  // inert. The three sibling scripts pass --enable-autoscaling unconditionally; copying that here is
  // the zero-node pool, so the flag must be gated on the captured shape and the fallback static.
  assert.equal(varDefault('node_autoscaling_enabled'), false,
    'the module default is a statically-sized pool; if that flips, the restore branch below must flip with it');
  assert.match(recreateSh, /if \[ "\$POOL_AUTOSCALED" = 1 \]; then\n\s*args\+=\(--enable-autoscaling/,
    '--enable-autoscaling is no longer gated on the captured shape, so a restore can rebuild an inert autoscaled pool at zero nodes');
  assert.match(cleanupSh, /autoscaled: \(\(\.autoscaling\.minNodeCount \/\/ 0\) > 0\)/,
    'the capture no longer records WHICH sizing shape the pool had');
  // The static count lives TOP-LEVEL on a statically-sized pool (verified against the live pool
  // 2026-12-09: config.nodeCount is absent entirely), so both the jq path and the --format field list
  // have to name it. An omission here is invisible in the capture and costs a node on the restore.
  assert.match(cleanupSh, /nodeCount: \(\.initialNodeCount \/\/ \.config\.initialNodeCount \/\/ \.config\.nodeCount\)/,
    'the capture no longer reads the top-level field the static node count lives in');
  assert.match(cleanupSh, /--format="json\(name,initialNodeCount,config,autoscaling\)"/,
    'the describe field list no longer includes initialNodeCount, so the capture would read null');
  assert.match(cleanupSh, /tags: \[\(\.config\.tags \/\/ \[\]\)\[\]\]/,
    'the capture no longer records the pool network tags');
  // The park half of the same rule, which the siblings cannot teach: --enable-autoscaling
  // --min-nodes=0 on a pool sized by node_count, under a DISABLED autoscaler, is accepted, reads back as
  // configured, and moves nothing — so the cleanup parks a static pool with --node-count=0 (the manual
  // resize) and then proves the node count instead of trusting the update's exit code.
  assert.match(cleanupSh, /POOL_AUTOSCALED_LIVE=0/, 'the park no longer reads which sizing shape is live');
  assert.match(cleanupSh, /--format='value\(autoscaling\.minNodeCount\)'/);
  assert.match(cleanupSh, /if \[ "\$POOL_AUTOSCALED_LIVE" = 1 \]; then\n\s*shape=\(--enable-autoscaling --min-nodes=0 --max-nodes=0\)\n\s*echo[\s\S]*?\n\s*else\n\s*shape=\(--node-count=0\)/,
    'the park is back to the autoscaling form alone, which is inert on this cluster: the run would print "parked" over a running node');
  assert.match(cleanupSh, /still reports \$PARKED_NODES node\(s\)/,
    'the park result is no longer verified, so an inert update reports success');
  // A truncated pools.json is a PRESENT, empty file (an upload interrupted mid-cp), and `[ -f ]` alone
  // reads that as a valid snapshot: every field comes back empty, the restore uses the defaults, and it
  // reports the snapshot's name. So the gate parses the object, not the path.
  assert.match(recreateSh, /\[ -f "\$SNAPSHOT" \] && jq -e '\.pool\.machineType' "\$SNAPSHOT"/,
    'the snapshot gate is back to a file-existence test, which a truncated upload passes');
  assert.match(recreateSh, /has no captured pool config/);
});

test('the cleanup gates the two unrecoverable tiers, and refuses to orphan the front', () => {
  // The abort gate that matters most in this repo: with no dump behind these volumes, a non-Retain PV
  // is the fleet's whole telemetry history reachable by one node-pool delete.
  assert.match(cleanupSh, /are NOT Retain/, 'the reclaim-policy gate left the cleanup script');
  assert.match(cleanupSh, /--destroy-pvc needs --yes/);
  assert.match(cleanupSh, /--release-ip needs --yes/);
  assert.match(cleanupSh, /--backup-only takes no teardown flag/);
  assert.match(cleanupSh, /the backup produced only/, 'the upload-count gate left the cleanup script');
  // The release-ip ownership test. substrate-cleanup.sh deletes the first match of a NAME REGEX, which
  // is safe there; here an operator who set var.telemetry_ilb_ip adopted an address this root does not
  // own, and front.tf stamps fleet_dev_root=terraform-observability on the one it CREATES. So the label
  // is the ownership test, and a regression to a bare name filter would delete a borrowed front.
  assert.match(cleanupSh, /--format='value\(labels\.fleet_dev_root\)'/,
    'the release-ip guard no longer checks the label that proves this root created the address');
  assert.match(cleanupSh, /kept \$ADDRESS: it is absent or lacks/);
  assert.doesNotMatch(cleanupSh, /--filter="name~/,
    'a name-regex address delete is how a borrowed observability-otlp-ilb gets removed by a run that never owned it');
  // Grafana has no volume by design; if values/kps/base.yaml ever turns persistence on, this note and
  // the expected-claim list both have to change, and the plane's restore semantics change with them.
  assert.equal(parsedArtifact('values/kps/base.yaml').grafana.persistence.enabled, false,
    'Grafana now has a PVC; observability-cleanup.sh must name it in its expected claims, not call it absent');
  assert.match(cleanupSh, /grafana: no PVC by design/);
  // Cross-file, and the reason it is worth a test: the KPS operator names the volumeClaimTemplate
  // "db-<statefulset>", so the claim is "<sts>-db-<sts>-0", NOT the "<sts>-db-0" the chart's own docs
  // suggest. Verified against this fleet 2026-12-09 (all four Bound on fleet-retained). An expected-list
  // that spells it the short way prints "no claim named X (dark or not yet installed)" over a volume that
  // exists and holds the plane's whole history — the silent kind of wrong this file exists to catch.
  const promSts = obsJob.match(/rollout status statefulset\/(\S+)/)[1];
  const amCr = obsJob.match(/wait alertmanager\/(\S+)/)[1];
  const claims = [...cleanupSh.match(/for want in ([\s\S]*?); do/)[1].matchAll(/"([^"]+)"/g)]
    .map((m) => m[1].split('${KPS}').join(localText('kps_release_name')));
  assert.equal(claims.length, 4, 'the expected-store claim list is not four entries');
  assert.ok(claims.includes(`${promSts}-db-${promSts}-0`),
    `the prometheus claim does not match the StatefulSet the CI verify step waits on (${promSts})`);
  assert.ok(claims.includes(`alertmanager-${amCr}-db-alertmanager-${amCr}-0`),
    `the alertmanager claim does not match the CR the CI verify step waits on (${amCr})`);
  assert.ok(claims.includes(`storage-${localText('loki_service')}-0`)
    && claims.includes(`storage-${localText('tempo_service')}-0`),
    'the store claims are no longer the chart\'s "<sts>-<template>-<ordinal>" form for loki/tempo');
  // A live run is typed-consent gated, strongest applicable word wins.
  const gate = nodepoolWorkflow.match(/- name: Check the inputs agree[\s\S]*?\n      - name: Run/)[0];
  for (const word of ['teardown', 'release-front', 'destroy-stores', 'restore']) {
    assert.match(gate, new RegExp(`REQUIRED=${word.replace(/-/g, '\\-')}`), `no gate word ${word}`);
  }
  // destroy_pvc + release_ip together is a plane removal, which is terraform's job, not this one's.
  assert.match(gate, /is a terraform destroy, not a pool teardown/);
});
