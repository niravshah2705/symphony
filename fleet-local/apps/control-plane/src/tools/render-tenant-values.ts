// Renders one tenant's kagent values document and prints it as JSON.
//
// This entrypoint exists so scripts/fixes/t26-tenant-model-catalog.sh asks the control
// plane what it would render instead of re-deriving the document in jq. That mirror was
// the reason a sync run could silently disagree with onboarding: it dropped the MCP
// description, carried its own claude digest, and could not build a byo harness at all.
// steps/workflow.ts and this file now share the one function that knows the shape.
//
// Run inside the BFF container, where config.ts reads the same fleet-bff-config the
// scripts poll by hand:
//
//   kubectl exec -n fleet-system deploy/fleet-bff -- \
//     node /app/apps/control-plane/dist/tools/render-tenant-values.js <<<"$request"
//
// The request is a JSON object on stdin — the facts only a database row holds:
//   { orgId, orgSlug, projectId, dedicatedPool?, projectSlug?, agentIds?, excludeByo? }
import { readFileSync } from 'node:fs';
import { BYO_RUNTIMES, selectCatalog, type OrgOnboardConfig } from '@fleet-local/shared';
import { config } from '../config.ts';
import { tenantNaming } from '../tenant-naming.ts';
import { assertNamesFit } from '../onboarding/names.ts';
import { buildTenantValues } from '../onboarding/tenant-values.ts';

export interface RenderRequest {
  orgId: string;
  orgSlug: string;
  projectId: string;
  dedicatedPool?: boolean;
  projectSlug?: string;
  /** orgs.agent_ids — an empty list is the whole catalog. */
  agentIds?: readonly string[];
  /**
   * Drop the byo-runtime rows from the document. t26 sets it because those objects are
   * not its to write: a merge that owns a byo harness would replace a working one.
   */
  excludeByo?: boolean;
  /**
   * Whether THIS org's own OpenRouter credential is wired in the proxy. The caller reads it
   * (`GET /model/info` for the `<orgToken>/openrouter/*` row), because this tool is synchronous
   * and cluster-blind by design. Absent renders the pre-BYOK shape — a sync script that forgets
   * to pass it gets today's document, never a half-wired one.
   */
  openRouterByok?: boolean;
  /**
   * Print the deployment catalog this process runs with instead of rendering a document.
   * That is the list *after* `withByoCatalog`, so it carries the BYO rows a pinned image
   * brings; `cm/fleet-bff-config .data.FLEET_MODELS` is only its input. A sync script's
   * ownership and pruning decisions are made against the catalog the control plane renders
   * from, so it reads them back from here.
   */
  deployCatalog?: boolean;
  /**
   * The org's saved harness config, applied as render overrides exactly as the
   * workflow step does. Its agentIds (when present) replace `agentIds`: the route
   * keeps orgs.agent_ids in sync with the saved config, but a preview of an
   * unsaved draft must render the draft.
   */
  overrides?: OrgOnboardConfig;
}

export function renderTenantValues(request: RenderRequest) {
  const orgId = required(request.orgId, 'orgId');
  const orgSlug = required(request.orgSlug, 'orgSlug');
  const projectId = required(request.projectId, 'projectId');
  const naming = tenantNaming({
    orgId,
    orgSlug,
    dedicatedPool: request.dedicatedPool === true,
    projectSlug: request.projectSlug ?? 'default',
  });
  let catalog = selectCatalog(
    config.modelCatalog,
    request.overrides?.agentIds ?? request.agentIds ?? [],
  );
  if (request.excludeByo) {
    const byo: readonly string[] = BYO_RUNTIMES;
    catalog = catalog.filter((m) => !byo.includes(m.runtime ?? ''));
  }
  // The same pre-flight workflow.ts runs before `helm upgrade --install`: an over-long
  // catalog id is a chart-referential failure that names nothing useful, so it must be
  // refused here rather than mid-apply.
  assertNamesFit(naming, catalog);
  return buildTenantValues({
    orgId,
    naming,
    projectId,
    catalog,
    overrides: request.overrides,
    cfg: {
      snapshotRoot: config.snapshotRoot,
      litellmUrl: config.litellmUrl,
      openRouterByok: request.openRouterByok === true,
      qoderApiKeyEnv: config.qoderApiKeyEnv,
      qoderAskTools: config.qoderAskTools,
      qoderBearerOrigins: config.qoderBearerOrigins,
      qoderGrantOrigins: config.qoderGrantOrigins,
      qoderModelBaseUrl: config.qoderModelBaseUrl,
      npmGrantOrigins: config.npmGrantOrigins,
      customClaudeImage: config.customClaudeImage,
      byo: config.byo,
      claudeMemUrl: config.claudeMemUrl,
    },
  });
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`render-tenant-values: ${field} is required`);
  }
  return value;
}

function main(): void {
  const request = JSON.parse(readFileSync(0, 'utf8')) as RenderRequest;
  const out = request.deployCatalog ? config.modelCatalog : renderTenantValues(request);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

// Imported by tests as a module; executed only when invoked as a script.
if (process.argv[1]?.endsWith('/render-tenant-values.js')) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  }
}
