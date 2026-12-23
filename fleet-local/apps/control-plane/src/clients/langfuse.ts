import { config } from '../config.ts';
import { HttpError, fetchJson } from './http.ts';

/**
 * The Langfuse read path.
 *
 * One endpoint, `/api/public/v2/observations`. Langfuse retired the legacy trace and
 * observation reads for organisations created after the v3 cutoff — they answer
 * `410 LEGACY_API_UNAVAILABLE_FOR_NEW_ORGANIZATION` — so a client that still calls
 * `GET /api/public/traces` does not return an empty list, it returns an error the UI
 * renders as "no traces". The v2 surface answers with *observations*, not traces, so a
 * run is rebuilt here from its logical root (the dispatch span, which carries the name,
 * session, user and metadata) plus whatever the caller sums off the children. This is the
 * same reading rule `packages/shared/src/agent/analytics.js` applies on the platform side,
 * and the ceilings below are its numbers deliberately: one panel open must not turn into an
 * unbounded scan of a wide window, and since Phase 0 the stores are ours, so the cost of a
 * runaway query is a shared cluster's disk and CPU rather than an API bill.
 *
 * No `@langfuse/client` here: the BFF already talks plain fetch to its in-cluster upstreams,
 * and the v2 endpoint is a documented REST surface — pulling the SDK in would add a
 * dependency for one query string.
 */

// Rows per upstream page, and a hard page bound. Same contract as analytics.js.
const PAGE_ROWS = 500;
const MAX_PAGES = 8;
// Trace ids are filtered in chunks so one request stays well inside what the in-cluster
// front accepts, while each chunk still costs exactly one round trip.
const TRACE_ID_CHUNK = 100;
// One attempt, bounded: a stalled Langfuse must not stack retries behind a browser request
// that already has its own timeout, and `fetchJson` does not retry.
const TIMEOUT_MS = 8_000;

// `core` + `basic` arrive by default; every other group is opt-in. `io` is never requested:
// the panel shows numbers and identities, not prompt or result text. `trace_context` is what
// denormalizes the parent trace's tags onto the observation row, which is how a read can
// confirm the run belongs to the organisation asking for it.
const ROOT_FIELDS = 'core,basic,metadata,model,usage,trace_context';
const CHILD_FIELDS = 'core,basic,usage,model,trace_context';
/**
 * Metadata values over 200 characters come back TRUNCATED unless named here, and the context
 * block is a nested object whose JSON form is far past 200 characters. A truncated `context`
 * is not a smaller report, it is a report that no longer parses — so this list is load-bearing,
 * not cosmetic.
 */
const EXPAND_METADATA = 'context,skills,tools,plugins,turns';

export interface ObservationFilter {
  type: string;
  column: string;
  operator: string;
  value?: unknown;
  key?: string;
}

/** The fields this reader consumes off `ObservationV2`. Everything else is ignored, not typed. */
export interface Observation {
  id?: string;
  traceId?: string | null;
  parentObservationId?: string | null;
  isRootObservation?: boolean;
  type?: string;
  name?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  level?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  traceName?: string | null;
  tags?: string[] | null;
  model?: string | null;
  totalCost?: number | null;
  inputCost?: number | null;
  outputCost?: number | null;
  latency?: number | null;
  usageDetails?: Record<string, number> | null;
  costDetails?: Record<string, number> | null;
  metadata?: Record<string, unknown> | null;
}

export interface PagesRequest {
  filter?: ObservationFilter[];
  fields: string;
  expandMetadata?: string;
  isRootObservation?: boolean;
  sessionId?: string;
  environment?: string;
  fromStartTime?: string;
  toStartTime?: string;
  limit?: number;
}

function auth(): Record<string, string> {
  const pair = Buffer.from(`${config.langfusePublicKey}:${config.langfuseSecretKey}`).toString('base64');
  return { Authorization: `Basic ${pair}` };
}

export function orgTag(orgId: string): string {
  return `org:${orgId}`;
}

/** Every dimension a run is stamped with on the trace, as `tagKey:tagValue`. */
export function tagValue(tags: unknown, prefix: string): string | null {
  if (!Array.isArray(tags)) return null;
  for (const tag of tags) {
    const text = typeof tag === 'string' ? tag : '';
    if (text.startsWith(prefix) && text.length > prefix.length) return text.slice(prefix.length);
  }
  return null;
}

function pageParams(request: PagesRequest, cursor: string | null): string {
  const qs = new URLSearchParams();
  qs.set('limit', String(Math.min(PAGE_ROWS, request.limit ?? PAGE_ROWS)));
  if (cursor) qs.set('cursor', cursor);
  qs.set('fields', request.fields);
  if (request.expandMetadata) qs.set('expandMetadata', request.expandMetadata);
  if (request.isRootObservation !== undefined) qs.set('isRootObservation', String(request.isRootObservation));
  if (request.sessionId) qs.set('sessionId', request.sessionId);
  if (request.environment) qs.set('environment', request.environment);
  if (request.fromStartTime) qs.set('fromStartTime', request.fromStartTime);
  if (request.toStartTime) qs.set('toStartTime', request.toStartTime);
  if (request.filter && request.filter.length) qs.set('filter', JSON.stringify(request.filter));
  return qs.toString();
}

interface PageEnvelope {
  data?: Observation[];
  meta?: { cursor?: string | null };
}

async function getPages(request: PagesRequest, cursor: string | null): Promise<PageEnvelope> {
  return fetchJson<PageEnvelope>(
    `${config.langfuseHost}/api/public/v2/observations?${pageParams(request, cursor)}`,
    { headers: auth(), timeoutMs: TIMEOUT_MS },
  );
}

/**
 * Walk cursor-paged v2 responses. A page can arrive empty while still carrying a cursor, so
 * only an absent cursor ends the walk; `shouldStop` lets the caller cut the walk once it has
 * enough rows, and MAX_PAGES bounds the worst case.
 */
export async function pagedObservations(
  request: PagesRequest,
  shouldStop?: (rows: Observation[]) => boolean,
  fetchPage: (request: PagesRequest, cursor: string | null) => Promise<PageEnvelope> = getPages,
): Promise<Observation[]> {
  const rows: Observation[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = await fetchPage(request, cursor);
    for (const row of Array.isArray(response?.data) ? response.data : []) rows.push(row ?? {});
    cursor = response?.meta?.cursor ? String(response.meta.cursor) : null;
    if (!cursor || (shouldStop && shouldStop(rows))) break;
  }
  return rows;
}

function isHttp400(err: unknown): boolean {
  return err instanceof HttpError && err.status === 400;
}

/**
 * The session's runs, newest first, de-duplicated by trace id.
 *
 * The constraint is expressed TWICE: as first-class query parameters (`sessionId`,
 * `isRootObservation`, the time window) and inside `filter`. That is not redundancy for its
 * own sake — the v2 docs say a `filter` body "takes precedence over query parameter filters",
 * and which half a given build honours is a version question rather than a stable one. Stating
 * the same requirement through both mechanisms means precedence cannot change the answer.
 *
 * A build that does not know one of the newer filter columns answers 400 rather than ignoring
 * it, so the failure is loud and recoverable: fall back to the columns this repo has read in
 * production for a while (`tags`) plus the query parameters, and keep the tenancy gate, which
 * lives on the tags and on nothing else.
 */
export async function rootsForSession(input: {
  sessionId: string;
  orgId: string;
  fromStartTime?: string;
  toStartTime?: string;
  limit?: number;
  fetchPage?: (request: PagesRequest, cursor: string | null) => Promise<PageEnvelope>;
}): Promise<{ roots: Observation[]; untagged: number }> {
  const scoped: ObservationFilter[] = [
    { type: 'arrayOptions', column: 'tags', operator: 'all of', value: [orgTag(input.orgId)] },
    { type: 'string', column: 'sessionId', operator: '=', value: input.sessionId },
    { type: 'boolean', column: 'isRootObservation', operator: '=', value: true },
  ];
  const base: PagesRequest = {
    fields: ROOT_FIELDS,
    expandMetadata: EXPAND_METADATA,
    isRootObservation: true,
    sessionId: input.sessionId,
    environment: config.langfuseEnvironment || undefined,
    fromStartTime: input.fromStartTime,
    toStartTime: input.toStartTime,
    limit: input.limit,
  };
  let rows: Observation[];
  // Stop as soon as the caller has what it asked for: the walk is bounded by MAX_PAGES for the
  // worst case, not as the normal case.
  const enough = input.limit ? (collected: Observation[]) => collected.length >= (input.limit as number) : undefined;
  try {
    rows = await pagedObservations({ ...base, filter: scoped }, enough, input.fetchPage);
  } catch (err) {
    if (!isHttp400(err)) throw err;
    rows = await pagedObservations({ ...base, filter: scoped.slice(0, 1) }, enough, input.fetchPage);
  }
  return splitRoots(rows, input.orgId);
}

/**
 * Tenancy, enforced on the way in rather than assumed from the query.
 *
 * A row whose trace does not carry this organisation's tag is dropped before it reaches a
 * mapper, because the read is scoped by a tag the *writer* chose to emit: if a build ever
 * ignores the `filter` body in favour of query parameters — the precedence question the v2
 * docs raise — then the org scope was never applied upstream, and this check is the only thing
 * between a tenant and someone else's numbers. Unattributed runs are counted rather than
 * swallowed, because "no traces for this session" and "three traces that carry no `org:` tag"
 * are different faults with different fixes, and the second one points at the attribution
 * spine rather than at the panel.
 */
function splitRoots(rows: Observation[], orgId: string): { roots: Observation[]; untagged: number } {
  const seen = new Set<string>();
  const roots: Observation[] = [];
  let untagged = 0;
  for (const row of rows) {
    const traceId = row?.traceId ? String(row.traceId) : '';
    if (!traceId || seen.has(traceId)) continue;
    if (row?.isRootObservation === false) continue;
    if (tagValue(row?.tags, 'org:') !== orgId) {
      untagged += 1;
      continue;
    }
    seen.add(traceId);
    roots.push(row);
  }
  roots.sort((a, b) => String(b?.startTime ?? '').localeCompare(String(a?.startTime ?? '')));
  return { roots, untagged };
}

/**
 * Every CHILD observation for each trace id, keyed by trace id.
 *
 * Roots are excluded upstream (`isRootObservation=false`) because Langfuse books usage on
 * generations and never on the root, so a read of roots alone reports every run as free. What
 * this function deliberately does NOT do is choose which children to add up: Phase B put one
 * generation per model call on the trace *beside* the aggregate `llm` child that was already
 * there, and the two carry the same tokens, so a caller that sums blindly reports roughly twice
 * the cost of a run that reports turns. That decision belongs with the reader that knows why
 * both exist — see `context/payload.ts`, `costOf()`.
 */
export async function childrenForTraces(input: {
  traceIds: string[];
  orgId: string;
  fromStartTime?: string;
  toStartTime?: string;
  fetchPage?: (request: PagesRequest, cursor: string | null) => Promise<PageEnvelope>;
}): Promise<Map<string, Observation[]>> {
  const byTrace = new Map<string, Observation[]>();
  for (let index = 0; index < input.traceIds.length; index += TRACE_ID_CHUNK) {
    const chunk = input.traceIds.slice(index, index + TRACE_ID_CHUNK);
    if (!chunk.length) continue;
    const rows = await pagedObservations(
      {
        fields: CHILD_FIELDS,
        expandMetadata: EXPAND_METADATA,
        isRootObservation: false,
        environment: config.langfuseEnvironment || undefined,
        fromStartTime: input.fromStartTime,
        toStartTime: input.toStartTime,
        filter: [
          { type: 'arrayOptions', column: 'tags', operator: 'all of', value: [orgTag(input.orgId)] },
          { type: 'stringOptions', column: 'traceId', operator: 'any of', value: chunk },
        ],
      },
      undefined,
      input.fetchPage,
    );
    for (const row of rows) {
      const traceId = row?.traceId ? String(row.traceId) : '';
      if (!chunk.includes(traceId)) continue;
      // Children are fetched by trace id from roots whose ownership is already established, so
      // an absent tag here is a denormalization gap rather than a leak — dropping on it would
      // silently lose the cost column. A tag that names a DIFFERENT organisation is the leak
      // this guards: it can only mean the chunk filter was ignored upstream.
      const childOrg = tagValue(row?.tags, 'org:');
      if (childOrg && childOrg !== input.orgId) continue;
      const list = byTrace.get(traceId) ?? [];
      list.push(row);
      byTrace.set(traceId, list);
    }
  }
  return byTrace;
}

// `LangfuseTrace` is the shape the SPA's Costs page already renders. It used to arrive from
// `GET /api/public/traces`, which is retired, so it is now assembled from a root plus the sum
// of its children — the same fields, one extra request per chunk of traces instead of one
// request that a new organisation cannot make at all.
export interface LangfuseTrace {
  id: string;
  sessionId?: string;
  userId?: string;
  name?: string;
  timestamp?: string;
  totalCost?: number;
  latency?: number;
}

/**
 * Which children's numbers may be added, once.
 *
 * A traced run carries an aggregate `llm` generation and — since the per-turn seam — one
 * `llm #N` generation per model call, and the two spell the same tokens at different
 * granularity. Where an aggregate row with real figures exists it IS the total, and the per-turn
 * rows are detail: summing both reports roughly twice the cost. With no aggregate to defer to,
 * the per-turn rows are the only numbers there are, so they are the total.
 *
 * `TURN_GENERATION_PREFIX` mirrors the writer's `context-keys.js`, which is the only place a
 * reader tells the two apart; the parity test fails if the two ever drift.
 */
export const TURN_GENERATION_PREFIX = 'llm #';

export function isTurnGeneration(name: unknown): boolean {
  return String(name ?? '').startsWith(TURN_GENERATION_PREFIX);
}

function hasFigures(row: Observation): boolean {
  const usage = row?.usageDetails;
  if (usage && typeof usage === 'object' && Object.keys(usage).length) return true;
  return Number.isFinite(Number(row?.totalCost)) && Number(row?.totalCost) > 0;
}

export function billableChildren(rows: Observation[]): Observation[] {
  const turns = rows.filter((row) => isTurnGeneration(row?.name));
  if (!turns.length) return rows;
  const aggregate = rows.filter((row) => !isTurnGeneration(row?.name) && hasFigures(row));
  return aggregate.length ? aggregate : rows;
}

function sumCost(rows: Observation[]): number {
  let total = 0;
  for (const row of billableChildren(rows)) {
    const value = Number(row?.totalCost);
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return Math.round(total * 1e6) / 1e6;
}

/** Same rule for tokens, for a reader that has no root `context` block to trust. */
export function sumUsage(rows: Observation[], key: string): number | null {
  let total = 0;
  let seen = false;
  for (const row of billableChildren(rows)) {
    const value = Number(row?.usageDetails?.[key]);
    if (!Number.isFinite(value) || value < 0) continue;
    total += value;
    seen = true;
  }
  return seen ? Math.round(total) : null;
}

/**
 * The window a "recent runs" read looks in: a bounded lookback, and an hour of forward skew on the
 * end. The skew exists because the writer and this reader are different machines — a run that
 * finished seconds ago must not fall outside the window a panel opens a moment later, and an
 * upper bound on `startTime` costs nothing to be generous about.
 */
export function recentWindow(days?: unknown, now = new Date()): { fromStartTime: string; toStartTime: string } {
  const number = Number(days);
  const lookback = Number.isFinite(number) && number >= 1 ? Math.min(180, Math.round(number)) : Math.max(1, config.langfuseLookbackDays || 30);
  return {
    fromStartTime: new Date(now.getTime() - lookback * 24 * 60 * 60 * 1000).toISOString(),
    toStartTime: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
  };
}

/** Recent runs for an organisation, newest first — the list the Costs page shows. */
export async function traces(input: {
  orgId: string;
  sessionId?: string;
  userId?: string;
  /**
   * Every identity this person is known by on the trace. The user dimension has had more than one
   * spelling across producers (a login email here, a member UUID there), and a read that demands one
   * exact value shows that person an empty list rather than the runs that are theirs. A row with no
   * user at all is kept: an unattributed run in an org-scoped query is still this org's run.
   */
  userIds?: string[];
  limit?: number;
  fromStartTime: string;
  toStartTime: string;
  fetchPage?: (request: PagesRequest, cursor: string | null) => Promise<PageEnvelope>;
}): Promise<{ data: LangfuseTrace[] }> {
  const identities = [...new Set([input.userId, ...(input.userIds ?? [])].filter((value): value is string => Boolean(value)))];
  const limit = Math.max(1, Math.min(100, input.limit ?? 50));
  const base: PagesRequest = {
    fields: ROOT_FIELDS,
    expandMetadata: EXPAND_METADATA,
    isRootObservation: true,
    environment: config.langfuseEnvironment || undefined,
    fromStartTime: input.fromStartTime,
    toStartTime: input.toStartTime,
  };
  const filter: ObservationFilter[] = [
    { type: 'arrayOptions', column: 'tags', operator: 'all of', value: [orgTag(input.orgId)] },
  ];
  if (input.sessionId) filter.push({ type: 'string', column: 'sessionId', operator: '=', value: input.sessionId });
  let rows: Observation[];
  try {
    rows = await pagedObservations({ ...base, filter }, (collected) => collected.length >= limit * 3, input.fetchPage);
  } catch (err) {
    if (!isHttp400(err)) throw err;
    rows = await pagedObservations(
      { ...base, sessionId: input.sessionId, filter: filter.slice(0, 1) },
      (collected) => collected.length >= limit * 3,
      input.fetchPage,
    );
  }
  const roots = splitRoots(rows, input.orgId).roots.filter(
    (row) => !identities.length || !row?.userId || identities.includes(String(row.userId)),
  );
  const selected = roots.slice(0, limit);
  const children = await childrenForTraces({
    traceIds: selected.map((row) => String(row.traceId)).filter(Boolean),
    orgId: input.orgId,
    fromStartTime: input.fromStartTime,
    toStartTime: input.toStartTime,
    fetchPage: input.fetchPage,
  });
  return {
    data: selected.map((row) => {
      const kids = children.get(String(row.traceId)) ?? [];
      return {
        id: String(row.traceId),
        ...(row.sessionId ? { sessionId: String(row.sessionId) } : {}),
        ...(row.userId ? { userId: String(row.userId) } : {}),
        name: row.name ? String(row.name) : row.traceName ? String(row.traceName) : undefined,
        timestamp: row.startTime ? String(row.startTime) : undefined,
        totalCost: sumCost(kids.length ? kids : [row]),
        latency: Number.isFinite(Number(row.latency)) ? Number(row.latency) : undefined,
      };
    }),
  };
}

/** Kept so an unknown filter column or a paging knob is tunable without a code change. */
export const ceilings = { PAGE_ROWS, MAX_PAGES, TRACE_ID_CHUNK, TIMEOUT_MS };
