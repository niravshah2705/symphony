'use strict';

// P2 of moving the control plane to Cloud Run: the internal L4 fronts that replace the
// ClusterIP dials. Two roots are involved — terraform-substrate-gke reserves the VIPs and
// owns the private zone, terraform-flexprice creates the fronts inside the Namespace it
// owns — and the interesting assertions here are the ones about the seam between them.
//
// What a regex cannot catch is the failure this phase is built around: a front that applies
// cleanly and answers nobody. Every one of those has a cause that IS expressible here — a
// selector that was written instead of read, an IP literal in the annotation that wants a
// name, an ExternalName alias cloned as if it were a workload, a host allocated twice.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, 'deploy', 'gcp', ...parts), 'utf8');
// The prose in these files is load-bearing (it names the annotation that must be ABSENT),
// so negative assertions run on code lines only.
const strip = (text) => text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

const gkeFrontsTf = read('terraform-substrate-gke', 'internal_fronts.tf');
const gkeFrontsCode = strip(gkeFrontsTf);
const gkeVarsTf = read('terraform-substrate-gke', 'variables.tf');
const gkeNetworkTf = read('terraform-substrate-gke', 'network.tf');
const fpFrontsTf = read('terraform-flexprice', 'internal_fronts.tf');
const fpFrontsCode = strip(fpFrontsTf);
const fpVarsTf = read('terraform-flexprice', 'variables.tf');

const frontBlock = (source, decl) => {
  const m = new RegExp(`${decl} "internal_front" \\{([\\s\\S]*?)\\n\\}\\n`).exec(source);
  assert.ok(m, `the internal front ${decl} resource is missing`);
  return m[1];
};

/**
 * Pull the `name = { namespace = …, service = …, host = … }` rows out of a front default.
 * Deliberately dumb: these are the inventory, and an inventory assertion should not share
 * an implementation with the arithmetic it checks.
 */
function frontDefaults(source) {
  const body = /variable "internal_fronts" \{([\s\S]*?)\n\}\n(?!\s*validation)/.exec(source);
  assert.ok(body, 'the internal_fronts variable is missing');
  const rows = [...body[1].matchAll(/^\s*"?([a-z][a-z0-9-]*)"?\s*=\s*\{([^}\n]*)\}/gm)];
  assert.ok(rows.length > 0, 'internal_fronts declares no fronts');
  return Object.fromEntries(rows.map(([, key, inline]) => [
    key,
    Object.fromEntries([...inline.matchAll(/(\w+)\s*=\s*"?([^",}]+)"?/g)].map(([, k, v]) => [k, v.trim()])),
  ]));
}

// ---------------------------------------------------------------------------
// The carve is the only source of a front address, and it is a /24
// ---------------------------------------------------------------------------

test('every front VIP is derived from the carve, and no front allocates its own address in the second root', () => {
  assert.match(gkeFrontsTf, /internal_front_addresses = \{\s*for name, f in local\.internal_fronts : name => cidrhost\(local\.front_ip_carve, f\.host\)/);
  // The flexprice root READS the reserved address: two allocators inside one /24 is how two
  // fronts end up on one VIP, and it only shows up as a 400 from the forwarding-rule create.
  assert.doesNotMatch(fpFrontsCode, /resource "google_compute_address"/);
  assert.match(fpFrontsTf, /data "google_compute_address" "internal_front"/);
  assert.match(fpVarsTf, /variable "internal_front_carve"/);
  assert.match(fpFrontsTf, /cidrhost\(var\.internal_front_carve, f\.host\)/);
});

test('the two roots own disjoint halves of the carve', () => {
  const gke = frontDefaults(gkeVarsTf);
  const fp = frontDefaults(fpVarsTf);
  for (const [name, f] of Object.entries(gke)) {
    assert.ok(Number(f.host) >= 16 && Number(f.host) <= 63, `${name} is outside this root's 16-63`);
  }
  for (const [name, f] of Object.entries(fp)) {
    assert.ok(Number(f.host) >= 64 && Number(f.host) <= 79, `${name} is outside the flexprice 64-79 half`);
  }
  const hosts = [...Object.values(gke), ...Object.values(fp)].map((f) => Number(f.host));
  assert.equal(new Set(hosts).size, hosts.length, 'two fronts share a host, so two fronts share a VIP');
  // And the defaults agree with the enforcement, not just with each other.
  assert.match(gkeVarsTf, /f\.host >= 16 && f\.host <= 63/);
  assert.match(fpFrontsTf, /f\.host >= 64 && f\.host <= 79/);
});

test('the carve is big enough for both halves and starts where GCP allows', () => {
  // .0-.1 are the network and gateway, .2-.15 are reserved, so a front at .0 would fail at
  // apply with an error naming the address rather than the arithmetic.
  for (const f of Object.values(frontDefaults(gkeVarsTf))) {
    assert.ok(Number(f.host) >= 16, `${f.service} sits in the range GCP keeps for itself`);
  }
  // cidrhost(carve, 79) must exist, which is what a /24 guarantees and a /26 would not.
  assert.match(gkeNetworkTf, /front_ip_carve = "\$\{cidrhost\(var\.subnet_primary_cidr, 0\)\}\/24"/);
});

// ---------------------------------------------------------------------------
// The annotation/field asymmetry, now for every front
// ---------------------------------------------------------------------------

test('the address NAME goes in the annotation and the VALUE in the field, in both roots', () => {
  for (const [label, source] of [['substrate root', gkeFrontsTf], ['flexprice root', fpFrontsTf]]) {
    const block = frontBlock(source, 'resource "kubernetes_service_v1"');
    const annotations = /annotations = \{([\s\S]*?)\n    \}/.exec(block)[1];
    const spec = /spec \{([\s\S]*?)\n  \}/.exec(block)[1];
    assert.match(annotations, /load-balancer-ip-addresses" *= *\w*\.?google_compute_address\.internal_front\[each\.key\]\.name/, `${label}: the annotation wants the address name`);
    assert.match(spec, /load_balancer_ip *= *\w*\.?google_compute_address\.internal_front\[each\.key\]\.address/, `${label}: the field wants the address value`);
  }
});

test('the fronts are internal and regional, and nothing here grants them global access', () => {
  for (const source of [gkeFrontsTf, fpFrontsTf]) {
    const block = frontBlock(source, 'resource "kubernetes_service_v1"');
    const annotations = /annotations = \{([\s\S]*?)\n    \}/.exec(block)[1];
    assert.match(annotations, /"cloud\.google\.com\/load-balancer-type" *= *"Internal"/);
    assert.match(annotations, /"networking\.gke\.io\/load-balancer-mode" *= *"Regional"/);
  }
  // Only the root that reserves the address states its family; the other reads it.
  assert.match(frontBlock(gkeFrontsTf, 'resource "google_compute_address"'), /address_type = "INTERNAL"/);
  // An IP literal in the name-taking annotation is rejected by the forwarding-rule create,
  // which leaves the Service Programmed=False while the address and DNS record look fine.
  assert.doesNotMatch(gkeFrontsCode, /load-balancer-ip-addresses" *= *_?"/);
  // Global access would advertise every tenant's LiteLLM admin endpoint and the fleet_control
  // front to any peered or attached network. Absent is the decision; `"false"` would be an
  // unknown key the controller ignores while reading as a decision that was made.
  assert.doesNotMatch(gkeFrontsCode, /allow-global-access/);
  assert.doesNotMatch(fpFrontsCode, /allow-global-access/);
});

// ---------------------------------------------------------------------------
// The selector is read, never authored
// ---------------------------------------------------------------------------

test('the front clones the live selector and port list instead of authoring them', () => {
  for (const source of [gkeFrontsTf, fpFrontsTf]) {
    assert.match(source, /data "kubernetes_service_v1" "internal_front_source"/);
    assert.match(source, /selector = data\.kubernetes_service_v1\.internal_front_source\[each\.key\]\.spec\[0\]\.selector/);
    // A hand-written selector is the silent failure: the chart's labels are not derivable
    // from this repo for litellm, langfuse-web or flexprice-api, and a wrong one yields a
    // front with zero endpoints that still reports Programmed.
    assert.doesNotMatch(strip(source), /selector = \{\s*"/);
    // Ports are cloned through a dynamic block for the same reason: flexprice-api and
    // prometheus both publish NAMED target ports, and a front that re-picks them points the
    // backend at a port the pod does not serve.
    assert.match(source, /dynamic "port" \{/);
    assert.match(source, /target_port = port\.value\.target_port/);
  }
});

test('a front is additive: the source Service is read, never rewritten', () => {
  // Rollback is one object per front. If this root ever writes the chart's Service, a helm
  // upgrade fights it across every release and the rollback stops being a destroy.
  assert.doesNotMatch(gkeFrontsCode, /resource "kubernetes_service_v1" "[a-z_]*"(?![\s\S]*internal_front)/);
  for (const source of [gkeFrontsTf, fpFrontsTf]) {
    assert.match(source, /name\s*=\s*"\$\{each\.value\.service\}-internal"/);
  }
  assert.equal((gkeFrontsCode.match(/resource "kubernetes_service_v1"/g) || []).length, 1, 'only the front Service is a managed resource');
});

// ---------------------------------------------------------------------------
// The alias trap
// ---------------------------------------------------------------------------

test('no front targets an ExternalName alias, and the guard says so', () => {
  // flexprice-postgresql is an ExternalName alias of flexprice-postgres, created only on
  // kind, sitting beside a decoy StatefulSet of sleep pods with the same name. An alias has
  // no selector, so cloning it yields an empty selector, which selects every pod in the
  // Namespace: a front onto the whole cluster.
  const fp = frontDefaults(fpVarsTf);
  assert.equal(fp["flexprice-postgres"].service, 'flexprice-postgres');
  for (const f of Object.values({ ...frontDefaults(gkeVarsTf), ...fp })) {
    assert.notEqual(f.service, 'flexprice-postgresql', `${f.namespace}: front an alias and you front nothing`);
  }
  assert.match(fpFrontsTf, /length\(try\(data\.kubernetes_service_v1\.internal_front_source\[each\.key\]\.spec\[0\]\.selector, \{\}\)\) > 0/);
  assert.match(gkeFrontsTf, /type, ""\) == "ClusterIP"/);
});

// ---------------------------------------------------------------------------
// Dark by default, and quiet about it
// ---------------------------------------------------------------------------

test('both switches are off by themselves', () => {
  const gkeFlag = /variable "internal_fronts_enabled" \{([\s\S]*?)\n\}/.exec(gkeVarsTf);
  const fpFlag = /variable "internal_fronts_enabled" \{([\s\S]*?)\n\}/.exec(fpVarsTf);
  assert.match(gkeFlag[1], /default\s*=\s*false/);
  assert.match(fpFlag[1], /default\s*=\s*false/);
  // kind has no LB controller: no metal-lb, no kind-lb. A type: LoadBalancer Service there
  // never resolves, and a stack that looks deployed but is <pending> is worse than one that
  // is visibly absent.
  assert.doesNotMatch(gkeFrontsCode, /wait_for_load_balancer/);
});

test('the flexprice fronts stay gated on flexprice itself being deployed', () => {
  // The data source read would otherwise 404 against a stack with no billing release, and a
  // failed data source fails the whole plan rather than the one front.
  assert.match(fpFrontsTf, /flexprice_internal_fronts_enabled = var\.flexprice_enabled && var\.internal_fronts_enabled/);
  const topLevel = [...fpFrontsTf.matchAll(/^  for_each = (.+)$/gm)];
  assert.equal(topLevel.length, 4, `expected four gated for_each blocks, found ${topLevel.length}`);
  for (const [, expr] of topLevel) {
    assert.match(expr, /local\.flexprice_internal_fronts_enabled/, `a front resource is ungated: ${expr}`);
  }
});

test('the cross-root DNS facts are variables, not a second module reading state', () => {
  assert.doesNotMatch(fpFrontsCode, /terraform_remote_state/);
  for (const name of ['internal_dns_zone', 'internal_dns_suffix', 'internal_front_carve']) {
    assert.match(fpVarsTf, new RegExp(`variable "${name}"`));
  }
  assert.match(fpVarsTf, /variable "internal_dns_suffix"[\s\S]*endswith\(var\.internal_dns_suffix, "\."\)/);
});

test('kagent-controller is not fronted, in either the inventory or the prose', () => {
  // Its NetworkPolicy admits by pod/namespace selector with no ipBlock, so LB-sourced
  // traffic is silently dropped by Dataplane V2; and the controller parses the Bearer JWT
  // without verifying the signature, so reachability IS the credential. Fronting it widens
  // an impersonation boundary to buy a path that does not work anyway.
  const inventory = Object.values({ ...frontDefaults(gkeVarsTf), ...frontDefaults(fpVarsTf) });
  for (const f of inventory) {
    assert.notEqual(f.service, 'kagent-controller');
    assert.notEqual(f.namespace, 'kagent');
  }
});

test('every fronted workload sits in a Namespace no Ingress policy selects', () => {
  // The general form of the kagent case, which is what makes an ILB front of a policy-guarded
  // Service fail silently rather than loudly: every admission entry in these files is a
  // podSelector/namespaceSelector, and an LB-forwarded packet's source is a node or a Direct VPC
  // Egress address — not a pod. So it matches nothing and is dropped with no error anywhere.
  //
  // If a policy is ever added over a fronted namespace, this test is the hook that forces the
  // right fix: an ADDITIVE allow-policy in the target's namespace (the postgres-kagent.yaml
  // precedent, whose own comment says a chart-owned policy would be reverted by the next
  // upgrade), not an edit to the existing one and not a widened ipBlock over the whole VPC.
  //
  // Ingress-relevant, not merely present. The failure above is about packets the LB delivers INTO
  // a pod, so a policy whose only type is Egress cannot cause it: flexprice-litellm-sync.yaml is
  // an egress ceiling over fleet-system, the namespace three fronts live in, and counting it here
  // would claim a timer-driven pod's outbound rules can silence an L4 front. A block that omits
  // policyTypes is judged by whether it carries ingress: rules, which is what Kubernetes infers.
  const policyFiles = [
    ...fs.readdirSync(path.join(ROOT, 'fleet-local', 'deploy', 'networkpolicy')).map((f) => ['fleet-local', 'deploy', 'networkpolicy', f]),
    ['deploy', 'kagent', 'networkpolicy-kagent-controller-a2a.yaml'],
  ];
  const guarded = new Set();
  for (const parts of policyFiles) {
    const file = path.join(ROOT, ...parts);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (!/^kind: NetworkPolicy$/m.test(text)) continue;
    for (const block of text.split(/^---$/m)) {
      const ns = /^\s*namespace:\s*([a-z0-9-]+)/m.exec(block);
      if (!ns || !/podSelector/.test(block)) continue;
      const types = /policyTypes:\s*\n((?:[ \t]*-[ \t]*\w+[ \t]*\n)+)/.exec(block);
      const guardsIngress = types ? /\bIngress\b/.test(types[1]) : /^[ \t]+ingress:/m.test(block);
      if (guardsIngress) guarded.add(ns[1]);
    }
  }
  assert.ok(guarded.size >= 2, `expected the repo's NetworkPolicy inventory to be found, saw ${[...guarded]}`);
  const fronted = Object.values({ ...frontDefaults(gkeVarsTf), ...frontDefaults(fpVarsTf) });
  for (const f of fronted) {
    assert.ok(!guarded.has(f.namespace), `${f.namespace}/${f.service} is policy-guarded; an L4 front needs an additive allow-policy first`);
  }
});

// ---------------------------------------------------------------------------
// The DNS names the edge actually dials
// ---------------------------------------------------------------------------

test('fronts are published as records in the private zone, fully qualified', () => {
  assert.match(gkeFrontsTf, /name\s*=\s*"\$\{each\.key\}\.\$\{var\.internal_dns_suffix\}"/);
  assert.match(gkeFrontsTf, /managed_zone = google_dns_managed_zone\.fleet_internal\[0\]\.name/);
  assert.match(fpFrontsTf, /managed_zone = var\.internal_dns_zone/);
  // A zone that is not enabled cannot receive records; an ungated write would fail the plan
  // with a zone-not-found whose message names a zone the operator never asked for.
  assert.match(gkeFrontsTf, /for_each = local\.internal_fronts_enabled && var\.internal_dns_enabled \? var\.internal_fronts : \{\}/);
  assert.match(gkeFrontsCode, /type\s*=\s*"A"/);
});

test('fronts without a zone are said out loud, because an unreachable VIP plans clean', () => {
  // The edge dials names, not numbers: a bare VIP outlives neither a re-carve nor a destroy
  // of the LB, and nothing about the deployment indicates the front is unreachable.
  assert.match(gkeFrontsTf, /check "internal_front_dns"/);
  assert.match(gkeFrontsTf, /!local\.internal_fronts_enabled \|\| var\.internal_dns_enabled/);
  assert.match(read('terraform-substrate-gke', 'outputs.tf'), /output "internal_front_dns_hint"/);
  assert.match(read('terraform-substrate-gke', 'outputs.tf'), /output "internal_front_urls"/);
});

// ---------------------------------------------------------------------------
// The shape the edge needs, and the arithmetic that must not drift
// ---------------------------------------------------------------------------

test('the front URLs are http on the cloned port, which is what the BFF config expects', () => {
  // config.ts keeps its `http://…svc.cluster.local` defaults for kind and Terraform supplies
  // the override. An https URL here would break every client at TLS handshake, and a URL
  // built from the target port instead of the service port would dial a port nothing binds.
  const out = read('terraform-substrate-gke', 'outputs.tf');
  assert.match(out, /"http:\/\/\$\{name\}\.\$\{var\.internal_dns_suffix\}:\$\{s\.spec\[0\]\.port\[0\]\.port\}"/);
  assert.match(fpFrontsTf, /"http:\/\/\$\{name\}\.\$\{var\.internal_dns_suffix\}:\$\{s\.spec\[0\]\.port\[0\]\.port\}"/);
});

test('externalTrafficPolicy stays Cluster so the backends remain node ports', () => {
  // The subnet firewall already allows tcp 30000-32767 (network.tf). The moment a NEG
  // backend-config appears, the data path moves to pod IPs on container ports and the same
  // manifests start dropping silently — which is also when a paired health-check rule for
  // 130.211.0.0/22 and 35.191.0.0/16 becomes mandatory.
  for (const source of [gkeFrontsTf, fpFrontsTf]) {
    assert.match(source, /external_traffic_policy\s*=\s*"Cluster"/);
    assert.doesNotMatch(strip(source), /external_traffic_policy\s*=\s*"Local"/);
  }
  assert.doesNotMatch(gkeFrontsCode, /backendConfig|backend-config|NEG/);
  assert.match(read('terraform-substrate-gke', 'network.tf'), /"80", "443", "30000-32767"/);
});

test('every fronted target is a Service the control plane really dials', () => {
  // The inventory and the code must not drift: a front nobody dials is an LB and a record
  // billed forever, and a dial with no front is a runtime failure on Cloud Run only.
  //
  // Comments are stripped first, and not for tidiness: `CLAUDE_MEM_URL` appears in a config.ts
  // comment as a URL the BFF no longer dials (src/memory/claudeMem.ts — it mints guard tokens
  // and renders the address into tenant CRs for Actors to dial). Matching it would add a front
  // for a hop that only exists inside a tenant namespace, which is the exact over-sweep this
  // phase's third correction exists to prevent.
  const config = fs.readFileSync(path.join(ROOT, 'fleet-local', 'apps', 'control-plane', 'src', 'config.ts'), 'utf8');
  const dials = config.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
  const clusterDials = dials
    .flatMap((line) => [...line.matchAll(/http:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.svc\.cluster\.local/g).map(([, svc, ns]) => `${ns}/${svc}`)]);
  assert.ok(clusterDials.length >= 5, `expected the config to name the cluster dials, found ${clusterDials.length}`);
  const fronted = new Set([
    ...Object.values({ ...frontDefaults(gkeVarsTf), ...frontDefaults(fpVarsTf) }).map((f) => `${f.namespace}/${f.service}`),
  ]);
  for (const dial of clusterDials) {
    // The three deliberate non-fronts, each for a reason written in the file it protects:
    // flexprice-postgresql is a kind-only alias whose front is flexprice-postgres by design,
    // kagent-controller:8083 must not be fronted at all. langfuse-web is exempt for a
    // different reason than it was: deploy/gcp/terraform-observability now installs
    // Langfuse in its own namespace, so the Service DOES exist on GKE — but a ClusterIP is
    // all an in-cluster consumer needs (terraform-fleet reads this root's
    // langfuse_public_base_url output), and the Cloud Run edge still dials the hosted
    // LANGFUSE_HOST it gets from deploy (fleet_bff_service.tf) because nothing outside the
    // cluster may reach a trace store. A front would be the second, VPC-reachable copy of
    // an address that is deliberately port-forward-only.
    const exempt = ['flexprice/flexprice-postgresql', 'kagent/kagent-controller', 'langfuse/langfuse-web'];
    if (exempt.includes(dial)) continue;
    assert.ok(fronted.has(dial), `${dial} is dialed by config.ts but has no internal front`);
  }
  assert.ok(fronted.has('flexprice/flexprice-postgres'), 'fleet_control needs a front and it is not the alias');
  assert.ok(fronted.has('fleet-system/fleet-provisioner'), 'the edge has no other way to run helm');
});
