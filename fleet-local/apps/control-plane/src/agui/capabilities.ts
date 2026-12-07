// What the workspace can show before a turn has proven it: the skills, plugins,
// and MCP servers wired into this tenant's agents, and the slash-commands the
// composer offers. The popover counts in the design (Skills (58) & Plugins (4),
// Connected MCP Servers) are not decoration — they are read from the CRs the
// provisioner rendered, so what the UI counts is what the harness actually binds.
//
// The source is the Kubernetes objects, not the DB: the AgentTemplate spec is the
// render contract (onboarding/tenant-values.ts) and it alone knows the skills and
// plugins list. Every read here is best-effort: a BFF without cluster access, a
// project still onboarding, or a CRD the API server does not serve all answer as
// an empty list, never as a failed page — the chat must open regardless of what
// the inventory can say.

import { findProjectById } from '../db/projects.ts';
import { listInNamespace } from '../clients/k8s.ts';

export interface CapabilityItem {
  name: string;
  description?: string;
}

export interface WorkspaceCapabilities {
  skills: CapabilityItem[];
  plugins: CapabilityItem[];
  mcpServers: CapabilityItem[];
  counts: { skills: number; plugins: number; mcpServers: number };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// A catalog entry in the rendered spec is either a bare name or an object with
// one; the chart passes template entries verbatim, so both spellings are real.
const entryName = (entry: unknown): string | undefined => {
  if (typeof entry === 'string') return entry || undefined;
  if (isRecord(entry) && typeof entry.name === 'string') return entry.name || undefined;
  return undefined;
};

const entryDescription = (entry: unknown): string | undefined => {
  if (isRecord(entry) && typeof entry.description === 'string') return entry.description;
  return undefined;
};

function collect(entries: unknown[]): CapabilityItem[] {
  const byName = new Map<string, CapabilityItem>();
  for (const entry of entries) {
    const name = entryName(entry);
    if (!name || byName.has(name)) continue;
    const description = entryDescription(entry);
    byName.set(name, description !== undefined ? { name, description } : { name });
  }
  return [...byName.values()];
}

/**
 * The pure half: AgentTemplate and RemoteMCPServer objects, as kubectl returned
 * them, read into the inventory. Skills and plugins come from every template in
 * the namespace (a tenant renders one per model row, and the workspace asks what
 * the tenant can do, not what one model can); MCP servers are the CRs bound on
 * the templates plus any the namespace declares.
 */
export function capabilitiesFromCrds(
  templates: readonly unknown[],
  mcpServers: readonly unknown[],
): WorkspaceCapabilities {
  const skillEntries: unknown[] = [];
  const pluginEntries: unknown[] = [];
  for (const template of templates) {
    if (!isRecord(template) || !isRecord(template.spec)) continue;
    if (Array.isArray(template.spec.skills)) skillEntries.push(...template.spec.skills);
    if (Array.isArray(template.spec.plugins)) pluginEntries.push(...template.spec.plugins);
  }
  const servers: CapabilityItem[] = [];
  const seen = new Set<string>();
  for (const server of mcpServers) {
    if (!isRecord(server)) continue;
    const name =
      (isRecord(server.metadata) && typeof server.metadata.name === 'string' ? server.metadata.name : undefined) ??
      entryName(server);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = entryDescription(server) ?? (isRecord(server.spec) && typeof server.spec.description === 'string' ? server.spec.description : undefined);
    servers.push(description !== undefined ? { name, description } : { name });
  }
  const skills = collect(skillEntries);
  const plugins = collect(pluginEntries);
  return {
    skills,
    plugins,
    mcpServers: servers,
    counts: { skills: skills.length, plugins: plugins.length, mcpServers: servers.length },
  };
}

// The same empty inventory, for a project with no namespace or a cluster this BFF
// cannot reach — the route answers 200 with nothing, and the UI renders the
// popover with a zero instead of an error.
export const EMPTY_CAPABILITIES: WorkspaceCapabilities = capabilitiesFromCrds([], []);

const AGENT_TEMPLATES = 'agenttemplates.api.kagent.dev';
const REMOTE_MCP_SERVERS = 'remotemcpservers.api.kagent.dev';

export async function workspaceCapabilities(projectId: string): Promise<WorkspaceCapabilities> {
  const project = await findProjectById(projectId).catch(() => undefined);
  const namespace = project?.agent_namespace;
  if (!namespace) return EMPTY_CAPABILITIES;
  const [templates, servers] = await Promise.all([
    listInNamespace(AGENT_TEMPLATES, namespace),
    listInNamespace(REMOTE_MCP_SERVERS, namespace),
  ]);
  return capabilitiesFromCrds(templates, servers);
}
