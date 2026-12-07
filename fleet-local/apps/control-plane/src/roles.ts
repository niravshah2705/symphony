// One codebase, three deployment shapes.
//
// `all` is what kind runs today: a single process serves the browser, holds the cluster
// credentials, and owns the timers. `edge` is the hosted BFF on Cloud Run — browser routes
// only, with every helm/kubectl call delegated to the cluster. `cluster` is the in-cluster
// provisioner that receives that delegation.
//
// The split exists because the tenant chart render, the OCI SUBSTRATE_CHART pull and the
// parent-chart `--reuse-values` re-render must have exactly one owner, and reimplementing
// helm in REST against the kube API is how two owners end up on one release. So the API tier
// moves and the mutation tier stays, rather than the whole BFF carrying cluster-admin onto a
// public-internet-facing container.
//
// Nothing here reads process.env: config.ts owns that, so `all` remains the value that makes
// an unconfigured process behave exactly as it did before this file existed.

export type FleetRole = 'all' | 'edge' | 'cluster';

const ROLES: readonly FleetRole[] = ['all', 'edge', 'cluster'];

// Unknown is a refusal, not a fallback to `all`. A typo in a Deployment's env would otherwise
// put a workload that believes it is the cluster leg in front of a browser with no delegate.
export function parseRole(raw: string): FleetRole {
  if (!ROLES.includes(raw as FleetRole)) {
    throw new Error(`FLEET_ROLE must be one of ${ROLES.join('|')} (got "${raw}")`);
  }
  return raw as FleetRole;
}

export function servesBrowser(role: FleetRole): boolean {
  return role !== 'cluster';
}

// Only the dedicated provisioner answers the delegated calls. `all` does not mount the
// endpoint: on kind there is nothing to delegate to, and an always-on cluster-exec route
// behind a token nobody configured is a wider surface than the split asked for.
export function servesClusterApi(role: FleetRole): boolean {
  return role === 'cluster';
}

// True when this process may shell out rather than delegate.
export function holdsClusterAccess(role: FleetRole): boolean {
  return role !== 'edge';
}

// The metering sweep, the approval-expiry sweep and the Qoder rotation are single-writer
// jobs. The provisioner must not start them (it has no business billing tenants), and when
// the edge scales past one instance these move to Cloud Run Jobs behind FLEET_SWEEP_MODE —
// two sweepers double-write flexprice.bulkEvents, which is a wrong invoice, not a warning.
export function runsTimers(role: FleetRole): boolean {
  return role !== 'cluster';
}
