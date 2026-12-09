'use strict';

// Structural invariants for the gateway's Direct VPC egress block.
//
// This switch is off by default, which is exactly why it needs tests: nothing
// exercises the on path until an operator turns it on in production, and every
// way to get it wrong there is silent. A singular `network_interface` is a plan
// error (cheap). An empty `vpc_network` with the flag true, or an `egress`
// literal that overrode the variable, is not — the service deploys, keeps its
// old routing, and reads as switched on.
//
// The second half is scope. Egress changes the SOURCE IP of everything the
// service sends into the VPC range, so a block that leaked onto a service nobody
// reviewed would move unreviewed traffic. Four flags therefore exist, and each
// one names its own service set: `gateway_vpc_egress_enabled` reaches the gateway
// (substrate control-plane addresses) and the fleet BFF edge, which joined when its
// upstreams became internal L4 fronts — a Cloud Run instance cannot dial a
// ClusterIP; `telemetry_vpc_egress_enabled` reaches exactly the two OTLP producers
// — billing's actor-session sweeper and the orchestrator's substrate runner —
// because the observability plane's ILB front is a real destination; and
// `substrate_vpc_egress_enabled` reaches the three services that render
// SUBSTRATE_URL, once the Substrate front becomes an ILB VIP of its own. The
// orchestrator appears under two flags and joins the VPC once: it is the only
// service whose attachment is a union, which is why it has its own local. This
// file pins every list so widening one stays a decision rather than a copy-paste.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const TF = path.join(__dirname, 'terraform');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const tfFile = (name) => fs.readFileSync(path.join(TF, name), 'utf8');

const variablesTf = tfFile('variables.tf');
const cloudRunTf = tfFile('cloud_run.tf');
const deployYml = read('.github', 'workflows', 'deploy.yml');
const deployDoc = read('docs', 'GCP_DEPLOY.md');
const statusDoc = read('docs', 'SUBSTRATE_STATUS.md');

const VARS = ['vpc_network', 'vpc_subnet', 'vpc_egress_mode', 'gateway_vpc_egress_enabled'];
// The telemetry plane's pair: the switch, and the destination that makes the
// switch mean something. Both are in the egress `VPC_*` names' scope, so they are
// checked by the same CI round-trip tests below.
const TELEMETRY_VARS = ['telemetry_vpc_egress_enabled', 'telemetry_otlp_metrics_endpoint'];

/** Terraform source with whole-line comments removed, for value-shape checks. */
function stripComments(text) {
  return text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
}

/** The body of `variable "<name>" { … }` from variables.tf, or null. */
function varBlock(name) {
  const m = new RegExp(`variable "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(variablesTf);
  return m ? m[1] : null;
}

function varDefault(name) {
  const block = varBlock(name);
  assert.ok(block, `variable "${name}" is not declared in variables.tf`);
  const m = /\n\s*default\s*=\s*(.*)/.exec(`${block}\n`);
  assert.ok(m, `variable "${name}" has no default — an egress switch must be off by itself`);
  return m[1].trim();
}

/** Text of every top-level `resource "type" "name" { … }` block, keyed by name. */
function resourceBlocks(text, type) {
  const out = {};
  const starts = [...text.matchAll(new RegExp(`^resource "${type}" "([^"]+)" \\{`, 'gm'))];
  for (const [i, m] of starts.entries()) {
    const end = starts[i + 1] ? starts[i + 1].index : text.length;
    out[m[1]] = text.slice(m.index, end);
  }
  return out;
}

const services = resourceBlocks(cloudRunTf, 'google_cloud_run_v2_service');

/**
 * Every Cloud Run service in the root, keyed `"<file>:<name>"`. The gateway lives
 * in cloud_run.tf; billing and the orchestrator are one-service-per-file, so a
 * scope check that only read cloud_run.tf could not see them leaking.
 */
const allServices = {};
for (const file of fs.readdirSync(TF).filter((f) => f.endsWith('.tf'))) {
  for (const [name, body] of Object.entries(resourceBlocks(tfFile(file), 'google_cloud_run_v2_service'))) {
    allServices[`${file}:${name}`] = body;
  }
}

// ---------------------------------------------------------------------------
// The variables: present, typed, and inert without an operator.
// ---------------------------------------------------------------------------

test('the egress switches exist and are off (or empty) by themselves', () => {
  assert.equal(varDefault('gateway_vpc_egress_enabled'), 'false');
  assert.equal(varDefault('vpc_network'), '""');
  assert.equal(varDefault('vpc_subnet'), '""');
  for (const name of VARS) {
    assert.match(varBlock(name), /description\s*=\s*<<-EOT|description\s*=\s*"/, `${name} needs a description`);
  }
});

test('vpc_egress_mode accepts only the two values the API defines', () => {
  const block = varBlock('vpc_egress_mode');
  assert.equal(varDefault('vpc_egress_mode'), '"PRIVATE_RANGES_ONLY"');
  // A typo here is not caught by validate — the API accepts the plan and then
  // routes traffic somewhere the operator did not ask for, so the enum is pinned.
  const validation = /validation\s*\{([\s\S]*?)\n\s*\}/.exec(block);
  assert.ok(validation, 'vpc_egress_mode must carry a validation block');
  for (const mode of ['PRIVATE_RANGES_ONLY', 'ALL_TRAFFIC']) {
    assert.ok(validation[1].includes(`"${mode}"`), `validation must allow ${mode}`);
  }
  assert.match(validation[1], /contains\(\s*\[/);
});

test('the flag says it is plumbing, and the docs keep the missing destination scoped to it', () => {
  // The failure this guards is an operator reading "gateway_vpc_egress_enabled"
  // as "the planner can now reach ateapi". It cannot: `Service api` is headless.
  // The other flag on the same network does have a destination (the plane's ILB
  // front), so the doc must not let the two read as one switch.
  assert.match(varBlock('gateway_vpc_egress_enabled'), /plumbing/i);
  assert.match(statusDoc, /ClusterIP: None|headless/);
  assert.match(statusDoc, /gateway_vpc_egress_enabled/);
  assert.match(deployDoc, /headless/);
  assert.match(deployDoc, /[Oo]nly the gateway flag has no destination/);
});

// ---------------------------------------------------------------------------
// The block: gated, correctly spelled, and on exactly one service.
// ---------------------------------------------------------------------------

test('the vpc_access block disappears entirely when the flag is off', () => {
  assert.match(
    cloudRunTf,
    /gateway_vpc_access\s*=\s*var\.gateway_vpc_egress_enabled\s*\?\s*\[1\]\s*:\s*\[\]/,
    'the dynamic must key off a 0/1-element list, not an always-present block',
  );
  const gateway = services.gateway;
  assert.match(gateway, /dynamic "vpc_access" \{\s*\n\s*for_each = local\.gateway_vpc_access/);
});

test('the nested block is network_interfaces (plural) and names no connector', () => {
  const gateway = services.gateway;
  assert.match(gateway, /network_interfaces \{/);
  // `network_interface { }` is not an argument of vpc_access; keep the plural
  // from regressing into the form that reads more natural.
  assert.doesNotMatch(cloudRunTf, /\nnetwork_interface\s*\{/);
  assert.doesNotMatch(gateway, /connector\s*=/, 'a paid Serverless VPC Access connector is deliberately unused');
});

test('egress, network and subnetwork all come from variables, not literals', () => {
  const block = /dynamic "vpc_access" \{[\s\S]*?\n    \}/.exec(services.gateway);
  assert.ok(block, 'no dynamic vpc_access block on the gateway');
  assert.match(block[0], /egress\s*=\s*var\.vpc_egress_mode\b/);
  assert.match(block[0], /network\s*=\s*var\.vpc_network\b/);
  assert.match(block[0], /subnetwork\s*=\s*var\.vpc_subnet\b/);
});

test('only the reviewed services join the VPC, and each flag answers for its own set', () => {
  const withEgress = Object.entries(services).filter(([, body]) => /vpc_access/.test(body)).map(([name]) => name);
  assert.deepEqual(withEgress, ['gateway'], `Direct VPC egress leaked onto a cloud_run.tf service: ${withEgress.join(', ')}`);
  // Every service in the root, not just cloud_run.tf's: the others live in their own files, and
  // a block copied into one of them would not show up in the check above. The legal set is
  // exactly the services the flags name, and each has a reason written where it is declared
  // — the gateway for the substrate control-plane addresses, fleet_bff_service.tf because every
  // internal front (P2) lives in the subnet's primary range and a Cloud Run instance is off-node,
  // billing and the orchestrator for the plane's ILB front, and provisioner / admin for the
  // Substrate front once it is an ILB too (they are the other two workloads that render
  // SUBSTRATE_URL). flexprice_sync_service.tf is the seventh, and its destination is the same
  // internal LiteLLM front plus the shared-stores Postgres the fleet BFF reaches: a Job task with
  // no vpc_access fails every call, and this service's failure mode is an inert pass that blocks
  // nobody rather than a crash — so the VPC is what turns its silence into evidence. An eighth
  // file joining the VPC means someone found a destination; it should arrive with that sentence,
  // not as a copy-paste.
  const all = fs.readdirSync(TF).filter((f) => f.endsWith('.tf'));
  const joinsVpc = all.filter((f) => /network_interfaces\s*\{/.test(tfFile(f))).sort();
  assert.deepEqual(
    joinsVpc,
    [
      'admin_service.tf',
      'billing_service.tf',
      'cloud_run.tf',
      'fleet_bff_service.tf',
      'flexprice_sync_service.tf',
      'pipeline.tf',
      'provisioner.tf',
    ],
    `unexpected files joined the VPC: ${joinsVpc.join(', ')}`,
  );
  for (const file of joinsVpc) {
    assert.equal(
      (tfFile(file).match(/^\s+network_interfaces \{/gm) || []).length,
      1,
      `${file} must carry exactly one vpc_access block; a second service on the VPC needs its own review, not a copy of this one`,
    );
  }
  const lifecycle = /lifecycle \{([\s\S]*?)\n  \}/.exec(services.gateway);
  assert.ok(lifecycle, 'the gateway resource lost its lifecycle block');
  const preconditions = [...lifecycle[1].matchAll(/precondition \{([\s\S]*?)\n    \}/g)];
  assert.ok(
    preconditions.some(([, body]) => /var\.gateway_vpc_egress_enabled/.test(body)
      && /var\.vpc_network/.test(body)
      && /var\.vpc_subnet/.test(body)),
    `gateway_vpc_egress_enabled=true with an empty network or subnetwork must fail the plan (checked ${preconditions.length} preconditions)`,
  );
});

// ---------------------------------------------------------------------------
// The telemetry producers: the two services that push OTLP to the plane's front.
// ---------------------------------------------------------------------------

const TELEMETRY_PRODUCERS = ['billing_service.tf:billing', 'pipeline.tf:orchestrator'];

// Each producer keys its dynamic off its OWN list, and the two differ on purpose:
// billing pushes OTLP and nothing else, so it must not end up on the VPC because
// the substrate front moved. The orchestrator dials both planes from one pod, so
// it gets the union.
const TELEMETRY_PRODUCER_LOCALS = {
  'billing_service.tf:billing': 'telemetry_vpc_access',
  'pipeline.tf:orchestrator': 'orchestrator_vpc_access',
};

test('the telemetry variables exist and are inert without an operator', () => {
  assert.equal(varDefault('telemetry_vpc_egress_enabled'), 'false');
  assert.equal(varDefault('telemetry_otlp_metrics_endpoint'), '""');
  for (const name of TELEMETRY_VARS) {
    assert.match(varBlock(name), /description\s*=\s*<<-EOT|description\s*=\s*"/, `${name} needs a description`);
  }
  // The endpoint is the half that used to be missing everywhere: a route with no
  // destination is indistinguishable from a configured producer until someone
  // looks for a series that never arrives, so the pairing is in the description.
  assert.match(varBlock('telemetry_vpc_egress_enabled'), /telemetry_otlp_metrics_endpoint/);
});

test('the env and the route are gated on one local each, and never rendered empty', () => {
  const locals = tfFile('locals.tf');
  assert.match(
    locals,
    /telemetry_vpc_access\s*=\s*var\.telemetry_vpc_egress_enabled\s*\?\s*\[1\]\s*:\s*\[\]/,
    'the dynamic must key off a 0/1-element list: an empty `vpc_access { }` is a request for a VPC, not the absence of one',
  );
  // Conditional EMISSION, not `= ""`: the producer reads an empty endpoint as
  // "configured but unreachable" on some paths and retries forever.
  assert.match(
    locals,
    /telemetry_otlp_env\s*=\s*var\.telemetry_vpc_egress_enabled\s*\?\s*\{[\s\S]*?OTEL_EXPORTER_OTLP_METRICS_ENDPOINT\s*=\s*var\.telemetry_otlp_metrics_endpoint/,
    'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT must be emitted only when the flag is on',
  );
  assert.doesNotMatch(stripComments(locals), /OTEL_EXPORTER_OTLP_METRICS_ENDPOINT\s*=\s*""/, 'an unconditional empty endpoint leaked into the shared env');
  // Only the producers. The gateway is not an OTLP source, and settings/org/email
  // importing the same config is not a reason to hand them a push destination.
  assert.doesNotMatch(cloudRunTf, /telemetry_otlp_env/, 'a cloud_run.tf service carries the telemetry env without being a producer');
});

test('both producers merge the env, carry the gated block, and refuse a half-apply', () => {
  for (const key of TELEMETRY_PRODUCERS) {
    const svc = allServices[key];
    assert.ok(svc, `${key} is not a google_cloud_run_v2_service in its file`);
    const [file] = key.split(':');
    // The env may be merged in the resource (billing) or in a local the resource
    // merges (the orchestrator, whose env is one map for the app container).
    // The env is merged either in the resource's own `for_each = merge(…)` (billing)
    // or in a local that the resource then merges (the orchestrator, whose container
    // env is one map built in the file's locals block).
    const envSource = /local\.telemetry_otlp_env/.test(svc) ? svc : tfFile(file);
    assert.match(
      envSource,
      /(?:[a-z_]+_env\s*=\s*merge|for_each\s*=\s*merge)\([\s\S]*?local\.telemetry_otlp_env/,
      `${file} never merges local.telemetry_otlp_env into the container env`,
    );
    assert.match(
      svc,
      new RegExp(`dynamic "vpc_access" \\{\\s*\\n\\s*for_each = local\\.${TELEMETRY_PRODUCER_LOCALS[key]}`),
      `${file} must render vpc_access off local.${TELEMETRY_PRODUCER_LOCALS[key]} only`,
    );
    assert.match(svc, /network_interfaces \{/);
    assert.doesNotMatch(svc, /connector\s*=/, `${file} must use Direct VPC egress, not a paid Serverless connector`);
    assert.match(svc, /network\s*=\s*var\.vpc_network\b/);
    assert.match(svc, /subnetwork\s*=\s*var\.vpc_subnet\b/);
    const lifecycle = /lifecycle \{([\s\S]*?)\n  \}/.exec(svc);
    assert.ok(lifecycle, `${file} lost the lifecycle block holding the telemetry preconditions`);
    const preconditions = [...lifecycle[1].matchAll(/precondition \{([\s\S]*?)\n    \}/g)];
    assert.ok(
      preconditions.some(([, b]) => /var\.telemetry_vpc_egress_enabled/.test(b)
        && /var\.vpc_network/.test(b)
        && /var\.vpc_subnet/.test(b)),
      `${file}: telemetry_vpc_egress_enabled=true with an empty network or subnetwork must fail the plan`,
    );
    assert.ok(
      preconditions.some(([, b]) => /var\.telemetry_vpc_egress_enabled/.test(b)
        && /var\.telemetry_otlp_metrics_endpoint/.test(b)),
      `${file}: telemetry_vpc_egress_enabled=true with no endpoint must fail the plan (a route with no destination meters nothing)`,
    );
  }
});

// ---------------------------------------------------------------------------
// The substrate callers: the three services that dial SUBSTRATE_URL once the
// front is an internal LoadBalancer VIP. The front lives in
// deploy/gcp/terraform-substrate-gke and this root cannot read its state, so the
// only thing holding the two halves together is this file plus docs/GCP_DEPLOY.md.
// ---------------------------------------------------------------------------

const SUBSTRATE_VARS = ['substrate_vpc_egress_enabled'];
// Which local each caller's dynamic keys off. The orchestrator's is the union, not
// the substrate list alone — one physical attachment serves both of its
// destinations, which is the assertion in the test above rather than an omission here.
const SUBSTRATE_CALLERS = {
  'pipeline.tf:orchestrator': 'orchestrator_vpc_access',
  'provisioner.tf:provisioner': 'substrate_vpc_access',
  'admin_service.tf:admin': 'substrate_vpc_access',
};

test('the substrate egress switch exists, is dark, and names what it pairs with', () => {
  assert.equal(varDefault('substrate_vpc_egress_enabled'), 'false');
  for (const name of SUBSTRATE_VARS) {
    assert.match(varBlock(name), /description\s*=\s*<<-EOT/, `${name} needs a heredoc description`);
  }
  // The pairing is with a variable in the OTHER root, which nothing in a plan links.
  assert.match(varBlock('substrate_vpc_egress_enabled'), /substrate_front_internal/,
    'the switch must say which GKE-root flag it pairs with, or an operator turns on one half');
  // …and that it is deliberately NOT the telemetry switch — the mistake this avoids.
  assert.match(varBlock('substrate_vpc_egress_enabled'), /telemetry_vpc_egress_enabled/,
    'the description must disclaim the telemetry flag, which shares the network/subnet names');
});

test('the union belongs to the orchestrator alone', () => {
  const locals = tfFile('locals.tf');
  // Same 0/1-element idiom: an empty `vpc_access { }` is a rendered request for a
  // VPC, not the absence of one.
  assert.match(
    locals,
    /substrate_vpc_access\s*=\s*var\.substrate_vpc_egress_enabled\s*\?\s*\[1\]\s*:\s*\[\]/,
    'the substrate dynamic must key off a 0/1-element list',
  );
  assert.match(
    locals,
    /orchestrator_vpc_access\s*=\s*\(var\.telemetry_vpc_egress_enabled \|\| var\.substrate_vpc_egress_enabled\)\s*\?\s*\[1\]\s*:\s*\[\]/,
    'the orchestrator joins for either destination — one attachment serves both, so neither flag may own it alone',
  );
  // The union is one-directional. telemetry_vpc_access stays keyed on its own flag so
  // switching off the metrics plane cannot unroute actor dispatches, and so billing
  // never acquires a VPC it was not reviewed on.
  assert.match(
    locals,
    /telemetry_vpc_access\s*=\s*var\.telemetry_vpc_egress_enabled\s*\?\s*\[1\]\s*:\s*\[\]/,
    'billing must stay on the telemetry flag alone',
  );
  assert.doesNotMatch(locals, /telemetry_vpc_access\s*=[^\n]*substrate_vpc_egress_enabled/);
});

test('every substrate caller carries the gated block and refuses a half-apply', () => {
  for (const [key, vpcLocal] of Object.entries(SUBSTRATE_CALLERS)) {
    const [file, name] = key.split(':');
    const svc = allServices[key];
    assert.ok(svc, `${key} is not a google_cloud_run_v2_service in its file`);
    assert.match(
      svc,
      new RegExp(`dynamic "vpc_access" \\{\\s*\\n\\s*for_each = local\\.${vpcLocal}`),
      `${file} must render vpc_access off local.${vpcLocal} only`,
    );
    assert.match(svc, /network_interfaces \{/);
    assert.doesNotMatch(svc, /connector\s*=/, `${file} must use Direct VPC egress, not a paid Serverless connector`);
    assert.match(svc, /network\s*=\s*var\.vpc_network\b/);
    assert.match(svc, /subnetwork\s*=\s*var\.vpc_subnet\b/);
    const lifecycle = /lifecycle \{([\s\S]*?)\n  \}/.exec(svc);
    assert.ok(lifecycle, `${file} lost the lifecycle block holding the substrate precondition`);
    assert.ok(
      [...lifecycle[1].matchAll(/precondition \{([\s\S]*?)\n    \}/g)]
        .some(([, b]) => /var\.substrate_vpc_egress_enabled/.test(b)
          && /var\.vpc_network/.test(b)
          && /var\.vpc_subnet/.test(b)),
      `${file}: substrate_vpc_egress_enabled=true with an empty network or subnetwork must fail the plan`,
    );
    // The route is pointless without the address it dials. Each of the three renders
    // SUBSTRATE_URL out of a substrate env map; a fourth that joined without one would
    // be moving traffic onto the VPC for a destination it never resolves.
    assert.match(tfFile(file), /local\.substrate(?:_control)?_env|SUBSTRATE_URL/,
      `${file} joins the VPC for substrate but renders no SUBSTRATE_URL (checked ${name})`);
  }
});

// ---------------------------------------------------------------------------
// CI: every switch is reachable from a repo variable, with the same default.
// ---------------------------------------------------------------------------

test('deploy.yml passes every egress variable it declares, and vice versa', () => {
  for (const name of [...VARS, ...TELEMETRY_VARS, ...SUBSTRATE_VARS]) {
    assert.match(deployYml, new RegExp(`-var="${name}=\\$\\{\\{`), `deploy.yml never sets ${name}`);
  }
  for (const [, name] of deployYml.matchAll(/-var="((?:vpc_|telemetry_|substrate_vpc_)[a-z_]+|gateway_vpc_egress_enabled)=/g)) {
    assert.ok(varBlock(name), `deploy.yml sets ${name}, which variables.tf does not declare`);
  }
});

test("CI's fallbacks match the Terraform defaults", () => {
  // A `|| 'true'` here would turn the switch on for every deployment that never
  // set the repo variable — the default would live in two places and disagree.
  const lines = Object.fromEntries(
    [...deployYml.matchAll(/-var="((?:vpc_|telemetry_|substrate_vpc_)[a-z_]+|gateway_vpc_egress_enabled)=\$\{\{ vars\.([A-Z_]+)(?: \|\| '([^']*)')? \}\}/g)]
      .map(([, tfVar, , fallback]) => [tfVar, fallback]),
  );
  assert.equal(lines.gateway_vpc_egress_enabled, 'false');
  assert.equal(lines.telemetry_vpc_egress_enabled, 'false');
  assert.equal(lines.substrate_vpc_egress_enabled, 'false');
  assert.equal(lines.vpc_egress_mode, 'PRIVATE_RANGES_ONLY');
  // The names have no fallback on purpose: unset must stay empty, and an
  // empty value is what the precondition above refuses the plan for. A `||
  // '<addr>'` for the endpoint would be the worst of the two — a route pointing
  // somewhere nobody reviewed, on a service that then looks configured.
  assert.equal(lines.vpc_network, undefined, 'vpc_network must not gain a hardcoded CI default');
  assert.equal(lines.vpc_subnet, undefined, 'vpc_subnet must not gain a hardcoded CI default');
  assert.equal(lines.telemetry_otlp_metrics_endpoint, undefined, 'telemetry_otlp_metrics_endpoint must not gain a hardcoded CI default');
});

test('the docs name every switch CI sets, on both flags', () => {
  for (const [ciVar, tfVar] of [
    ['GATEWAY_VPC_EGRESS_ENABLED', 'gateway_vpc_egress_enabled'],
    ['VPC_NETWORK', 'vpc_network'],
    ['VPC_SUBNET', 'vpc_subnet'],
    ['VPC_EGRESS_MODE', 'vpc_egress_mode'],
    ['TELEMETRY_VPC_EGRESS_ENABLED', 'telemetry_vpc_egress_enabled'],
    ['TELEMETRY_OTLP_METRICS_ENDPOINT', 'telemetry_otlp_metrics_endpoint'],
    ['SUBSTRATE_VPC_EGRESS_ENABLED', 'substrate_vpc_egress_enabled'],
  ]) {
    assert.ok(deployDoc.includes(ciVar), `docs/GCP_DEPLOY.md never mentions the ${ciVar} repo variable (${tfVar})`);
  }
  assert.match(deployDoc, /Cloud NAT/, 'ALL_TRAFFIC depends on Cloud NAT; the doc must say so');
  // The endpoint is not a value an operator may invent: it is the other root's
  // output, and the doc has to say so or the pairing is guessed.
  assert.match(deployDoc, /terraform output -raw otel_otlp_front_metrics_endpoint/);
});
