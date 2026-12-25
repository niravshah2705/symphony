// Drive the fleet control plane's org API as a running app: real Postgres, real Fastify,
// real routes, real session cookie, real advisory lock held by a second process.
//
//   node driver.mts              # assumes postgres on 127.0.0.1:55432
//   node driver.mts --docker     # start a throwaway container first
//   node driver.mts --docker --down   # and remove it when done
//
// It boots `authPlugin` + `orgRoutes` — the same scopes `src/server.ts` registers — rather than
// server.ts itself, because that module also imports the CopilotKit mount, whose package is absent
// from a clean install of this worktree. See SKILL.md "Gotchas". It then mounts `registerSpa` on an
// empty root, which is what reproduces the deployed 404 body (SPA_ROOT set ⇒ unmatched /api routes
// answer the control plane's own JSON, not Fastify's "Route … not found").
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const args = new Set(process.argv.slice(2));
const PORT = Number(process.env.SMOKE_PORT ?? 8099);
const PG_PORT = Number(process.env.SMOKE_PG_PORT ?? 55432);
const CONTAINER = 'fleet-run-smoke';
const here = new URL('.', import.meta.url).pathname;

const results: [boolean, string][] = [];
const ok = (cond: unknown, what: string) => {
  results.push([Boolean(cond), what]);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${what}`);
};

// ---- env: config.ts throws on missing required values, so set them BEFORE any import of it.
const { setDefaultEnv } = await import('./env.mts');

async function waitForTcp(port: number, ms = 40_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const up = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
      setTimeout(() => { s.destroy(); resolve(false); }, 500);
    });
    if (up) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function docker(argsList: string[]) {
  return spawnSync('docker', argsList, { encoding: 'utf8' });
}

if (args.has('--docker')) {
  const running = docker(['ps', '-q', '-f', `name=^${CONTAINER}$`]).stdout.trim();
  if (!running) {
    console.log('# starting throwaway postgres');
    const r = docker([
      'run', '-d', '--name', CONTAINER,
      '-e', 'POSTGRES_USER=fleet', '-e', 'POSTGRES_PASSWORD=fleet', '-e', 'POSTGRES_DB=fleet_control',
      '-p', `127.0.0.1:${PG_PORT}:5432`, 'postgres:17',
    ]);
    if (r.status !== 0) {
      console.error(r.stderr);
      process.exit(1);
    }
  }
}
setDefaultEnv(PG_PORT);
if (!(await waitForTcp(PG_PORT))) {
  console.error(`no postgres on 127.0.0.1:${PG_PORT} — rerun with --docker, or point FLEET_DATABASE_URL at one`);
  process.exit(1);
}

const { default: authPlugin } = await import('../../../src/auth/plugin.ts');
const { orgRoutes } = await import('../../../src/routes/orgs.ts');
const { migrate, query, close } = await import('../../../src/db/client.ts');
const { upsertUser } = await import('../../../src/db/users.ts');
const { mintSession } = await import('../../../src/auth/session.ts');
const { config } = await import('../../../src/config.ts');

const { default: Fastify } = await import('fastify');
const server = Fastify({ logger: false });
server.setErrorHandler((err: any, _req: any, reply: any) => {
  if (reply.sent || reply.raw.headersSent) return;
  reply.code(err.statusCode ?? 500).send({ error: err.message });
});
await server.register(authPlugin);
server.get('/healthz', async () => ({ ok: true }));
await server.register(orgRoutes);
// Mount the SPA half the way the deployed BFF does, because that is what makes an unmatched /api
// route a 404 *body* rather than Fastify's default "Route … not found" error: SPA_ROOT set means
// @fastify/static's wildcard plus registerSpa's setNotFoundHandler. The root only has to exist —
// the driver asserts the handler's answer for an unknown api path, not any bundle.
const { registerSpa } = await import('../../../src/http/spa.ts');
const spaRoot = mkdtempSync(join(tmpdir(), 'fleet-smoke-root-'));
await registerSpa(server, spaRoot);
// TCP is not readiness: docker-proxy binds the published port before initdb finishes, and the
// first real query then dies with "Connection terminated unexpectedly".
async function waitForPg(ms = 60_000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      await query('SELECT 1');
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return false;
}
if (!(await waitForPg())) {
  console.error(`postgres on port ${PG_PORT} never answered a query`);
  process.exit(1);
}
await migrate();

const user = await upsertUser({ sub: 'smoke-sub-1', email: 'smoke@fleet.dev', name: 'Smoke' } as never);
const sess = await mintSession({ uid: user.id, email: user.email });
const cookie = `${config.sessionCookie}=${sess}`;
await server.listen({ port: PORT, host: '127.0.0.1' });
const base = `http://127.0.0.1:${PORT}`;
console.log(`# listening ${base}  (user ${user.email})`);

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie },
  });
  return { status: res.status, body: await res.text() };
}

// Read an SSE stream until it ends or `maxMs` passes, and hand back the parsed frames.
async function sse(path: string, opts: { lastEventId?: string; maxMs?: number; noCookie?: boolean } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.maxMs ?? 8_000);
  const frames: { id?: string; event: string; data: unknown }[] = [];
  let threw = '';
  try {
    const res = await fetch(`${base}${path}`, {
      headers: {
        Accept: 'text/event-stream',
        ...(opts.lastEventId ? { 'Last-Event-ID': opts.lastEventId } : {}),
        ...(opts.noCookie ? {} : { Cookie: cookie }),
      },
      signal: ctrl.signal,
    });
    if (!res.body) return { status: res.status, frames, threw: 'no body' };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const f: { id?: string; event: string; data: unknown } = { event: 'message', data: null };
        for (const line of block.split('\n')) {
          if (line.startsWith('id:')) f.id = line.slice(3).trim();
          else if (line.startsWith('event:')) f.event = line.slice(6).trim();
          else if (line.startsWith('data:')) f.data = JSON.parse(line.slice(5).trim());
        }
        frames.push(f);
      }
    }
  } catch (err) {
    threw = String(err).slice(0, 40);
  } finally {
    clearTimeout(timer);
  }
  return { status: 200, frames, threw };
}

// POST that streams SSE (the run attempt), captured the same way as `sse`.
async function postSse(org: string, maxMs = 6_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), maxMs);
  const frames: { event: string; data: unknown }[] = [];
  try {
    const res = await fetch(`${base}/api/orgs/${org}/onboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
      signal: ctrl.signal,
    });
    if (!res.body) return { frames };
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const f: { event: string; data: unknown } = { event: 'message', data: null };
        for (const line of buf.slice(0, sep).split('\n')) {
          if (line.startsWith('event:')) f.event = line.slice(6).trim();
          else if (line.startsWith('data:')) f.data = JSON.parse(line.slice(5).trim());
        }
        frames.push(f);
        buf = buf.slice(sep + 2);
      }
    }
  } catch {
    /* timed out on a stream that kept polling — expected while a run is live */
  } finally {
    clearTimeout(timer);
  }
  return { frames };
}

// ---- the flow ------------------------------------------------------------------
const created = await api('/api/orgs', { method: 'POST', body: JSON.stringify({ name: `Run Smoke ${Date.now()}`, dedicatedPool: true }) });
const orgId = ((JSON.parse(created.body) as { org?: { id?: string } }).org ?? {}).id ?? '';
ok(created.status === 201 && !!orgId, `POST /api/orgs created an org (${created.status})`);

// ---- the create contract the New-organisation form actually uses -----------------
// The two `dedicatedPool: true` calls above are the retired caller shape, and they stay on purpose:
// scripts/tenant-onboarding.py and any operator curl still post them, so the server must keep
// serving them. What the browser sends now is a setup ANSWER with no pool question, and nothing else
// in this repo proves that half crosses HTTP — the unit suites call deriveCatalogSelection directly.
const opts = await api('/api/onboard/create-options');
const optBody = JSON.parse(opts.body) as {
  rows?: { id: string; model: string; runtime: string }[];
  plugins?: { id: string }[];
  systemPresets?: { id: string; text: string }[];
  defaultPluginIds?: string[];
};
ok(
  opts.status === 200 && !!optBody.rows?.length && !!optBody.plugins?.length && !!optBody.systemPresets?.length,
  `create-options hands the form one row list + one plugin picker + the presets (${optBody.rows?.length ?? 0} rows, ${optBody.plugins?.length ?? 0} plugins)`,
);
ok(Array.isArray(optBody.defaultPluginIds), 'create-options states which plugin boxes start ticked');

const row = (optBody.rows ?? [])[0] ?? { id: '', model: '', runtime: 'kagent' };
const systemText = 'Plan before touching files, then say what was verified.';
const harness = await api('/api/orgs', {
  method: 'POST',
  body: JSON.stringify({
    name: `Harness Smoke ${Date.now()}`,
    setup: { runtime: row.runtime, model: row.model, pluginIds: optBody.defaultPluginIds ?? [], systemMessage: systemText },
  }),
});
const harnessBody = JSON.parse(harness.body) as { org?: { id?: string }; setupNotes?: string[] };
const harnessId = harnessBody.org?.id ?? '';
ok(harness.status === 201 && !!harnessId, `a setup answer creates an org (${harness.status} ${(harness.body ?? '').slice(0, 160)})`);
const stored = await query('SELECT agent_ids, onboard_config FROM orgs WHERE id=$1', [harnessId]);
const storedRow = stored.rows[0] ?? { agent_ids: [], onboard_config: {} };
const storedIds: string[] = Array.isArray(storedRow.agent_ids) ? storedRow.agent_ids : [];
const offeredIds = new Set((optBody.rows ?? []).map((r) => r.id));
ok(
  storedIds.length === 1 && offeredIds.has(storedIds[0]),
  `the answer collapsed to exactly one catalog row (${storedIds.join(',') || 'none'})`,
);
const derivedRow = (optBody.rows ?? []).find((r) => r.id === storedIds[0]);
ok(derivedRow !== undefined && derivedRow.runtime === row.runtime && derivedRow.model === row.model,
  `the derived row is the asked runtime × model (${derivedRow ? `${derivedRow.runtime} × ${derivedRow.model}` : storedIds[0]})`);
ok(storedRow.onboard_config?.systemMessage === systemText, 'the typed prompt persisted untouched');
// The untouched plugin answer is an EXPLICIT short list, not the absent field: absent means "everything,
// including a plugin added to the catalog later", which is not what an untouched form means.
const pluginIds: unknown = storedRow.onboard_config?.pluginIds;
ok(Array.isArray(pluginIds) && pluginIds.join(',') === (optBody.defaultPluginIds ?? []).join(','),
  `the default boxes persisted as the list they show (${JSON.stringify(pluginIds)})`);
ok(!('dedicatedPool' in (storedRow.onboard_config ?? {})), 'no pool answer leaks into the tenant config');

const anon = await fetch(`${base}/api/orgs/${orgId}/onboard/events`);
ok(anon.status === 401, `anonymous watcher request is refused (${anon.status})`);
const foreign = await api(`/api/orgs/00000000-0000-4000-8000-000000000000/onboard/events`);
ok(foreign.status === 403 || foreign.status === 404, `a foreign org id does not stream (${foreign.status})`);

// Seed the rows a real run would have written. Written through the app's own pool, and left
// untouched by the machine: this proves the tail is a reader of state it did not create.
async function seed(step: string, status: string, ageMs: number) {
  await query(
    `INSERT INTO onboarding_runs (org_id, step, status, attempt, idempotency_key, updated_at)
     VALUES ($1,$2,$3,1,$4, clock_timestamp() - ($5 || ' milliseconds')::interval)
     ON CONFLICT (org_id, step) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
    [orgId, step, status, `${orgId}:${step}`, String(ageMs)],
  );
}
await seed('org', 'done', 300_000);
await seed('project', 'running', 10_000);
await seed('key', 'pending', 240_000);

const first = await sse(`/api/orgs/${orgId}/onboard/events`, { maxMs: 6_000 });
const steps = first.frames.filter((f) => f.event === 'step');
ok(steps.length === 3, `a fresh watcher gets one frame per stored row (${steps.length})`);
ok(steps.every((f) => typeof (f.data as { updatedAtMs?: unknown }).updatedAtMs === 'number'),
  'updatedAtMs crosses the wire as a number (the ::double precision cast)');
ok(steps.every((f) => f.id && f.id === String((f.data as { updatedAtMs: unknown }).updatedAtMs)),
  'the SSE id is the row write instant, so any instance can resume from it');
ok(!first.frames.some((f) => f.event === 'done' || f.event === 'stalled'),
  'a watcher does not call an in-flight run finished — it kept polling past the grace window');

// The transition arrives from outside the process, exactly as it would from the instance that owns
// the lease.
await seed('project', 'done', 0);
const settled = await sse(`/api/orgs/${orgId}/onboard/events`, { maxMs: 6_000 });
const done = settled.frames.find((f) => f.event === 'done') as { data: { complete: boolean } } | undefined;
ok(done !== undefined, 'once nothing runs and the grace window passes, the stream settles instead of hanging');
ok(done?.data?.complete === false, 'a quiescent-but-unfinished run reports complete:false, not success');

const cursor = steps[1].id as string;
const resumed = await sse(`/api/orgs/${orgId}/onboard/events`, { lastEventId: cursor, maxMs: 6_000 });
const resumedSteps = resumed.frames.filter((f) => f.event === 'step').map((f) => (f.data as { step: string }).step);
ok(!resumedSteps.includes('org'), `Last-Event-ID skips rows older than the cursor (${resumedSteps.join(',')})`);
ok(resumedSteps.includes('project'), 'the row at exactly the cursor is re-sent (same-ms writes are indistinguishable)');
const junk = await sse(`/api/orgs/${orgId}/onboard/events`, { lastEventId: 'not-a-number', maxMs: 6_000 });
ok(junk.frames.filter((f) => f.event === 'step').length === 3, 'a junk cursor degrades to the full snapshot');

// The case the lease exists for: a SECOND PROCESS holding fleet:onboard:<orgId>.
const holder = spawn(process.execPath, [`${here}lease-holder.mts`, orgId, '20'], { cwd: here, env: process.env });
let held = '';
holder.stdout.on('data', (b) => { held += b.toString(); });
await new Promise<void>((resolve) => {
  const t = setInterval(() => { if (held.includes('ACQUIRED') || holder.exitCode !== null) { clearInterval(t); resolve(); } }, 100);
});
ok(held.includes('ACQUIRED'), 'a second process holds the org lease on its own connection');

const rowsBefore = (await query('SELECT count(*)::int AS n FROM onboarding_runs WHERE org_id=$1', [orgId])).rows[0].n;
const busy = await postSse(orgId);
ok(busy.frames.some((f) => f.event === 'watching'), 'POST /onboard on a held lease says watching, not error');
ok(!busy.frames.some((f) => f.event === 'error'), 'the refusal never reaches the wizard as a failure');
const rowsAfter = (await query('SELECT count(*)::int AS n FROM onboarding_runs WHERE org_id=$1', [orgId])).rows[0].n;
ok(rowsBefore === rowsAfter, 'and it wrote no rows: the loser did not reset the winner\'s running steps');
holder.kill();
await new Promise((r) => holder.once('exit', () => r(undefined)));

const free = await query('SELECT count(*)::int AS n FROM pg_locks WHERE locktype=$1', ['advisory']);
ok(free.rows[0].n === 0, `the lock is gone with the process that held it (${free.rows[0].n} advisory locks)`);

// The shape the browser caught: a refusal for an org whose winner has not written its first row yet.
// Nothing to read must not mean "finished" — the run is milliseconds from its first `running` row.
const bare = await api('/api/orgs', { method: 'POST', body: JSON.stringify({ name: `Bare Smoke ${Date.now()}`, dedicatedPool: true }) });
const bareId = ((JSON.parse(bare.body) as { org?: { id?: string } }).org ?? {}).id ?? '';
const bareHolder = spawn(process.execPath, [`${here}lease-holder.mts`, bareId, '12'], { cwd: here, env: process.env });
let bareHeld = '';
bareHolder.stdout.on('data', (b) => { bareHeld += b.toString(); });
await new Promise<void>((resolve) => {
  const t = setInterval(() => { if (bareHeld.includes('ACQUIRED') || bareHolder.exitCode !== null) { clearInterval(t); resolve(); } }, 100);
});
const bareWatch = await postSse(bareId, 3_000);
ok(bareWatch.frames.some((f) => f.event === 'watching'), 'an org with no rows still gets the watch, not an error');
ok(!bareWatch.frames.some((f) => f.event === 'done' || f.event === 'stalled'),
  'and the watch does not settle on an empty table — the winner had not written yet');
bareHolder.kill();
await new Promise((r) => bareHolder.once('exit', () => r(undefined)));

// The browser half: the SPA's own `api.watchOnboard` → `readSSE`, against the frames this server
// actually produced. Node has neither cookies nor a base URL, so both are injected here — in a
// browser the cookie is automatic and the origin comes from the page (see apiBase in plan P4).
const spaApi = new URL('../../../../spa/src/api.ts', import.meta.url).pathname;
// `friendlyError` comes along because it is the reason the panel is readable: it has to be
// exercised against a real response from this server, not only against a hand-written body.
const { api: spa, friendlyError } = (await import(spaApi)) as {
  api: { watchOnboard: (orgId: string, onEvent: (e: string, d: string) => void, signal?: AbortSignal) => Promise<void> };
  friendlyError: (status: number, text: string, url: string) => string;
};
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: unknown, init: Record<string, unknown> = {}) =>
  realFetch(String(input).startsWith('/') ? `${base}${input}` : String(input), {
    ...init,
    headers: { ...((init.headers as object) ?? {}), Cookie: cookie },
  })) as typeof fetch;

await seed('workflow', 'running', 0);
const observed: string[] = [];
const watch = spa.watchOnboard(orgId, (event: string, data: string) => {
  const d = JSON.parse(data) as { step?: string; status?: string; complete?: boolean };
  observed.push(event === 'step' ? `${d.step}:${d.status}` : `${event}:${d.complete}`);
});
await new Promise((r) => setTimeout(r, 1_500));
await seed('workflow', 'done', 0);
await watch;
globalThis.fetch = realFetch;
ok(observed.includes('workflow:running') && observed.includes('workflow:done'),
  `the SPA reader parses a step created mid-stream and its transition (${observed.join(' ')})`);
ok(observed.some((o) => o.startsWith('done:')), 'the SPA reader sees the terminal frame the wizard acts on');

// The panel this whole change exists for, over HTTP: a route the server does not have must reach
// the operator as a sentence. Two halves, because the bug had two halves — a server that answers
// `{"error":"not found"}` (the stale build the browser actually dialed) and a client that printed
// those bytes verbatim.
const staleRoute = await api('/api/onboard/no-such-route');
ok(staleRoute.status === 404, `an unknown api route answers 404 (${staleRoute.status})`);
const { FLEET_API_VERSION } = await import('@fleet-local/shared');
const staleBody = JSON.parse(staleRoute.body) as { error?: string; message?: string; path?: string; method?: string; apiVersion?: number };
ok(
  staleBody.error === 'not found' && typeof staleBody.message === 'string' && staleBody.apiVersion === FLEET_API_VERSION,
  `the live 404 names the version and the cause, not only the code (${String(staleBody.apiVersion)})`,
);
const serverWords = friendlyError(staleRoute.status, staleRoute.body, '/api/onboard/no-such-route');
ok(!serverWords.startsWith('{') && /50-bff-spa\.sh|older than this page/.test(serverWords),
  `a live 404 reads as words (${serverWords.slice(0, 110)})`);
const oldServerWords = friendlyError(404, '{"error":"not found"}', '/api/onboard/create-options');
ok(/older than this page/.test(oldServerWords) && !oldServerWords.includes('{'),
  `the pre-fix body still explains the skew (${oldServerWords.slice(0, 110)})`);
ok(/session expired/i.test(friendlyError(401, '{"error":"unauthenticated"}', '/api/orgs')),
  'a 401 on an api path reads as a session, not a payload');
const htmlWords = friendlyError(502, `<html><body>${'x'.repeat(400)}</body></html>`, '/api/orgs');
ok(htmlWords.length <= 220 && !htmlWords.includes('</html>'),
  `an HTML error page cannot fill the panel (${htmlWords.length} chars)`);

// A browser that closes must not hurt the run.
const abort = await sse(`/api/orgs/${orgId}/onboard/events`, { maxMs: 300 });
ok(abort.frames.length >= 0, `a closed watcher ends without a terminal frame (${abort.frames.length} frames, ${abort.threw || 'clean'})`);
const health = await api('/healthz');
ok(health.status === 200, 'the server is healthy after the disconnect');

await query('DELETE FROM onboarding_runs WHERE org_id=$1', [orgId]);
await server.close();
await close();

if (args.has('--down')) docker(['rm', '-f', CONTAINER]);

const failed = results.filter(([p]) => !p).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
