import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../auth/plugin.ts';
import { assertMember, orgsForUser } from '../db/users.ts';
import { addMember, createOrg, findOrgById, orgNameTaken, setOrgStatus } from '../db/orgs.ts';
import { normalizeAgentSelection } from '@fleet-local/shared';
import { listProjects } from '../db/projects.ts';
import { listSessions } from '../db/sessions.ts';
import { loadOffboardStates, loadStates } from '../db/onboarding.ts';
import { isOnboarding, runOrgOnboarding } from '../onboarding/run.ts';
import { rewireTenantOpenRouter } from '../onboarding/rewire.ts';
import { isOffboarding, runOrgOffboarding } from '../offboarding/run.ts';
import { assertOwner, canTransition, type OrgStatus } from '../lifecycle.ts';
import { reconcile } from '../costs/reconcile.ts';
import { defaultWindow } from '../costs/flexprice.ts';
import { langfuse } from '../clients/langfuse.ts';
import { config } from '../config.ts';
import { getJson, listJson, patchSecret } from '../clients/k8s.ts';
import { consume as consumeShare } from '../clients/secretShare.ts';

function sseHeaders(): Record<string, string> {
  return { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
}

async function orgContext(request: FastifyRequest, orgId: string) {
  const user = request.fleetUser!;
  await assertMember(orgId, user.id);
  const org = await findOrgById(orgId);
  if (!org) {
    const err = new Error('organisation not found') as Error & { statusCode: number };
    err.statusCode = 404;
    throw err;
  }
  return { user, org };
}

function refused(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

// --- secure-token collection (app.fleet.dev → secrets.archagentix.com) ---

const CREDENTIAL_PROVIDERS = {
  qoder: () => config.qoderCredentialSecretKey,
  openrouter: () => config.openrouterCredentialSecretKey,
} as const;
type CredentialProvider = keyof typeof CREDENTIAL_PROVIDERS;

interface OrgSecretRef {
  name: string;
  namespace: string;
}

// Every per-org LiteLLM Secret (the onboarding `key.ts` objects, one per project)
// carries the org label, so it doubles as the inventory of where a BYOK credential
// must be written — the same read the qoder rotation loop uses, scoped to one org.
async function orgTenantSecrets(orgId: string): Promise<OrgSecretRef[]> {
  const found = await listJson<{ metadata?: { name?: string; namespace?: string } }>(
    'secrets',
    `fleet.local/org-id=${orgId}`,
  );
  return found
    .map((s) => ({ name: s.metadata?.name ?? '', namespace: s.metadata?.namespace ?? '' }))
    .filter((s) => s.name !== '' && s.namespace !== '');
}

// What a gateway can actually substitute for each provider. This is NOT the stored
// key name: the qoder PAT is read only by the BFF's rotation loop, and what reaches
// the vendor is the derived job token beside it.
const CREDENTIAL_SUBSTITUTED_KEY = {
  qoder: () => config.qoderApiKeyEnv,
  openrouter: () => config.openrouterCredentialSecretKey,
} as const;

// Is anything READing this org's credential? `credentialSource` answers only whether
// a byte was written, and a stored-but-unreferenced key does nothing: the sole reader
// a BYOK credential can have is the EgressPolicy that substitutes it at the gateway.
// Reading the policy (label-matched, so it needs no name derivation) is the honest
// answer to the Credentials tab's "in use" claim.
async function credentialWired(provider: CredentialProvider, orgId: string): Promise<boolean> {
  const key = CREDENTIAL_SUBSTITUTED_KEY[provider]();
  const policies = await listJson<{ spec?: { destinations?: { authentication?: { secretKeyRef?: { key?: string } } }[] } }>(
    'egresspolicies.api.kagent.dev',
    `fleet.local/org-id=${orgId}`,
  );
  return policies.some((p) => p.spec?.destinations?.some((d) => d.authentication?.secretKeyRef?.key === key));
}

// The credential is in effect from the org's own Secret (BYOK) if ANY project
// Secret carries the key; otherwise from the shared platform Secret; otherwise not
// configured. Only presence is reported — a value is never read back to a browser.
async function credentialSource(provider: CredentialProvider, orgId: string): Promise<'tenant' | 'platform' | 'none'> {
  const key = CREDENTIAL_PROVIDERS[provider]();
  const secrets = await orgTenantSecrets(orgId);
  for (const ref of secrets) {
    const secret = await getJson<{ data?: Record<string, string> }>('secret', ref.name, ref.namespace);
    if (secret?.data?.[key]) return 'tenant';
  }
  const shared = await getJson<{ data?: Record<string, string> }>(
    'secret',
    config.platformSecretName,
    config.platformSecretNamespace,
  );
  if (shared?.data?.[key]) return 'platform';
  return 'none';
}

export async function orgRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/orgs', { preHandler: requireAuth }, async (request) => {
    return { orgs: await orgsForUser(request.fleetUser!.id) };
  });

  app.post('/api/orgs', { preHandler: requireAuth }, async (request, reply) => {
    const body = (request.body ?? {}) as { name?: string; dedicatedPool?: boolean; agents?: string[] };
    if (!body.name?.trim()) return refused(reply, 400, 'name is required');
    const dedicatedPool = body.dedicatedPool === true;
    // The create dialog's agent list is fixed in the SPA while the catalog is configured
    // per deployment (FLEET_MODELS plus a BYO row only when its image is set). Validating
    // here is what turns that drift into one loud 400 instead of an org silently missing
    // the agent the operator ticked.
    let agentIds: string[] = [];
    if (body.agents !== undefined) {
      if (!Array.isArray(body.agents)) return refused(reply, 400, 'agents must be a list of catalog ids');
      const selection = normalizeAgentSelection(body.agents, config.modelCatalog);
      if (selection.unknown.length > 0) {
        return refused(
          reply,
          400,
          `this cluster has no agent named ${selection.unknown.join(', ')} — it offers ${config.modelCatalog.map((m) => m.id).join(', ')}`,
        );
      }
      agentIds = selection.ids;
    }
    // Nothing user-typed names a cluster object any more — the id is a uuid the DB mints
    // — so a double submit cannot be caught by a slug conflict. The name is what a
    // second click collides on, and it is the only thing the operator recognises.
    if (await orgNameTaken(body.name)) {
      return refused(reply, 409, `an organisation named "${body.name}" already exists`);
    }
    // Fail before writing the row: a shared-mode org with no tenant-common would create
    // an org that fails three steps into onboarding, leaving a row, a member and a
    // Flexprice customer behind for a cluster that was never set up. getJson swallows a
    // transient API error as "absent", so the wording covers both — either way the
    // operator's next action is the same.
    if (!dedicatedPool && !(await getJson('namespace', config.sharedNamespace))) {
      return refused(
        reply,
        409,
        `the shared tenant namespace "${config.sharedNamespace}" is not readable from the control plane — ` +
          'run scripts/setup/s07b-shared-tenant.sh (or create the organisation with a dedicated worker pool)',
      );
    }
    const org = await createOrg(body.name.trim(), dedicatedPool, agentIds);
    await addMember(org.id, request.fleetUser!.id, 'owner');
    return reply.code(201).send({ org });
  });

  // Disable / re-enable. A pure status write: no infrastructure is touched, which is
  // what makes the way back need no re-onboarding.
  app.patch('/api/orgs/:orgId/status', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);
    const body = (request.body ?? {}) as { status?: OrgStatus };
    if (body.status !== 'active' && body.status !== 'disabled') {
      return refused(reply, 400, 'status must be "active" or "disabled"');
    }
    if (!canTransition(org.status, body.status)) {
      return refused(reply, 409, `an organisation that is ${org.status} cannot become ${body.status}`);
    }
    const updated = await setOrgStatus(orgId, [org.status], body.status);
    if (!updated) return refused(reply, 409, 'the organisation changed underneath this request — reload');
    return { org: updated };
  });

  app.get('/api/orgs/:orgId/onboard', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    await orgContext(request, orgId);
    return { states: await loadStates(orgId) };
  });

  // Live onboarding: stream each step transition, then a terminal done/error event.
  app.post('/api/orgs/:orgId/onboard', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    if (org.status === 'offboarding') {
      return refused(reply, 409, 'this organisation is being removed; onboarding is closed');
    }
    if (isOnboarding(orgId)) {
      return refused(reply, 409, 'an onboarding run is already in progress for this organisation');
    }
    reply.hijack();
    reply.raw.writeHead(200, sseHeaders());
    const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    try {
      const { states, complete } = await runOrgOnboarding(
        {
          orgId,
          orgSlug: org.slug,
          orgName: org.name,
          dedicatedPool: org.dedicated_pool,
          agentIds: org.agent_ids,
          userId: user.id,
          userEmail: user.email,
        },
        ({ state }) => send('step', state),
      );
      send('done', { complete, states });
    } catch (err) {
      send('error', { message: err instanceof Error ? err.message : String(err) });
    } finally {
      reply.raw.end();
    }
  });

  app.get('/api/orgs/:orgId/offboard', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    const { org } = await orgContext(request, orgId);
    return { status: org.status, states: await loadOffboardStates(orgId) };
  });

  // Live offboarding, streamed exactly like onboarding: one event per step
  // transition, then done/error. Durable state makes a re-POST a resume.
  app.post('/api/orgs/:orgId/offboard', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);

    // The status flip happens BEFORE the stream head, so a client that connects,
    // receives nothing and dies still leaves an org the agent gate refuses.
    if (org.status === 'active' || org.status === 'disabled') {
      if (!(await setOrgStatus(orgId, [org.status], 'offboarding'))) {
        return refused(reply, 409, 'the organisation changed underneath this request — reload');
      }
    } else if (org.status === 'deleted') {
      return refused(reply, 410, 'this organisation is already deleted');
    } else if (isOffboarding(orgId)) {
      return refused(reply, 409, 'an offboarding run is already in progress for this organisation');
    }

    reply.hijack();
    reply.raw.writeHead(200, sseHeaders());
    const send = (event: string, data: unknown) => {
      // The machine must outrun the browser. A closed tab is not a reason to leave a
      // namespace, a worker pool or a virtual key behind, so a dead socket is dropped
      // silently rather than thrown into the run.
      if (reply.raw.writableEnded || reply.raw.destroyed) return;
      try {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* the client is gone; the teardown continues */
      }
    };
    try {
      const { states, complete } = await runOrgOffboarding(
        {
          orgId,
          orgSlug: org.slug,
          orgName: org.name,
          dedicatedPool: org.dedicated_pool,
          agentIds: org.agent_ids,
          userId: user.id,
          userEmail: user.email,
        },
        ({ state }) => send('step', state),
      );
      // An incomplete run leaves the org in offboarding: still gated, still visible
      // to its owner, and the next POST resumes at the first step that did not finish.
      send('done', { complete, states });
    } catch (err) {
      send('error', { message: err instanceof Error ? err.message : String(err) });
    } finally {
      reply.raw.end();
    }
  });

  app.get('/api/orgs/:orgId/projects', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    await orgContext(request, orgId);
    return { projects: await listProjects(orgId) };
  });

  app.get('/api/orgs/:orgId/sessions', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    await orgContext(request, orgId);
    const { projectId } = request.query as { projectId?: string };
    return { sessions: await listSessions(orgId, projectId) };
  });

  app.get('/api/orgs/:orgId/costs', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    await orgContext(request, orgId);
    const { days } = request.query as { days?: string };
    const window = defaultWindow(days ? Number(days) : 30);
    const projects = await listProjects(orgId);
    const states = await loadStates(orgId);
    const walletId = states.flexprice?.result?.walletId as string | undefined;
    return reconcile(orgId, projects.map((p) => p.id), { window, walletId });
  });

  app.get('/api/orgs/:orgId/traces', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    const { user } = await orgContext(request, orgId);
    const { sessionId } = request.query as { sessionId?: string };
    const res = await langfuse.traces({ sessionId, userId: user.email });
    return { traces: res.data ?? [] };
  });

  // Owner-only credential status. Masked: {provider → source, wired}, never the
  // value or a derived hint. `source` is where the bytes live; `wired` is whether a
  // gateway rule reads them — the two are not the same thing, and only `wired` means
  // the org's own credential is on the model call path.
  app.get('/api/orgs/:orgId/secure-credential', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    const { user } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);
    const providers = Object.keys(CREDENTIAL_PROVIDERS) as CredentialProvider[];
    const credentials = await Promise.all(
      providers.map(async (provider) => ({
        provider,
        source: await credentialSource(provider, orgId),
        wired: await credentialWired(provider, orgId),
      })),
    );
    return { credentials };
  });

  // Owner-only secure collection. The browser encrypts a one-time share at
  // secrets.archagentix.com and hands back {shareId, keyMaterial} over postMessage;
  // here we read + decrypt + burn that single share and write the recovered value
  // into the org's own tenant Secret(s), which override the shared platform key.
  app.post('/api/orgs/:orgId/secure-credential', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);

    const body = (request.body ?? {}) as { provider?: string; shareId?: string; keyMaterial?: string };
    const provider = body.provider as CredentialProvider;
    if (!CREDENTIAL_PROVIDERS[provider]) return refused(reply, 400, 'provider must be "qoder" or "openrouter"');
    if (!body.shareId || !body.keyMaterial) return refused(reply, 400, 'shareId and keyMaterial are required');

    const secrets = await orgTenantSecrets(orgId);
    if (secrets.length === 0) {
      return refused(reply, 409, 'onboard the organisation first — there is no tenant Secret to store the credential in');
    }

    let plaintext: string;
    try {
      plaintext = await consumeShare(body.shareId, body.keyMaterial);
    } catch (err) {
      // consumeShare messages are value-free by construction (dead link, wrong key,
      // passphrase-protected, oversize); surfacing them cannot leak the secret.
      return refused(reply, 422, err instanceof Error ? err.message : String(err));
    }

    // Trim is load-bearing, not hygiene: the value becomes `Authorization: Bearer <key>`
    // at the gateway, and a pasted trailing newline is a control character inside a
    // header — aiohttp rejects the whole request ("Forbidden control character detected
    // in headers"), which reads as a bad key rather than a bad paste. T-24.
    const key = CREDENTIAL_PROVIDERS[provider]();
    const trimmed = plaintext.trim();
    if (trimmed === '') return refused(reply, 422, 'the collected value is empty or whitespace only');
    const value = Buffer.from(trimmed, 'utf8').toString('base64');
    try {
      // patchSecret writes data via a 0600 temp file, so the value never enters
      // argv or a log line; it also merge-patches, leaving the LiteLLM `key` intact.
      for (const ref of secrets) await patchSecret(ref.name, ref.namespace, { data: { [key]: value } });
    } catch (err) {
      return refused(reply, 502, `the app accepted the key but could not store it in the cluster: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Storing a key does not put it on the call path — a render must create the
    // substitution rule. An org that already has a tenant release gets that render here,
    // best-effort: an owner who pastes a key should not have to know that the reader of it
    // is an EgressPolicy. Whatever the outcome, the answer stays the cluster's own —
    // `wired` is read back from the policies, never taken from the rewire's claim.
    if (provider === 'openrouter') {
      try {
        const projects = await listProjects(orgId);
        const outcome = await rewireTenantOpenRouter({
          orgId,
          orgSlug: org.slug,
          dedicatedPool: org.dedicated_pool,
          agentIds: org.agent_ids,
          projects: projects.map((p) => ({ projectId: p.id, projectSlug: p.slug, agentNamespace: p.agent_namespace })),
        });
        if (outcome.status !== 'wired') {
          app.log.warn({ orgId, rewire: outcome.status, reason: outcome.reason }, 'openrouter credential stored without a wiring render');
        }
      } catch (err) {
        app.log.warn({ orgId, err }, 'openrouter credential rewire raised');
      }
    }
    return { provider, configured: true, source: 'tenant', wired: await credentialWired(provider, orgId) };
  });
}