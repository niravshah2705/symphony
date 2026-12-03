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
import { loadStates } from '../db/onboarding.ts';
import type { ProjectRow } from '../db/projects.ts';
import { agentModel } from './names.ts';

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
  return modelsFromAgentRecord(states.agent?.result, project);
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
  const models = [...new Set(names.map((name) => (typeof name === 'string' ? agentModel(name) : undefined)).filter((m): m is string => Boolean(m)))];
  if (models.length === 0) return undefined;
  return { models, ...(project.agent_name ? { defaultModel: agentModel(project.agent_name) } : {}) };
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
