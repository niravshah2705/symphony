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
//   2. An internal front has no issuer this root may use. HTTP-01 dies with the
//      port-80 listener, and DNS-01 needs a Cloud DNS zone for cert-manager to write
//      the challenge TXT into — which this root does not manage. So the branch ships
//      NO Certificate and the TLS Secret is the operator's, and a front that quietly
//      kept `letsencrypt-prod` would read healthy for one renewal cycle and then serve
//      an expired certificate.
//   3. Resolution is the operator's too. Nothing here publishes a record for the
//      hostname, so the public answer keeps pointing at the released substrate-ip
//      until somebody changes it. substrate_front_dns_tls_ready is the assertion that
//      both the DNS answer and the Secret exist — and it has to default false, because
//      "default true" plus a missing manual step is a guaranteed outage rather than a
//      guarded one.
//   4. Every DNS-adjacent resource this root does own stays owned by its own switch:
//      the opt-in fleet_internal zone and the `dns.googleapis.com` gate must not grow a
//      second, front-shaped reason to exist, and no solver identity, key, or issuer may
//      come back with the front.
//   5. Creating an INTERNAL address is a different IAM permission. Compute gates it on
//      compute.addresses.createInternal, and `compute.addresses.create` — which the
//      deployer has held since the public front — does not imply it. This is the one
//      failure that cannot be caught by terraform validate or a plan: the apply released
//      substrate-ip, then 403'd creating the replacement, leaving a front with no address.
//
// The failure mode for all five is identical and it is the reason this file exists:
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
const networkTf = gke('network.tf');
const helmTf = gke('helm_components.tf');
const gkeVars = gke('variables.tf');
const gkeOutputs = gke('outputs.tf');
const tfvars = gke('terraform.tfvars.example');
const deploy = read('.github', 'workflows', 'deploy.yml');
const preflight = read('.github', 'workflows', 'substrate-control-plane.yml');
const bootstrap = read('deploy', 'gcp', 'bootstrap.sh');
const gkeTf = fs.readdirSync(path.join(ROOT, GKE_DIR)).filter((f) => f.endsWith('.tf'));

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
  // The carve survives for this one address. It used to be shared with the hosted fleet
  // edge's fronts, and went with them: no in-root map remains to collide with, so a
  // reference to one is stale rather than defensive.
  assert.doesNotMatch(block[1], /internal_front_addresses|var\.internal_fronts/,
    'the address still guards a front map this root no longer declares');
  // The collision that IS real is cross-root (the observability OTLP ILB allocates from the
  // same primary range) and the repo bans a remote_state edge, so it is written down instead
  // of asserted — a comment that names the switch an operator must pin.
  assert.match(block[0], /telemetry_ilb_ip/);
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
  for (const name of gkeTf) {
    assert.doesNotMatch(gke(name), /internal-load-balancer-allow-global-access\s*[=:]/,
      `${name} gives an internal LB cross-network reach — the control-plane route has no caller authentication`);
  }
});

// ---------------------------------------------------------------------------
// 3. Issuance does NOT follow the address: the internal front has no issuer.
// ---------------------------------------------------------------------------

test('no Certificate is created for an internal front, and HTTP-01 stays the only issuer', () => {
  const cert = /resource "kubectl_manifest" "substrate_certificate" \{([\s\S]*?)\n\}/.exec(substrateTf);
  assert.ok(cert, 'the substrate Certificate resource is gone');
  assert.match(
    countOf(substrateTf, 'kubectl_manifest" "substrate_certificate'),
    /local\.substrate_front_enabled && !local\.substrate_front_internal_enabled \? 1 : 0/,
    'a Certificate on the internal branch is an Order that can never validate, and the issuer it would name cannot reach the front',
  );
  // Only one issuer is left for the Certificate that does exist. An `issuerRef` that
  // came from a local choosing between two would be the seam a DNS-01 issuer creeps
  // back in through, and there is nothing on this branch for it to validate against.
  assert.match(cert[1], /name: letsencrypt-prod/, 'the public front still issues by HTTP-01');
  assert.doesNotMatch(cert[1], /\$\{local\./, 'no issuer-selection local may survive on this field');
  assert.doesNotMatch(substrateTf, /substrate_front_cert_issuer/);
  assert.doesNotMatch(substrateTf, /letsencrypt-dns01|dns01\.tf/);
  // The Gateway reads the Secret by name on both branches, so the name is the contract
  // between Terraform and whatever the operator creates.
  assert.match(cert[1], /secretName: substrate-server-external-tls/);
  const listeners = /substrate_front_listeners = concat\(([\s\S]*?)\n  \)/.exec(substrateTf);
  assert.match(listeners[1], /certificateRefs = \[\{ name = "substrate-server-external-tls" \}\]/,
    'the listener must reference the Secret the operator is asked to create, not a name only the Certificate knows');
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
// 4. No DNS is managed for the front, on either branch.
// ---------------------------------------------------------------------------

test('the root creates no Cloud DNS resource, solver identity, or DNS-01 issuer for the front', () => {
  // The point of the whole section: DNS resolution and the certificate are the
  // operator's. Each of these would be a silent re-entry of the automation this
  // change deliberately does not have — and each arrives with a grant (dns.admin,
  // workloadIdentityUser) and a secret path that nobody owns here.
  for (const name of gkeTf) {
    const file = gke(name);
    assert.doesNotMatch(file, /google_dns_managed_zone" "substrate/, `${name} creates a front zone`);
    assert.doesNotMatch(file, /google_dns_record_set" "substrate/, `${name} publishes a front record`);
    assert.doesNotMatch(file, /substrate_acme|substrate_front_shadow/, `${name} still names the removed front DNS`);
    assert.doesNotMatch(file, /letsencrypt-dns01|hostedZoneName/, `${name} carries a DNS-01 issuer`);
    assert.doesNotMatch(file, /cert_manager_dns01|iam\.gke\.io\/gcp-service-account/, `${name} binds a solver identity`);
  }
  // The design record for that automation is gone, not merely unreferenced: a stale file
  // is the cheapest way for the next reader to reinstate it.
  assert.equal(fs.existsSync(path.join(ROOT, GKE_DIR, 'dns01.tf')), false, 'dns01.tf still exists');
  // And the chart's ServiceAccount carries no annotation, so the Helm release is
  // byte-identical to the one that predates this change.
  assert.doesNotMatch(helmTf, /serviceAccount = \{/);
  // Cloud DNS belongs to no resource this root creates any more. The front takes no zone
  // (the operator resolves the name), and the private `fleet.internal` zone went with the
  // hosted fleet edge it was published for, so the API is not enabled at all — carrying the
  // old `var.internal_dns_enabled ? [...] : []` disjunction would keep a switch nobody reads.
  assert.doesNotMatch(networkTf, /dns\.googleapis\.com/, 'network.tf still enables Cloud DNS for a root that has no zone');
  assert.doesNotMatch(networkTf, /substrate_front_internal_enabled/);
  assert.doesNotMatch(networkTf, /internal_dns_enabled/, 'the removed zone switch still gates something');
  assert.equal(
    (networkTf.match(/^resource "google_dns_managed_zone"/gm) || []).length, 0,
    'this root owns no Cloud DNS zone: the front is resolved by the operator and the private zone went with the fleet edge',
  );
  // No DNS grant arrives with the front, either.
  assert.doesNotMatch(bootstrap, /roles\/dns\.admin/, 'bootstrap.sh grants Cloud DNS for a root that uses none');
});

test('the manual prerequisite interlock defaults false and sits on the address', () => {
  assert.equal(gkeDefault('substrate_front_dns_tls_ready'), 'false',
    'a true default turns two unmet manual steps into a front with no DNS answer and no certificate');
  assert.match(tfvars, /^substrate_front_dns_tls_ready = false$/m);
  // The assertion has to name both halves, or an operator reads it as the DNS one and
  // applies into a Gateway whose certificateRefs resolve to nothing.
  const block = gkeVarBlock('substrate_front_dns_tls_ready');
  assert.match(block, /substrate-server-external-tls/);
  assert.match(block, /google_dns_managed_zone|private zone|resolver/i);
  const internal = /resource "google_compute_address" "substrate_ip_internal" \{([\s\S]*?)\n\s*depends_on/.exec(substrateTf);
  assert.match(internal[1], /condition     = var\.substrate_front_dns_tls_ready/,
    'the interlock must sit on the internal address, since that is the resource whose creation releases the public one');
  // The two removed variables are absent, not merely unused: a declared variable nobody
  // reads is how a cutover gets driven from the wrong switch.
  assert.doesNotMatch(gkeVars, /variable "substrate_acme_(zone|delegated)"/);
  assert.doesNotMatch(tfvars, /substrate_acme_/);
});

// ---------------------------------------------------------------------------
// 4b. The preflight reads the half Terraform cannot.
// ---------------------------------------------------------------------------

test('the preflight checks the TLS Secret instead of a DNS delegation it cannot grant', () => {
  assert.match(preflight, /check "internal front TLS Secret"/);
  assert.match(preflight, /kubectl -n ate-system get secret substrate-server-external-tls/);
  // It must stay gated: with the public front this check would report a Secret that
  // cert-manager creates on its own, and FAIL the run for nothing.
  assert.match(preflight, /SUBSTRATE_FRONT_INTERNAL:-true/);
  assert.doesNotMatch(preflight, /dns\.managedZones|resourceRecordSets|dig \+short NS/,
    'the preflight no longer has any business asserting Cloud DNS reach');
  assert.doesNotMatch(deploy, /SUBSTRATE_ACME_(ZONE|DELEGATED)/, 'deploy.yml still threads a removed variable');
});

// ---------------------------------------------------------------------------
// 4c. The grant and the preflight name the verb Compute actually checks.
// ---------------------------------------------------------------------------

test('an internal front is created with compute.addresses.createInternal, and both the role and the preflight know it', () => {
  // `create` authorizes an EXTERNAL address and nothing else: an INTERNAL one is a
  // separate permission. The first cutover apply found out mid-run — substrate-ip was
  // already released when substrate-ip-internal 403'd — so the grant list, not just the
  // doc, is what has to carry this.
  const grants = [...bootstrap.matchAll(/^STATIC_IP_PERMS="(.*)"$/gm)];
  assert.equal(grants.length, 1, 'two STATIC_IP_PERMS lists means one of them can write a stale role');
  const perms = grants[0][1].split(',');
  assert.ok(perms.includes('compute.addresses.createInternal'),
    'the deployer cannot create the internal address, and the failure lands after the public one is released');
  assert.ok(perms.includes('compute.addresses.create'),
    'the rollback branch recreates an EXTERNAL address, which createInternal alone would not permit');
  assert.ok(perms.includes('compute.addresses.setLabels'),
    'google_compute_address labels in a second call, so create without setLabels half-makes the address');
  // The preflight asked about `create` and reported PASS while the apply 403'd, because
  // that is the verb the public front needed. It must ask about the one this branch uses.
  assert.match(preflight, /front_internal="\$\{SUBSTRATE_FRONT_INTERNAL:-true\}"/);
  assert.match(preflight, /create_perm="compute\.addresses\.createInternal"/);
  assert.match(preflight, /create_perm="compute\.addresses\.create"/,
    'the rollback branch needs its own verb asked about, not createInternal only');
  assert.match(preflight, /\\"permissions\\":\[\\"\$create_perm\\"/,
    'the preflight still posts a hardcoded permission instead of the front-type-specific one');
});

test('the runbook that grants the role by hand lists the same verbs bootstrap.sh grants', () => {
  // An operator who bootstraps from docs/GCP_CICD.md instead of running the script gets
  // whatever that literal says, so a doc that lags the script reproduces this exact
  // outage: the deployer can create the public address, cannot create the internal one.
  const granted = /(^|\n)STATIC_IP_PERMS="([^"]*)"/.exec(bootstrap)[2];
  const documented = /--permissions "([^"]*)"/.exec(read('docs', 'GCP_CICD.md'))[1];
  assert.ok(documented, 'the runbook no longer spells out the substrateStaticIpAdmin permissions');
  assert.deepEqual(documented.split(',').sort(), granted.split(',').sort(),
    'docs/GCP_CICD.md and deploy/gcp/bootstrap.sh now describe two different roles');
  assert.ok(read(GKE_DIR, 'README.md').includes('compute.addresses.createInternal'),
    'the root README still tells the operator that create is enough for an internal address');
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
  // The output is the only place the apply tells the operator what they owe, so it names
  // the two manual steps and the flag that asserts them. A stale public A record is the
  // specific trap: it points at a released address and reads as a working front.
  assert.match(dns[1], /substrate_front_dns_tls_ready/);
  assert.match(dns[1], /substrate-server-external-tls/);
  assert.match(dns[1], /Do NOT leave a public A record/);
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
    ['SUBSTRATE_FRONT_DNS_TLS_READY', 'substrate_front_dns_tls_ready'],
  ]) {
    const binding = envBinding(deploy, envKey);
    assert.ok(binding, `${tfVar} has no repo variable in deploy.yml, so the pattern stays dark`);
    assert.match(deploy, new RegExp(`-var="${tfVar}=\\$\\{?${envKey}`), `${tfVar} is never passed to terraform`);
    // A fallback would decide the cutover on every apply, including the ones nobody reads,
    // and the manual-prerequisite assertion especially must never be supplied for an
    // operator: it is a statement about DNS and a Secret nobody in CI has touched.
    assert.equal(binding.fallback, undefined, `deploy.yml supplies a ${envKey} fallback`);
  }
  assert.doesNotMatch(deploy, /substrate_front_internal=false/, 'CI must not force the public front back on');
  assert.doesNotMatch(deploy, /substrate_front_dns_tls_ready=true/, 'CI must not assert manual steps nobody verified');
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
  const operatorDocs = ['docs/SUBSTRATE_STATUS.md', 'docs/SUBSTRATE_INTEGRATION.md', 'docs/GCP_DEPLOY.md',
    'CLAUDE.md', 'terraform-substrate-gke/README.md', 'terraform-substrate-gke/APPLY.md'];
  for (const name of operatorDocs) {
    assert.match(docs[name], /substrate-ip-internal|substrate_front_internal|SUBSTRATE_FRONT_INTERNAL/, `${name} never mentions the internal front`);
    // An operator-facing doc that still points at dns01.tf or a DNS-01 issuer tells the
    // reader to wait for an automation that no longer exists.
    assert.doesNotMatch(docs[name], /dns01\.tf|letsencrypt-dns01|substrate_acme_|SUBSTRATE_ACME_/, `${name} still describes the removed DNS-01 path`);
  }
  // The design record is the exception, and only because it says so: it keeps the declined
  // DNS-01 design struck through as history, so the deletion is reviewable. It must name the
  // replacement variable and carry the banner that marks the old text as not-shipped.
  const record = docs['docs/SUBSTRATE_INTERNAL_FRONT.md'];
  assert.match(record, /SUPERSEDED/);
  assert.match(record, /~~[^~]*(dns01|challenge zone|substrate_acme)[^~]*~~/);
  assert.match(record, /substrate_front_dns_tls_ready/);
  // The design record was written before the code existed and said so; that banner is
  // now the false half of it.
  assert.doesNotMatch(record, /not an applied change/);
  // APPLY.md is the one an operator follows on the day. It must carry the manual-prerequisite
  // gate, and the A-record instruction must be readable as the rollback branch.
  for (const name of ['docs/GCP_DEPLOY.md', 'docs/SUBSTRATE_INTEGRATION.md', 'terraform-substrate-gke/APPLY.md']) {
    assert.match(docs[name], /substrate_front_dns_tls_ready|SUBSTRATE_FRONT_DNS_TLS_READY/,
      `${name} tells the operator to cut over without naming the interlock that gates it`);
  }
  assert.match(docs['terraform-substrate-gke/APPLY.md'], /no\n`Certificate` is created at all|no `Certificate` is created at all/);
  assert.match(docs['CLAUDE.md'], /substrate-server-external-tls|TLS Secret/i,
    'CLAUDE.md must say the certificate is the operator\'s on this branch');
  assert.match(docs['CLAUDE.md'], /no DNS-01|not a public IP|internal VIP/i);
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
  const files = ['substrate.tf', 'helm_components.tf', 'agentgateway.tf', 'network.tf'];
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
  assert.ok(checked >= 4, `expected the front's own indent() sites plus the two HTTP-01 issuers, checked ${checked}`);
});
