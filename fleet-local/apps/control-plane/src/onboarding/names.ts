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
// namespace, pool, service account and the substrate credential gate for that
// namespace come from scripts/setup/s07b-shared-tenant.sh and outlive every tenant.

export type TenantMode = 'legacy' | 'shared' | 'dedicated';

export const SHARED_NAMESPACE = 'tenant-common';
export const litellmSecretKey = 'key';
export const keyAlias = (orgId: string, projectId: string) => `fleet:${orgId}:${projectId}`;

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
            workerPool: 'pool-common',
            serviceAccount: 'sa-common',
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

// LiteLLM model list for teams/keys: the catalog verbatim plus the OpenRouter
// passthrough wildcard, so new openrouter/<author>/<model> ids need no re-mint.
export function litellmModelList(catalog: readonly { model: string }[]): string[] {
  return [...new Set([...catalog.map((m) => m.model), 'openrouter/*'])];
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
