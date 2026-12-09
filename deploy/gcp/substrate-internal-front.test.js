'use strict';

// Contract test for the Substrate front's ADDRESS, not its routes.
//
// substrate_ingress_hostname used to be served by a reserved EXTERNAL static IP:
// the actor data plane was reachable from anywhere that could resolve the name, and
// the ateapi control-plane route sharing that front carried no caller
// authentication. substrate_front_internal moves the whole front onto an internal
// L4 VIP carved from the substrate subnet's primary range, so the hostname is
// unchanged and only where it resolves has moved.
//
// Four things about that move are invisible to a plan and expensive in production,
// which is why they are pinned here instead of left to review:
//
//   1. google_compute_address cannot convert address_type in place. The cutover is a
//      release of substrate-ip plus a create of substrate-ip-internal, so the old
//      public address is gone and not recoverable — which makes the default a
//      decision, not a convenience.
//   2. An internal VIP has no public path, so HTTP-01 dies with it. A front that is
//      internal but still issued by an HTTP-01 ClusterIssuer has no certificate and
//      no data plane (Programmed=False, AddressNotAssigned), and the only symptom is
//      a hostname that stops answering. dns01.tf is the other half of the switch.
//   3. The DNS-01 challenge must be delegable at the DNS host, which lives outside
//      this repo. Terraform cannot read a parent zone's NS records, so
//      substrate_acme_delegated is the operator's assertion — and it has to be false
//      by default, because "default true" plus a missing delegation is a guaranteed
//      outage rather than a guarded one.
//   4. The front's hostname keeps its public A record (this change does not own that
//      DNS host), so VPC clients need a private answer. A shadow zone that is wider
//      than the one hostname turns Cloud DNS into an outage for every other name in
//      the suffix.
//
// The failure mode for all four is identical and it is the reason this file exists:
// `terraform apply` reports success, every pod is Running, and the front does not
// serve.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const GKE_DIR = path.join('deploy', 'gcp', 'terraform-substrate-gke');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const gke = (name) => read(GKE_DIR, name);

const substrateTf = gke('substrate.tf');
const dns01Tf = gke('dns01.tf');
const networkTf = gke('network.tf');
const helmTf = gke('helm_components.tf');
const gkeVars = gke('variables.tf');
const gkeOutputs = gke('outputs.tf');
const tfvars = gke('terraform.tfvars.example');
const deploy = read('.github', 'workflows', 'deploy.yml');

/** Body of `variable "<name>" { … }` from the GKE root's variables.tf. */
function gkeVarBlock(name) {
  const m = new RegExp(`variable "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(gkeVars);
  assert.ok(m, `variable "${name}" is not declared in the substrate GKE root`);
  return m[1];
}

/** The scalar default of a GKE-root variable, as written in Terraform. */
function gkeDefault(name) {
  const m = /\n\s*default\s*=\s*(.*)/.exec(`${gkeVarBlock(name)}\n`);
  assert.ok(m, `variable "${name}" declares no default — the cutover cannot be opt-in then`);
  return m[1].trim();
}

/** The single `count = …` line of a named resource, so a gate cannot be missed. */
function countOf(source, resourceLabel) {
  const m = new RegExp(`resource "${resourceLabel}" \\{[\\s\\S]*?\\n\\s*count = ([^\\n]+)`).exec(source);
  assert.ok(m, `no count= found on ${resourceLabel}`);
  return m[1].trim();
}

/** The body of an `env:`-style binding for a repo variable in deploy.yml. */
function envBinding(text, envKey) {
  const m = new RegExp(`${envKey}: \\$\\{\\{ vars\\.([A-Z_]+)( \\|\\| '[^']*')? \\}\\}`).exec(text);
  return m ? { repoVar: m[1], fallback: m[2] } : null;
}

// ---------------------------------------------------------------------------
// 1. The switch, and what its default costs.
// ---------------------------------------------------------------------------

test('the internal front is the default, and the example says so', () => {
  assert.equal(gkeDefault('substrate_front_internal'), 'true');
  // The example file is what an operator copies; a false there documents the public
  // front as the happy path and the cutover as the exception.
  assert.match(tfvars, /^substrate_front_internal\s+= true$/m);
  // Its own default is the rollback, so the example has to carry it commented rather
  // than deleted — otherwise reverting means re-deriving the resource names by hand.
  assert.match(tfvars, /^# substrate_front_internal = false$/m);
  // The description must say the default is the cutover, not merely describe an
  // option: an operator who reads "true means internal" without "address_type is
  // immutable" approves a release of a public IP expecting an in-place edit.
  assert.match(gkeVarBlock('substrate_front_internal'), /immutable|cannot convert/i);
});

test('the two addresses are mutually exclusive, so exactly one front is reserved', () => {
  assert.match(substrateTf, /resource "google_compute_address" "substrate_ip" \{\n\s*count = ([^\n]+)/);
  assert.match(
    countOf(substrateTf, 'google_compute_address" "substrate_ip'),
    /local\.substrate_front_enabled && !local\.substrate_front_internal_enabled \? 1 : 0/,
    'the EXTERNAL address must stop being created once the front is internal — a second reserved IP is billed and unreferenced',
  );
  assert.equal(
    countOf(substrateTf, 'google_compute_address" "substrate_ip_internal'),
    'local.substrate_front_internal_enabled ? 1 : 0',
  );
  // One gate local, derived from the front's existence — never var.substrate_front_internal
  // alone, which would carve a VIP for a front that has no hostname to serve.
  assert.match(
    substrateTf,
    /substrate_front_internal_enabled = local\.substrate_front_enabled && var\.substrate_front_internal/,
  );
});

test('the internal address is shaped the way an L4 ILB requires', () => {
  const block = /resource "google_compute_address" "substrate_ip_internal" \{([\s\S]*?)\n\}/.exec(substrateTf);
  assert.ok(block, 'the internal address resource is missing');
  // SHARED_LOADBALANCER_VIP is not decorative: a plain internal address is refused by
  // the forwarding-rule create, so the Service sits at <pending> with a green apply.
  assert.match(block[1], /address_type = "INTERNAL"/);
  assert.match(block[1], /purpose\s+= "SHARED_LOADBALANCER_VIP"/);
  // From the subnet's primary range, at an explicit host — DHCP-assigned internal VIPs
  // are not a thing this Service can rely on.
  assert.match(block[1], /subnetwork\s*=\s*google_compute_subnetwork\.subnet\.name/);
  assert.match(block[1], /address      = cidrhost\(local\.front_ip_carve, var\.substrate_front_host\)/);
  assert.equal(gkeDefault('substrate_front_host'), '21');
  // .16 is the first host an internal LB may take: GCP keeps .0-.1 plus the network,
  // gateway and broadcast, and reserves .2-.15.
  assert.match(block[1], /var\.substrate_front_host >= 16 && var\.substrate_front_host <= 254/);
  // And the carve is shared with the fleet edge's fronts, so a collision is a plan-time
  // refusal rather than a Service that never gets a forwarding rule.
  assert.match(block[1], /contains\(values\(local\.internal_front_addresses\)/);
  assert.match(networkTf, /front_ip_carve = "\$\{cidrhost\(var\.subnet_primary_cidr, 0\)\}\/24"/);
});

// ---------------------------------------------------------------------------
// 2. The Service that consumes it.
// ---------------------------------------------------------------------------

test('the data-plane Service is declared Internal, Regional, and never globally reachable', () => {
  const ann = /substrate_front_lb_annotations = merge\(([\s\S]*?)\n  \)/.exec(substrateTf);
  assert.ok(ann, 'the front annotations no longer come from one merged local');
  assert.match(ann[1], /"cloud\.google\.com\/load-balancer-type"\s+= "Internal"/);
  assert.match(ann[1], /"networking\.gke\.io\/load-balancer-mode" = "Regional"/);
  // Both arrive ONLY on the internal branch: an External front carrying
  // load-balancer-type=Internal is a Service that provisions the wrong backend.
  assert.match(ann[1], /local\.substrate_front_internal_enabled \? \{/);
  // Global access would advertise the unauthenticated ateapi route to every peered or
  // attached network. Not even `= "false"`: an unknown annotation is silently ignored,
  // which reads as a decision nobody made rather than one that was refused.
  for (const file of [substrateTf, dns01Tf, networkTf, helmTf]) {
    assert.doesNotMatch(file, /internal-load-balancer-allow-global-access\s*[=:]/,
      'an internal LB was given cross-network reach — the control-plane route has no caller authentication');
  }
});

// ---------------------------------------------------------------------------
// 3. Issuance follows the address, or the front has no certificate.
// ---------------------------------------------------------------------------

test('the certificate follows the front: DNS-01 when internal, HTTP-01 when external', () => {
  assert.match(
    substrateTf,
    /substrate_front_cert_issuer = local\.substrate_front_internal_enabled \? "letsencrypt-dns01" : "letsencrypt-prod"/,
  );
  const cert = /resource "kubectl_manifest" "substrate_certificate" \{([\s\S]*?)\n\}/.exec(substrateTf);
  assert.ok(cert, 'the substrate Certificate resource is gone');
  assert.match(cert[1], /name: \$\{local\.substrate_front_cert_issuer\}/,
    'a hardcoded issuerRef is how an internal front ends up with an unreachable HTTP-01 challenge');
  assert.doesNotMatch(cert[1], /name: letsencrypt-(prod|staging|dns01)$\n/m, 'the issuer must come from the local');
  // The DNS-01 issuer has to exist before the Certificate is applied, or the first
  // reconcile of a cut-over front sits Pending on an issuerRef that resolves to nothing.
  assert.match(cert[1], /kubectl_manifest\.letsencrypt_dns01/);
});

test('the retired port-80 listener leaves, and takes its parentRef with it', () => {
  // The listener existed only for HTTP-01; every real route pins sectionName: https.
  assert.match(
    countOf(substrateTf, 'kubectl_manifest" "substrate_http_redirect'),
    /local\.substrate_front_enabled && !local\.substrate_front_internal_enabled \? 1 : 0/,
    'an 80 -> 443 redirect on an internal front is a cleartext listener with no public path',
  );
  const listeners = /substrate_front_listeners = concat\(([\s\S]*?)\n  \)/.exec(substrateTf);
  assert.ok(listeners, 'the front listeners no longer come from one concat local');
  assert.match(listeners[1], /local\.substrate_front_internal_enabled \? \[\] : \[\{/,
    'the http listener must be gated off, not left behind with a new reason to distrust it');
  // The collateral-damage trap: acme_solver_parent_refs feeds letsencrypt-prod, and
  // agentgateway.tf issues against letsencrypt-prod. A stale substrate-ingress entry
  // makes cert-manager create an HTTPRoute with no matching listener, and the
  // certificate that never becomes Ready is the AGENTGATEWAY one.
  const parentRefs = /acme_solver_parent_refs = concat\(([\s\S]*?)\n  \)/.exec(substrateTf);
  assert.ok(parentRefs, 'the solver parentRefs no longer come from one concat local');
  assert.match(parentRefs[1], /local\.substrate_front_enabled && !local\.substrate_front_internal_enabled/,
    'substrate-ingress must drop out of the HTTP-01 parentRefs when its listener is gone');
  // …and the other front must stay in, unconditionally on this switch.
  assert.match(parentRefs[1], /local\.agentgateway_front \? \[/);
});

// ---------------------------------------------------------------------------
// 4. DNS: the private answer, and the public challenge.
// ---------------------------------------------------------------------------

test('the shadow zone is one label wide and answers only the front', () => {
  assert.equal(
    countOf(networkTf, 'google_dns_managed_zone" "substrate_front_shadow'),
    'local.substrate_front_internal_enabled ? 1 : 0',
  );
  const zone = /resource "google_dns_managed_zone" "substrate_front_shadow" \{([\s\S]*?)\n\s*depends_on/.exec(networkTf);
  assert.ok(zone, 'the private shadow zone is missing');
  assert.match(zone[1], /dns_name      = "\$\{var\.substrate_ingress_hostname\}\."/);
  assert.match(zone[1], /visibility    = "private"/);
  // An apex zone (archagentix.com.) is authoritative for its whole suffix inside the
  // bound network, so it would answer NXDOMAIN for the platform origin and every other
  // name a VPC client resolves. One label, one record.
  assert.doesNotMatch(zone[1], /dns_name\s+= "\$\{var\.(domain|apex|parent)/);
  assert.doesNotMatch(zone[1], /internal_dns_suffix/, 'the front must not be folded into the fleet-internal zone');
  const record = /resource "google_dns_record_set" "substrate_front_shadow" \{([\s\S]*?)\n\s*depends_on/.exec(networkTf);
  assert.ok(record, 'the shadow A record is missing');
  assert.match(record[1], /type    = "A"/);
  assert.match(record[1], /rrdatas = \[google_compute_address\.substrate_ip_internal\[0\]\.address\]/,
    'the private answer must be the VIP itself, not the public address that no longer exists');
  assert.match(record[1], /name    = "\$\{var\.substrate_ingress_hostname\}\."/);
  // Cloud DNS is enabled with this zone, not with the cluster.
  assert.match(networkTf, /var\.internal_dns_enabled \|\| local\.substrate_front_internal_enabled/);
});

test('the DNS-01 credential is Workload Identity, never a key', () => {
  assert.match(dns01Tf, /resource "google_service_account" "cert_manager_dns01"/);
  assert.match(dns01Tf, /roles\/iam\.workloadIdentityUser/);
  assert.match(dns01Tf, /serviceAccount:\$\{var\.project_id\}\.svc\.id\.goog\[cert-manager\/cert-manager\]/,
    'the member must name the KSA cert-manager actually runs as');
  // A key would be a secret in state under any spelling, and this root has no rotation owner.
  assert.doesNotMatch(dns01Tf, /^resource "google_service_account_key"/m);
  assert.doesNotMatch(dns01Tf, /private_key/, 'no private key may be rendered into a manifest or a variable');
  // Zone-scoped, so the solver cannot reach any other zone in the project.
  const binding = /resource "google_dns_managed_zone_iam_binding" "substrate_acme_dns_admin" \{([\s\S]*?)\n\s*depends_on/.exec(dns01Tf);
  assert.ok(binding, 'the solver has no zone grant');
  assert.match(binding[1], /role\s+= "roles\/dns\.admin"/);
  assert.match(binding[1], /managed_zone = google_dns_managed_zone\.substrate_acme\[0\]\.name/);
  // The Helm value is the half that makes the exchange legal, and it must arrive with
  // the issuer rather than as a kubernetes_annotations read of a chart-owned object.
  assert.match(helmTf, /annotations = local\.substrate_acme_enabled \? \{/);
  assert.match(helmTf, /"iam\.gke\.io\/gcp-service-account" = google_service_account\.cert_manager_dns01\[0\]\.email/);
});

test('the challenge zone is public, underscore-labelled, and named not addressed', () => {
  assert.equal(
    countOf(dns01Tf, 'google_dns_managed_zone" "substrate_acme'),
    'local.substrate_acme_enabled ? 1 : 0',
  );
  assert.match(dns01Tf, /substrate_acme_enabled = local\.substrate_front_internal_enabled/);
  assert.match(dns01Tf, /substrate_acme_zone_dns_name = "_acme-challenge\.\$\{var\.substrate_ingress_hostname\}\."/);
  const zone = /resource "google_dns_managed_zone" "substrate_acme" \{([\s\S]*?)\n\s*depends_on/.exec(dns01Tf);
  assert.match(zone[1], /visibility  = "public"/, 'DNS-01 must be answerable from the public chain');
  assert.match(zone[1], /name        = var\.substrate_acme_zone/);
  // cert-manager's clouddns solver wants the zone NAME; the DNS name finds no zone and
  // leaves the Certificate Pending with no event saying why.
  assert.match(dns01Tf, /hostedZoneName: \$\{google_dns_managed_zone\.substrate_acme\[0\]\.name\}/);
  // `hostedZoneId` is the numeric alternative and appears in this file as prose only:
  // as a rendered field it would be a second, undocumented way to point at a zone.
  assert.doesNotMatch(dns01Tf, /^\s*hostedZoneId\s*:/m, 'the numeric id is not what this field reads');
  assert.doesNotMatch(dns01Tf, /hostedZoneName: \$\{[^}]*dns_name/, 'the zone DNS name is not its name');
});

test('the delegation interlock refuses the cutover until DNS is ready', () => {
  assert.equal(gkeDefault('substrate_acme_delegated'), 'false',
    'a true default turns an unmet prerequisite into a front with no certificate');
  assert.equal(gkeDefault('substrate_acme_zone'), '"substrate-acme-challenge"');
  assert.match(tfvars, /^substrate_acme_delegated   = false$/m);
  assert.match(tfvars, /_acme-challenge\.<substrate_ingress_hostname>/);
  const internal = /resource "google_compute_address" "substrate_ip_internal" \{([\s\S]*?)\n\s*depends_on/.exec(substrateTf);
  assert.match(internal[1], /condition     = var\.substrate_acme_delegated/,
    'the interlock must sit on the internal address, since that is the resource whose creation releases the public one');
});

// ---------------------------------------------------------------------------
// 5. Outputs, and what an operator owes.
// ---------------------------------------------------------------------------

test('the outputs never name one branch, and the DNS instruction changes with the front', () => {
  const ip = /output "substrate_ingress_ip" \{([\s\S]*?)\n\}/.exec(gkeOutputs);
  assert.match(ip[1], /local\.substrate_front_address_ip/,
    'an output that hardcodes substrate_ip[0] is a public IP reported by an internal front');
  assert.doesNotMatch(ip[1], /google_compute_address\.substrate_ip\[0\]/);
  const dns = /output "substrate_ingress_dns" \{([\s\S]*?)\n\}/.exec(gkeOutputs);
  assert.match(dns[1], /local\.substrate_front_internal_enabled/);
  // With the front internal there is no record to create, and a stale public A record is
  // actively wrong: it points at a released address.
  assert.match(dns[1], /Do NOT create or repoint a public A record/);
  // The URL is unchanged by the cutover, and that is the point of keeping the hostname.
  const url = /output "substrate_ingress_url" \{([\s\S]*?)\n\}/.exec(gkeOutputs);
  assert.match(url[1], /"https:\/\/\$\{var\.substrate_ingress_hostname\}"/);
  assert.doesNotMatch(url[1], /substrate_front_internal/, 'the URL must not vary with the address type');
});

// ---------------------------------------------------------------------------
// 6. CI: every switch is reachable, and nothing opts in for the operator.
// ---------------------------------------------------------------------------

test('deploy.yml threads the front switches from repo variables with no fallback', () => {
  for (const [envKey, tfVar] of [
    ['SUBSTRATE_FRONT_INTERNAL', 'substrate_front_internal'],
    ['SUBSTRATE_FRONT_HOST', 'substrate_front_host'],
    ['SUBSTRATE_ACME_ZONE', 'substrate_acme_zone'],
    ['SUBSTRATE_ACME_DELEGATED', 'substrate_acme_delegated'],
  ]) {
    const binding = envBinding(deploy, envKey);
    assert.ok(binding, `${tfVar} has no repo variable in deploy.yml, so the pattern stays dark`);
    assert.match(deploy, new RegExp(`-var="${tfVar}=\\$\\{?${envKey}`), `${tfVar} is never passed to terraform`);
    // A fallback would decide the cutover on every apply, including the ones nobody reads,
    // and the delegation assertion especially must never be supplied for an operator.
    assert.equal(binding.fallback, undefined, `deploy.yml supplies a ${envKey} fallback`);
  }
  assert.doesNotMatch(deploy, /substrate_front_internal=false/, 'CI must not force the public front back on');
  assert.doesNotMatch(deploy, /substrate_acme_delegated=true/, 'CI must not assert a DNS delegation nobody verified');
});

// ---------------------------------------------------------------------------
// 7. The docs describe the front that ships, not the one it replaced.
// ---------------------------------------------------------------------------

// Every file below tells an operator what `substrate_ingress_ip` IS or how to reach
// it. A stale "it is a public IP, create the A record" reads as license to publish a
// record for an address that no longer exists, and as license to skip the DNS-01
// delegation the plan is waiting on.
test('the operator-facing docs describe the internal front, not the public one', () => {
  const docs = {
    'docs/SUBSTRATE_INTERNAL_FRONT.md': read('docs', 'SUBSTRATE_INTERNAL_FRONT.md'),
    'docs/SUBSTRATE_STATUS.md': read('docs', 'SUBSTRATE_STATUS.md'),
    'docs/SUBSTRATE_INTEGRATION.md': read('docs', 'SUBSTRATE_INTEGRATION.md'),
    'docs/GCP_DEPLOY.md': read('docs', 'GCP_DEPLOY.md'),
    'CLAUDE.md': read('CLAUDE.md'),
    'terraform-substrate-gke/README.md': gke('README.md'),
    'terraform-substrate-gke/APPLY.md': gke('APPLY.md'),
  };
  for (const [name, text] of Object.entries(docs)) {
    assert.match(text, /substrate-ip-internal|substrate_front_internal|SUBSTRATE_FRONT_INTERNAL/, `${name} never mentions the internal front`);
  }
  // The design record was written before the code existed and said so; that banner is
  // now the false half of it.
  assert.doesNotMatch(docs['docs/SUBSTRATE_INTERNAL_FRONT.md'], /not an applied change/);
  // APPLY.md is the one an operator follows on the day. It must carry the delegation
  // gate, and the A-record instruction must be readable as the rollback branch.
  assert.match(docs['terraform-substrate-gke/APPLY.md'], /substrate_acme_delegated/);
  assert.match(docs['terraform-substrate-gke/APPLY.md'], /no A record to create/);
  assert.match(docs['CLAUDE.md'], /DNS-01/, 'CLAUDE.md must name the issuer the renewal depends on');
});

// ---------------------------------------------------------------------------
// 8. Heredoc indentation arithmetic.
// ---------------------------------------------------------------------------

// The front's annotations and listeners moved from hand-written YAML into
// `${indent(N, yamlencode(...))}`, and `indent` is the one Terraform function whose
// argument is a lie in context: it prefixes every line EXCEPT the first, and the
// first line's column comes from the template. So N has to equal the interpolated
// line's own column AFTER `<<-` has stripped the heredoc's common prefix — which is
// not the number the line appears to be indented by. Get it wrong and the first
// annotation renders correctly while the second is outdented, `terraform validate`
// passes (it never parses the string), and the failure appears as an invalid manifest
// at apply time — mid-cutover, on the resource that carries the front.
test('indent() inside a heredoc matches the stripped column of its own line', () => {
  const files = ['substrate.tf', 'dns01.tf', 'helm_components.tf', 'agentgateway.tf', 'internal_fronts.tf', 'network.tf'];
  let checked = 0;
  for (const name of files) {
    const file = path.join(ROOT, GKE_DIR, name);
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const start = /=+\s*<<(-?)([A-Za-z0-9_]+)$/.exec(lines[i].replace(/\s+$/, ''));
      if (!start) continue;
      const [, dash, tag] = start;
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        if (lines[j].trim() === tag) break;
        body.push(lines[j]);
      }
      const content = body.filter((line) => line.trim() !== '');
      const strip = dash === '-' && content.length
        ? Math.min(...content.map((line) => /^ */.exec(line)[0].length))
        : 0;
      body.forEach((line, k) => {
        const call = /^(\s*)\$\{indent\((\d+),/.exec(line);
        if (!call) return;
        const column = call[1].length - strip;
        checked += 1;
        assert.equal(
          Number(call[2]),
          column,
          `${name}:${i + 2 + k} renders a multi-line value with indent(${call[2]}) but its own line starts at column ${column} after the heredoc strips ${strip}; the second line would be mis-indented`,
        );
      });
      i = j;
    }
  }
  assert.ok(checked >= 4, `expected the front's own indent() sites plus the two ACME issuers, checked ${checked}`);
});
