import { isLiteLlmOpenRouterAlias, SHARED_MCP_SERVERS } from '@fleet-local/shared';

// One place for every derived tenant name, so the onboarding steps, the offboarding
// steps, the chat proxy and the fix scripts all agree. UUIDs are canonical.
//
// Three naming modes, detected — never stored:
//
//   legacy     the org predates uuid slugs (org.slug !== org.id). Every name keeps
//              carrying the human slug, byte-for-byte, because those objects already
//              exist in the cluster and are live.
//   shared     the default for a new org. One cluster-provisioned namespace
//              (tenant-common) and one WorkerPool are shared by every shared-mode
//              org, so the objects inside it must be unique PER ORG: they carry an
//              8-character uuid token. The pool is shared because kagent resolves
//              spec.workerPoolRef by NAME inside the namespace, so a shared
//              namespace cannot have a per-org pool.
//   dedicated  the org asked for its own namespace (orgs.dedicated_pool). Nothing is
//              shared, so no disambiguation token is needed and every name is clean.
//
// shared is the only mode where onboarding provisions nothing cluster-wide: the
// namespace, pool and service account for that namespace come from cluster setup —
// fleet-local/scripts/setup/s07b-shared-tenant.sh on kind,
// deploy/gcp/terraform-substrate-gke/shared_tenant.tf on GKE — and outlive every tenant.

export type TenantMode = 'legacy' | 'shared' | 'dedicated';

export const SHARED_NAMESPACE = 'tenant-common';
// The pool and service account a shared-mode org runs on. Named here rather than inline
// because cluster setup owns them: scripts/setup/s07b-shared-tenant.sh on fleet-local,
// deploy/gcp/terraform-substrate-gke/shared_tenant.tf on GKE, and onboarding only ever reads
// them. Three spellings of one name, no compile-time link — which is what
// deploy/gcp/shared-tenant-infra.test.js exists to hold together.
export const SHARED_WORKER_POOL = 'pool-common';
export const SHARED_SERVICE_ACCOUNT = 'sa-common';
export const litellmSecretKey = 'key';
// One LiteLLM virtual key per (project, harness runtime). The key metadata carries
// fleet_harness, which the billing identity resolver (deploy/litellm/fleet_identity.py)
// ranks above every header — so the per-runtime key is what attributes ai.usage rows
// to a harness on legs that cannot stamp headers (upstream claude/codex images, BYO).
// The `key-` prefix keeps the family distinguishable from the Secret's other
// inventory (MEMORY_GUARD_TOKEN, QODER_*), which offboarding and rotation must not
// delete. `key` itself stays minted for back-compat (t26/t32 and hand-written values
// reference it) but carries no fleet_harness, so it is not part of the harness set.
export const litellmHarnessKey = (runtime: string) => `${litellmSecretKey}-${runtime}`;
// Every Secret key that holds a tenant LiteLLM virtual key (the legacy bare `key`
// plus the per-runtime family) — the set limits updates and offboarding deletes.
export const isLiteLLMKey = (k: string) => k === litellmSecretKey || k.startsWith(`${litellmSecretKey}-`);
// The claude-mem guard credential (deploy/claude-mem/guard.mjs) rides in the same
// per-tenant Secret: the RemoteMCPServer names the key, the substrate egress gateway
// substitutes the header. Lowercase because that is how the CRD compares it.
export const memoryGuardSecretKey = 'MEMORY_GUARD_TOKEN';
export const memoryGuardHeader = 'authorization';
// The bare alias belongs to the legacy `key`; every per-runtime key must carry the
// runtime suffix because LiteLLM enforces alias uniqueness.
export const keyAlias = (orgId: string, projectId: string, runtime?: string) =>
  runtime ? `fleet:${orgId}:${projectId}:${runtime}` : `fleet:${orgId}:${projectId}`;

export interface OrgNamingInput {
  orgId: string;
  orgSlug: string;
  dedicatedPool?: boolean;
  sharedNamespace?: string;
  projectSlug?: string;
  /** projects.agent_namespace, when the caller has a project row. See modeFor. */
  agentNamespace?: string | null;
}

export interface TenantNaming {
  mode: TenantMode;
  orgId: string;
  /** The per-org disambiguator. Non-empty only in shared mode. */
  token: string;
  namespace: string;
  release: string;
  secret: string;
  secretKey: typeof litellmSecretKey;
  workerPool: string;
  serviceAccount: string;
  /** k8s tenancy label value and the snapshot-root segment. */
  tenantId: string;
  namePrefix: string;
  nameSuffix: string;
  obj(kind: string, name: string): string;
  agent(modelId: string): string;
  model(modelId: string): string;
  template(modelId: string): string;
  harness(name: string): string;
  egress(name: string): string;
  mcp(name: string): string;
  snapshotRoot(root: string): string;
}

// The chart's objectName is <prefix><kind>-<name><suffix>, and a k8s name is capped
// at 63 characters. This is that contract, in TypeScript.
const NAME_LIMIT = 63;

// The 8 hex characters of the org id that disambiguate one tenant's objects from
// another's inside the shared namespace.
const TOKEN_LIMIT = 8;

export const orgToken = (orgId: string) => orgId.replace(/-/g, '').slice(0, TOKEN_LIMIT);

// The worst case of the 63-character budget is a shared-mode template name,
// `template-<id>-coding-<token>`, because it carries every part at once. A catalog id
// longer than this cannot be named in shared mode, so it is refused at boot instead of
// partway through an org's onboarding.
export const MAX_MODEL_ID_LENGTH = NAME_LIMIT - 'template-'.length - '-coding'.length - '-'.length - TOKEN_LIMIT;

export function modeFor(org: { id: string; slug: string; dedicated_pool?: boolean }, agentNamespace?: string | null): TenantMode {
  // An org row whose slug still differs from its id was created before uuid slugs,
  // whatever the projects table says. The namespace check is the belt: a legacy org
  // read through a project row that already points at org-<slug> must not be
  // re-derived as a new-mode name.
  if (agentNamespace?.startsWith('org-')) return 'legacy';
  return org.slug !== org.id ? 'legacy' : org.dedicated_pool ? 'dedicated' : 'shared';
}

export function resolveNaming(input: OrgNamingInput): TenantNaming {
  const { orgId, orgSlug, projectSlug = 'default' } = input;
  const sharedNs = input.sharedNamespace ?? SHARED_NAMESPACE;
  const mode = modeFor({ id: orgId, slug: orgSlug, dedicated_pool: input.dedicatedPool }, input.agentNamespace);
  const token = mode === 'shared' ? orgToken(orgId) : '';

  const base =
    mode === 'legacy'
      ? {
          namespace: `org-${orgSlug}`,
          release: `${orgSlug}-kagent-tenant`,
          secret: `litellm-${orgSlug}-${projectSlug}`,
          workerPool: `org-${orgSlug}`,
          serviceAccount: `org-${orgSlug}-pool`,
          tenantId: orgSlug,
          namePrefix: `${orgSlug}-`,
          nameSuffix: '',
        }
      : mode === 'shared'
        ? {
            namespace: sharedNs,
            release: `kagent-${token}`,
            secret: `secrets-litellm-${token}`,
            workerPool: SHARED_WORKER_POOL,
            serviceAccount: SHARED_SERVICE_ACCOUNT,
            tenantId: orgId,
            namePrefix: '',
            nameSuffix: `-${token}`,
          }
        : {
            namespace: `tenant-${orgId}`,
            release: 'kagent',
            secret: 'secrets-litellm',
            workerPool: `pool-${orgId}`,
            serviceAccount: `sa-${orgId}`,
            tenantId: orgId,
            namePrefix: '',
            nameSuffix: '',
          };

  const obj = (kind: string, name: string) => `${base.namePrefix}${kind}-${name}${base.nameSuffix}`;

  return {
    mode,
    orgId,
    token,
    ...base,
    secretKey: litellmSecretKey,
    obj,
    agent: (modelId) => obj('agent', `${modelId}-worker`),
    model: (modelId) => obj('model', modelId),
    template: (modelId) => obj('template', `${modelId}-coding`),
    harness: (name) => obj('harness', name),
    egress: (name) => obj('egress', name),
    mcp: (name) => obj('mcp', name),
    snapshotRoot: (root) => `${root}/${base.tenantId}`,
  };
}

// Every name the chart would render for this catalog, so an over-long model id fails
// here — before a Secret is minted and the substrate release is touched — rather than
// partway through helm upgrade with the tenant half-provisioned.
export function assertNamesFit(naming: TenantNaming, catalog: readonly { id: string }[]): void {
  const names = [
    naming.namespace,
    naming.release,
    naming.secret,
    naming.workerPool,
    naming.serviceAccount,
    ...catalog.flatMap((m) => [naming.agent(m.id), naming.model(m.id), naming.template(m.id)]),
  ];
  const offender = names.find((name) => name.length > NAME_LIMIT);
  if (offender) {
    const err = new Error(
      `tenant name "${offender}" is ${offender.length} characters; the Kubernetes limit is ${NAME_LIMIT}` +
        ` (mode "${naming.mode}", longest model id ${Math.max(0, ...catalog.map((m) => m.id.length))})`,
    ) as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
}

// The per-model agent beside a project's provisioned one, read from the name that
// already exists rather than from a slug: the wizard installs
// `<slug>-agent-<model>-worker`, the platform provisioner installs
// `agent-<model>-worker` or `agent-<model>-worker-<project>` in a `tenant-<uuid>`
// namespace. Only the middle segment is the model, so swapping it is what keeps a
// model choice on every shape.
function modelSegment(baseName: string): { start: number; end: number } | undefined {
  const dash = baseName.indexOf('-agent-');
  const start = dash === -1 ? 0 : dash + 1;
  if (!baseName.startsWith('agent-', start)) return undefined;
  const worker = baseName.indexOf('-worker', start);
  const model = baseName.slice(start + 'agent-'.length, worker);
  // An empty model is the legacy single agent `<tenant>-agent-worker`: it is not
  // named per model, so there is no sibling to dial and no model to read back.
  if (worker === -1 || model === '') return undefined;
  return { start: start + 'agent-'.length, end: worker };
}

export function modelAgent(baseName: string, modelId: string): string {
  const segment = modelSegment(baseName);
  if (!segment) return baseName;
  return `${baseName.slice(0, segment.start)}${modelId}${baseName.slice(segment.end)}`;
}

// The model id an agent name carries, which is how a conversation with no explicit
// choice learns what actually ran.
export function agentModel(baseName: string): string | undefined {
  const segment = modelSegment(baseName);
  return segment ? baseName.slice(segment.start, segment.end) : undefined;
}

// LiteLLM model list for teams/keys: the catalog verbatim plus the OpenRouter
// passthrough wildcard, so new openrouter/<author>/<model> ids need no re-mint.
//
// A catalog row carrying the decision hook also grants the Laya alias, because that row is the
// only reason `laya-decision` exists in the proxy's model_list (deploy/litellm/values-base.yaml)
// and a key that cannot name it would force the decision leg to dial Laya's in-cluster URL —
// past the metering, the budget and the trace, which is the thing keeping it behind the gateway
// is for. The constant is spelled here rather than imported from tenant-values.ts because this
// module is the one the fix scripts and the key minter both read.
export const LITELLM_LAYA_MODEL = 'laya-decision';

export function litellmModelList(catalog: readonly { model: string; decisionHook?: boolean }[]): string[] {
  return [
    ...new Set([
      ...catalog.map((m) => m.model),
      ...(catalog.some((m) => m.decisionHook === true) ? [LITELLM_LAYA_MODEL] : []),
      'openrouter/*',
    ]),
  ];
}

// The MCP servers a tenant key may reach through the gateway (ARC-74 D), derived from the catalog the
// same way the model grant is: a row that declares no `mcpViaGateway` contributes nothing, so a fleet
// with no opt-in mints exactly the teams and keys it minted before this existed.
//
// The union is over the WHOLE catalog when no runtime is given (that is the TEAM grant), and over
// one runtime's rows when it is (that is the KEY grant, since a key belongs to one runtime). Both are
// needed because a key may only name servers its team allows: validate_key_mcp_servers_against_team
// answers a key that over-reaches its team with a 403, so the team carries the outer set and each key
// the inner one.
//
// `pluginIds` is the org's plugin selection (absent = the deployment decides). It narrows the grant to
// the servers the tenant actually registers, which is the same set tenant-values.ts fronts. Without it
// the two would drift: a BYO runtime's EgressPolicy authenticates the whole LiteLLM origin, so an agent
// whose org DECLINED the webfetch plugin could still POST /mcp and get webfetch back — the plugin
// checkbox turning a tool off is the promise being broken, in the one direction that matters.
export function litellmMcpGrant(
  catalog: readonly { mcpViaGateway?: readonly string[]; runtime?: string }[],
  runtime?: string,
  pluginIds?: readonly string[],
): string[] {
  const rows = runtime === undefined ? catalog : catalog.filter((m) => (m.runtime ?? 'kagent') === runtime);
  const off = new Set<string>(
    pluginIds === undefined ? [] : SHARED_MCP_SERVERS.filter((s) => !pluginIds.includes(s.name)).map((s) => s.gatewayName),
  );
  return [...new Set(rows.flatMap((m) => m.mcpViaGateway ?? []))].filter((g) => !off.has(g)).sort();
}
// --- per-tenant OpenRouter credentials, named by the org's uuid ---
//
// The org TOKEN (8 hex of the immutable uuid) is what names all four objects, never the
// slug: a rename must not be able to orphan a workspace, a credential or a deployment under
// a name nothing derives any more. It is also why these are safe in shared mode, where one
// namespace holds every tenant.
//
// The prefix IS the isolation boundary, and now it is a boundary of exact names rather than a
// pattern: wiring creates one deployment per catalog model the release asks for, all of them
// reading `<token>/openrouter/<author>/<model>`. The platform's `openrouter/*` cannot see a
// request that starts with a token segment (PatternMatchRouter matches with re.match), no other
// org's row can either, and a name outside this org's catalog simply has no row to resolve to.
// Nothing else — no access group, no team id — has to hold for the two to stay apart, which is
// what makes this work on the OSS proxy where team scoping is Enterprise-gated.
//
// The `*` survives as a GRANT pattern only. As a `model_name` it is a row LiteLLM expands: see
// clients/litellm.ts `newByokDeployment`.
export const byokModelDir = (orgId: string) => `${orgToken(orgId)}/openrouter/`;
export const byokModelPrefix = (orgId: string) => `${byokModelDir(orgId)}*`;
export const byokCredentialName = (orgId: string) => `byok-${orgToken(orgId)}`;
// OpenRouter's slug pattern is ^[a-z0-9]+(?:-[a-z0-9]+)*$; the token satisfies it.
export const byokWorkspaceSlug = (orgId: string) => `fleet-${orgToken(orgId)}`;

// The model an agent asks LiteLLM for: the org's own prefix over the catalog row's model id.
// Returns the input untouched for a row that is not an OpenRouter alias, so a qoder or
// mock-gpt agent renders exactly as it did before this feature existed.
export function byokModelName(orgId: string, model: string): string {
  return isLiteLlmOpenRouterAlias(model) ? `${orgToken(orgId)}/${model}` : model;
}

// A tenant key's grant list must name the org's own pattern (see the comment above): the
// wildcard it already carries will not match a prefixed request. Deduped because onboarding
// and a mid-life rewire both call this, and a repeated grant is noise in /key/info.
export function byokKeyGrants(orgId: string, catalog: readonly { model: string }[]): string[] {
  const openrouter = catalog.some((m) => isLiteLlmOpenRouterAlias(m.model));
  return [...new Set([...litellmModelList(catalog), ...(openrouter ? [byokModelPrefix(orgId)] : [])])];
}

export function assertRfc1123Slug(slug: string): void {
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(slug) || slug === 'atespaces') {
    const err = new Error(`invalid slug "${slug}": lowercase alphanumerics and '-', no leading/trailing '-'`) as Error & {
      statusCode?: number;
    };
    err.statusCode = 400;
    throw err;
  }
}
