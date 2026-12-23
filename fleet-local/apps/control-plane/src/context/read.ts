import { childrenForTraces, recentWindow, rootsForSession, tagValue, type Observation, type PagesRequest } from '../clients/langfuse.ts';
import { findSessionByThread } from '../db/sessions.ts';
import { toContextPayload, type ContextPayload } from './payload.ts';

/**
 * The Context Inspector's one read path.
 *
 * A thread handle in, the panel shape out. Everything about the wire lives here (tenant gate,
 * window, paging, tenancy) and everything about meaning lives in `payload.ts`, so a caller cannot
 * accidentally do the arithmetic a second time.
 *
 * There is deliberately no second read path for the workspace host: the panel is built once, in the
 * fleet SPA, and both hosts render that component, so one BFF endpoint is the whole surface. No
 * orchestrator route, no parallel store, nothing collected that the traces kagent/LiteLLM and the
 * harnesses already write.
 */

// How many runs of one conversation a single panel open may read, and how many bars that yields.
// Both are ceilings rather than preferences: since the self-hosted cutover the stores behind this
// query are this cluster's own, so an unbounded read is a disk and CPU decision taken by whoever
// last edited a component, not by an operator.
const DEFAULT_MAX_ROOTS = 20;
const MAX_ROOTS_LIMIT = 50;
const DEFAULT_MAX_BARS = 48;
const MAX_BARS_LIMIT = 200;
// One thread is searched under at most this many session ids (see `contextForThread`).
const MAX_SESSION_CANDIDATES = 3;

type FetchPage = (request: PagesRequest, cursor: string | null) => Promise<{ data?: Observation[]; meta?: { cursor?: string | null } }>;

export interface ReadOptions {
  days?: unknown;
  maxRoots?: unknown;
  maxBars?: unknown;
  now?: Date;
  fetchPage?: FetchPage;
}

function bounded(value: unknown, fallback: number, maximum: number): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.min(maximum, Math.round(number));
}

/**
 * A project mismatch on a row that carries a `project:` tag is refused; a row with no such tag is
 * kept.
 *
 * Refusing untagged rows is the stricter rule and the one that reads better in a review, but the
 * tag is written by the attribution spine — so a strict check makes this panel's contents depend on
 * a deployment having that work applied, and an operator sees an empty screen that is really a stale
 * rollout. The organisation gate is absolute because that is the cross-tenant boundary; a project is
 * inside it, and `payload.ts` reports each run's project so the panel can say which conversation a
 * bar came from.
 */
function withinProject(row: Observation, projectId: string): boolean {
  const tagged = tagValue(row?.tags, 'project:');
  return !tagged || tagged === projectId;
}

async function readSessions(input: {
  orgId: string;
  projectId: string;
  sessionIds: string[];
  from: string;
  to: string;
  maxRoots: number;
  fetchPage?: FetchPage;
}): Promise<{ roots: Observation[]; children: Map<string, Observation[]>; untagged: number }> {
  const roots: Observation[] = [];
  const byTrace = new Map<string, number>();
  let untagged = 0;
  for (const sessionId of input.sessionIds.slice(0, MAX_SESSION_CANDIDATES)) {
    if (!sessionId) continue;
    const found = await rootsForSession({
      sessionId,
      orgId: input.orgId,
      fromStartTime: input.from,
      toStartTime: input.to,
      limit: input.maxRoots,
      fetchPage: input.fetchPage,
    });
    untagged += found.untagged;
    for (const row of found.roots) {
      const traceId = String(row?.traceId ?? '');
      if (!traceId || byTrace.has(traceId)) continue;
      byTrace.set(traceId, roots.length);
      roots.push(row);
    }
  }
  // Newest first: `rootsForSession` sorts per session, and merging several candidate ids needs one
  // ordering across the merge.
  roots.sort((a, b) => String(b?.startTime ?? '').localeCompare(String(a?.startTime ?? '')));

  const scoped = roots.filter((row) => withinProject(row, input.projectId)).slice(0, input.maxRoots);
  const children = scoped.length
    ? await childrenForTraces({
      traceIds: scoped.map((row) => String(row?.traceId ?? '')).filter(Boolean),
      orgId: input.orgId,
      fromStartTime: input.from,
      toStartTime: input.to,
      fetchPage: input.fetchPage,
    })
    : new Map<string, Observation[]>();
  return { roots: scoped, children, untagged };
}

/** One session id, already known to belong to this org+project. The route uses `contextForThread`. */
export async function loadContextForSession(
  input: ReadOptions & { orgId: string; projectId: string; sessionId: string },
): Promise<ContextPayload> {
  const now = input.now instanceof Date ? input.now : new Date();
  const { fromStartTime, toStartTime } = recentWindow(input.days, now);
  const maxRoots = bounded(input.maxRoots, DEFAULT_MAX_ROOTS, MAX_ROOTS_LIMIT);
  const maxBars = bounded(input.maxBars, DEFAULT_MAX_BARS, MAX_BARS_LIMIT);
  const { roots, children, untagged } = await readSessions({
    orgId: input.orgId,
    projectId: input.projectId,
    sessionIds: [input.sessionId],
    from: fromStartTime,
    to: toStartTime,
    maxRoots,
    fetchPage: input.fetchPage,
  });
  return toContextPayload({
    sessionId: input.sessionId,
    roots,
    children,
    untagged,
    now,
    window: { from: fromStartTime, to: toStartTime },
    ceilings: { maxRoots, maxBars },
  });
}

/** A thread this org+project has neither journalled nor traced. "Not yours" and "not here" answer alike. */
export class ContextNotFound extends Error {
  statusCode = 404;
  constructor() {
    super('thread not found in this project');
    this.name = 'ContextNotFound';
  }
}

/**
 * The panel's entry point: a thread handle in, a payload out, with ownership answered by this BFF's
 * own journalled sessions rather than by the trace store.
 *
 * Why the database leads: a trace's `sessionId` is the A2A context id (`kagent/a2a.ts` — "contextId
 * IS the session on this protocol"), which the browser never learns; the browser owns the AG-UI
 * `threadId`. Mapping one to the other through `sessions` is what distinguishes the two empty answers
 * that a shared trace store cannot: a thread this org has never journalled and has no traces for is a
 * 404, and a thread that exists with nothing collected is a 200 carrying `reason` — because the
 * panel's whole job is to tell "not collected" apart from zero, and a 404 collapses that into a fetch
 * error before the component ever sees it.
 *
 * Up to three ids are searched, because the two hosts name a conversation differently: a fleet chat
 * journalled its kagent context, while the platform workspace chat that Phase E mounts passes its own
 * `conv_*` id straight through as the thread, and that string IS the harness's session id. So the
 * thread handle is always a candidate even with no row here — refusing on the row alone would make a
 * working panel depend on a journal write this BFF did not perform. The cost is one bounded extra
 * request; the alternative is a 404 over a conversation that has traces.
 */
export async function contextForThread(input: ReadOptions & {
  orgId: string;
  projectId: string;
  threadId: string;
  resolveThread?: (orgId: string, projectId: string, threadId: string) => Promise<{ kagent_session_id: string | null } | undefined>;
}): Promise<ContextPayload> {
  const threadId = String(input.threadId ?? '').trim();
  if (!threadId || threadId.length > 120) throw new ContextNotFound();
  const resolve = input.resolveThread ?? ((orgId, projectId, id) => findSessionByThread(orgId, projectId, id));
  const session = await resolve(input.orgId, input.projectId, threadId);
  const now = input.now instanceof Date ? input.now : new Date();
  const { fromStartTime, toStartTime } = recentWindow(input.days, now);
  const maxRoots = bounded(input.maxRoots, DEFAULT_MAX_ROOTS, MAX_ROOTS_LIMIT);
  const maxBars = bounded(input.maxBars, DEFAULT_MAX_BARS, MAX_BARS_LIMIT);
  const sessionIds = [...new Set([session?.kagent_session_id, threadId].filter((value): value is string => Boolean(value)))];

  const { roots, children, untagged } = await readSessions({
    orgId: input.orgId,
    projectId: input.projectId,
    sessionIds,
    from: fromStartTime,
    to: toStartTime,
    maxRoots,
    fetchPage: input.fetchPage,
  });
  // Nothing journalled here and nothing traced under this org either: that is an absent thread, not an
  // uninstrumented one, and saying so is what keeps a probe for another tenant's conversation from
  // looking like a conversation this operator owns with the telemetry switched off.
  if (!session && !roots.length) throw new ContextNotFound();
  return toContextPayload({
    sessionId: session?.kagent_session_id || threadId,
    roots,
    children,
    untagged,
    now,
    window: { from: fromStartTime, to: toStartTime },
    ceilings: { maxRoots, maxBars },
  });
}

export const contextCeilings = { DEFAULT_MAX_ROOTS, MAX_ROOTS_LIMIT, DEFAULT_MAX_BARS, MAX_BARS_LIMIT, MAX_SESSION_CANDIDATES };
