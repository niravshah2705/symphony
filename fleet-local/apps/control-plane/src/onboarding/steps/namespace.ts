import { config } from '../../config.ts';
import { applyManifest, getJson } from '../../clients/k8s.ts';
import { substratePolicies } from '../../clients/substratePolicy.ts';
import { tenantNaming } from '../../tenant-naming.ts';
import type { StepExecutor } from '../machine.ts';

interface NamespaceGate {
  // kubectl's JSON puts labels under metadata, not at the top level: reading
  // `namespace.labels` is always undefined, which made every shared-mode org report its
  // own namespace as ungated.
  metadata?: { labels?: Record<string, string> };
}

// Diagram 6: the tenant's namespace + its gVisor WorkerPool, and the substrate
// credentialProvider gate that lets actors in that namespace fetch credentials.
//
// Only a legacy or dedicated org provisions anything here. In shared mode the namespace,
// pool, service account and gate are cluster infrastructure owned by
// scripts/setup/s07b-shared-tenant.sh: this step reads them and fails closed, so an org
// can never re-parent or re-label something its neighbours are already using.
export const namespaceStep: StepExecutor = async (ctx) => {
  const n = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool });
  if (n.mode === 'shared') return verifySharedNamespace(n.namespace, n.workerPool, n.serviceAccount);

  const ns = n.namespace;
  const pool = n.workerPool;

  await applyManifest(
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: ns,
        labels: {
          'ate.dev/api-access': 'true',
          'kagent.io/tenancy': ctx.orgSlug,
          'fleet.local/org-id': ctx.orgId,
        },
      },
    }),
  );

  await applyManifest(
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: { name: n.serviceAccount, namespace: ns, labels: { 'fleet.local/org-id': ctx.orgId } },
    }),
  );

  await applyManifest(
    JSON.stringify({
      apiVersion: 'ate.dev/v1',
      kind: 'WorkerPool',
      metadata: {
        name: pool,
        namespace: ns,
        labels: {
          'kagent.dev/worker-pool-name': pool,
          'kagent.dev/worker-pool-namespace': ns,
          'fleet.local/org-id': ctx.orgId,
        },
      },
      spec: {
        replicas: 1,
        sandboxClasses: [{ name: 'gvisor', configRef: { name: 'gvisor-default' } }],
        // The name comes from the org row, never from the pool: `${pool}-pool` would
        // read "pool-common-pool" the moment a shared-mode pool is reused here.
        template: { serviceAccountName: n.serviceAccount },
        workerImage: config.workerImage,
      },
    }),
  );

  await ensureNamespacePolicy(ns);
  return { namespace: ns, workerPool: pool, shared: false };
};

// The shared namespace must arrive whole: creating the missing piece would make the
// control plane the owner of cluster infrastructure, which is what lets a tenant's
// teardown delete a pool another tenant is running on.
async function verifySharedNamespace(ns: string, pool: string, serviceAccount: string): Promise<Record<string, unknown>> {
  const missing: string[] = [];
  const namespace = await getJson<NamespaceGate>('namespace', ns);
  if (!namespace) missing.push(`namespace/${ns}`);
  else if (namespace.metadata?.labels?.['ate.dev/api-access'] !== 'true') {
    missing.push(`namespace/${ns} label ate.dev/api-access=true`);
  }
  if (!(await getJson('serviceaccount', serviceAccount, ns))) missing.push(`serviceaccount/${serviceAccount}`);
  if (!(await getJson('workerpool', pool, ns))) missing.push(`workerpool/${pool}`);
  if (!(await hasNamespacePolicy(ns))) missing.push(`substrate credentialProvider gate for ${ns}`);

  if (missing.length) {
    throw new Error(
      `the shared tenant namespace is not provisioned — missing: ${missing.join(', ')}. ` +
        'Run scripts/setup/s07b-shared-tenant.sh before onboarding this organisation.',
    );
  }
  return { namespace: ns, workerPool: pool, shared: true };
}

// The substrate release's policy list is patched through the shared writer, which reads
// the live entries and appends: helm replaces lists rather than merging them, so a values
// file here would drop the other tenants' grants.
async function ensureNamespacePolicy(ns: string): Promise<void> {
  const { policies, write } = await substratePolicies();
  if (policies.some((p) => p.atespace === ns && p.allowedNamespaces?.includes(ns))) return;
  await write([...policies, { allowedNamespaces: [ns], atespace: ns }]);
}

async function hasNamespacePolicy(ns: string): Promise<boolean> {
  const { policies } = await substratePolicies();
  return policies.some((p) => p.atespace === ns);
}
