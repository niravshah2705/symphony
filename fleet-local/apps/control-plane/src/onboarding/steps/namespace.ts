import { config } from '../../config.ts';
import { applyManifest } from '../../clients/k8s.ts';
import { substratePolicies } from '../../clients/substratePolicy.ts';
import { tenantNaming } from '../../tenant-naming.ts';
import { SHARED_WORKER_POOL } from '../names.ts';
import { sharedTenantStatus, setupOwnsSharedGate } from '../sharedTenant.ts';
import type { StepExecutor } from '../machine.ts';

// Diagram 6: the tenant's namespace + its gVisor WorkerPool, and the substrate
// credentialProvider gate that lets actors in that namespace fetch credentials.
//
// Only a legacy or dedicated org provisions anything here. In shared mode the namespace,
// pool and service account are cluster infrastructure — fleet-local provisions them in its
// shared-tenant setup step, GKE in deploy/gcp/terraform-substrate-gke — so this step reads
// them and fails closed, and an org can never re-parent or re-label something its neighbours
// are already using.
export const namespaceStep: StepExecutor = async (ctx) => {
  const n = tenantNaming({ orgId: ctx.orgId, orgSlug: ctx.orgSlug, dedicatedPool: ctx.dedicatedPool });
  if (n.mode === 'shared') return verifySharedNamespace(n.namespace);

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

// The shared namespace must arrive whole: creating the namespace, the pool or the service
// account would make the control plane the owner of cluster infrastructure, which is what lets
// a tenant's teardown delete a pool another tenant is running on. The one thing it does write
// is its own gate entry, and only where no cluster step does — see setupOwnsSharedGate.
async function verifySharedNamespace(ns: string): Promise<Record<string, unknown>> {
  const { available, missing, owner } = await sharedTenantStatus();
  if (!available) {
    throw new Error(
      `the shared tenant namespace is not provisioned — missing: ${missing.join(', ')}. ` +
        `It is cluster infrastructure owned by ${owner}.`,
    );
  }
  if (!setupOwnsSharedGate()) await ensureNamespacePolicy(ns);
  return { namespace: ns, workerPool: SHARED_WORKER_POOL, shared: true };
}

// The substrate release's policy list is patched through the shared writer, which reads
// the live entries and appends: helm replaces lists rather than merging them, so a values
// file here would drop the other tenants' grants.
async function ensureNamespacePolicy(ns: string): Promise<void> {
  const { policies, write } = await substratePolicies();
  if (policies.some((p) => p.atespace === ns && p.allowedNamespaces?.includes(ns))) return;
  await write([...policies, { allowedNamespaces: [ns], atespace: ns }]);
}
