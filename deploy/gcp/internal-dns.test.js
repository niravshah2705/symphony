'use strict';

// P0 of moving fleet-bff to Cloud Run: the network prerequisites, none of which are
// exercised until the stack is on the VPC — and a plan that succeeds proves nothing about a
// packet being answered.
//
// Two roots are involved, and the split is the point of the file: the Cloud Run service lives
// in `terraform/` and reads its facts from variables, while the subnetwork, the reserved front
// VIPs and the private DNS zone live in `terraform-substrate-gke/`, which owns the VPC objects.
// A name the edge dials therefore has to be published by the root that can, and the
// region/network agreement has to be checked where the subnet actually is.
//
// Also pinned here: what DVE does NOT need. Direct VPC egress is the connector-less path, so
// `vpcaccess.googleapis.com` is not a prerequisite — enabling it buys a project-wide API nothing
// consumes, and it survives a destroy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...parts) => fs.readFileSync(path.join(__dirname, ...parts), 'utf8');
// The prose in these files is load-bearing — several of them explain what NOT to enable — so
// the negative assertions run on code lines only.
const strip = (text) => text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
const apisTf = strip(read('terraform', 'apis.tf'));
const cloudRunTf = read('terraform', 'cloud_run.tf');
const gkeNetworkTf = read('terraform-substrate-gke', 'network.tf');
const gkeNetworkCode = strip(gkeNetworkTf);
const gkeVariablesTf = read('terraform-substrate-gke', 'variables.tf');

/** Body of `variable "<name>" { … }`, or null. */
function gkeVarBlock(name) {
  const m = new RegExp(`variable "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(gkeVariablesTf);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Which APIs the egress path actually needs
// ---------------------------------------------------------------------------

test('the API that Direct VPC egress resolves the network through is enabled', () => {
  assert.match(apisTf, /"compute\.googleapis\.com"/);
  // …and the connector API is not, on purpose. If a future change wants a paid
  // connector, that is a different decision with a different cost line.
  assert.doesNotMatch(apisTf, /vpcaccess\.googleapis\.com/, 'DVE is connector-less; nothing here should enable the VPC Access API');
  assert.doesNotMatch(gkeNetworkCode, /vpcaccess\.googleapis\.com/);
});

test('Cloud DNS is enabled with the zone that needs it, not with the cluster', () => {
  // The gke root's API list is unconditional, so a plain addition would enable Cloud DNS for
  // every cluster deploy — including kind-era stacks that never publish a front.
  const list = /locals \{\s*\n(?:[^\n]*\n)*?\s*required_apis = concat\(\[([\s\S]*?)\], \(([^)]+)\) \? \["dns\.googleapis\.com"\] : \[\]\)/.exec(gkeNetworkTf);
  assert.ok(list, 'dns.googleapis.com must arrive through a concat gated on variables');
  const gate = list[2];
  // Two consumers of Cloud DNS now, and the gate names both: the opt-in fleet_internal
  // zone, and the substrate front's pair (the private shadow zone in network.tf plus the
  // public ACME challenge zone in dns01.tf), which arrive with the internal front. A gate
  // that dropped either half is an apply-time zone-create error naming neither variable.
  assert.match(gate, /\bvar\.internal_dns_enabled\b/);
  assert.match(gate, /\blocal\.substrate_front_internal_enabled\b/);
  // The front's DNS needs are a property of the front, not of "substrate is installed":
  // a cluster that runs actors with no hostname owes no Cloud DNS.
  assert.doesNotMatch(gate, /substrate_enabled/, 'the gate must key on the front, not on the substrate switch');
  assert.doesNotMatch(gate, /\|\| true|\btrue\b/, 'nothing may enable the API unconditionally');
  assert.match(gkeNetworkTf, /for_each = toset\(local\.required_apis\)/);
});

// ---------------------------------------------------------------------------
// The subnet the edge takes its source IPs from
// ---------------------------------------------------------------------------

test('the egress subnet is read from the API and validated, not trusted from a string', () => {
  const block = /data "google_compute_subnetwork" "vpc_egress" \{([\s\S]*?)\n\}/.exec(cloudRunTf);
  assert.ok(block, 'the DVE subnet must be resolved so its region, network and range are facts');
  // Gated, so a stack that never turns egress on does not need Compute read access to plan.
  // The disjunction is load-bearing, not a convenience: gated on the gateway alone, a stack that
  // enables only the fleet edge has local.vpc_egress_subnet == null, and the "is this subnet on
  // that network" precondition below `null ||` short-circuits to true — the wrong network then
  // ships as a service that attaches somewhere else, with no plan-time complaint.
  assert.match(block[1], /count\s*=\s*var\.gateway_vpc_egress_enabled \|\| var\.fleet_bff_enabled \? 1 : 0/);
  assert.match(block[1], /region\s*=\s*var\.region/);
  assert.match(block[1], /name\s*=\s*var\.vpc_subnet/);
  // A wrong region is a not-found on this read; a wrong network is not, so it needs the
  // precondition below rather than the data source.
  const gateway = /resource "google_cloud_run_v2_service" "gateway" \{([\s\S]*?)\n\}\n/.exec(cloudRunTf)[1];
  assert.match(gateway, /try\(endswith\(local\.vpc_egress_subnet\.network, "\/\$\{var\.vpc_network\}"\), true\)/);
  // Eager `||` made the old `== null ||` guard an apply-time error with count=0; keep it pinned.
  assert.doesNotMatch(cloudRunTf, /local\.vpc_egress_subnet == null \|\| endswith/, 'the null guard must live inside try()');
  // Cloud Run reserves /28 blocks and holds a released one for 20 minutes.
  assert.match(gateway, /tonumber\(split\("\/", local\.vpc_egress_subnet\.ip_cidr_range\)\[1\]\) <= 26/);
  // null while the switch is off, so neither precondition indexes an empty list.
  assert.match(cloudRunTf, /vpc_egress_subnet = try\(data\.google_compute_subnetwork\.vpc_egress\[0\], null\)/);
});

// ---------------------------------------------------------------------------
// The private zone, the carve, and the defaults that keep both dark
// ---------------------------------------------------------------------------

test('the internal zone is private, opt-in, and bound to the network this root uses', () => {
  const zone = /resource "google_dns_managed_zone" "fleet_internal" \{([\s\S]*?)\n\}/.exec(gkeNetworkTf);
  assert.ok(zone, 'the private zone the edge resolves fronts through is missing');
  assert.match(zone[1], /count\s*=\s*var\.internal_dns_enabled \? 1 : 0/);
  assert.match(zone[1], /visibility\s*=\s*"private"/);
  assert.match(zone[1], /force_destroy\s*=\s*true/);
  assert.match(zone[1], /dns_name\s*=\s*var\.internal_dns_suffix/);
  assert.match(zone[1], /networks \{[\s\S]*?network_url\s*=\s*"https:\/\/www\.googleapis\.com\/compute\/v1\/projects\/\$\{var\.project_id\}\/global\/networks\/\$\{var\.vpc_name\}"/);
  assert.doesNotMatch(gkeNetworkCode, /svc\.cluster\.local/, 'claiming cluster.local in the VPC shadows every cluster on it');
});

test('both switches are off by themselves, and the suffix is a zone name', () => {
  assert.match(gkeVarBlock('internal_dns_enabled'), /default\s*=\s*false/);
  const suffix = gkeVarBlock('internal_dns_suffix');
  assert.match(suffix, /default\s*=\s*"fleet\.internal\."/);
  // A missing trailing dot is a zone that silently matches nothing.
  assert.match(suffix, /validation \{[\s\S]*endswith\(var\.internal_dns_suffix, "\."\)[\s\S]*\}/);
});

test('front VIPs are derived from the primary range instead of hardcoded', () => {
  // The literal 10.10.0.0/24 is what the defaults imply, but a carve copied out of a
  // defaults-only reading stops being inside the range as soon as someone moves the cluster.
  assert.match(gkeNetworkTf, /front_ip_carve = "\$\{cidrhost\(var\.subnet_primary_cidr, 0\)\}\/24"/);
  assert.doesNotMatch(gkeNetworkCode, /front_ip_carve\s*=\s*"10\./, 'the carve must not be a literal');
  // A check, not a precondition: this warns about an operator-supplied CIDR instead of
  // refusing a plan nobody broke.
  const check = /check "front_ip_carve" \{([\s\S]*?)\n\}/.exec(gkeNetworkTf);
  assert.ok(check, 'the carve needs the check that reads it, or it is a local nothing consumes');
  assert.match(check[1], /local\.front_ip_carve/);
});

// The shape of the carve is arithmetic, and no regex over HCL can tell a /24 from a /32. This
// reimplements the two Terraform functions involved well enough to catch the class of mistake
// that actually happened here: cidrsubnet's second argument is bits ADDED to the parent, so the
// obvious-looking derivation silently changes the carve's SIZE with the subnet's size.
const ipToInt = (ip) => ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
const intToIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
/** cidrhost(cidr, 0): the parent's own base address. */
const cidrHost0 = (cidr) => {
  const [base, mask] = [cidr.split('/')[0], Number(cidr.split('/')[1])];
  return intToIp(ipToInt(base) & (0xffffffff << (32 - mask)) >>> 0);
};
/** cidrsubnet(cidr, newbits, 0): a block with newbits MORE prefix bits than the parent. */
const cidrSubnet0 = (cidr, newbits) => `${cidrHost0(cidr)}/${Number(cidr.split('/')[1]) + newbits}`;
/** What network.tf computes: a fixed /24 taken from the parent's base address. */
const frontCarve = (cidr) => `${cidrHost0(cidr)}/24`;
/** A range is inside its parent only if the parent is at least as wide and shares the base. */
const inside = (child, parent) =>
  Number(child.split('/')[1]) >= Number(parent.split('/')[1]) && cidrHost0(child) === cidrHost0(parent);

test('the carve is a /24 on every parent size the check permits', () => {
  for (const parent of ['10.10.0.0/20', '10.10.0.0/21', '10.10.0.0/22', '10.10.8.0/22']) {
    assert.equal(frontCarve(parent).split('/')[1], '24', `${parent} must still yield a /24`);
    assert.ok(inside(frontCarve(parent), parent), `${frontCarve(parent)} must sit inside ${parent}`);
  }
  // The default, spelled out: this is the address range the front phase allocates from.
  assert.equal(frontCarve('10.10.0.0/20'), '10.10.0.0/24');
});

test('the derivation that looks canonical is the one that silently shrinks', () => {
  // cidrsubnet(…, 4, 0) reads like "carve a /24" and is one on a /20 — which is exactly why it
  // survives review. On a /22 it is a /26: 64 addresses, still plans, and the fronts that
  // exhaust it fail at apply with a quota error that names the address, not the arithmetic.
  assert.equal(cidrSubnet0('10.10.0.0/20', 4), '10.10.0.0/24');
  assert.equal(cidrSubnet0('10.10.0.0/22', 4), '10.10.0.0/26');
  // And the number that was actually committed first is worse than either: 12 bits on a /20 is
  // a host route, so the carve holds a single address for every front in the fleet.
  assert.equal(cidrSubnet0('10.10.0.0/20', 12), '10.10.0.0/32');
});

test('the check floor is what keeps the carve inside the range', () => {
  // Below the floor the check warns; the /24 still fits, so the check is about capacity and not
  // correctness — which is the right severity for an operator-supplied value.
  assert.ok(inside(frontCarve('10.10.0.0/24'), '10.10.0.0/24'));
  // At /25 and beyond the parent is narrower than the carve, and nothing but the check's floor
  // stands between that and a reservation Terraform happily creates outside the subnet.
  assert.equal(inside(frontCarve('10.10.0.0/25'), '10.10.0.0/25'), false);
  const floor = /tonumber\(split\("\/", var\.subnet_primary_cidr\)\[1\]\) <= (\d+)/.exec(checkCondition());
  assert.ok(Number(floor[1]) <= 24, 'the floor must be at most /24, or the carve can escape the parent');
});

function checkCondition() {
  return /check "front_ip_carve" \{([\s\S]*?)\n\}/.exec(gkeNetworkTf)[1];
}
