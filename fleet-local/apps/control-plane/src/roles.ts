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

// Where the single-writer sweeps run: in this process, or as Cloud Run Jobs.
export type SweepMode = 'interval' | 'job';

const SWEEP_MODES: readonly SweepMode[] = ['interval', 'job'];

// Unknown is a refusal, same rule as FLEET_ROLE. A typo here is otherwise invisible from
// outside: the service boots, and either nothing bills (timers off, no Jobs) or two things
// bill (timers on, Jobs scheduled) — and the second one is silent until an invoice is wrong.
export function parseSweepMode(raw: string): SweepMode {
  if (!SWEEP_MODES.includes(raw as SweepMode)) {
    throw new Error(`FLEET_SWEEP_MODE must be one of ${SWEEP_MODES.join('|')} (got "${raw}")`);
  }
  return raw as SweepMode;
}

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

// True when this process answers the wallet gate. It is deliberately NOT servesClusterApi:
// that predicate is about cluster-exec, and `all` refuses to mount it because a
// kubectl/helm route behind a token nobody configured is a wider surface than kind needs.
// The gate is the opposite trade — it holds no kube credential, writes nothing, and its only
// caller is the LiteLLM pod, which on both the kind stack and terraform-fleet runs beside a
// control plane in role `all`. Gating it on `cluster` would mean the URL the proxy ships
// resolves only on a Deployment no installer applies.
export function servesUsageGate(role: FleetRole): boolean {
  return role !== 'edge';
}

// True when this process may shell out rather than delegate.
export function holdsClusterAccess(role: FleetRole): boolean {
  return role !== 'edge';
}

// True when this process may start the sweep timers itself. The provisioner must not
// (it has no business billing tenants). Under `job` mode even the edge stays silent: a Cloud Run
// Job owns the tick, and two sweepers double-write flexprice.bulkEvents — a wrong invoice, not
// a warning. The advisory lock in db/advisory.ts is what covers the window where a rollout
// leaves an interval-mode revision running beside a scheduled Job.
export function runsTimers(role: FleetRole, sweepMode: SweepMode = 'interval'): boolean {
  return role !== 'cluster' && sweepMode === 'interval';
}
