import { config } from '../config.ts';
import { getJson } from '../clients/k8s.ts';
import { substratePolicies } from '../clients/substratePolicy.ts';
import { SHARED_NAMESPACE, SHARED_SERVICE_ACCOUNT, SHARED_WORKER_POOL } from './names.ts';

// The shared tenant is cluster infrastructure: every organisation created without a
// dedicated worker pool runs in it. The control plane reads it and never creates it, so the
// question "can an org be created in shared mode right now?" has one answer that both the
// create route (before it writes a row) and the onboarding step (three hops later) must give
// the same way — otherwise a browser is told to run a cluster command that its own deployment
// does not use.
//
// This module is read-only by construction: GET /api/me calls it on every shell render. The
// one write that shared mode does perform — appending the namespace to the credential gate —
// lives in onboarding/steps/namespace.ts, not here.

interface NamespaceGate {
  // kubectl's JSON puts labels under metadata, not at the top level: reading
  // `namespace.labels` is always undefined, which made every shared-mode org report its
  // own namespace as ungated.
  metadata?: { labels?: Record<string, string> };
}

export interface SharedTenantStatus {
  available: boolean;
  /** What is absent, in the order an operator should fix it. Empty when available. */
  missing: string[];
  /** Who provisions those objects on THIS deployment, as one sentence. */
  owner: string;
}

// The gate has no other producer once the substrate is not a helm release: `ate-setup`
// installs the ConfigMap with an empty list and nothing in the deploy path appends to it, so
// on the configmap backend the control plane adds the shared namespace's own entry during
// onboarding. On helm the entry belongs to cluster setup, and repairing it here would hide a
// half-run install.
export function setupOwnsSharedGate(): boolean {
  return config.substratePolicyBackend === 'helm';
}

export function sharedTenantOwner(): string {
  return setupOwnsSharedGate()
    ? 'fleet-local/scripts/setup/s07b-shared-tenant.sh'
    : `deploy/gcp/terraform-substrate-gke with shared_tenancy_enabled=true (and shared_tenant_worker_image set)`;
}

export async function sharedTenantStatus(): Promise<SharedTenantStatus> {
  const ns = config.sharedNamespace || SHARED_NAMESPACE;
  const missing: string[] = [];

  const namespace = await getJson<NamespaceGate>('namespace', ns);
  if (!namespace) missing.push(`namespace/${ns}`);
  else if (namespace.metadata?.labels?.['ate.dev/api-access'] !== 'true') {
    missing.push(`namespace/${ns} label ate.dev/api-access=true`);
  }

  // The pool and the service account are named by the shared branch of resolveNaming, so the
  // same constants are read here: a probe that guessed different names would report a
  // provisioned tenant as missing.
  if (!(await getJson('serviceaccount', SHARED_SERVICE_ACCOUNT, ns))) {
    missing.push(`serviceaccount/${SHARED_SERVICE_ACCOUNT}`);
  }
  if (!(await getJson('workerpool', SHARED_WORKER_POOL, ns))) missing.push(`workerpool/${SHARED_WORKER_POOL}`);

  if (setupOwnsSharedGate() && !(await hasSharedNamespacePolicy(ns))) {
    missing.push(`substrate credentialProvider gate for ${ns}`);
  }

  return { available: missing.length === 0, missing, owner: sharedTenantOwner() };
}

async function hasSharedNamespacePolicy(ns: string): Promise<boolean> {
  try {
    const { policies } = await substratePolicies();
    return policies.some((p) => p.atespace === ns);
  } catch {
    // A gate that cannot be read is a gate that cannot be relied on: the step reports it
    // missing rather than pretending the tenant is provisioned.
    return false;
  }
}
