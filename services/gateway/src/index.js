'use strict';

const express = require('express');
const path = require('path');
const { CONFIG } = require('@software-factory/shared-core/config');
const { sendError } = require('@software-factory/shared-core/util');
const log = require('@software-factory/shared-core/logger');

const { requireBillingCaller, billingTrustedHeaders } = require('./billing-access');
const eulaRoutes = require('./routes/eula');
const { createPipelineRouter } = require('./routes/pipeline');
const { createWorkflowsRouter, publicWorkflowsHandler } = require('./routes/workflows');
const globalWorkflowStore = require('@software-factory/shared-core/workflow/global-store');
const workflowCards = require('@software-factory/shared-core/workflow/cards');
const atespaceStore = require('@software-factory/shared-core/agent/atespace-store');
const { publicAtespaceAgentsHandler } = require('./routes/atespace-agents');
const { createDemoRoutes } = require('./routes/demo');
const { createProxy } = require('./proxy');
const { blockInternalProxy } = require('./settings-internal-guard');
const { mountRemovedAgentRouteTombstones } = require('./removed-agent-routes');
const { mountGlobalQuestionsRoutes } = require('./global-questions-routes');
const { requireChatAgentScope } = require('./agent-chat-scope');
const { createAuthenticationMiddleware, requirePermission, requireAuthenticated, publicAuthConfig, bearerToken } = require('./auth');
const { callJson } = require('./service-client');
const { createConfigResolver } = require('./config-resolver');
const { reportBoot: reportBillingGateBoot } = require('@software-factory/shared-core/billing/gate');
const { requireEulaAccepted, createEulaGateMiddleware } = require('./eula');
const { createCorsMiddleware } = require('./cors');
const { initStore, getConversation } = require('@software-factory/shared-core/store');
const kagent = require('@software-factory/shared-core/agent/kagent');
const events = require('@software-factory/shared-core/messaging/events');
const { createCompatibilityHandlers } = require('./publish');
const sse = require('./sse');
const { mintStreamToken, mintWorkspaceToken } = require('./stream-token');
const { createStreamTokenHandlers } = require('./stream-token-handlers');
const { configureTrustProxy } = require('./trust-proxy');
const { enforcePinnedOrganization, requestContext, requireOrganizationContext, notificationsRequested, deprecatedUiRequested, toBeReleasedUiRequested } = require('./request-context');
const { createContextValidationMiddleware } = require('./context-validator');
const { createStoreContextMiddleware } = require('./store-context');
const { createApiDocsGate, serveSwaggerJson, createSwaggerMiddleware, createSwaggerUISetup } = require('./swagger');

const { PipelineAdmissionError, createPipelineAdmission } = require('./pipeline-admission');
const pipelineAdmission = createPipelineAdmission();
const publish = createCompatibilityHandlers({ admission: pipelineAdmission });
const streamTokenHandlers = createStreamTokenHandlers({
  mintStreamToken,
  mintWorkspaceToken,
  requestContext,
  getConversation,
  matchesEventContext: events.matchesEventContext,
});

/**
 * Gateway service — the single browser-facing origin. It serves the SPA, owns
 * the user-facing auth, billing, EULA, publishing, and SSE boundaries, and
 * reverse-proxies model/agent/domain APIs to their isolated services:
 *   /api/agent/*  → agent surface (CONFIG.SERVICES.agentUrl)
 *   /api/coder/*  → agent surface   (CONFIG.SERVICES.agentUrl)
 * The frontend keeps calling same-origin /api/* paths and is unaware of the
 * split.
 */
const app = express();

// Cloud Run is the one trusted reverse-proxy hop in the documented direct
// browser -> gateway topology. This makes req.ip useful for advisory locale
// recommendations without trusting an arbitrary leftmost X-Forwarded-For.
configureTrustProxy(app);

// True in the cloud (Pub/Sub) profile: the SPA is hosted on GCS and the gateway
// is API-only, so it does not serve static files or trust localhost same-origin.
const IS_CLOUD = CONFIG.MESSAGING_MODE === 'pubsub';

// Security response headers (infra/ingress checklists). HSTS only over the public
// HTTPS deployment; nosniff + referrer policy always.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  if (IS_CLOUD) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// CORS for the cross-origin GCS SPA (no-op when no SPA origins are configured).
app.use(createCorsMiddleware());

// `verify` keeps the exact bytes express consumed: the billing webhook is
// proxied to the billing service, which checks Cashfree's HMAC over the body it
// received, and a re-serialization of the parsed JSON would not match.
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); },
}));

// Public liveness and browser bootstrap. The SPA must learn its non-secret
// Firebase web config (apiKey/authDomain/projectId) before it can sign in.
// No other API route is mounted ahead of the authentication boundary.
app.get('/healthz', (req, res) => res.json({ status: 'ok' }));
app.get('/api/auth/config', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    ...publicAuthConfig(),
    // Off by default — see request-context.js DEPRECATED_HEADER.
    deprecatedUiEnabled: deprecatedUiRequested(req),
    // Off by default — see request-context.js TO_BE_RELEASED_HEADER.
    toBeReleasedUiEnabled: toBeReleasedUiRequested(req),
  });
});

// Swagger/OpenAPI documentation — gated by x-ai-fleet-api-docs header in production.
// Local dev (non-cloud): always available. Cloud deployments: require header (any value).
// Serve the OpenAPI spec and the interactive Swagger UI.
app.get('/swagger.json', serveSwaggerJson());
app.use('/api/docs', createApiDocsGate(), createSwaggerMiddleware(), createSwaggerUISetup());

// Removed Codex browser credential routes (OAuth and sign-out) must never fall
// through to auth, a proxy, or the local SPA. Stable no-store 410s tell old
// clients to stop retrying.
mountRemovedAgentRouteTombstones(app);

// Local multi-process event collector: worker services POST their conversation
// events here and the gateway injects them into its in-process bus for SSE.
// Disabled in the cloud (EVENTS_BACKEND=firestore fans out via onSnapshot).
app.post('/internal/events', (req, res) => {
  if (CONFIG.EVENTS_BACKEND === 'firestore') return res.status(404).end();
  const { conversationId, event, context } = req.body || {};
  events.ingest(conversationId, event, context);
  return res.status(204).end();
});

// The Firebase Web SDK is a static asset under public/vendor/firebase/ (served
// by express.static locally and from GCS in the cloud) — no gateway route needed.

// SSE streams — mounted BEFORE the bearer auth middleware because EventSource
// cannot send an Authorization header; they authorize via a signed stream token
// in the query string instead (see sse.js / stream-token.js). The workspace
// stream carries selected-context status/jobs/coder/gate events (replaces SPA
// polling). Tokens are minted only after authenticated context validation.
app.get('/api/agent/stream', sse.handleStream);
app.get('/api/agent/workspace-stream', sse.handleWorkspaceStream);

// Attaches req.auth (identity + role + permissions) to every /api request. It
// does NOT deny — authorization is enforced per-router by requirePermission
// below, so unauthenticated visitors get exactly the public surface (read-only
// Agent workspace) and 401/403 on anything else. Local dev is fully open.
app.use('/api', createAuthenticationMiddleware());

// Resolve EULA acceptance once per request and, for a signed-in caller who has
// not accepted the current version, narrow `req.auth` to the public read-only
// permission set. Mounted ahead of organization/store context so an unaccepted
// caller neither pays an org-service round trip nor receives a validated tenant
// context. The guards in ./auth.js turn this into 403 EULA_REQUIRED.
app.use('/api', createEulaGateMiddleware());

// A provisioned tenant gateway is pinned to one organization/store namespace.
// Never let a client carry another organization selection into that stack.
app.use('/api', enforcePinnedOrganization(CONFIG.BILLING.orgId));
app.use('/api', createContextValidationMiddleware());
// Select the store only after the org service has validated the browser's
// requested pair. The middleware ignores raw headers and binds req.fleetContext.
app.use('/api', createStoreContextMiddleware());

// Authenticated identity + resolved permissions. 401 (not 200-with-null) when
// unauthenticated so the SPA can distinguish signed-in from public.
app.get('/api/auth/me', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.auth || !req.auth.authenticated) {
    return res.status(401).json({ error: 'Authentication required', code: 'authentication_required' });
  }
  return res.json({
    authenticated: true,
    user: req.auth.user,
    role: req.auth.role,
    permissions: req.auth.permissions,
    // The terms verdict rides the boot call the SPA already makes, so the login
    // gate needs no extra request (and `permissions` above is already narrowed
    // for an unaccepted caller — the client mirrors exactly what the server grants).
    eula: {
      version: req.eula ? req.eula.version : CONFIG.EULA_VERSION,
      status: req.eula ? req.eula.status : null,
      accepted: req.eula ? req.eula.accepted : false,
    },
    // Off by default — see request-context.js NOTIFICATIONS_HEADER.
    notificationsEnabled: notificationsRequested(req),
    // Off by default — see request-context.js DEPRECATED_HEADER.
    deprecatedUiEnabled: deprecatedUiRequested(req),
    // Off by default — see request-context.js TO_BE_RELEASED_HEADER.
    toBeReleasedUiEnabled: toBeReleasedUiRequested(req),
  });
});

// Per-org deployment resolver. The SPA calls this after sign-in to learn which
// front-facing gateway to use (shared vs a provisioned per-tenant stack). Mounted
// WITHOUT requireAuthenticated so anonymous callers get a 200 { authenticated:
// false } and stay same-origin; authenticated callers are resolved against the
// org service by the caller's token (no client-supplied org id). See config-resolver.js.
app.get('/api/config', createConfigResolver());

// Mint a short-lived stream token for the authenticated user to open an SSE
// connection for a specific conversation. Software Factory is single-tenant by design —
// all fleet:access operators share one store/conversations (see README), so there
// is no per-user ownership boundary to enforce here. We still require the
// conversation to EXIST so tokens can't be minted for arbitrary/guessed ids.
app.get('/api/agent/stream-token', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), streamTokenHandlers.mintConversation);

// Mint a token for the selected workspace stream. Bound to the reserved channel
// id and the authoritative organization/project context.
app.get('/api/agent/workspace-stream-token', requireAuthenticated(), requirePermission('workspace', { level: 'read' }), requireOrganizationContext(), streamTokenHandlers.mintWorkspace);

// EULA gate applied to POST /api/issues only (task creation is "actual work";
// board-drag PATCH and reads pass through). Kept here so all EULA gating lives
// alongside the other gated routes (enqueue, business/prepare) below.
const gateIssueWrites = (() => {
  const gate = requireEulaAccepted();
  return (req, res, next) => (req.method === 'POST' ? gate(req, res, next) : next());
})();

const plannerProxy = createProxy(CONFIG.SERVICES.agentUrl);
const localeProxy = createProxy(CONFIG.SERVICES.agentUrl, {
  // The planner otherwise sees the gateway socket and loses coarse locale
  // discovery. Only server-derived, bounded values are injected.
  injectHeaders: (req) => ({
    'x-ai-fleet-client-ip': req.ip || '',
    'accept-language': String((req.get && req.get('accept-language')) || '').slice(0, 512),
  }),
});

// The gateway owns browser authentication/authorization; the planner owns the
// heavy implementations. Public URLs remain unchanged. Mount provider routes
// before the general settings prefix so their stricter write-only gate wins.
app.use('/api/settings/codex', requirePermission('settings', { level: 'write' }), requireOrganizationContext(), plannerProxy);
app.use('/api/settings/claude', requirePermission('settings', { level: 'write' }), requireOrganizationContext(), plannerProxy);
app.use('/api/settings', requirePermission('settings'), requireOrganizationContext(), plannerProxy);
app.use('/api/projects', requirePermission('planning'), requireOrganizationContext(), plannerProxy);
// Creating an implementation task (POST) is "actual work" → EULA-gated; the
// board-drag state change (PATCH) and reads are not. Gate only the create.
app.use('/api/issues', requirePermission('planning'), requireOrganizationContext(), gateIssueWrites, plannerProxy);
app.use('/api/businesses', requirePermission('planning'), requireOrganizationContext(), plannerProxy);
app.use('/api/roles', requirePermission('settings', { level: 'write' }), requireOrganizationContext(), plannerProxy);
app.use('/api/observability', requirePermission('insights'), requireOrganizationContext(), plannerProxy);
// Cost-monitoring + billing. Forwarded to the dedicated Cloud Run billing
// service, which holds the Cashfree credentials and the wallet ledger. The
// gateway resolves the caller's billing org + admin flag server-side and passes
// them as trusted headers (see billing-access.js); the service re-checks admin
// before any mutation. Cashfree's webhook carries no session bearer — it is
// HMAC-verified in the service, so it is mounted ahead of the auth gate.
if (CONFIG.SERVICES.billingUrl) {
  const billingProxy = createProxy(CONFIG.SERVICES.billingUrl, {
    forwardUserAuth: true,
    forwardRawBody: true,
    // Cashfree signs its webhook over the raw body with these two headers; the
    // service holds the secret and verifies them.
    forwardHeaders: ['x-webhook-signature', 'x-webhook-timestamp'],
    injectHeaders: billingTrustedHeaders,
  });
  app.post('/api/billing/cashfree/webhook', billingProxy);
  app.use('/api/billing', requireAuthenticated(), requireBillingCaller, billingProxy);
} else {
  app.use('/api/billing', requireAuthenticated(), (req, res) =>
    res.status(501).json({ error: 'Billing service is not configured (BILLING_URL unset).' }));
}
// Locale is non-sensitive UI strings — available to public + authenticated.
// Translation is model-backed, so both locale routes execute in the planner.
app.use('/api/locale', localeProxy);
// EULA acceptance: GET status is public (anonymous → accepted:false); POST records
// the caller's decision (authenticated only, enforced inside the router). The
// gate below (requireEulaAccepted) enforces acceptance on the actual-work routes.
app.use('/api/eula', eulaRoutes);

// Canonical durable pipeline control plane. All starts pass through settings
// preflight and the SDK-free local billing gate before S2S dispatch.
app.use('/api/pipeline', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), createPipelineRouter({
  admission: pipelineAdmission,
  startMiddleware: requireEulaAccepted(),
}));

// Workflow designer (schema v2): Firestore-backed graphs, agent profiles,
// persona grants, and the kagent/substrate publish surface. Persona gating is
// enforced inside the router; tenant scope comes from the store context.
// The kagent adapter is the module-level client, which resolves to `enabled:
// false` unless KAGENT_ENABLED + KAGENT_API_URL are set, so an unconfigured
// cluster keeps answering 503 kagent_not_configured rather than guessing at a
// cluster. The substrate adapter is deliberately NOT passed: nothing implements
// publishProfile over substrate.js yet, and the router's 503
// substrate_not_configured is the honest answer until that half exists.
// The anonymous designer view: a frozen projection of the platform lane (claude
// harness, `demo` namespace) built in code with no store behind it. Mounted BEFORE
// the authenticated router so an unauthenticated GET answers with the demo instead
// of a 401; a signed-in caller falls through to the router below, so this is not a
// second workflow API. GET only, so nothing on this line can write.
app.get('/api/workflows', publicWorkflowsHandler);
// The anonymous atespace gallery: listed mirror records from the platform-global
// collection only, GET-only, mounted before the auth gate for the same reason.
app.get('/api/atespace/agents', publicAtespaceAgentsHandler);
// The guest demo surface (routes/demo.js): anonymous POST /api/demo/run forwards
// a fixed choiceId to the orchestrator's 'demo'-attributed run route, and GET
// /api/demo/cost answers only demo-org usage rows. Exact paths, mounted before
// the authenticated catch-alls; the publicDemo capability flags in
// publicAuthConfig only decide what the SPA renders — these handlers are the
// boundary.
const demoRoutes = createDemoRoutes();
app.post('/api/demo/run', demoRoutes.run);
app.get('/api/demo/cost', demoRoutes.cost);
app.use('/api/workflows', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), createWorkflowsRouter({
  kagentAdapter: kagent,
}));

// Compatibility starts retain their legacy publishers until the orchestrator
// rollout switch is enabled, then use fixed plan-only/code-only admission.
// Registered before the proxies so these exact paths win.
app.post('/api/agent/enqueue', requirePermission('workspace'), requireOrganizationContext(), requireEulaAccepted(), publish.enqueue);
app.post('/api/coder/run', requirePermission('workspace'), requireOrganizationContext(), publish.coderRun);

// All other agent surfaces are reverse-proxied to their isolated services.
// Tenant state (jobs, conversations, memories, status, and configured model
// discovery) requires a signed-in identity. Only the reviewed documentation
// search below is public; otherwise an empty public context could expose legacy
// or another tenant's shared-stack records.
// Basic RAG over the reviewed repository documentation is safe for anonymous
// visitors even though it uses POST for a bounded query body.
app.post('/api/agent/knowledge-search', requirePermission('workspace', { level: 'read' }), plannerProxy);
// Preparing a business runs the real 6-stage pipeline (writes) — actual work, so
// it needs EULA acceptance. Registered before the catch-all so this exact path
// wins; everything else on /api/agent keeps the plain workspace:write gate.
app.post('/api/agent/business/prepare', requirePermission('workspace'), requireOrganizationContext(), requireEulaAccepted(), plannerProxy);
// Attachment upload/ingest and the LLM-backed "ask" both do real work (GCS
// writes, embedding calls, a hosted LLM call) — EULA-gated like business/prepare,
// registered before the catch-all so these exact paths win. Read-only attachment
// routes (list/search/attachment-types) and delete fall through to the plain
// workspace:write gate below, same as conversation delete.
app.post('/api/agent/conversations/:id/attachments', requirePermission('workspace'), requireOrganizationContext(), requireEulaAccepted(), plannerProxy);
app.post('/api/agent/conversations/:id/attachments/:attachmentId/complete', requirePermission('workspace'), requireOrganizationContext(), requireEulaAccepted(), plannerProxy);
app.post('/api/agent/conversations/:id/attachments/ask', requirePermission('workspace'), requireOrganizationContext(), requireEulaAccepted(), plannerProxy);
// A message addressed to a workflow agent is authorized at this boundary — the
// graph, the persona and the gate verdicts live here and nowhere the page can
// edit them — and the resolved identity is stamped into the body, so the agent
// service records what this service permitted rather than what the browser
// claimed. Registered before the catch-all so this exact path wins.
app.post('/api/agent/message', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), requireChatAgentScope, plannerProxy);
// The discovery-question bank and its memory coverage. Registered before the
// /api/agent catch-all so the bank's own gates win; see global-questions-routes.js
// for why coverage needs an explicit authentication check and both model-backed
// routes need EULA acceptance.
mountGlobalQuestionsRoutes(app);
app.use('/api/agent', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), plannerProxy);

app.use('/api/coder', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), plannerProxy);

// Identity verification service (DigiLocker / PAN / age proof / APAAR / NAD).
// Browser calls stay same-origin and are scoped by authenticated user plus the
// selected organization. The service owns provider OAuth state and identity
// uniqueness claims; gateway only enforces coarse access/context.
if (CONFIG.SERVICES.identityUrl) {
  const identityProxy = createProxy(CONFIG.SERVICES.identityUrl, {
    rewrite: { from: '/api/identity', to: '' },
    injectHeaders: (req) => ({
      'x-ai-fleet-user-id': req.auth && req.auth.user ? String(req.auth.user.sub || req.auth.user.email || '') : '',
    }),
  });
  app.use('/api/identity', requireAuthenticated(), requirePermission('workspace'), requireOrganizationContext(), identityProxy);
} else {
  app.use('/api/identity', requireAuthenticated(), (req, res) =>
    res.status(501).json({ error: 'Identity verification service is not configured (IDENTITY_URL unset).' }));
}

// Organization service (FastAPI + Firestore, services/org). It runs its own
// Firebase-OIDC auth + org-scoped RBAC, so the gateway forwards the caller's
// Firebase bearer (forwardUserAuth) and rewrites /api/org/* -> /api/v1/*.
// requirePermission('org') is the coarse gate; the org service enforces the
// real per-organization authorization.
if (CONFIG.SERVICES.orgUrl) {
  const orgProxy = createProxy(CONFIG.SERVICES.orgUrl, {
    rewrite: { from: '/api/org', to: '/api/v1' },
    forwardUserAuth: true,
  });
  // Personal workspace (/api/org/me/*): every SIGNED-IN user may create/manage
  // their own personal projects and create their first org, even without an
  // `org` role (a default viewer only has org:read). Mounted BEFORE the
  // role-gated /api/org so this exact prefix wins. The org service enforces
  // owner-scoping regardless; this is only the coarse authentication gate.
  app.use('/api/org/me', requireAuthenticated(), orgProxy);
  // Org roles vary with the selected organization, so a global Firebase role
  // cannot be the authorization source here. Require identity at the gateway;
  // the org service validates the selected membership and enforces per-org RBAC.
  app.use('/api/org', requireAuthenticated(), orgProxy);
} else {
  app.use('/api/org', requireAuthenticated(), (req, res) =>
    res.status(501).json({ error: 'Organization service is not configured (ORG_URL unset).' }));
}

// Settings-policy service (FastAPI + Firestore, services/settings). Stores the
// org→project→user include/exclude settings cascade (harness/tools/skills/
// plugins). Like the org service it runs its own Firebase-OIDC auth + org-scoped
// RBAC, so the gateway forwards the caller's Firebase bearer (forwardUserAuth)
// and rewrites /api/settings-policy/* -> /api/v1/*. The `org` permission domain
// is the coarse gate (reused per the epic); the service enforces the real
// per-org / per-project authorization.
// The settings service keeps its OWN user store (separate Firestore namespace)
// and would otherwise see every browser user as org-less, 403-ing real org admins
// on the org-scope surface. The org service is the source of truth, so resolve the
// caller's membership from it (same pull the billing route uses) and hand it to the
// proxy as trusted x-org-* headers. Fail-safe: on any miss we inject nothing, so the
// settings service stays org-less (403) — never a false grant. Never trusts client
// input; org identity is keyed off the authenticated bearer.
async function resolveOrgMembership(req, _res, next) {
  try {
    if (CONFIG.SERVICES.orgUrl) {
      let bearer = '';
      try { bearer = bearerToken(req); } catch (_) { bearer = ''; }
      if (bearer) {
        const { status, data } = await callJson(CONFIG.SERVICES.orgUrl, '/api/v1/me', { userAuth: bearer });
        if (status === 200 && data && data.org_id) {
          req.orgMembership = { orgId: String(data.org_id), orgRole: String(data.org_role || '') };
        }
      }
    }
  } catch (_) {
    /* fail-safe: leave req.orgMembership unset → settings service stays org-less */
  }
  next();
}

if (CONFIG.SERVICES.settingsUrl) {
  const settingsPolicyProxy = createProxy(CONFIG.SERVICES.settingsUrl, {
    rewrite: { from: '/api/settings-policy', to: '/api/v1' },
    forwardUserAuth: true,
    // Only present on the org-scoped mount (set by resolveOrgMembership); absent on
    // the /me mount, so no header is injected there.
    injectHeaders: (req) => (req.orgMembership
      ? { 'x-org-id': req.orgMembership.orgId, 'x-org-role': req.orgMembership.orgRole }
      : {}),
  });
  // The settings service's /api/v1/internal/* and /api/v1/operator/* surfaces
  // are privileged and must never be reachable from a browser. Refuse to proxy
  // either path segment (see settings-internal-guard.js).
  app.use('/api/settings-policy', blockInternalProxy);
  // Personal settings (/api/settings-policy/me/*): every SIGNED-IN user may
  // manage their own user-scope policy, even without an `org` role. Mounted
  // BEFORE the role-gated prefix so this exact path wins (mirrors /api/org/me).
  app.use('/api/settings-policy/me', requireAuthenticated(), settingsPolicyProxy);
  // As above, selected org/project roles are context-dependent and resolved by
  // the settings service from the canonical org service on every request.
  app.use('/api/settings-policy', requireAuthenticated(), settingsPolicyProxy);
} else {
  app.use('/api/settings-policy', requireAuthenticated(), (req, res) =>
    res.status(501).json({ error: 'Settings service is not configured (SETTINGS_URL unset).' }));
}

// Static frontend — served by the gateway only in local dev. In the cloud the
// SPA is hosted on GCS and the gateway is API-only.
if (!IS_CLOUD) {
  app.use(express.static(CONFIG.PUBLIC_DIR));
  // SPA fallback for any non-API GET request.
  app.get(/^\/(?!api\/).*/, (req, res) => {
    res.sendFile(path.join(CONFIG.PUBLIC_DIR, 'index.html'));
  });
}

// Central JSON error handler.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof PipelineAdmissionError) {
    return res.status(err.status || 500).json({
      error: err.message || 'Server error.',
      code: err.code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  sendError(res, err);
});

initStore()
  .then(() => {
    // The platform lane must exist before any tenant's first read, so it is seeded
    // here rather than lazily on a GET (a read that writes would make every list
    // call a mutation, and `globalWorkflowsSeededAt` is what keeps a deliberate
    // deletion from coming back on the next boot). A failure leaves the designer
    // showing tenant graphs only — worth an error line, not a crashed gateway.
    try {
      const seeded = globalWorkflowStore.seedGlobalWorkflows();
      if (seeded.seeded) log.info(`  → seeded ${seeded.added} platform workflow(s) for every organization`);
    } catch (err) {
      log.error(`gateway could not seed platform workflows: ${err && err.message ? err.message : err}`);
    }
    // Same seed-once rule one level sideways: the anonymous gallery (workflow
    // cards + atespace agents) must exist before the first public GET, and the
    // markers keep a deliberate console deletion from coming back on reboot.
    try {
      const cardsSeeded = workflowCards.seedWorkflowCards();
      if (cardsSeeded.seeded) log.info(`  → seeded ${cardsSeeded.added} gallery workflow card(s)`);
    } catch (err) {
      log.error(`gateway could not seed workflow cards: ${err && err.message ? err.message : err}`);
    }
    try {
      const agentsSeeded = atespaceStore.seedAtespaceAgents();
      if (agentsSeeded.seeded) log.info(`  → seeded ${agentsSeeded.added} atespace agent record(s)`);
    } catch (err) {
      log.error(`gateway could not seed atespace agents: ${err && err.message ? err.message : err}`);
    }
    app.listen(CONFIG.SERVICES.gatewayPort, () => {
      log.info(`Software Factory gateway running at http://localhost:${CONFIG.SERVICES.gatewayPort}`);
      log.info(`  → proxying /api/agent and /api/coder to ${CONFIG.SERVICES.agentUrl}`);
      // Which admission rule this process will apply, stated at boot. A named
      // `enforced` with no FlexPrice throws, and an uncaught throw in here stops
      // the service — which is the point: that combination is a gate that admits
      // everything while logging like it blocks nothing.
      reportBillingGateBoot();
    });
  })
  .catch((err) => {
    log.error(`gateway failed to initialize store: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });

module.exports = app;
