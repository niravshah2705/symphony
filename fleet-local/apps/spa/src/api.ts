import type {
  ContextReport,
  CreateOptions,
  HarnessSetupAnswer,
  LangfuseTrace,
  ModelOption,
  OffboardStates,
  OnboardCatalog,
  Org,
  OrgOnboardConfig,
  OrgRow,
  OrgStatus,
  PendingInterrupt,
  Project,
  ReconciledCosts,
  Session,
  SharedTenantStatus,
  States,
  ThreadTranscript,
  User,
  WorkspaceCapabilities,
} from './types';

import { apiUrl, authHeaders, isHosted, requestCredentials } from './transport';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function send(url: string, init: RequestInit | undefined, force: boolean): Promise<Response> {
  // credentials and headers are set AFTER ...init on purpose: a caller that passed its own
  // init must not be able to restore the cookie transport this deployment cannot use.
  return fetch(apiUrl(url), {
    ...init,
    credentials: requestCredentials(),
    headers: await authHeaders(init?.headers, force),
  });
}

// A 401 in the hosted deployment is usually a stale ID token rather than a signed-out user,
// so refresh once and retry. Dev/kind keeps the single call it always made.
async function request(url: string, init?: RequestInit): Promise<Response> {
  const res = await send(url, init, false);
  if (res.status !== 401 || !isHosted()) return res;
  return send(url, init, true);
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await request(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ApiError(res.status, text || res.statusText);
  }
  return (await res.json()) as T;
}

// The POST endpoints that stream SSE: onboarding and offboarding. The chat
// streams through the AG-UI runtime instead, which owns its own transport.
// EventSource is GET-only, so we read the fetch body and split blocks ourselves.
export async function postSSE(
  url: string,
  body: unknown,
  onEvent: (event: string, data: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new ApiError(res.status, text || res.statusText);
  }
  await readSSE(res.body, onEvent);
}

// The GET endpoints that stream SSE: watching an onboarding the browser did not start.
export async function getSSE(
  url: string,
  onEvent: (event: string, data: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await request(url, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new ApiError(res.status, text || res.statusText);
  }
  await readSSE(res.body, onEvent);
}

async function readSSE(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      const payload = data.join('\n');
      if (payload) onEvent(event, payload);
    }
  }
}

export const api = {
  models: (orgId: string, projectId: string) =>
    json<{ models: ModelOption[] }>(`/api/orgs/${orgId}/projects/${projectId}/models`),
  // `capabilities` is absent from a BFF that predates the shared-tenant probe, so every
  // consumer treats it as "unknown" rather than "unavailable".
  me: () =>
    json<{ user: User; orgs: Org[]; capabilities?: { sharedTenant?: SharedTenantStatus } }>('/api/me'),
  logout: () => json<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  listOrgs: () => json<{ orgs: Org[] }>('/api/orgs'),
  // No slug: the server mints the uuid that names every cluster object for this org.
  // `agentIds` is omitted — not sent empty — when everything is ticked, so the row stores
  // the whole-catalog restriction and a model added to the catalog later still reaches it.
  // `setup` is the simplified create ask; the server DERIVES the catalog row from it and
  // persists the resulting config in the same write (mutually exclusive with agentIds).
  createOrg: (name: string, dedicatedPool = false, agentIds?: string[], setup?: HarnessSetupAnswer) =>
    json<{ org: OrgRow; setupNotes?: string[] }>('/api/orgs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        dedicatedPool,
        ...(setup !== undefined ? { setup } : agentIds && agentIds.length > 0 ? { agents: agentIds } : {}),
      }),
    }),
  // Owner-only. Disable is a pure status write, so nothing in the cluster moves and
  // re-enabling needs no re-onboarding.
  setOrgStatus: (orgId: string, status: Extract<OrgStatus, 'active' | 'disabled'>) =>
    json<{ org: OrgRow }>(`/api/orgs/${orgId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    }),
  getOnboard: (orgId: string) => json<{ states: States }>(`/api/orgs/${orgId}/onboard`),
  // The New-org form's data: the live catalog collapsed into rows + the feature axes the
  // server-side derivation understands. No org needed — this is what retires the old
  // static AGENT_CHOICES list.
  getCreateOptions: () => json<CreateOptions>('/api/onboard/create-options'),
  // The Harness tab's dropdown data plus the org's saved config.
  getOnboardCatalog: (orgId: string) => json<OnboardCatalog>(`/api/orgs/${orgId}/onboard/catalog`),
  // Owner-only: persists the whole document and keeps orgs.agent_ids in sync with it.
  putOnboardConfig: (orgId: string, config: OrgOnboardConfig) =>
    json<{ config: OrgOnboardConfig; agentIds: string[] }>(`/api/orgs/${orgId}/onboard-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    }),
  // Read-only render of what the next run would apply: a draft in the body, else the saved
  // row. `manifests: true` additionally runs the vendored chart through `helm template`
  // server-side and returns the kubectl-applyable multi-doc set (Apply stays helm-managed).
  previewOnboard: (orgId: string, config?: OrgOnboardConfig, manifests = false) =>
    json<{
      values: unknown;
      yaml: string;
      manifests?: string | null;
      release?: string;
      namespace?: string;
      mode?: string;
      degraded?: string;
    }>(`/api/orgs/${orgId}/onboard/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(config === undefined ? {} : { config }),
        ...(manifests ? { render: 'manifests' } : {}),
      }),
    }),
  // Owner-only: re-read the cluster's Agent CRs now (bypassing the picker's 60s cache) so a
  // hand-applied manifest set shows up without waiting. Returns the merged picker answer.
  discoverOnboard: (orgId: string) =>
    json<{ models: string[]; note?: string }>(`/api/orgs/${orgId}/onboard/discover`, { method: 'POST' }),
  // `config` applies the (unsaved) harness selections: the route validates and persists
  // them BEFORE starting the run, so the SSE machine renders the same document.
  runOnboard: (
    orgId: string,
    onEvent: (e: string, d: string) => void,
    signal?: AbortSignal,
    config?: OrgOnboardConfig,
  ) => postSSE(`/api/orgs/${orgId}/onboard`, config === undefined ? {} : { config }, onEvent, signal),
  watchOnboard: (orgId: string, onEvent: (e: string, d: string) => void, signal?: AbortSignal) =>
    getSSE(`/api/orgs/${orgId}/onboard/events`, onEvent, signal),
  getOffboard: (orgId: string) =>
    json<{ status: OrgStatus; states: OffboardStates }>(`/api/orgs/${orgId}/offboard`),
  runOffboard: (orgId: string, onEvent: (e: string, d: string) => void, signal?: AbortSignal) =>
    postSSE(`/api/orgs/${orgId}/offboard`, {}, onEvent, signal),
  listProjects: (orgId: string) => json<{ projects: Project[] }>(`/api/orgs/${orgId}/projects`),
  listSessions: (orgId: string, projectId?: string) =>
    json<{ sessions: Session[] }>(
      `/api/orgs/${orgId}/sessions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  getCosts: (orgId: string, days = 30) =>
    json<ReconciledCosts>(`/api/orgs/${orgId}/costs?days=${days}`),
  getTraces: (orgId: string, sessionId?: string) =>
    json<{ traces: LangfuseTrace[] }>(
      `/api/orgs/${orgId}/traces${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
    ),
  closeSession: (orgId: string, sessionId: string) =>
    json<{ session: Session }>(`/api/orgs/${orgId}/sessions/${sessionId}/close`, { method: 'POST' }),
  // What a conversation is paused on, read live from the task. The run stream that first
  // said so is long closed by the time a reload asks, and answering is the run endpoint's
  // job — this only tells the client there is a question to answer.
  pendingInterrupt: (orgId: string, projectId: string, threadId: string) =>
    json<{ interrupt: PendingInterrupt | null }>(
      `/api/agui/orgs/${orgId}/projects/${projectId}/threads/${encodeURIComponent(threadId)}/interrupt`,
    ),
  // The whole conversation, rebuilt from kagent's task journal, for the resume:
  // a thread reloaded after the stream closed gets its old chat back instead of
  // an empty transcript that silently starts mid-conversation.
  threadMessages: (orgId: string, projectId: string, threadId: string) =>
    json<ThreadTranscript>(
      `/api/agui/orgs/${orgId}/projects/${projectId}/threads/${encodeURIComponent(threadId)}/messages`,
    ),
  // What the workspace counts: skills, plugins, and MCP servers bound on this
  // project's agents. An unreachable cluster answers zeros, never an error.
  capabilities: (orgId: string, projectId: string) =>
    json<WorkspaceCapabilities>(`/api/agui/orgs/${orgId}/projects/${projectId}/capabilities`),
  // The Context Inspector's payload for one conversation. The thread rides the query because it is
  // a client-owned handle (`thread_*` here, a platform `conv_*` id in the mounted workspace chat),
  // and the path mirrors contextPath() in packages/shared/src/agui.ts — the same reason
  // FleetAgUiAgent mirrors aguiRunPath(): this bundle does not depend on that package.
  // A 404 means the thread is not this project's; an empty panel is a 200 with `reason`.
  contextReport: (orgId: string, projectId: string, threadId: string, opts: { days?: number; maxRoots?: number; maxBars?: number } = {}) => {
    const params = new URLSearchParams({ threadId });
    if (opts.days) params.set('days', String(opts.days));
    if (opts.maxRoots) params.set('maxRoots', String(opts.maxRoots));
    if (opts.maxBars) params.set('maxBars', String(opts.maxBars));
    return json<ContextReport>(`/api/agui/orgs/${orgId}/projects/${projectId}/context?${params.toString()}`);
  },
  // Owner-only secure credentials. The value is collected client-side-encrypted at
  // secrets.archagentix.com and posted here as {shareId, keyMaterial}; the server
  // decrypts, burns, and stores it. Status is masked to 'tenant' | 'platform' | 'none';
  // `wired` is the separate answer to whether the routing that reads the key exists.
  // OpenRouter carries two more facts: `mode` is whose key the proxy dials for this org
  // (a pasted one or a minted workspace one), and `mintable` is whether this deployment
  // holds an org-scoped management key — the choice must not be offered when it is false,
  // because that click can only fail.
  getSecureCredentials: (orgId: string) =>
    json<{
      credentials: Array<{
        provider: 'qoder' | 'openrouter';
        source: 'tenant' | 'platform' | 'none';
        wired: boolean;
        mode?: 'pasted' | 'workspace' | 'none';
        mintable?: boolean;
      }>;
    }>(`/api/orgs/${orgId}/secure-credential`),
  setSecureCredential: (
    orgId: string,
    body: { provider: 'qoder' | 'openrouter'; mode?: 'byok' | 'workspace'; shareId?: string; keyMaterial?: string },
  ) =>
    json<{ provider: string; mode?: string; configured: boolean; source: string; wired: boolean; detail?: string }>(
      `/api/orgs/${orgId}/secure-credential`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    ),
};