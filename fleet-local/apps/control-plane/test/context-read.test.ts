import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.ts';
import { HttpError } from '../src/clients/http.ts';
import { ceilings, childrenForTraces, pagedObservations, recentWindow, rootsForSession, traces } from '../src/clients/langfuse.ts';
import { ContextNotFound, contextForThread, loadContextForSession } from '../src/context/read.ts';
import type { Observation, PagesRequest } from '../src/clients/langfuse.ts';

/**
 * The read path against a stubbed v2 envelope — no Langfuse involved.
 *
 * What has to be true of the wire itself, and cannot be seen from the mapper:
 *
 * - only `/api/public/v2/observations` is ever dialed (the legacy trace and observation reads
 *   answer `410` for a post-v3 organisation, and the self-hosted instance is v3, so a stray call
 *   is an empty Costs page rather than a smaller one);
 * - `expandMetadata` names `context`, because a metadata value over 200 characters arrives
 *   truncated and a truncated report does not parse at all;
 * - the organisation tag is enforced on the way in, so a build that ignores the `filter` body in
 *   favour of query parameters cannot hand one tenant another tenant's numbers;
 * - a `400` on an unknown filter column degrades to the columns this repo has read in production,
 *   instead of failing the panel.
 *
 * `null` surviving is checked from the far end: a run the harness never instrumented must still
 * render as cost with no cache figure, not as zero.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
const PROJ = '22222222-2222-4222-8222-222222222222';
const OTHER_PROJ = '33333333-3333-4333-8333-333333333333';
const WINDOW = { fromStartTime: '2026-11-23T00:00:00.000Z', toStartTime: '2026-12-24T00:00:00.000Z' };

type Page = { data?: Observation[]; meta?: { cursor?: string | null } };
type FetchPage = (request: PagesRequest, cursor: string | null) => Promise<Page>;

function page(...rows: Observation[]): Page {
  return { data: rows, meta: { cursor: null } };
}

function root(over: Partial<Observation> = {}): Observation {
  return {
    id: 'root-1',
    traceId: 'trace-1',
    type: 'SPAN',
    name: 'coder',
    startTime: '2026-12-23T10:00:00.000Z',
    isRootObservation: true,
    tags: [`org:${ORG}`, `project:${PROJ}`],
    ...over,
  };
}

function child(over: Partial<Observation> = {}): Observation {
  return {
    id: 'child-1',
    traceId: 'trace-1',
    type: 'GENERATION',
    name: 'llm',
    startTime: '2026-12-23T10:00:01.000Z',
    isRootObservation: false,
    parentObservationId: 'root-1',
    tags: [`org:${ORG}`],
    ...over,
  };
}

/** One recorder for both stub styles: the fetch-level one for wire assertions, the injected one
 *  for logic assertions, and each hands the caller what it asked for. */
function recorder(pages: (request: PagesRequest, index: number) => Page) {
  const calls: Array<{ request: PagesRequest; cursor: string | null }> = [];
  const fetchPage: FetchPage = async (request, cursor) => {
    calls.push({ request, cursor });
    return pages(request, calls.length - 1);
  };
  return { calls, fetchPage };
}

function stubFetch(body: Page, status = 200): { calls: Array<{ url: URL; init: Record<string, any> }>; restore: () => void } {
  const calls: Array<{ url: URL; init: Record<string, any> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    calls.push({ url: new URL(String(input)), init });
    return {
      ok: status < 400,
      status,
      async text() {
        return JSON.stringify(body);
      },
    };
  }) as typeof fetch;
  // Restored by the caller's `finally`, because `node --test` shares a process across tests in a
  // file and a leaked stub turns a later real-HTTP test into a silent 200.
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('the only endpoint this client dials is the v2 observations read', async () => {
  const stub = stubFetch(page());
  try {
    await rootsForSession({ sessionId: 'conv_a', orgId: ORG, ...WINDOW });
    await childrenForTraces({ traceIds: ['trace-1'], orgId: ORG, ...WINDOW });
    await traces({ orgId: ORG, ...WINDOW });
  } finally {
    stub.restore();
  }

  assert.equal(stub.calls.length, 3, 'one request per read');
  for (const { url } of stub.calls) {
    assert.equal(url.origin + url.pathname, `${config.langfuseHost}/api/public/v2/observations`);
    assert.doesNotMatch(url.pathname, /^\/api\/public\/(traces|observations|metrics)$/, 'a retired endpoint returns 410, not an empty list');
    assert.ok(url.searchParams.get('expandMetadata')?.split(',').includes('context'), 'a truncated context block is an unreadable one');
    assert.ok(url.searchParams.get('fields')?.split(',').includes('usage'), 'usage is an opt-in field group');
    assert.ok(!url.searchParams.get('fields')?.includes('io'), 'the panel shows numbers and identities, never prompt text');
    assert.ok(!/pk-lf|sk-lf/.test(url.search), 'credentials belong in a header, not a URL that lands in an access log');
  }
  const auth = String(stub.calls[0].init?.headers?.Authorization ?? '');
  assert.equal(auth, `Basic ${Buffer.from(`${config.langfusePublicKey}:${config.langfuseSecretKey}`).toString('base64')}`);
});

test('each constraint is stated as a parameter and as a filter, so precedence cannot change the answer', async () => {
  const { calls, fetchPage } = recorder(() => page());
  await rootsForSession({ sessionId: 'conv_a', orgId: ORG, ...WINDOW, fetchPage });

  const request = calls[0].request;
  assert.equal(request.sessionId, 'conv_a');
  assert.equal(request.isRootObservation, true);
  assert.deepEqual(
    request.filter?.map((entry) => `${entry.column}:${entry.operator}`),
    ['tags:all of', 'sessionId:=', 'isRootObservation:='],
  );
  assert.deepEqual(request.filter?.[0].value, [`org:${ORG}`], 'tenancy rides on the tag the writer chose to emit');
  assert.equal(request.limit, undefined, 'limit is a paging decision, taken from the ceiling');
});

test('an unknown filter column answers 400 and the read retries on the columns that exist', async () => {
  const calls: PagesRequest[] = [];
  const fetchPage: FetchPage = async (request) => {
    calls.push(request);
    if (calls.length === 1) throw new HttpError(400, 'Unknown filter column', 'url');
    return page(root());
  };
  const found = await rootsForSession({ sessionId: 'conv_a', orgId: ORG, ...WINDOW, fetchPage });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].filter?.map((entry) => entry.column), ['tags'], 'the fallback keeps the org scope and drops only the newer columns');
  assert.equal(calls[1].sessionId, 'conv_a', 'the constraint moves to the parameter, it is not abandoned');
  assert.deepEqual(found.roots.map((row) => row.traceId), ['trace-1']);
});

test('a 400 that is not a filter complaint still fails the read', async () => {
  const fetchPage: FetchPage = async () => {
    throw new HttpError(401, 'bad keys', 'url');
  };
  await assert.rejects(() => rootsForSession({ sessionId: 'conv_a', orgId: ORG, ...WINDOW, fetchPage }), HttpError);
});

test('a trace that names another organisation never reaches the payload, and is counted as unattributed', async () => {
  const mixed = recorder(() => page(
    root({ traceId: 'trace-own' }),
    root({ traceId: 'trace-foreign', tags: [`org:${OTHER}`, `project:${PROJ}`] }),
    root({ traceId: 'trace-untagged', tags: [] }),
  ));
  const out = await loadContextForSession({ orgId: ORG, projectId: PROJ, sessionId: 'conv_a', fetchPage: mixed.fetchPage });

  assert.deepEqual(out.runs.map((run) => run.traceId), ['trace-own']);
  assert.equal(out.session.runs, 1);
  assert.equal(out.reason, 'not-instrumented', 'this tenant’s run with no context block is a different answer from someone else’s trace');
  assert.equal(out.available, false, 'nothing was collected, so the panel renders its not-collected cells rather than numbers');

  const foreignOnly = recorder(() => page(root({ traceId: 'trace-foreign', tags: [`org:${OTHER}`] })));
  const denied = await loadContextForSession({ orgId: ORG, projectId: PROJ, sessionId: 'conv_a', fetchPage: foreignOnly.fetchPage });
  assert.equal(denied.available, false);
  assert.equal(denied.reason, 'unattributed', 'traces exist for that id but none are this tenant’s; that is not "nothing was collected"');
  assert.equal(denied.runs.length, 0);
});

test('a thread this org has neither journalled nor traced is a 404, and a journalled one with no traces is a 200', async () => {
  const probe = recorder(() => page(root({ traceId: 'trace-foreign', tags: [`org:${OTHER}`] })));
  await assert.rejects(
    () => contextForThread({
      orgId: ORG, projectId: PROJ, threadId: 'conv_theirs',
      resolveThread: async () => undefined,
      fetchPage: probe.fetchPage,
    }),
    (err: unknown) => err instanceof ContextNotFound && err.statusCode === 404,
    'a cross-tenant probe and an unknown thread answer alike, so the panel cannot be used to enumerate ids',
  );

  const idle = recorder(() => page());
  const out = await contextForThread({
    orgId: ORG, projectId: PROJ, threadId: 'conv_idle',
    resolveThread: async () => ({ kagent_session_id: 'ctx_idle' }),
    fetchPage: idle.fetchPage,
  });
  assert.equal(out.available, false);
  assert.equal(out.reason, 'no-traces', 'a conversation the BFF owns with nothing collected is an empty panel, not a missing thread');
  assert.equal(out.sessionId, 'ctx_idle');
});

test('both names of a conversation are searched, and one trace is reported once', async () => {
  const shared = root({ traceId: 'trace-1', name: 'coder' });
  const { calls, fetchPage } = recorder((request) => (request.sessionId ? page(shared) : page()));
  const out = await contextForThread({
    orgId: ORG, projectId: PROJ, threadId: 'conv_x',
    resolveThread: async () => ({ kagent_session_id: 'ctx_9' }),
    fetchPage,
  });

  const searched = calls.map((call) => call.request.sessionId).filter(Boolean);
  assert.deepEqual(searched, ['ctx_9', 'conv_x'], 'the kagent context id and the thread handle are both candidates');
  assert.deepEqual(out.runs.map((run) => run.traceId), ['trace-1'], 'two ids, one run');
});

test('the thread handle alone is enough: a platform conversation never journalled still renders', async () => {
  const { calls, fetchPage } = recorder(() => page(root({ metadata: { context: { usedTokens: 61_000, contextWindow: 200_000 } } })));
  const out = await contextForThread({
    orgId: ORG, projectId: PROJ, threadId: 'conv_b9e4302e',
    resolveThread: async () => undefined,
    fetchPage,
  });

  assert.equal(out.available, true);
  assert.equal(out.reason, 'collected');
  assert.equal(out.sessionId, 'conv_b9e4302e', 'that string IS the harness session id, so the panel does not depend on a journal write');
  assert.deepEqual(calls.map((call) => call.request.sessionId).filter(Boolean), ['conv_b9e4302e']);
});

test('a project tag that contradicts the request is refused; an untagged row is kept', async () => {
  const { fetchPage } = recorder(() => page(
    root({ traceId: 'trace-mine', startTime: '2026-12-23T10:02:00.000Z' }),
    root({ traceId: 'trace-theirs', tags: [`org:${ORG}`, `project:${OTHER_PROJ}`], startTime: '2026-12-23T10:03:00.000Z' }),
    root({ traceId: 'trace-untagged', tags: [`org:${ORG}`], startTime: '2026-12-23T10:04:00.000Z' }),
  ));
  const out = await loadContextForSession({ orgId: ORG, projectId: PROJ, sessionId: 'conv_a', fetchPage });

  assert.deepEqual(out.runs.map((run) => run.traceId), ['trace-mine', 'trace-untagged'], 'chronological, and the foreign project is gone');
  assert.equal(out.runs[1]?.projectId, null, 'an untagged row is kept and the panel can say it came from no project');
});

test('the walk is bounded by the page ceiling, and stops early once the caller has enough', async () => {
  let alwaysPaged = 0;
  await pagedObservations(
    { fields: 'core' },
    undefined,
    async () => {
      alwaysPaged += 1;
      return { data: [root({ traceId: `trace-${alwaysPaged}` })], meta: { cursor: `cursor-${alwaysPaged}` } };
    },
  );
  assert.equal(alwaysPaged, ceilings.MAX_PAGES, 'a cursor that never runs out must still end');

  let called = 0;
  const found = await rootsForSession({
    sessionId: 'conv_a', orgId: ORG, ...WINDOW, limit: 3,
    fetchPage: async () => {
      called += 1;
      return { data: [root({ traceId: `trace-${called}` })], meta: { cursor: `cursor-${called}` } };
    },
  });
  assert.equal(called, 3, 'the ceiling is the worst case, not the normal case');
  assert.equal(found.roots.length, 3);
});

test('children are fetched in trace-id chunks and dropped only for a contradicting org tag', async () => {
  const calls: PagesRequest[] = [];
  const traceIds = Array.from({ length: 121 }, (_, index) => `trace-${index}`);
  const map = await childrenForTraces({
    traceIds, orgId: ORG, ...WINDOW,
    fetchPage: async (request) => {
      calls.push(request);
      const chunk = (request.filter?.find((entry) => entry.column === 'traceId')?.value as string[]) ?? [];
      return page(
        ...chunk.map((traceId) => child({ traceId, id: `${traceId}-child` })),
        child({ traceId: chunk[0] ?? 'trace-0', id: 'leak', tags: [`org:${OTHER}`] }),
        child({ traceId: chunk[0] ?? 'trace-0', id: 'untagged-child', tags: null }),
      );
    },
  });

  assert.equal(calls.length, Math.ceil(121 / ceilings.TRACE_ID_CHUNK), 'one round trip per chunk');
  assert.ok(calls.every((request) => ((request.filter?.find((entry) => entry.column === 'traceId')?.value as string[]) ?? []).length <= ceilings.TRACE_ID_CHUNK));
  assert.equal(map.get('trace-0')?.length, 2, 'the denormalization gap keeps its cost row; another tenant’s does not');
  assert.deepEqual(map.get('trace-0')?.map((row) => row.id), ['trace-0-child', 'untagged-child']);
  assert.equal(map.get('trace-120')?.length, 1);
});

test('the panel reads cost once for a run that carries an aggregate and per-turn generations', async () => {
  const { fetchPage } = recorder((request) => (request.isRootObservation
    ? page(root({ metadata: { harness: 'deepagent' } }))
    : page(
      child({ id: 'agg', name: 'llm', totalCost: 0.42, usageDetails: { input: 61_000, output: 900 } }),
      child({ id: 't1', name: 'llm #1', totalCost: 0.2, usageDetails: { input: 40_000, output: 300, cache_read_input_tokens: 0 } }),
      child({ id: 't2', name: 'llm #2', totalCost: 0.22, usageDetails: { input: 61_000, output: 600, cache_read_input_tokens: 53_393 } }),
    )));
  const out = await loadContextForSession({ orgId: ORG, projectId: PROJ, sessionId: 'conv_a', fetchPage });
  const run = out.current;

  assert.equal(run?.costUsd, 0.42, 'the aggregate and its own per-turn rows are the same spend');
  assert.equal(run?.usedTokens, 61_000, 'the provider total comes off the generation, since no report block exists');
  assert.equal(run?.cacheHitRate, 87.53, 'and the last turn cache share is the honest figure');
  assert.equal(run?.contextWindow, null, 'with no block there is no window to divide by — absent, not a guess');
  assert.equal(run?.usagePct, null);
  assert.equal(run?.reason, 'derived-from-children');
  assert.deepEqual(out.bars.map((bar) => bar.ordinal), [1, 2]);
  assert.equal(out.collected.categories, false, 'the tiles are the half that is missing, and the UI says so');
});

test('the window is bounded, and forgives a clock that runs ahead', () => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const { fromStartTime, toStartTime } = recentWindow(7, now);
  assert.equal(fromStartTime, '2026-12-16T12:00:00.000Z');
  assert.equal(toStartTime, '2026-12-23T13:00:00.000Z', 'an hour of skew: the writer and this reader are different machines');

  assert.equal(new Date(recentWindow(undefined, now).fromStartTime).getTime(), new Date('2026-12-23T12:00:00.000Z').getTime() - config.langfuseLookbackDays * 86_400_000);
  assert.equal(new Date(recentWindow(0, now).fromStartTime).getTime(), new Date(recentWindow(undefined, now).fromStartTime).getTime(), 'a zero or junk value is the default, not a one-day scan');
  assert.equal(recentWindow(9999, now).fromStartTime, recentWindow(180, now).fromStartTime, 'a wide window is capped: these stores are ours now');
});

test('the Costs page resolves runs and their spend from the same v2 read', async () => {
  const { calls, fetchPage } = recorder((request) => (request.isRootObservation
    ? page(
      root({ traceId: 'trace-a', userId: 'nirav@example.com', sessionId: 'conv_a' }),
      root({ traceId: 'trace-b', userId: 'member-uuid', sessionId: 'conv_a' }),
      root({ traceId: 'trace-c', userId: 'someone.else@example.com', sessionId: 'conv_a' }),
      root({ traceId: 'trace-d', tags: [`org:${OTHER}`], sessionId: 'conv_a' }),
    )
    : page(child({ traceId: 'trace-a', totalCost: 0.3 }), child({ traceId: 'trace-b', totalCost: 0.125 }))));
  const res = await traces({
    orgId: ORG, userIds: ['nirav@example.com', 'member-uuid'], limit: 10, ...WINDOW, fetchPage,
  });

  assert.deepEqual(res.data.map((row) => row.id), ['trace-a', 'trace-b'], 'both spellings of one person are honoured, another person is not');
  assert.deepEqual(res.data.map((row) => row.totalCost), [0.3, 0.125]);
  assert.equal(res.data[0]?.sessionId, 'conv_a');
  assert.equal(calls.length, 2, 'roots, then one child read for the selected traces');
});
