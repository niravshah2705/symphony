// claude-mem client for fleet-local.
//
// The BFF reaches the memory service over the SAME streamable-HTTP MCP server the
// kagent harnesses bind (see deploy/claude-mem + onboarding/tenant-values.ts):
// supergateway fronts the worker's stdio MCP as `POST <CLAUDE_MEM_URL>`, and the
// worker-mode tools we use are `session_start_context` (the compact project index
// hooks inject at session start) and `save_memory` (a durable note -> observation).
// Speaking one interface for both the observer seam and the agent-side recall tools
// keeps the whole feature behind a single URL and one transport.
//
// HARD RULE: memory is an enhancement, never a dependency. Every call here is
// bounded and best-effort — a dead, slow, or version-mismatched worker must never
// fail or delay a chat turn. Callers `await` these and always get `undefined` /
// `void` back on any problem, so a turn is byte-identical whether or not memory
// is reachable.

import { SignJWT } from 'jose';
import { config } from '../config.ts';

// MCP tool names on the packaged claude-mem worker. If the image is switched to
// server runtime these become observation_context / observation_add; they are
// isolated here so that alignment is a one-line change, not a hunt through callers.
const TOOL_CONTEXT = 'session_start_context';
const TOOL_CONTEXT_FALLBACK = 'search';
const TOOL_SAVE = 'save_memory';

// Bounds a note so a very long turn cannot inflate the payload; claude-mem
// truncates inputs on its side too, this just keeps our request reasonable.
const MAX_NOTE_CHARS = 6000;

export function memoryEnabled(): boolean {
  return config.claudeMemUrl !== '';
}

// Tenant-scoped claude-mem project. One org's memory must never surface in
// another's, so the key is namespaced by the tenant's own ids.
export function memoryProjectKey(orgId: string, projectId: string): string {
  return `${config.claudeMemProjectPrefix}:${orgId}:${projectId}`;
}

// The identity the guard in front of CLAUDE_MEM_URL accepts.
//
// This key is the whole reason the project prefix is a boundary rather than a
// convention: the guard derives `args.project` from a token that verifies here and
// nowhere else, and rewrites whatever the caller asked for. Without it, a prompt that
// tells a harness to call search(project="fleet:<other-org>:...") would succeed.
// Minted per call (15 min) rather than cached: memory is best-effort and off the chat
// path, and an HMAC over a few hundred bytes is cheaper than a cache to invalidate.
export interface GuardClaims {
  sub: string;
  project: string;
  ttlSeconds: number;
}

// HS256 over the raw key bytes, matching the guard's Buffer.from(secret, 'utf8').
export async function mintGuardToken({ sub, project, ttlSeconds }: GuardClaims): Promise<string> {
  const key = new TextEncoder().encode(config.claudeMemGuardSecret);
  return new SignJWT({ sub, project })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(config.claudeMemGuardIssuer)
    .setAudience(config.claudeMemGuardAudience)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(key);
}

const mintCallToken = (caller: Caller): Promise<string> =>
  mintGuardToken({ sub: 'fleet-bff', project: memoryProjectKey(caller.orgId, caller.projectId), ttlSeconds: config.claudeMemCallTokenTtlSeconds });

interface Caller {
  orgId: string;
  projectId: string;
}

type Log = (message: string, extra?: Record<string, unknown>) => void;

// One in-flight budget for a whole callTool sequence; a hung worker aborts at
// config.claudeMemTimeoutMs rather than stalling the turn it belongs to.
const timeoutMs = () => (config.claudeMemTimeoutMs > 0 ? config.claudeMemTimeoutMs : 5000);

// supergateway's streamable-HTTP is stateless by default (a bare tools/call works
// with no session), but if the server does hand out an mcp-session-id we reuse it
// so a stateful deployment is not forced to re-initialize every turn. Cleared on
// any non-2xx so a rotated worker is re-handshaked, never pinned to a dead id.
let cachedSessionId: string | undefined;

interface RpcEnvelope {
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean };
  error?: { message?: string };
}

// Parse a JSON-RPC reply delivered as either a bare JSON body or an SSE frame.
function parseEnvelope(text: string): RpcEnvelope | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as RpcEnvelope;
    } catch {
      return undefined;
    }
  }
  // SSE: take the last `data:` line carrying a JSON object.
  let found: RpcEnvelope | undefined;
  for (const line of trimmed.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || !payload.startsWith('{')) continue;
    try {
      found = JSON.parse(payload) as RpcEnvelope;
    } catch {
      /* ignore a partial frame and keep the last good one */
    }
  }
  return found;
}

function contentText(env: RpcEnvelope | undefined): string {
  if (!env || env.error || env.result?.isError) return '';
  return (env.result?.content ?? [])
    .map((item) => (typeof item.text === 'string' ? item.text : ''))
    .filter((s) => s !== '')
    .join('\n');
}

// POST one JSON-RPC message to the MCP endpoint. `headers` carries the session id
// once we have one; the reply's session header (if any) is captured for reuse.
// Every message is sent under a caller token, including initialize: the guard on the
// other end pins the project for tools/call, and a request it cannot attribute is one
// it refuses.
async function rpcPost(caller: Caller, body: Record<string, unknown>, sid: string | undefined, signal: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${await mintCallToken(caller)}`,
  };
  if (sid) headers['mcp-session-id'] = sid;
  return fetch(config.claudeMemUrl, { method: 'POST', headers, body: JSON.stringify(body), signal });
}

// Call an MCP tool, returning its text content (or undefined on any failure).
// Does the initialize -> initialized -> tools/call dance on a fresh connection.
async function callTool(caller: Caller, name: string, args: Record<string, unknown>, log?: Log): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    const init = await rpcPost(
      caller,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fleet-local-bff', version: '1.0.0' },
        },
      },
      cachedSessionId,
      controller.signal,
    );
    if (!init.ok) {
      cachedSessionId = undefined;
      log?.('claude-mem initialize refused', { status: init.status });
      return undefined;
    }
    const sid = init.headers.get('mcp-session-id') ?? cachedSessionId ?? undefined;
    cachedSessionId = sid;
    // notifications/initialized has no id (it is a notification); tolerate a miss.
    await rpcPost(caller, { jsonrpc: '2.0', method: 'notifications/initialized' }, sid, controller.signal).catch(() => undefined);

    const res = await rpcPost(caller, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, sid, controller.signal);
    if (!res.ok) {
      cachedSessionId = undefined;
      // A 401 here is never claude-mem: it is the guard refusing the caller token,
      // which means CLAUDE_MEM_GUARD_SECRET does not match the memory pod's.
      log?.(res.status === 401 ? 'claude-mem guard rejected the caller token' : 'claude-mem tool call refused', { tool: name, status: res.status });
      return undefined;
    }
    const env = parseEnvelope(await res.text());
    if (env?.error) {
      log?.('claude-mem tool error', { tool: name, message: env.error.message });
      return undefined;
    }
    const text = contentText(env);
    return text || undefined;
  } catch (err) {
    log?.('claude-mem call failed', { tool: name, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const truncate = (value: string, max = MAX_NOTE_CHARS): string => (value.length > max ? `${value.slice(0, max)}…` : value);

export interface IngestTurn {
  conversationId?: string;
  userText: string;
  answerText: string;
  tools?: string[];
}

// The compact index a new session starts with. session_start_context renders the
// same block the worker injects at SessionStart; if that tool is absent in the
// deployed image, fall back to a query-ranked search so injection still primes.
export async function buildMemoryContext(orgId: string, projectId: string, query: string, log?: Log): Promise<string | undefined> {
  if (!memoryEnabled()) return undefined;
  const caller = { orgId, projectId };
  const project = memoryProjectKey(orgId, projectId);
  const context = await callTool(caller, TOOL_CONTEXT, { project }, log);
  if (context) return truncate(context, 3000);
  if (query.trim()) {
    const results = await callTool(caller, TOOL_CONTEXT_FALLBACK, { query: query.slice(0, 500), project, limit: 8 }, log);
    if (results) return truncate(results, 3000);
  }
  return undefined;
}

// Record one settled turn as a durable note. Synthesized from what the facade
// already saw (the prompt, the answer, and which tools ran) — the observer agent
// inside claude-mem turns that into observations the next session can recall.
export async function ingestTurn(orgId: string, projectId: string, turn: IngestTurn, log?: Log): Promise<void> {
  if (!memoryEnabled()) return;
  const user = truncate(turn.userText, 2000);
  const answer = truncate(turn.answerText, 3000);
  if (!user && !answer) return;
  const project = memoryProjectKey(orgId, projectId);
  const toolLine = turn.tools && turn.tools.length > 0 ? `\nTools: ${[...new Set(turn.tools)].slice(0, 40).join(', ')}` : '';
  const text = `Fleet conversation turn.\nUser: ${user || '(no text)'}\nAssistant: ${answer || '(no text)'}${toolLine}`;
  const title = truncate(user || 'fleet turn', 120);
  await callTool(
    { orgId, projectId },
    TOOL_SAVE,
    {
      text,
      title,
      project,
      metadata: { source: 'fleet-local-a2a-facade', orgId, projectId, conversationId: turn.conversationId ?? null },
    },
    log,
  );
}
