'use strict';

/**
 * Agent Substrate planning runner (execution substrate = 'substrate').
 *
 * Orchestrates one per-run ephemeral actor for the PLANNING stage and returns a
 * result shaped like the in-process harness contract (`{ finalText, messages,
 * traced, ... }`) so downstream pipeline stages are unchanged. Authentication stays
 * MANAGED: raw credentials never enter the actor — the egress gateway injects them
 * from the settings-service vault via credential-provider Secrets that the atespace
 * is granted read access to (see syncSubstrateSecrets).
 */

const crypto = require('node:crypto');
const { CONFIG } = require('../config');
const { getSettings } = require('../store');
const substrate = require('./substrate');
const { buildCredentialProviderPolicy } = require('../guardrails/consumers');
const { buildDockerConfigJson } = require('./registry-auth');
const { monitorActorSession } = require('../billing/actor-sessions');
const { TIERS, DEFAULT_TIER, tierFor } = require('../billing/compute-pricing');
const { createActorMetrics } = require('../otel/actor-metrics');
const log = require('../logger');

const REDACTED = '***REDACTED***';
// The credential-provider's read gate. `--namespace-policy-file` in the provider's
// args names this ConfigMap's single key, so the two constants travel together: an
// install that renames one has to rename the other.
const CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP = 'k8s-credential-provider-namespace-policy';
const CREDENTIAL_NAMESPACE_POLICY_KEY = 'namespace-policy.yaml';
// Actor JWTs live ~120s, so the drift allowance is a fraction of that: enough for
// pod/idp clock skew, small enough that it never stands in for a missing exp.
const CLOCK_SKEW_S = 30;
const fp = (v) => (v ? crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12) : '');

function fingerprintOnly(secrets = {}) {
  return {
    github: secrets.githubToken ? { present: true, fingerprint: fp(secrets.githubToken) } : { present: false },
    openrouter: secrets.openrouterApiKey ? { present: true, fingerprint: fp(secrets.openrouterApiKey) } : { present: false },
    imageRegistry: secrets.imageRegistryPassword
      ? { present: true, fingerprint: fp(secrets.imageRegistryPassword), username: secrets.imageRegistryUsername || '' }
      : { present: false },
  };
}

/**
 * Push org secrets into the substrate-credentials namespace as k8s Secrets and report
 * the atespace grant that lets the credential-provider serve them. Secret CRUD is NOT
 * an ateapi RPC, so the caller injects `applyManifest` (a k8s client seam); without it
 * we resolve the intended manifests but fail closed rather than silently skipping.
 *
 * The Secret names are the contract the upstream gateway dials (`ghcr-pull-and-clone`,
 * `openrouter-api-key`, `image-registry-creds` — see guardrails/consumers.js), so they
 * cannot carry a tenant token. Isolation is therefore the `namespace` argument: two
 * orgs syncing into one namespace overwrite each other's credential, last writer
 * serving both atespaces. fleet-local avoids that by provisioning one namespace per
 * tenant and naming the atespace after it (onboarding/steps/namespace.ts); a shared
 * `substrate-credentials` is a single-tenant namespace, and passing the tenant's own
 * here is what the per-tenant grant entry then describes.
 *
 * "Fail closed" means the scopes the guardrail spec actually grants. A credential
 * the tenant was never given a read of is not injected and is not an error either:
 * demanding an applier for it would make this module the owner of a grant that
 * belongs to `spec.credentials.scopes`. Only a *scoped* secret with no applier is
 * the misconfiguration, and that one has to be loud.
 *
 * A Secret is only the first half of the path. `k8s-credential-provider` serves a
 * namespace to an atespace named in ITS OWN gate, the
 * `k8s-credential-provider-namespace-policy` ConfigMap, and a correct Secret in a
 * namespace the provider does not serve injects nothing. That gate is a read-modify-
 * write of one shared list and is owned by the installer (Helm value
 * `credentialProvider.namespacePolicies` on fleet-local, `ate-setup` on GKE), so this
 * module never merges it: pass `grantCredentialRead` when a caller really owns it, and
 * otherwise the return names the exact entry an operator still has to add
 * (`grant`, `grantApplied: false`).
 *
 * One requirement on `applyManifest`, from the same lesson fleet-local records in
 * onboarding/steps/key.ts: a Secret manifest here carries only the keys it owns, so an
 * applier that PUTs this object verbatim deletes any data key the credential-provider
 * put alongside it. Merge (server-side apply, or a patch of the listed keys), do not replace.
 *
 * Returns fingerprint-only state — never raw values.
 */
async function syncSubstrateSecrets({
  organizationId,
  atespace,
  secrets = {},
  guardrailSpec,
  applyManifest,
  grantCredentialRead,
  namespace = 'substrate-credentials',
} = {}) {
  const resolvedAtespace = atespace || substrate.resolveSubstrateAtespace({ organizationId });
  const policy = buildCredentialProviderPolicy(guardrailSpec || {}, { namespace });
  const scopeHas = (scope) => policy.allowedSecrets.some((s) => s.scope === scope);

  const manifests = [];
  // Edge whitespace is stripped at every write here, the same choke rule the settings
  // service adopted in #548: a pasted credential with a trailing newline is rejected
  // verbatim upstream (Qoder answers 403 "Signature invalid"), and a Secret copy is a
  // second home for the value, so it must not be the one that keeps the padding.
  // Each gate reads the TRIMMED value: a whitespace-only paste is an absent credential,
  // not a blank one written to the cluster.
  const githubToken = String(secrets.githubToken ?? '').trim();
  const openrouterApiKey = String(secrets.openrouterApiKey ?? '').trim();
  const imageRegistryPassword = String(secrets.imageRegistryPassword ?? '').trim();
  if (githubToken) {
    manifests.push({
      scope: 'github',
      manifest: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: 'ghcr-pull-and-clone', namespace },
        type: 'Opaque',
        stringData: { GITHUB_TOKEN: githubToken },
      },
    });
  }
  if (openrouterApiKey) {
    manifests.push({
      scope: 'openrouter',
      manifest: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: 'openrouter-api-key', namespace },
        type: 'Opaque',
        stringData: { OPENROUTER_API_KEY: openrouterApiKey },
      },
    });
  }
  if (imageRegistryPassword) {
    manifests.push({
      scope: 'image-registry',
      manifest: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: 'image-registry-creds', namespace },
        type: 'kubernetes.io/dockerconfigjson',
        data: { '.dockerconfigjson': Buffer.from(buildDockerConfigJson({
          registryUrl: secrets.imageRegistryUrl || 'ghcr.io',
          username: secrets.imageRegistryUsername || '',
          password: imageRegistryPassword,
        }), 'utf8').toString('base64') },
      },
    });
  }

  const scoped = manifests.filter((entry) => scopeHas(entry.scope));
  const withheldScopes = manifests.filter((entry) => !scopeHas(entry.scope)).map((entry) => entry.scope);
  const needsApplier = scoped.length > 0 && typeof applyManifest !== 'function';
  if (needsApplier) {
    throw new Error(
      `syncSubstrateSecrets: the guardrail spec grants ${scoped.map((e) => e.scope).join(', ')} ` +
      'to this atespace but no applyManifest seam is wired, so the credential-provider ' +
      'Secrets cannot be written. Secret CRUD is not an ateapi RPC. Either drop those ' +
      'scopes from spec.credentials.scopes, or run the agent from a workload that has a ' +
      'k8s client.',
    );
  }

  const synced = [];
  if (typeof applyManifest === 'function') {
    for (const { manifest } of scoped) {
      await applyManifest(manifest);
      synced.push(manifest.metadata.name);
    }
  }

  // The provider's own gate, listed as data rather than applied: an entry in the
  // credential-provider namespace-policy ConfigMap, keyed by atespace. Whoever owns
  // the install owns this list, and a per-run apply that rewrites it would race every
  // other tenant for the same object.
  const grant = scoped.length > 0
    ? {
      helmValue: 'credentialProvider.namespacePolicies',
      configMap: CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP,
      key: CREDENTIAL_NAMESPACE_POLICY_KEY,
      entry: { atespace: resolvedAtespace, allowedNamespaces: [namespace] },
    }
    : null;
  let grantApplied = false;
  if (grant && typeof grantCredentialRead === 'function') {
    await grantCredentialRead(grant);
    grantApplied = true;
  }

  return {
    atespace: resolvedAtespace,
    namespace,
    credentialProvider: policy.credentialProvider,
    syncedSecrets: synced,
    grant,
    grantApplied,
    // Present in settings, not granted by the spec: named so a caller can say why
    // an actor has no GitHub token rather than leaving that to be inferred.
    withheld: withheldScopes,
    scopes: { github: scopeHas('github'), openrouter: scopeHas('openrouter'), 'image-registry': scopeHas('image-registry') },
    state: fingerprintOnly(secrets),
    applied: typeof applyManifest === 'function',
  };
}

/**
 * POST/stream the planning prompt to the actor over the atenet-router ingress.
 * The router forwards by the `ate-target-actor: <atespace>/<actor>` header; we
 * present a short-lived actor JWT. The actor must serve an HTTP run route
 * (planner image: POST /internal/plan/run) on its served port.
 */
async function dispatchActorPrompt({
  ingressUrl,
  atespace,
  actorName,
  actorJwt,
  prompt,
  organizationId,
  projectId,
  projectName,
  llm,
  guardrailSpec,
  runtime,
  agentRuntime,
  workflowPattern,
  workflow,
  stage,
  settings,
  traceContext = {},
  fetchImpl = globalThis.fetch,
  timeoutMs,
} = {}) {
  const url = substrate.resolveSubstrateIngressUrl(ingressUrl);
  if (!url) throw new Error('substrateIngressUrl is not configured (atenet-router data-plane URL).');
  if (!actorJwt) throw new Error('actor JWT required to dispatch to the substrate router.');

  const effectiveTimeout = timeoutMs || CONFIG?.SUBSTRATE?.timeoutMs || 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const res = await fetchImpl(`${url}/internal/plan/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'ate-target-actor': `${atespace}/${actorName}`,
        authorization: `Bearer ${actorJwt}`,
        ...(traceContext.runId ? { 'x-aifleet-run-id': String(traceContext.runId) } : {}),
        ...(organizationId ? { 'x-aifleet-org-id': String(organizationId) } : {}),
        // One trace across the process boundary: the actor's harness span is a
        // child of the caller's, so a run is readable as a single trace instead
        // of two unrelated ones.
        ...(traceContext.traceparent ? { traceparent: String(traceContext.traceparent) } : {}),
      },
      // The actor has no settings store — everything the in-process
      // executeAgentRuntime call needs must ride on the request body. No raw
      // credentials are sent; the actor's outbound calls hit the egress proxy
      // with the sentinel and the gateway injects.
      body: JSON.stringify({
        prompt,
        organizationId,
        projectId,
        projectName,
        llm,
        guardrailSpec,
        runtime,
        agentRuntime,
        workflowPattern,
        workflow,
        stage,
        settings,
        runId: traceContext.runId,
        // The attribution dimensions, already reduced to a flat string-only shape by
        // agent/run-context.js `toWire()` (shared-core cannot import from shared, so
        // the caller serializes and this module only forwards). A body that carries
        // them lets the actor's own trace name the tenant and the session; a body that
        // does not — an un-upgraded actor image — still runs, it just reports less.
        ...(traceContext.runContext && typeof traceContext.runContext === 'object'
          ? { runContext: traceContext.runContext }
          : {}),
        // The person, for the trace only. Metering stays here (see recordUsage below),
        // so this is the same value this pod already holds and writes to the ledger.
        ...(traceContext.userId ? { userId: String(traceContext.userId).slice(0, 200) } : {}),
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Substrate actor dispatch failed (${res.status}): ${text.slice(0, 500)}`);
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { finalText: text }; }
    return {
      finalText: parsed.finalText ?? parsed.text ?? text,
      messages: Array.isArray(parsed.messages) ? parsed.messages : [{ role: 'assistant', content: parsed.finalText ?? text }],
      model: parsed.model || null,
      usage: parsed.usage || null,
      costUsd: parsed.costUsd ?? null,
      traceId: parsed.traceId || null,
      raw: parsed,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parses the subject ateapi mints for an actor: `actor/<atespace>/<name>`. Returns
 * null for any other shape. Deliberately rejects the sibling kind
 * `worker-for-actor/<atespace>/<name>` as well: that is the credential provider's
 * identity for the snapshot/object exchange, and it must not authenticate a plan run.
 */
function parseActorSubject(sub) {
  const parts = String(sub).split('/');
  if (parts.length !== 3 || parts[0] !== 'actor') return null;
  const atespace = parts[1];
  const name = parts[2];
  if (!atespace || !name) return null;
  return { atespace, name };
}

/**
 * Verify a Substrate-issued actor JWT against the ate-idp-server JWKS. `getJwks`
 * is injected (cached by the caller) so this stays testable and offline-capable.
 * Every rejection path is fail-closed: a token is accepted ONLY after a signature
 * has actually been checked against a key. Returns { valid, claims, actor, reason }.
 */
async function verifyActorJwt(token, { audience, issuer, service = 'ate-idp-server', getJwks } = {}) {
  if (!token || typeof token !== 'string' || token.split('.').length !== 3) {
    return { valid: false, reason: 'malformed_jwt' };
  }
  const [h, p, sig] = token.split('.');
  const decodeSeg = (seg) => JSON.parse(Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  let header, claims;
  try { header = decodeSeg(h); claims = decodeSeg(p); } catch { return { valid: false, reason: 'malformed_jwt' }; }

  const now = Math.floor(Date.now() / 1000);
  // exp is required, not merely checked-when-present: ate-idp mints these short-lived,
  // so a token with no expiry did not come from it. Without this, "no signature
  // requirement" and "no expiry requirement" are the same forged-token shape.
  if (typeof claims.exp !== 'number') return { valid: false, claims, reason: 'exp_required' };
  if (claims.exp < now) return { valid: false, claims, reason: 'expired' };
  // Small tolerance for clock drift between the cluster and this pod — but only
  // drift, so a token minted an hour from now is still a rejection.
  if (typeof claims.nbf === 'number' && claims.nbf > now + CLOCK_SKEW_S) return { valid: false, claims, reason: 'not_yet_valid' };
  if (typeof claims.iat === 'number' && claims.iat > now + CLOCK_SKEW_S) return { valid: false, claims, reason: 'issued_in_future' };
  if (audience) {
    const aud = claims.aud == null ? [] : (Array.isArray(claims.aud) ? claims.aud : [claims.aud]);
    if (!aud.includes(audience)) return { valid: false, claims, reason: 'audience_mismatch' };
  }
  if (issuer && claims.iss !== issuer) return { valid: false, claims, reason: 'issuer_mismatch' };
  // sub is the only thing naming WHO is calling, and the caller logs it as the audit
  // identity. A present-but-hollow sub must not be treated as "nothing to check".
  if (typeof claims.sub !== 'string' || !claims.sub) return { valid: false, claims, reason: 'sub_required' };
  // This used to require sub to start with `spiffe://<trustDomain>/`, defaulting to
  // cluster.local. Nothing ateapi ever mints that shape, so the row could only ever
  // fail: cmd/ateapi/internal/controlapi/actor.go:592 signs
  // `${KindActor.SubjectPrefix()}/<atespace>/<name>` = `actor/<atespace>/<name>` (same
  // at v1.0.0 and v1.0.1), and the cluster's SPIFFE domain belongs to the *platform*
  // Pod certificates — installdefaults.AteletTrustDomain is what
  // --ingress-allowed-spiffe-ids names, and internal/resources/spiffe.go gives actors
  // `substrate-actor.local` in their certificate URI SAN. Neither appears in this
  // token, so the domain was a check that could not pass and a name for a value no
  // operator was ever asked to choose. What this token does carry is `iss`, so that is
  // what the deployment declares (SUBSTRATE_ACTOR_JWT_ISSUER).
  const actor = parseActorSubject(claims.sub);
  if (!actor) return { valid: false, claims, reason: 'actor_subject_unexpected' };

  if (typeof getJwks !== 'function') return { valid: false, claims, reason: 'jwks_unavailable' };
  // A getJwks failure propagates rather than becoming a `valid: false`: the route
  // turns it into 503, which says "our config is broken" instead of blaming the
  // caller for a fault they cannot fix.
  const jwks = await getJwks({ service });
  const keys = (jwks && Array.isArray(jwks.keys)) ? jwks.keys : [];
  // This is the fail-open this function used to have: an empty key set — which the
  // JWKS cache produced for any 200-without-`keys` response until substrate-jwks.js
  // started refusing one — skipped verification entirely and returned valid:true.
  if (!keys.length) return { valid: false, claims, reason: 'no_jwks_keys' };
  const candidates = header.kid ? keys.filter((k) => k && k.kid === header.kid) : keys;
  // No `|| keys[0]` fallback: verifying an unknown kid against an arbitrary key
  // turns a rotated-key incident into "some key happened to match".
  if (!candidates.length) return { valid: false, claims, reason: 'unknown_kid' };

  const alg = String(header.alg || '');
  // Node's OpenSSL names differ from JWS: RS256 -> RSA-SHA256. Pinning the RS* set
  // is also what makes alg:none and an HMAC-signed confusion token unreachable —
  // a missing alg is a rejection, not a default.
  const rsMatch = /^RS(256|384|512)$/.exec(alg);
  if (!rsMatch) return { valid: false, claims, reason: `unsupported_alg:${alg || 'missing'}` };
  let signature;
  try { signature = Buffer.from(sig.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
  catch { return { valid: false, claims, reason: 'malformed_signature' }; }

  const { createPublicKey } = require('node:crypto');
  for (const jwk of candidates) {
    let ok = false;
    try {
      const pub = createPublicKey({ key: jwk, format: 'jwk' });
      const verifier = crypto.createVerify(`RSA-SHA${rsMatch[1]}`);
      verifier.update(`${h}.${p}`);
      ok = verifier.verify(pub, signature);
    } catch {
      ok = false; // an unloadable key (e.g. non-RSA) never trusts the token; try the next kid match
    }
    if (ok) return { valid: true, claims, actor };
  }
  return { valid: false, claims, reason: 'signature_invalid' };
}

/**
 * Run the planning stage on a per-run ephemeral Substrate actor.
 * Lifecycle: ensure atespace → ensure ActorTemplate → sync secrets → create actor
 * → egress policy (from guardrail spec) → mint JWT → dispatch → suspend+delete.
 */
async function runPlanningOnSubstrate({
  organizationId,
  projectId,
  projectName,
  userId = null,
  userEmail = null,
  prompt,
  guardrailSpec,
  secrets = {},
  substrateApiToken = '',
  llm,
  runtime,
  agentRuntime,
  workflowPattern,
  workflow,
  stage,
  settings,
  providerSource = null,
  traceContext = {},
  transport,
  applyManifest,
  fetchImpl,
  fetchSecrets,
  recordUsage = (...args) => require('../billing/usage').recordUsage(...args),
  actorSessionMonitor = monitorActorSession,
  actorMetrics,
  now = Date.now,
  onStep = () => {},
} = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('runPlanningOnSubstrate: prompt is required');
  const atespace = substrate.resolveSubstrateAtespace({ organizationId, projectId });
  // Resolved once per run and handed to every RPC through `opts`: the ateapi
  // bearer is an hourly-rotating projected service-account token, so it must be
  // fetched fresh for this run (never memoised at module load or across orgs).
  const token = substrateApiToken || (await substrate.resolveSubstrateApiToken({
    organizationId,
    projectId,
    fetchSecrets,
  }));
  const opts = { transport, token, url: substrate.resolveSubstrateUrl(settings && settings.substrateUrl) };

  onStep('Substrate: syncing managed credentials to the credential-provider (outside the actor)…');
  // Before any cluster write: a grant this workload cannot apply is a
  // configuration error, and finding out after ensureAtespace + ActorTemplate
  // landed leaves a half-provisioned tenant for a run that never started.
  const credSync = await syncSubstrateSecrets({ organizationId, atespace, secrets, guardrailSpec, applyManifest });

  onStep(`Substrate: ensuring atespace '${atespace}'…`);
  await substrate.ensureAtespace({ ...opts, atespace });

  onStep('Substrate: ensuring planner ActorTemplate…');
  await substrate.upsertActorTemplate({ ...opts, atespace, organizationId, projectId });

  onStep('Substrate: creating ephemeral actor…');
  const actor = await substrate.createEphemeralActor({ ...opts, atespace, projectId, runId: traceContext.runId });
  const actorName = actor.metadata.name;
  const startedAt = now();
  let sessionMonitor;

  try {
    try {
      sessionMonitor = actorSessionMonitor({
        agentId: actorName, atespace, orgId: organizationId || require('../billing/org-context').resolveOrgId(),
        projectId, userId, userEmail, runId: traceContext.runId,
        tier: tierFor(TIERS[DEFAULT_TIER]), hourlyRateTokenCredits: 0, startedAt,
      }, { now, metrics: actorMetrics || createActorMetrics() });
    } catch {
      log.error('actor_session_start_failed', { actorName });
    }
    onStep('Substrate: applying per-actor egress policy from the shared guardrail spec…');
    await substrate.createActorEgressPolicy({ ...opts, atespace, name: actorName, guardrailSpec });

    onStep('Substrate: waiting for actor RUNNING…');
    let status = await substrate.getActorStatus({ ...opts, atespace, name: actorName });
    let waited = 0;
    const ttlMs = CONFIG?.SUBSTRATE?.actorTtlMs || 120_000;
    while (status && status.status.state !== 'RUNNING' && waited < ttlMs) {
      if (status.status.state === 'SUSPENDED') { await substrate.resumeActor({ ...opts, atespace, name: actorName }); }
      await new Promise((r) => setTimeout(r, 1000));
      waited += 1000;
      status = await substrate.getActorStatus({ ...opts, atespace, name: actorName });
    }

    onStep('Substrate: minting actor identity JWT…');
    const { tokenPresent } = await substrate.mintActorJwt({
      ...opts, atespace, name: actorName, audiences: [actorJwtAudience()],
    });
    // The minted JWT is returned to the router-side gateway for injection; here we
    // pass the actual token to the dispatcher. Re-mint to obtain the raw token in a
    // real deployment; for the data plane we only need it present + valid.
    void tokenPresent;
    const actorJwt = await mintRawActorJwt({ opts, atespace, name: actorName });

    onStep('Substrate: dispatching planning prompt to the actor…');
    const result = await dispatchActorPrompt({
      ingressUrl: substrate.resolveSubstrateIngressUrl(),
      atespace,
      actorName,
      actorJwt,
      prompt,
      organizationId,
      projectId,
      projectName,
      llm,
      guardrailSpec,
      runtime,
      agentRuntime,
      workflowPattern,
      workflow,
      stage,
      settings,
      traceContext: { ...traceContext, organizationId, userId: userId || '' },
      fetchImpl,
    });

    // Meter the run HERE, not in the actor. The ActorTemplate creates the
    // container with no env at all, so an in-actor recordUsage would land in the
    // actor's ephemeral local store and vanish with it — a run that consumed
    // real tokens and reported nothing. This pod owns the tenant store and the
    // org context, so it is the one authoritative writer.
    const usageRecord = recordUsage({
      orgId: organizationId || null,
      projectId: projectId || null,
      projectName: projectName || null,
      userId,
      userEmail,
      runId: traceContext.runId || null,
      traceId: result.traceId || null,
      source: 'substrate-plan',
      providerSource,
    }, { usage: result.usage, costUsd: result.costUsd }, llm || {});

    return {
      finalText: result.finalText,
      messages: result.messages,
      model: result.model || (llm && llm.model) || null,
      usage: result.usage || null,
      costUsd: result.costUsd ?? null,
      traceId: result.traceId || null,
      billingSource: usageRecord && usageRecord.billingSource || null,
      traced: { substrate: { atespace, actorName, credentialSync: credSync.state, egress: true } },
      substrate: { atespace, actorName, credentialSync: credSync },
    };
  } finally {
    sessionMonitor?.stop();
    // Per-run ephemeral: always suspend then delete so no idle actor lingers.
    onStep('Substrate: tearing down ephemeral actor…');
    try { await substrate.suspendActor({ ...opts, atespace, name: actorName }); } catch { /* best-effort */ }
    try { await substrate.deleteActor({ ...opts, atespace, name: actorName }); } catch { /* best-effort */ }
  }
}

/**
 * The audience an actor JWT is minted for, and the one the actor's run route verifies.
 * It is a deployment declaration (SUBSTRATE_ACTOR_JWT_AUDIENCE) rather than a literal
 * repeated on both sides: two independent defaults spelled 'substrate-router' is what
 * let one minted token authenticate at every consumer that happened to know the word.
 * The fallback is the router's own name, for a deployment that has no actor callback
 * at all - substrate-actor.js refuses to mount in actor mode without the declaration.
 */
function actorJwtAudience() {
  return CONFIG?.SUBSTRATE?.actorJwtAudience || 'substrate-router';
}

// Mint the raw actor JWT for the data plane (separated so tests can stub).
async function mintRawActorJwt({ opts, atespace, name }) {
  const reqBuf = Buffer.concat([
    require('./grpc-wire').pbMessage(1, substrate.encodeObjectRef({ atespace, name })),
    require('./grpc-wire').pbString(2, actorJwtAudience()),
    require('./grpc-wire').pbVarint(3, 120),
  ]);
  const res = await substrate.grpcCall('MintActorJwt', reqBuf, opts);
  if (res.status !== substrate.GRPC_OK) throw new Error(`MintActorJwt failed (${res.status}): ${res.message}`);
  const { decodeFields, getString } = require('./grpc-wire');
  return getString(decodeFields(res.firstFrame), 1);
}

module.exports = {
  syncSubstrateSecrets,
  dispatchActorPrompt,
  verifyActorJwt,
  parseActorSubject,
  runPlanningOnSubstrate,
  fingerprintOnly,
  CREDENTIAL_NAMESPACE_POLICY_CONFIGMAP,
  CREDENTIAL_NAMESPACE_POLICY_KEY,
  REDACTED,
};
