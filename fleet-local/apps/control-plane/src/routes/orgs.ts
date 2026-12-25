import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireAuth } from '../auth/plugin.ts';
import { assertMember, orgsForUser } from '../db/users.ts';
import { addMember, createOrg, findOrgById, orgNameTaken, setOrgOnboardConfig, setOrgStatus, type OrgRow } from '../db/orgs.ts';
import {
  applyModelConfig,
  byokProvidersForRows,
  defaultSetupPluginIds,
  deriveCatalogSelection,
  EGRESS_PROFILES,
  HARNESS_RUNTIMES,
  MODEL_CONFIG_OPTIONS,
  normalizeAgentSelection,
  PLUGIN_CATALOG,
  resolveOnboardConfig,
  selectCatalog,
  SYSTEM_MESSAGE_PRESETS,
  type HarnessSetupAnswer,
  type OrgOnboardConfig,
} from '@fleet-local/shared';
import { listProjects } from '../db/projects.ts';
import { listSessions } from '../db/sessions.ts';
import { loadOffboardStates, loadStates } from '../db/onboarding.ts';
import { isOnboarding, runOrgOnboarding } from '../onboarding/run.ts';
import { toYaml } from '../onboarding/to-yaml.ts';
import { renderTenantValues } from '../tools/render-tenant-values.ts';
import { renderTenantManifests } from '../onboarding/render-manifests.ts';
import { discoverInstalledModels } from '../onboarding/availability.ts';
import { tenantNaming } from '../tenant-naming.ts';
import { sharedTenantStatus } from '../onboarding/sharedTenant.ts';
import { parseLastEventId, tailOnboarding, type TailEvent } from '../onboarding/tail.ts';
import { isOnboardBusy } from '../queue/onboard-lease.ts';
import { byokStatus, hasManagementKey, isOpenRouterWired, wireOpenRouter } from '../onboarding/byok.ts';
import { isOffboarding, runOrgOffboarding } from '../offboarding/run.ts';
import { assertOwner, canTransition, type OrgStatus } from '../lifecycle.ts';
import { reconcile } from '../costs/reconcile.ts';
import { defaultWindow } from '../costs/flexprice.ts';
import { recentWindow, traces as langfuseTraces } from '../clients/langfuse.ts';
import { config } from '../config.ts';
import { getJson, listJson, patchSecret } from '../clients/k8s.ts';
import { consume as consumeShare } from '../clients/secretShare.ts';

function sseHeaders(): Record<string, string> {
  return { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
}

// One SSE writer for a hijacked reply. A dead socket is dropped rather than thrown, because the
// machine must outrun the browser: an unguarded `write` throws out of the step loop the moment the
// tab closes, which for onboarding meant a refresh during `namespace` abandoned a helm install
// halfway and left the org holding a lease nobody would ever release.
function sseWriter(reply: FastifyReply) {
  return (event: string, data: unknown, id?: string) => {
    if (reply.raw.writableEnded || reply.raw.destroyed) return;
    try {
      reply.raw.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* the client is gone; the run is not */
    }
  };
}

// Did the browser go away? `close` also fires after a clean end, so it is only a disconnect when
// the reply never finished.
function closeWatcher(reply: FastifyReply): () => boolean {
  let gone = false;
  reply.raw.once('close', () => {
    if (!reply.raw.writableEnded) gone = true;
  });
  return () => gone;
}

function forward(send: (event: string, data: unknown, id?: string) => void): (event: TailEvent) => void {
  return (event) => send(event.event, event.data, event.id);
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

// Which Secret key holds the provider's credential, for the providers that still live in a
// per-tenant Secret. OpenRouter is absent on purpose: its key lives in the LiteLLM proxy's own
// credential store, because a Secret key has no reader once the Actor dials LiteLLM — the router
// is the component that has to hold it, and it is the component that can.
const CREDENTIAL_PROVIDERS = {
  qoder: () => config.qoderCredentialSecretKey,
} as const;
// The tab's two providers, only one of which still keeps its credential in a Secret.
type CredentialProvider = keyof typeof CREDENTIAL_PROVIDERS | 'openrouter';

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
} as const;

// Is anything READing this org's credential? `credentialSource` answers only whether
// a byte was written, and a stored-but-unreferenced key does nothing. For qoder the
// reader is the EgressPolicy that substitutes it at the gateway (label-matched, so this
// needs no name derivation). For OpenRouter the reader is a proxy row: the deployment
// that carries the org's prefix names the credential, and nothing else ever consults it.
async function credentialWired(provider: CredentialProvider, orgId: string): Promise<boolean> {
  if (provider === 'openrouter') return isOpenRouterWired(orgId);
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
// 'tenant' means this org's own credential — whether it was pasted or minted into its own
// OpenRouter workspace is a separate answer (`mode` below) because only a minted key has a
// workspace and a hash for the platform to revoke.
async function credentialSource(provider: CredentialProvider, orgId: string): Promise<'tenant' | 'platform' | 'none'> {
  if (provider === 'openrouter') {
    return (await byokStatus({ orgId })).source === 'none' ? platformSource('OPENROUTER_API_KEY') : 'tenant';
  }
  const key = CREDENTIAL_PROVIDERS[provider]();
  const secrets = await orgTenantSecrets(orgId);
  for (const ref of secrets) {
    const secret = await getJson<{ data?: Record<string, string> }>('secret', ref.name, ref.namespace);
    if (secret?.data?.[key]) return 'tenant';
  }
  return platformSource(key);
}

// Does the shared platform Secret carry this key? That is the fallback the org's traffic is
// actually billed to when it has no credential of its own, so the status page can say
// "platform key" instead of "not configured".
async function platformSource(key: string): Promise<'platform' | 'none'> {
  const shared = await getJson<{ data?: Record<string, string> }>(
    'secret',
    config.platformSecretName,
    config.platformSecretNamespace,
  );
  return shared?.data?.[key] ? 'platform' : 'none';
}

export async function orgRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/orgs', { preHandler: requireAuth }, async (request) => {
    return { orgs: await orgsForUser(request.fleetUser!.id) };
  });

  // The New-org form's data, without an org: the deployment's live catalog collapsed into
  // runtimes × models, plus the two catalogs the form's other controls read. The dialog renders
  // these rows rather than carrying a fixed list of its own, so what a cluster can run has one
  // source — and why `plugins`/`systemPresets` are the SAME objects GET /api/orgs/:id/onboard/catalog
  // returns: the create form and the Harness tab cannot disagree about what an id means.
  app.get('/api/onboard/create-options', { preHandler: requireAuth }, async () => {
    return {
      rows: config.modelCatalog.map((m) => ({
        id: m.id,
        label: m.label,
        model: m.model,
        runtime: m.runtime ?? 'kagent',
        experimental: m.experimental === true,
        surfaces: m.surfaces ?? null,
        hitl: m.hitl ?? null,
        decisionHook: m.decisionHook === true,
      })),
      plugins: PLUGIN_CATALOG,
      systemPresets: SYSTEM_MESSAGE_PRESETS,
      // Which boxes are on before anyone touches them. The server decides, because the server
      // is what turns a tick into a catalog-row requirement — see defaultSetupPluginIds.
      defaultPluginIds: defaultSetupPluginIds(),
    };
  });

  app.post('/api/orgs', { preHandler: requireAuth }, async (request, reply) => {
    const body = (request.body ?? {}) as {
      name?: string;
      dedicatedPool?: boolean;
      agents?: string[];
      setup?: unknown;
    };
    if (!body.name?.trim()) return refused(reply, 400, 'name is required');
    // `setup` is the simplified create ask — {runtime, model, pluginIds, hitl, systemMessage}
    // — and the catalog row is DERIVED here, so nobody has to choose among the mapping-row
    // twins (qoder vs qoder-a2ui vs -mcp vs -decision) at creation. It lands as an ordinary
    // OrgOnboardConfig, which is exactly what makes the Harness tab the fine-tuning
    // surface afterwards: same field, richer form.
    let setupConfig: OrgOnboardConfig = {};
    let setupNotes: string[] = [];
    if (body.setup !== undefined) {
      if (body.agents !== undefined) return refused(reply, 400, 'send either agents or setup, not both');
      const s = body.setup as Partial<HarnessSetupAnswer>;
      if (!s || typeof s !== 'object' || !HARNESS_RUNTIMES.includes((s.runtime ?? '') as never)) {
        return refused(reply, 400, `setup.runtime must be one of ${HARNESS_RUNTIMES.join(', ')}`);
      }
      if (!Array.isArray(s.pluginIds)) return refused(reply, 400, 'setup.pluginIds must be a list');
      try {
        const derived = deriveCatalogSelection(config.modelCatalog, {
          runtime: s.runtime!,
          model: typeof s.model === 'string' ? s.model : '',
          pluginIds: s.pluginIds as string[],
          ...(typeof s.hitl === 'boolean' ? { hitl: s.hitl } : {}),
          ...(typeof s.systemMessage === 'string' ? { systemMessage: s.systemMessage } : {}),
        });
        setupConfig = derived.config;
        setupNotes = derived.notes;
        // Defense in depth: the derived document must pass the same validator the PUT
        // route holds every saved config to.
        setupConfig = resolveOnboardConfig(setupConfig);
      } catch (err) {
        return refused(reply, 400, err instanceof Error ? err.message : String(err));
      }
    }
    // `agents` is the callers that predate `setup` — scripts/tenant-onboarding.py and an
    // operator's curl — and the list they send is fixed text while the catalog is configured
    // per deployment (FLEET_MODELS plus a BYO row only when its image is set). Validating
    // here is what turns that drift into one loud 400 instead of an org silently missing
    // the agent the caller asked for. The dialog cannot drift: it renders what
    // GET /api/onboard/create-options reports from the same catalog.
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
    // A setup answer's row must exist in the org restriction too: normalizeAgentSelection
    // keeps the full-coverage-as-empty semantics, so a one-row setup stores that id.
    if (setupConfig.agentIds?.length) agentIds = normalizeAgentSelection(setupConfig.agentIds, config.modelCatalog).ids;
    // Nothing user-typed names a cluster object any more — the id is a uuid the DB mints
    // — so a double submit cannot be caught by a slug conflict. The name is what a
    // second click collides on, and it is the only thing the operator recognises.
    if (await orgNameTaken(body.name)) {
      return refused(reply, 409, `an organisation named "${body.name}" already exists`);
    }
    // The form stopped asking which pool the tenant runs on, so the answer is derived:
    // dedicated only when a caller asks for it (the API, a script, an existing automation),
    // shared otherwise. An explicit `dedicatedPool: false` that the cluster cannot serve is
    // still refused — that caller asked for shared and deserves to hear why it did not get
    // it. Unasked, a cluster with no tenant-common falls back to a dedicated pool and says
    // so in `setupNotes`, which is the honest version of silently creating the other kind
    // of tenant. The same probe the onboarding step and GET /api/me use.
    let dedicatedPool = body.dedicatedPool === true;
    if (!dedicatedPool) {
      const tenant = await sharedTenantStatus();
      if (!tenant.available && body.dedicatedPool === false) {
        return refused(
          reply,
          409,
          `the shared tenant namespace "${config.sharedNamespace}" is not provisioned — missing: ` +
            `${tenant.missing.join(', ')}; it is cluster infrastructure, owned by ${tenant.owner} ` +
            '(or create the organisation with a dedicated worker pool)',
        );
      }
      if (!tenant.available) {
        dedicatedPool = true;
        setupNotes.push(
          `no dedicated pool was requested, but the shared tenant namespace "${config.sharedNamespace}" is not ` +
            `provisioned (missing: ${tenant.missing.join(', ')}) — this org runs on its own worker pool instead. ` +
            `Shared mode becomes available once ${tenant.owner} has run.`,
        );
      }
    }
    const org = await createOrg(body.name.trim(), dedicatedPool, agentIds, setupConfig);
    await addMember(org.id, request.fleetUser!.id, 'owner');
    return reply.code(201).send({ org, setupNotes });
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

  // --- harness configuration (the Harness tab / extended wizard) -----------------

  // The dropdowns' data, all of it: what the org's catalog rows are (harness × model),
  // the plugin/egress/model-config/system-message catalogs the renderer gates on, and
  // the org's saved config. Same catalogs as tenant-values.ts reads, so the UI and the
  // render cannot disagree about what an id means.
  app.get('/api/orgs/:orgId/onboard/catalog', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    const { org } = await orgContext(request, orgId);
    const rows = selectCatalog(config.modelCatalog, org.agent_ids);
    return {
      harnesses: rows.map((m) => ({
        id: m.id,
        label: m.label,
        model: m.model,
        runtime: m.runtime ?? 'kagent',
        experimental: m.experimental === true,
        surfaces: m.surfaces ?? null,
        hitl: m.hitl ?? null,
        // Providers this row can use a per-org key for. The keys themselves travel
        // the secure-credential flow, never the onboard config.
        byokProviders: byokProvidersForRows([m]),
      })),
      plugins: PLUGIN_CATALOG,
      egressProfiles: EGRESS_PROFILES,
      modelConfigs: MODEL_CONFIG_OPTIONS,
      systemPresets: SYSTEM_MESSAGE_PRESETS,
      saved: org.onboard_config,
    };
  });

  // Validate-and-persist, shared by the PUT below and the optional body of POST
  // /onboard. An absent agentIds leaves the create-time restriction alone; an empty
  // list is normalizeAgentSelection's full-coverage signal and stays empty in the row.
  async function saveOnboardConfig(
    org: OrgRow,
    raw: unknown,
  ): Promise<{ org: OrgRow } | { error: string }> {
    let cfg: OrgOnboardConfig;
    try {
      cfg = resolveOnboardConfig(raw);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const selection = normalizeAgentSelection(cfg.agentIds ?? org.agent_ids, config.modelCatalog);
    if (selection.unknown.length > 0) {
      return {
        error:
          `this cluster has no agent named ${selection.unknown.join(', ')} — it offers ` +
          config.modelCatalog.map((m) => m.id).join(', '),
      };
    }
    const updated = await setOrgOnboardConfig(org.id, cfg, selection.ids);
    if (!updated) return { error: 'organisation not found' };
    return { org: updated };
  }

  // Owner-only: this selects what the tenant's harness stack runs with.
  app.put('/api/orgs/:orgId/onboard-config', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);
    const saved = await saveOnboardConfig(org, request.body ?? {});
    if ('error' in saved) return refused(reply, 400, saved.error);
    return { config: saved.org.onboard_config, agentIds: saved.org.agent_ids };
  });

  // The Advance view: the exact values document the next run would render, plus its
  // YAML. A draft config in the body previews unsaved selections; absent previews the
  // saved row. Read-only — it never touches the cluster. With `render: "manifests"` it
  // additionally runs the vendored chart through `helm template` IN-PROCESS (client-side
  // only, same as the fix scripts' in-pod renders) and returns the multi-doc manifest set
  // the install would create — `kubectl apply`-able, secrets referenced by name only.
  // Apply itself stays helm-managed.
  app.post('/api/orgs/:orgId/onboard/preview', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { org } = await orgContext(request, orgId);
    const body = (request.body ?? {}) as { config?: unknown; render?: unknown };
    let cfg: OrgOnboardConfig;
    if (body.config !== undefined) {
      try {
        cfg = resolveOnboardConfig(body.config);
      } catch (err) {
        return refused(reply, 400, err instanceof Error ? err.message : String(err));
      }
    } else {
      cfg = org.onboard_config;
    }
    // A preview before the project step exists renders against the same placeholder
    // names the wizard will use: projectId only labels the objects, and projectSlug
    // defaults to 'default' exactly as the machine derives it.
    const projects = await listProjects(orgId);
    // Best-effort fidelity: a deployment whose proxy is unreachable previews the
    // pre-BYOK shape rather than failing the panel.
    let openRouterByok = false;
    try {
      openRouterByok = await isOpenRouterWired(orgId);
    } catch {
      /* preview only */
    }
    try {
      const values = renderTenantValues({
        orgId,
        orgSlug: org.slug,
        projectId: projects[0]?.id ?? orgId,
        projectSlug: projects[0]?.slug ?? 'default',
        dedicatedPool: org.dedicated_pool,
        openRouterByok,
        agentIds: cfg.agentIds ?? org.agent_ids,
        overrides: cfg,
      });
      const out: Record<string, unknown> = { values, yaml: toYaml(values) };
      if (body.render === 'manifests') {
        // The rows this document renders, for the preamble's Secret-key inventory.
        const rows = applyModelConfig(selectCatalog(config.modelCatalog, cfg.agentIds ?? org.agent_ids), cfg.modelConfigId);
        const naming = tenantNaming({
          orgId,
          orgSlug: org.slug,
          dedicatedPool: org.dedicated_pool,
          projectSlug: projects[0]?.slug ?? 'default',
        });
        const rendered = await renderTenantManifests({ values, naming, orgId, orgSlug: org.slug, catalog: rows });
        Object.assign(out, {
          manifests: rendered.manifests,
          release: rendered.release,
          namespace: rendered.namespace,
          mode: rendered.mode,
          ...(rendered.degraded ? { degraded: rendered.degraded } : {}),
        });
      }
      return out;
    } catch (err) {
      return refused(reply, 422, `this configuration cannot render: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Manual-apply escape hatch: after `kubectl apply` of a previewed document (or any
  // hand-installed Agent), re-read the cluster and return the picker's merged answer.
  // Owner-only beside the config routes; the background TTL refresh covers everyone else.
  app.post('/api/orgs/:orgId/onboard/discover', { preHandler: requireAuth }, async (request) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);
    const projects = await listProjects(orgId);
    const project = projects[0];
    if (!project) return { models: [], note: 'no project yet — run onboarding first; discovery merges per project namespace' };
    const availability = await discoverInstalledModels(orgId, project);
    return { models: availability?.models ?? [], clusterLabel: `fleet.local/org-id=${orgId}` };
  });

  // Live onboarding: stream each step transition, then a terminal done/error event.
  //
  // The run belongs to the lease, not to this socket: `send` drops a dead client instead of
  // throwing, because a refresh at the wrong second must not abandon a helm install halfway, and
  // `watching` turns the case the lease exists for — another instance won the claim — into the same
  // stream the browser already knows how to read.
  app.post('/api/orgs/:orgId/onboard', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    if (org.status === 'offboarding') {
      return refused(reply, 409, 'this organisation is being removed; onboarding is closed');
    }
    if (isOnboarding(orgId)) {
      return refused(reply, 409, 'an onboarding run is already in progress for this organisation');
    }
    // Optional draft config: apply = save it first, then run with it, so the SSE tail
    // and any later resume render the same document. An empty body keeps the old call.
    const body = (request.body ?? {}) as { config?: unknown };
    let runRow = org;
    if (body.config !== undefined) {
      // Members may re-run onboarding, but rewriting what the tenant renders with is the
      // same write PUT /onboard-config gates on ownership.
      await assertOwner(orgId, user.id);
      const saved = await saveOnboardConfig(org, body.config);
      if ('error' in saved) return refused(reply, 400, saved.error);
      runRow = saved.org;
    }
    reply.hijack();
    reply.raw.writeHead(200, sseHeaders());
    const send = sseWriter(reply);
    const clientGone = closeWatcher(reply);
    try {
      const { states, complete } = await runOrgOnboarding(
        {
          orgId,
          orgSlug: runRow.slug,
          orgName: runRow.name,
          dedicatedPool: runRow.dedicated_pool,
          agentIds: runRow.agent_ids,
          config: runRow.onboard_config,
          userId: user.id,
          userEmail: user.email,
        },
        ({ state }) => send('step', state, String(Date.now())),
      );
      send('done', { complete, states });
    } catch (err) {
      if (isOnboardBusy(err)) {
        // The run is happening on another instance, so this connection becomes a reader of the
        // durable rows rather than an error the user retries into a third run. `ownerHeld` because the
        // refusal itself proves the run exists: its first row may still be a few milliseconds away.
        send('watching', { message: 'another onboarding run holds this organisation — following it' });
        await tailOnboarding({ orgId, onEvent: forward(send), clientGone, ownerHeld: true });
      } else {
        send('error', { message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      reply.raw.end();
    }
  });

  // Watch without driving. Every transition is already a row (`machine.ts` saves before it emits),
  // so any instance can bring a browser up to date and follow the run to its end — including the
  // one a reload landed on, which is the case that used to leave a spinner nobody owned.
  // `Last-Event-ID` resumes from the client's cursor; a junk header degrades to a full snapshot,
  // which is always correct because the state is a map per step, not a log.
  app.get('/api/orgs/:orgId/onboard/events', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    await orgContext(request, orgId);
    reply.hijack();
    reply.raw.writeHead(200, sseHeaders());
    const send = sseWriter(reply);
    const outcome = await tailOnboarding({
      orgId,
      cursorMs: parseLastEventId(request.headers['last-event-id']),
      onEvent: forward(send),
      clientGone: closeWatcher(reply),
    });
    if (outcome !== 'client-gone') reply.raw.end();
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
    const { sessionId, days } = request.query as { sessionId?: string; days?: string };
    const window = recentWindow(days ? Number(days) : config.langfuseLookbackDays);
    const res = await langfuseTraces({
      orgId,
      ...(sessionId ? { sessionId } : {}),
      userIds: [user.email, user.id],
      fromStartTime: window.fromStartTime,
      toStartTime: window.toStartTime,
    });
    return { traces: res.data };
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
        // For OpenRouter: whose key, and whether the platform can mint one. `mintable` is what
        // decides whether the UI offers "use the platform's billing" as a choice at all —
        // offering it without an org-scoped management key would fail on the click.
        ...(provider === 'openrouter'
          ? {
              mode: (await byokStatus({ orgId })).source,
              // Whether "let the platform mint one" is even offerable: without an org-scoped
              // management key that choice fails on the click, so the tab must not show it.
              mintable: await hasManagementKey(),
            }
          : {}),
      })),
    );
    return { credentials };
  });

  // Owner-only credential enrolment, in two shapes per provider:
  //
  //   qoder     the value is collected client-side-encrypted at secrets.archagentix.com and
  //             written into the org's tenant Secret, which the rotation loop reads.
  //   openrouter the value goes into the LiteLLM proxy's credential store and an org-prefixed
  //             deployment is created for it, so the run still transits the proxy; or, with
  //             mode "workspace" and no share at all, the platform mints a scoped key into a
  //             per-org OpenRouter workspace and bills the org's own account.
  //
  // The OpenRouter path never stores a vendor key in a Secret: nothing on the new call path
  // reads one, and a credential with no reader is a liability with a rotation problem attached.
  app.post('/api/orgs/:orgId/secure-credential', { preHandler: requireAuth }, async (request, reply) => {
    const { orgId } = request.params as { orgId: string };
    const { user, org } = await orgContext(request, orgId);
    await assertOwner(orgId, user.id);

    const body = (request.body ?? {}) as { provider?: string; mode?: string; shareId?: string; keyMaterial?: string };
    const provider = body.provider as CredentialProvider;
    if (!provider) return refused(reply, 400, 'provider must be "qoder" or "openrouter"');
    const mode = body.mode === 'workspace' ? 'workspace' : 'byok';

    const projects = await listProjects(orgId);
    if (provider === 'openrouter') {
      if (projects.length === 0) {
        return refused(reply, 409, 'onboard the organisation first — there is no tenant release or virtual key to wire');
      }
      let pastedKey = '';
      if (mode === 'byok') {
        if (!body.shareId || !body.keyMaterial) return refused(reply, 400, 'shareId and keyMaterial are required, or send mode "workspace"');
        let plaintext: string;
        try {
          plaintext = await consumeShare(body.shareId, body.keyMaterial);
        } catch (err) {
          // consumeShare messages are value-free by construction (dead link, wrong key,
          // passphrase-protected, oversize); surfacing them cannot leak the secret.
          return refused(reply, 422, err instanceof Error ? err.message : String(err));
        }
        // Trim is load-bearing, not hygiene: the value becomes `Authorization: Bearer <key>`
        // on the upstream call, and a pasted trailing newline is a control character inside a
        // header — aiohttp rejects the whole request ("Forbidden control character detected in
        // headers"), which reads as a bad key rather than a bad paste. T-24.
        pastedKey = plaintext.trim();
        if (pastedKey === '') return refused(reply, 422, 'the collected value is empty or whitespace only');
      } else if (!(await hasManagementKey())) {
        return refused(reply, 409, `the platform cannot mint a workspace key: secret/${config.openRouterManagementSecretName} in "${config.platformSecretNamespace}" holds no ${config.openRouterManagementSecretKey}`);
      }
      const outcome = await wireOpenRouter({
        orgId,
        orgName: org.name || org.slug,
        orgSlug: org.slug,
        dedicatedPool: org.dedicated_pool,
        agentIds: org.agent_ids,
        projects: projects.map((p) => ({ projectId: p.id, projectSlug: p.slug, agentNamespace: p.agent_namespace })),
        pastedKey,
      });
      if (outcome.outcome === 'failed') {
        return refused(reply, 502, `the key was not accepted or could not be routed: ${outcome.detail}`);
      }
      // `wired` is the proxy's answer, never this handler's claim: a credential that is stored
      // but whose deployment or grants did not land is "saved, not wired yet", and the owner
      // needs that distinction because only the second case bills the platform.
      const wired = await isOpenRouterWired(orgId);
      if (!wired || outcome.outcome === 'unowned') app.log.warn({ orgId, outcome: outcome.outcome, detail: outcome.detail }, 'openrouter credential wired incompletely');
      return {
        provider,
        mode: outcome.source ?? (mode === 'workspace' ? 'workspace' : 'pasted'),
        configured: wired,
        source: wired ? 'tenant' : await credentialSource(provider, orgId),
        wired,
        detail: outcome.detail,
      };
    }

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
      return refused(reply, 422, err instanceof Error ? err.message : String(err));
    }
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
    return { provider, configured: true, source: 'tenant', wired: await credentialWired(provider, orgId) };
  });
}