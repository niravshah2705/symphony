// Render the tenant's REAL cluster manifests for the review panel.
//
// The preview used to return only the values document — correct for the helm-managed
// Apply path, useless to an operator who wants to see (or hand-apply) the objects
// themselves. This runs the same client-side render the fix scripts have always run
// in-pod (t36/t32/t26: `helm template <release> <chart> -n <ns> -f values.json`) and
// prepends the objects onboarding applies OUTSIDE the chart (namespace.ts): the result
// is a `kubectl apply`-able multi-doc stream. It is a review artifact, not a second
// install path — Apply stays helm-managed, and a manual apply skips the steps helm
// does not own (Secret minting, the substrate gate, LiteLLM grants); the preamble
// header says exactly that.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';
import { helm } from '../clients/k8s.ts';
import {
  litellmHarnessKey,
  litellmSecretKey,
  memoryGuardSecretKey,
  SHARED_WORKER_POOL,
  type TenantMode,
  type TenantNaming,
} from './names.ts';
import { litellmKeyedRuntimes, type ModelCatalogEntry } from '@fleet-local/shared';

export interface ManifestRenderResult {
  /** Multi-doc YAML, preamble first. Null only when nothing could be rendered. */
  manifests: string | null;
  release: string;
  namespace: string;
  mode: TenantMode;
  /** Set (instead of throwing) when helm or the chart is unavailable on this host. */
  degraded?: string;
}

// The Secret keys the tenant's objects reference by name. Mirrors what steps/key.ts
// mints (the bare alias plus the per-runtime family) and what the render's secretKeyRefs
// name (guard token, qoder PAT + derived job token) — NAMES only; a value never appears
// in a preview.
function secretKeysFor(catalog: readonly ModelCatalogEntry[]): string[] {
  const keys = [litellmSecretKey, ...litellmKeyedRuntimes(catalog).map(litellmHarnessKey)];
  if (config.claudeMemUrl) keys.push(memoryGuardSecretKey);
  if (catalog.some((m) => m.runtime === 'qoder')) keys.push(config.qoderCredentialSecretKey, config.qoderApiKeyEnv);
  return [...new Set(keys)];
}

/**
 * The raw objects `steps/namespace.ts` applies before helm ever runs, as YAML, plus the
 * honest header a hand-applying operator needs. Pure, so the test pins both halves
 * without a helm binary. A shared-mode org provisions nothing — its objects land in the
 * cluster-owned tenant-common, so the doc says so instead of pretending to create it.
 */
export function manifestPreamble(opts: {
  naming: TenantNaming;
  orgId: string;
  orgSlug: string;
  catalog: readonly ModelCatalogEntry[];
}): string {
  const { naming } = opts;
  const keys = secretKeysFor(opts.catalog).map((k) => `\`${k}\``).join(', ');
  const lines: string[] = [
    '# fleet-local tenant manifests — rendered by the BFF, safe to `kubectl apply -f`.',
    `# org ${opts.orgId} (mode: ${naming.mode}, helm release: ${naming.release})`,
    '#',
    `# BEFORE APPLYING: Secret "${naming.secret}" in namespace "${naming.namespace}" must exist with`,
    `#   the keys these objects reference by name: ${keys}. The onboarding \`key\` step mints`,
    '#   them (LiteLLM virtual keys, BYO credentials); nothing here carries a value.',
    '# A manual apply also skips the onboarding steps helm does not own: the LiteLLM key',
    '#   grants/team, the Flexprice subscription, and — for a freshly hand-created',
    '#   namespace — the substrate credentialProvider gate (namespace.ts ensures the',
    '#   namespace appears in the substrate release policy list). Without that gate,',
    '#   actors schedule but cannot fetch credentials.',
    '# Apply through the Harness tab instead unless you are deliberately bypassing onboarding.',
  ];
  if (naming.mode === 'shared') {
    lines.push(
      '#',
      `# shared mode: namespace "${naming.namespace}", pool "${SHARED_WORKER_POOL}" and service`,
      `#   account "${naming.serviceAccount}" are cluster infrastructure owned by setup`,
      '#   (s07b-shared-tenant.sh / terraform-substrate-gke). No namespace objects below.',
    );
    return lines.join('\n');
  }
  lines.push(
    '---',
    'apiVersion: v1',
    'kind: Namespace',
    'metadata:',
    `  name: ${naming.namespace}`,
    '  labels:',
    "    ate.dev/api-access: 'true'",
    `    kagent.io/tenancy: ${opts.orgSlug}`,
    `    fleet.local/org-id: ${opts.orgId}`,
    '---',
    'apiVersion: v1',
    'kind: ServiceAccount',
    'metadata:',
    `  name: ${naming.serviceAccount}`,
    `  namespace: ${naming.namespace}`,
    `  labels: { fleet.local/org-id: ${opts.orgId} }`,
    '---',
    'apiVersion: ate.dev/v1',
    'kind: WorkerPool',
    'metadata:',
    `  name: ${naming.workerPool}`,
    `  namespace: ${naming.namespace}`,
    '  labels:',
    `    kagent.dev/worker-pool-name: ${naming.workerPool}`,
    `    kagent.dev/worker-pool-namespace: ${naming.namespace}`,
    `    fleet.local/org-id: ${opts.orgId}`,
    'spec:',
    '  replicas: 1',
    '  sandboxClasses:',
    '    - name: gvisor',
    '      configRef: { name: gvisor-default }',
    '  template:',
    `    serviceAccountName: ${naming.serviceAccount}`,
    `  workerImage: ${config.workerImage}`,
  );
  return lines.join('\n');
}

// One tenant's chart objects: run the vendored chart through `helm template` with the
// exact values document onboarding would install, using the shared exec hygiene (0600
// temp values file, argv arrays — k8s.ts run()). Never throws for "this host cannot
// render": the panel degrades with a reason instead of blocking Apply.
export async function renderTenantManifests(opts: {
  values: Record<string, unknown>;
  naming: TenantNaming;
  orgId: string;
  orgSlug: string;
  catalog: readonly ModelCatalogEntry[];
  chart?: string;
}): Promise<ManifestRenderResult> {
  const chart = opts.chart ?? config.tenantChartPath;
  const preamble = manifestPreamble(opts);
  const base = { release: opts.naming.release, namespace: opts.naming.namespace, mode: opts.naming.mode };
  if (!existsSync(join(chart, 'Chart.yaml'))) {
    return { ...base, manifests: preamble, degraded: `chart not found at ${chart} — showing the namespace document only` };
  }
  try {
    const { stdout } = await helm(
      ['template', opts.naming.release, chart, '-n', opts.naming.namespace, '-f', '@file:values.json'],
      undefined,
      { 'values.json': JSON.stringify(opts.values) },
    );
    return { ...base, manifests: `${preamble}\n---\n${stdout.replace(/^---\n/, '')}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const degraded = /ENOENT/.test(message)
      ? 'helm is not installed on this host — showing the namespace document only'
      : `helm template failed: ${message.slice(0, 400)}`;
    return { ...base, manifests: /ENOENT/.test(message) ? preamble : null, degraded };
  }
}
