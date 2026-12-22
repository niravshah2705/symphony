// Which models THIS tenant can actually run.
//
// The picker and the facade have to agree with the agents onboarding installed,
// not with the platform catalog. A tenant is a subset: a codex-only org has
// `agent-nemotron-codex-worker` and nothing else, so offering it `mock` means the
// facade dials a kagent Agent that does not exist and the human gets the
// controller's `task not found` with no hint that the choice was never available.
//
// Read from the onboarding record, not the cluster: `kubectl get agents` answers in
// 3.4-5.2 s from inside the BFF pod — far too slow for a path the chat page hits on
// every load — and the agent step has already waited for Ready and written down
// exactly these names (`onboarding/steps/agent.ts:24`).
//
// The cluster gets a second, non-blocking vote: an operator may `kubectl apply` the
// manifests the preview renders (or hand-install an agent) without ever running the
// agent step, and the CRs then exist while the record says nothing. The answer is a
// union — record first, plus a process-local TTL cache of label-scoped Agent CR names
// refreshed in the background, never awaited on the request path (the 3.4-5.2 s
// latency rule still holds: a stale cache answers from the record until the refresh
// lands). The Harness tab's "Discover installed agents" button forces that refresh
// now. Note the asymmetry this preserves: `openTurn` still gates on orgs.agent_ids —
// a CR existing is not a grant — so a hand-applied row shows up in the picker and is
// refused at the turn until the org is re-onboarded (or the row added on the Harness
// tab). That refusal is correct: dialing an agent the org was never provisioned
// against is the failure this whole module exists to prevent.
import { loadStates } from '../db/onboarding.ts';
import type { ProjectRow } from '../db/projects.ts';
import { agentModel } from './names.ts';
import { listJson } from '../clients/k8s.ts';

export interface TenantAvailability {
  /** Model ids whose worker is installed in this tenant. */
  models: string[];
  /** The model the project's own agent carries — the honest default. */
  defaultModel?: string;
}

/** Undefined means "not knowable", and every caller must then fall back to the
 *  platform catalog rather than prune to nothing: a tenant provisioned without an
 *  onboarding record, or one whose record predates this field, is not a tenant with
 *  zero working models. */
export async function tenantAvailability(orgId: string, project: ProjectRow): Promise<TenantAvailability | undefined> {
  const states = await loadStates(orgId);
  const db = modelsFromAgentRecord(states.agent?.result, project);
  const cluster = clusterModels(orgId);
  if (cluster === undefined) void refreshClusterModels(orgId);
  return mergeAvailability(db, cluster);
}

/** The pure half: what the agent step wrote down for this project's namespace. */
export function modelsFromAgentRecord(record: unknown, project: ProjectRow): TenantAvailability | undefined {
  const installed = record as { agentNames?: unknown; namespace?: unknown } | undefined;
  const names = Array.isArray(installed?.agentNames) ? (installed!.agentNames as unknown[]) : undefined;
  if (!names?.length) return undefined;
  // A record for a namespace other than the project's describes a different
  // provisioning (the wizard's `org-<slug>` versus the platform's `tenant-<uuid>`),
  // so it says nothing about this project's siblings.
  if (typeof installed?.namespace === 'string' && installed.namespace !== project.agent_namespace) return undefined;
  const models = modelsFromAgentNames(names.filter((n): n is string => typeof n === 'string'));
  if (models.length === 0) return undefined;
  return { models, ...(project.agent_name ? { defaultModel: agentModel(project.agent_name) } : {}) };
}

/** Agent CR / recorded names → the model ids they carry, deduped, order stable. Shared
 *  with the cluster cache so both halves parse names exactly the same way. */
export function modelsFromAgentNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => agentModel(name)).filter((m): m is string => Boolean(m)))];
}

/** Both halves know nothing → undefined (fall back to the catalog); otherwise the
 *  union, record first. `defaultModel` is the record's claim — a discovered CR does
 *  not re-point the project's own agent. */
export function mergeAvailability(db: TenantAvailability | undefined, cluster: string[] | undefined): TenantAvailability | undefined {
  if (!cluster || cluster.length === 0) return db;
  if (!db) return { models: [...cluster] };
  return { models: [...new Set([...db.models, ...cluster])], ...(db.defaultModel ? { defaultModel: db.defaultModel } : {}) };
}

// --- the non-blocking cluster view -----------------------------------------------------

const CLUSTER_TTL_MS = 60_000;
const clusterCache = new Map<string, { models: string[]; fetchedAt: number }>();
let inFlight: Set<string> | undefined;

export function clusterModelsFresh(orgId: string): string[] | undefined {
  const hit = clusterCache.get(orgId);
  return hit && Date.now() - hit.fetchedAt < CLUSTER_TTL_MS ? hit.models : undefined;
}

// undefined = "ask the cluster" (a miss also starts the background refresh); a list,
// possibly empty, = the cached answer. An EMPTY list still merges to nothing, which is
// correct: an org with no Agent CRs anywhere has nothing to add to the record.
function clusterModels(orgId: string): string[] | undefined {
  return clusterModelsFresh(orgId);
}

// Label-scoped, one cluster-wide call (the chart stamps fleet.local/org-id on every
// tenant object, so hand-applied a2ui-style examples that carry the label count too —
// and unlabeled objects deliberately do not, keeping the union inside the org boundary).
// Failures are invisible by design: the record still answers, and the next request
// retries after the TTL. `force` (the discover button) bypasses the TTL but not the
// dedup, so double-clicking cannot stampede kubectl.
export async function refreshClusterModels(orgId: string, force = false): Promise<string[]> {
  if (!force) {
    const fresh = clusterModelsFresh(orgId);
    if (fresh) return fresh;
  }
  inFlight ??= new Set();
  if (inFlight.has(orgId)) return clusterCache.get(orgId)?.models ?? [];
  inFlight.add(orgId);
  try {
    const agents = await listJson<{ metadata?: { name?: string } }>('agents.api.kagent.dev', `fleet.local/org-id=${orgId}`);
    const models = modelsFromAgentNames(agents.map((a) => a.metadata?.name ?? '').filter(Boolean));
    clusterCache.set(orgId, { models, fetchedAt: Date.now() });
    return models;
  } catch {
    return clusterCache.get(orgId)?.models ?? [];
  } finally {
    inFlight.delete(orgId);
  }
}

/** Route-side read for the discover response: the merged picker answer for one project,
 *  cluster list force-refreshed first. */
export async function discoverInstalledModels(orgId: string, project: ProjectRow): Promise<TenantAvailability | undefined> {
  const cluster = await refreshClusterModels(orgId, true);
  const states = await loadStates(orgId);
  return mergeAvailability(modelsFromAgentRecord(states.agent?.result, project), cluster);
}

/**
 * The refusal for a model choice this tenant cannot run: the ids it CAN run, or
 * undefined when the choice stands. An unknown availability is not a veto —
 * refusing on a missing onboarding record would lock out every tenant that was
 * provisioned without one.
 */
export function unavailableModel(modelId: string, tenant: TenantAvailability | undefined): string[] | undefined {
  return tenant && !tenant.models.includes(modelId) ? tenant.models : undefined;
}
