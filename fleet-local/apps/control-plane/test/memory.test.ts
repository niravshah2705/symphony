import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { config } from '../src/config.ts';
import { buildMemoryContext, ingestTurn, memoryEnabled, memoryProjectKey, type IngestTurn } from '../src/memory/claudeMem.ts';

// The one hard rule of the memory plugin: it is an enhancement, never a
// dependency. So these tests assert both halves of that — when the flag is off the
// client touches the network not at all, and when it is on a failing/slow worker
// yields undefined (injection) or a resolved void (ingest), never a rejection that
// could abort a chat turn.

interface RpcCall {
  url: string;
  method: string; // the JSON-RPC method: initialize | notifications/initialized | tools/call
  tool?: string; // params.name on a tools/call
  args?: Record<string, unknown>; // params.arguments on a tools/call
  auth?: string; // the Authorization header the client presented
}

// Stub the MCP endpoint. `onTool` answers each tools/call by tool name; every
// reply is a bare-JSON JSON-RPC envelope. Records the calls so a test can assert
// what went on the wire. An absent mcp-session-id header keeps the client
// stateless, so no session id is cached between tests.
function stubMcp(
  t: TestContext,
  onTool: (name: string, args: Record<string, unknown>) => { text?: string; error?: string; status?: number },
): RpcCall[] {
  const calls: RpcCall[] = [];
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    const method = body.method ?? '';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization;
    if (method === 'tools/call' && body.params?.name) {
      const args = body.params.arguments ?? {};
      calls.push({ url: String(url), method, tool: body.params.name, args, auth });
      const out = onTool(body.params.name, args);
      if (out.status && out.status >= 400) return new Response('upstream down', { status: out.status });
      if (out.error) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { message: out.error } }), { status: 200 });
      const content = out.text ? [{ type: 'text', text: out.text }] : [];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content } }), { status: 200 });
    }
    // initialize / notifications/initialized: ack, no session id.
    calls.push({ url: String(url), method, auth });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), { status: 200 });
  }) as typeof fetch;
  return calls;
}

// Flip the single feature switch for one test, then restore it. `config` is read
// at call time by memoryEnabled(), and `as const` only freezes the *types* — the
// object is still writable at runtime, which is exactly what lets a test toggle it.
function withMemoryUrl(t: TestContext, url: string): void {
  const cfg = config as { claudeMemUrl: string };
  const prev = cfg.claudeMemUrl;
  cfg.claudeMemUrl = url;
  t.after(() => {
    cfg.claudeMemUrl = prev;
  });
}

// The guard endpoint (3124), which is what CLAUDE_MEM_URL is documented to point at —
// supergateway's 3123 is loopback-only inside the memory pod and never dialed.
const MCP_URL = 'http://claude-mem.claude-mem.svc.cluster.local:3124/mcp';

test('memory is disabled with an empty URL and touches the network not at all', async (t) => {
  withMemoryUrl(t, '');
  const calls = stubMcp(t, () => ({ text: 'should never be read' }));
  assert.equal(memoryEnabled(), false);
  assert.equal(await buildMemoryContext('org1', 'proj1', 'anything'), undefined);
  await ingestTurn('org1', 'proj1', { userText: 'hi', answerText: 'hello' });
  assert.equal(calls.length, 0, 'a disabled memory client must not dial the worker');
});

test('the project key is tenant-scoped so one org never reads another', async (t) => {
  withMemoryUrl(t, MCP_URL);
  assert.equal(memoryProjectKey('org1', 'proj1'), 'fleet:org1:proj1');
});

test('injection reads the compact context index from session_start_context', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, (name) => (name === 'session_start_context' ? { text: '## Past observations\n- fixed the token refresh bug' } : {}));
  const context = await buildMemoryContext('org1', 'proj1', 'how did we fix auth');
  assert.ok(context?.includes('token refresh bug'), String(context));
  const tool = calls.find((c) => c.method === 'tools/call');
  assert.equal(tool?.tool, 'session_start_context');
  assert.equal(tool?.args?.project, 'fleet:org1:proj1');
});

test('injection truncates an oversized index so a turn cannot balloon', async (t) => {
  withMemoryUrl(t, MCP_URL);
  stubMcp(t, () => ({ text: 'x'.repeat(10_000) }));
  const context = await buildMemoryContext('org1', 'proj1', 'q');
  assert.equal(context?.length, 3001, '3000 chars + one ellipsis'); // truncate(value, 3000)
  assert.ok(context?.endsWith('…'));
});

test('injection falls back to search when the context tool is empty', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, (name) => (name === 'search' ? { text: 'match: the auth fix lives in workflow.ts' } : {}));
  const context = await buildMemoryContext('org1', 'proj1', 'where is auth fixed');
  assert.ok(context?.includes('workflow.ts'), String(context));
  assert.deepEqual(
    calls.filter((c) => c.method === 'tools/call').map((c) => c.tool),
    ['session_start_context', 'search'],
  );
});

test('injection yields nothing on a blank query with no context (so the wire stays byte-identical)', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, () => ({}));
  assert.equal(await buildMemoryContext('org1', 'proj1', '   '), undefined);
  // Empty session_start_context + blank query => only one tools/call, no fallback search.
  assert.equal(calls.filter((c) => c.method === 'tools/call').length, 1);
});

test('ingest records the turn as a save_memory note with tenant metadata', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, () => ({}));
  const turn: IngestTurn = { conversationId: 'ctx-9', userText: 'summarize the repo', answerText: 'It is a monorepo.', tools: ['read', 'grep', 'read'] };
  await ingestTurn('org1', 'proj1', turn);
  const save = calls.find((c) => c.tool === 'save_memory');
  assert.ok(save, 'save_memory was called');
  const text = String(save?.args?.text ?? '');
  assert.match(text, /User: summarize the repo/);
  assert.match(text, /Assistant: It is a monorepo\./);
  assert.match(text, /Tools: read, grep/); // de-duplicated
  const meta = save?.args?.metadata as Record<string, unknown>;
  assert.equal(meta.source, 'fleet-local-a2a-facade');
  assert.equal(meta.orgId, 'org1');
  assert.equal(meta.projectId, 'proj1');
  assert.equal(meta.conversationId, 'ctx-9');
});

test('ingest is best-effort: a transport throw never rejects the caller', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = (async () => {
    throw new Error('connection refused');
  }) as typeof fetch;
  // Neither call may reject, and injection resolves to undefined.
  assert.equal(await buildMemoryContext('org1', 'proj1', 'q'), undefined);
  await ingestTurn('org1', 'proj1', { userText: 'hi', answerText: 'there' });
});

test('ingest is best-effort: a non-2xx tool reply is swallowed', async (t) => {
  withMemoryUrl(t, MCP_URL);
  stubMcp(t, () => ({ status: 503 }));
  assert.equal(await buildMemoryContext('org1', 'proj1', 'q'), undefined);
  await ingestTurn('org1', 'proj1', { userText: 'hi', answerText: 'there' });
});

test('ingest skips a note that is empty on both sides', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, () => ({}));
  await ingestTurn('org1', 'proj1', { userText: '', answerText: '' });
  assert.equal(calls.some((c) => c.tool === 'save_memory'), false, 'nothing worth noting means no save_memory');
});

// The client half of the guard contract: every message — discovery included — is sent
// under a caller token whose project claim is exactly this conversation's key. The guard
// (deploy/claude-mem/guard.mjs) is what reads it; test/guard.test.ts pins the format, and
// here we only pin that the BFF presents one rather than dialing anonymously.
test('memory calls are authenticated with a project-scoped bearer token', async (t) => {
  withMemoryUrl(t, MCP_URL);
  const calls = stubMcp(t, () => ({ text: 'primed' }));
  await buildMemoryContext('org1', 'proj1', 'what did we decide');
  const tokens = calls.map((c) => c.auth ?? '');
  assert.ok(tokens.length >= 2, 'expected an initialize and a tools/call');
  assert.ok(calls.every((c) => c.url.includes(':3124/')), 'the client dials the guard, never the raw MCP port');
  for (const header of tokens) {
    assert.match(header, /^Bearer /, 'every message carries the caller token');
    const claims = JSON.parse(Buffer.from(header.slice(7).split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      project: string;
      aud: string;
      exp: number;
    };
    assert.equal(claims.project, 'fleet:org1:proj1');
    assert.equal(claims.aud, 'claude-mem-mcp');
    assert.ok(claims.exp > Math.floor(Date.now() / 1000), 'token must outlive the call it signs');
  }
});
