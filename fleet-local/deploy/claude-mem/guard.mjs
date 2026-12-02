#!/usr/bin/env node
// claude-mem MCP guard (fleet-local, LOCAL ONLY).
//
// The claude-mem MCP server behind this process scopes memory by a `project`
// STRING THE CALLER SUPPLIES: save_memory takes args.project, and when it is
// omitted the server falls back to its own checkout (`currentCheckout()`). So the
// tenant project key is a convention, not a boundary — any harness that binds the
// server can read or write another org's memory by naming its project.
//
// This sidecar turns that convention into a server-side rule. It is the only port
// on the Service; supergateway listens on loopback inside the pod, so every
// request here carries a verified caller identity and the identity — not the
// request body — decides the project.
//
//   1. Authenticate: `Authorization: Bearer <HS256 JWT>` minted by the control
//      plane (one long-lived token per tenant binding, minted at onboarding; the
//      BFF mints a short-lived one per observer call). Missing/invalid => 401.
//   2. Pin: claims.project is the caller's canonical claude-mem project. Every
//      project-aware tools/call is rewritten to it and `projectId` / `projects` /
//      `cwd` are stripped, so a caller cannot opt out or hop laterally.
//   3. Allowlist: only the project-aware tool family is callable. The rest of
//      claude-mem's surface (corpus builders, team brain, work state, review
//      stack) takes its scope from the SERVER's cwd rather than an argument, so it
//      is not per-tenant safe and is refused.
//   4. Header hygiene: only content-type / accept / mcp-session-id are forwarded,
//      so a caller cannot smuggle x-claude-mem-cwd (the HTTP cwd override) upstream.
//
// Discovery (initialize / tools/list / ping / notifications) passes through
// without a token: an MCP tool schema carries no tenant data, and kagent's
// controller-side discovery has no caller credential to present. Everything that
// can read or write memory requires one.
//
// Env:
//   CLAUDE_MEM_GUARD_SECRET    HS256 key (required, >=32 chars). Missing => exit 1.
//   GUARD_PORT                 listen port (default 3124)
//   GUARD_UPSTREAM             supergateway MCP URL (default http://127.0.0.1:3123/mcp)
//   CLAUDE_MEM_GUARD_ISSUER    default fleet-local-claude-mem
//   CLAUDE_MEM_GUARD_AUDIENCE  default claude-mem-mcp
//   GUARD_MAX_BODY_BYTES       default 1048576 (1 MiB)
//   GUARD_ALLOW_UNSIGNED       debug-only: trust unverified claims (never set in the pod)

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const GUARD_ISSUER = 'fleet-local-claude-mem';
export const GUARD_AUDIENCE = 'claude-mem-mcp';
const CLOCK_SKEW_SECONDS = 60;

// Tools whose scope is an argument this guard can pin. Anything else is refused
// rather than silently running unscoped.
export const PROJECT_TOOLS = new Set([
  'search',
  'dumb_search',
  'timeline',
  'get_observations',
  'get_tool_uses',
  'save_memory',
  'session_start_context',
]);
// Argument names that would move the scope past the pinned project.
const SCOPE_ARGS = ['projectId', 'projects', 'cwd'];
// Methods that need no caller identity (schema-only, no memory access).
export const ANON_METHODS = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list']);

const b64url = (value) => Buffer.from(value).toString('base64url');
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

// One HS256 mint, so scripts (t33) and the tests speak the exact format the guard
// checks instead of paraphrasing it. The control plane mints with jose; both emit a
// standard JWT, and test/guard.test.ts proves the two interoperate.
export function mintGuardToken(claims, secret, { issuer = GUARD_ISSUER, audience = GUARD_AUDIENCE, ttlSeconds } = {}) {
  const issued = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: issuer, aud: audience, iat: issued, ...claims, ...(ttlSeconds ? { exp: issued + ttlSeconds } : {}) }));
  const sig = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

// Returns { ok: true, project, sub } or { ok: false, reason }. The reason is the
// only thing a client ever sees; a token is never echoed or logged.
export function verifyGuardToken(token, secret, { issuer = GUARD_ISSUER, audience = GUARD_AUDIENCE, now = Date.now() } = {}) {
  if (typeof token !== 'string' || token === '') return { ok: false, reason: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_token' };
  const [head, body, sig] = parts;

  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_token' };
  }
  // hs256/none/RS256-by-key-confusion is the classic verifier bug, so the algorithm
  // is matched literally before anything is verified.
  if (!header || typeof header !== 'object' || header.alg !== 'HS256') return { ok: false, reason: 'bad_alg' };

  const expected = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${head}.${body}`).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };

  if (!claims || typeof claims !== 'object') return { ok: false, reason: 'malformed_claims' };
  if (claims.iss !== issuer) return { ok: false, reason: 'bad_issuer' };
  if (claims.aud !== audience) return { ok: false, reason: 'bad_audience' };
  const epoch = Math.floor(now / 1000);
  if (typeof claims.exp === 'number' && claims.exp + CLOCK_SKEW_SECONDS < epoch) return { ok: false, reason: 'expired' };
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_SECONDS > epoch) return { ok: false, reason: 'not_yet_valid' };
  // The project claim IS the tenant boundary: a token without one authorizes nothing.
  if (typeof claims.project !== 'string' || claims.project === '') return { ok: false, reason: 'no_project_claim' };
  return { ok: true, project: claims.project, sub: typeof claims.sub === 'string' ? claims.sub : '' };
}

// Decide one JSON-RPC message under an identity (undefined => anonymous).
// Returns { decision: 'allow' | 'rewrite' | 'reject', tool?, reason?, body }.
export function enforceRpcMessage(message, identity) {
  if (Array.isArray(message)) {
    // Streamable-HTTP forbids JSON-RPC batching; accepting it would mean a
    // partly-authorized batch, so it is refused rather than half-enforced.
    return { decision: 'reject', reason: 'batch_not_allowed', body: rpcError(null, -32600, 'claude-mem guard: JSON-RPC batch requests are not supported') };
  }
  if (!message || typeof message !== 'object') {
    return { decision: 'reject', reason: 'not_a_message', body: rpcError(null, -32600, 'claude-mem guard: expected a JSON-RPC request') };
  }
  const method = typeof message.method === 'string' ? message.method : '';
  const id = message.id ?? null;

  if (method !== 'tools/call') {
    if (identity || ANON_METHODS.has(method)) return { decision: 'allow', tool: method, body: message };
    return { decision: 'reject', reason: 'unauthenticated', tool: method, body: rpcError(id, 401, 'claude-mem guard: a valid caller token is required for this method') };
  }

  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const tool = typeof params.name === 'string' ? params.name : '';
  if (!identity) {
    return { decision: 'reject', reason: 'unauthenticated', tool, body: rpcError(id, 401, 'claude-mem guard: missing or invalid caller token') };
  }
  if (!PROJECT_TOOLS.has(tool)) {
    return {
      decision: 'reject',
      reason: 'tool_not_allowed',
      tool,
      body: rpcError(id, -32601, `claude-mem guard: tool "${tool || '(unnamed)'}" is not permitted; only the project-scoped memory tools are exposed`),
    };
  }

  // project is optional on several of these tools, and an omitted one inherits the
  // SERVER's checkout — which is nobody's tenant. So it is always written, never
  // only patched, and every other scope selector is dropped.
  const args = params.arguments && typeof params.arguments === 'object' ? { ...params.arguments } : {};
  let rewrote = false;
  for (const key of SCOPE_ARGS) {
    if (args[key] !== undefined) {
      delete args[key];
      rewrote = true;
    }
  }
  if (args.project !== identity.project) {
    args.project = identity.project;
    rewrote = true;
  }
  if (!rewrote) return { decision: 'allow', tool, body: message };
  return { decision: 'rewrite', tool, body: { ...message, params: { ...params, arguments: args } } };
}

export function guardConfigFromEnv() {
  return {
    port: Number(process.env.GUARD_PORT ?? 3124),
    upstream: process.env.GUARD_UPSTREAM ?? 'http://127.0.0.1:3123/mcp',
    issuer: process.env.CLAUDE_MEM_GUARD_ISSUER || GUARD_ISSUER,
    audience: process.env.CLAUDE_MEM_GUARD_AUDIENCE || GUARD_AUDIENCE,
    maxBody: Number(process.env.GUARD_MAX_BODY_BYTES ?? 1048576),
    secret: process.env.CLAUDE_MEM_GUARD_SECRET ?? '',
    allowUnsigned: process.env.GUARD_ALLOW_UNSIGNED === '1',
  };
}

const log = (fields) => process.stdout.write(`${JSON.stringify({ guard: 'claude-mem', ...fields })}\n`);

const bearerToken = (header) => {
  if (typeof header !== 'string') return '';
  const [scheme, ...rest] = header.trim().split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' ? rest.join(' ') : '';
};

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The only headers supergateway ever sees. Everything else stays with the caller —
// notably x-claude-mem-cwd, claude-mem's own per-request cwd override.
const forwardHeaders = (req) => {
  const out = { accept: req.headers.accept ?? 'application/json, text/event-stream' };
  const sid = req.headers['mcp-session-id'];
  if (typeof sid === 'string' && sid !== '') out['mcp-session-id'] = sid;
  if (req.headers['content-type']) out['content-type'] = req.headers['content-type'];
  return out;
};

// Resolve the caller identity from the presented token. Debug mode (unsigned) is
// guarded by an env flag that the pod manifest never sets.
function resolveIdentity(cfg, req) {
  const presented = bearerToken(req.headers.authorization);
  if (!presented) return undefined;
  if (cfg.allowUnsigned) {
    try {
      const claims = JSON.parse(Buffer.from(presented.split('.')[1] ?? '', 'base64url').toString('utf8'));
      return typeof claims.project === 'string' && claims.project !== ''
        ? { project: claims.project, sub: typeof claims.sub === 'string' ? claims.sub : 'unsigned' }
        : undefined;
    } catch {
      return undefined;
    }
  }
  const checked = verifyGuardToken(presented, cfg.secret, { issuer: cfg.issuer, audience: cfg.audience });
  return checked.ok ? { project: checked.project, sub: checked.sub } : undefined;
}

export function startGuard(cfg = guardConfigFromEnv()) {
  // Fail closed at boot: a guard that cannot verify is an open door wearing a lock,
  // and a CrashLoopBackOff is louder than a silently permissive proxy.
  if (!cfg.allowUnsigned && cfg.secret.length < 32) {
    process.stderr.write('claude-mem guard: CLAUDE_MEM_GUARD_SECRET must be set to at least 32 characters — refusing to start\n');
    process.exitCode = 1;
    return undefined;
  }
  if (cfg.allowUnsigned) log({ decision: 'insecure', reason: 'unsigned_tokens_allowed' });

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const peer = req.socket.remoteAddress ?? '?';
    const path = (req.url ?? '').split('?')[0] ?? '';
    const identity = resolveIdentity(cfg, req);

    const deny = (status, reason, body, extra = {}) => {
      log({ decision: 'reject', reason, status, peer, ms: Date.now() - started, ...extra });
      // Only a 401 advertises the scheme; a 403 (authenticated, refused) must not
      // read as "you presented nothing".
      const headers = { 'content-type': 'application/json' };
      if (status === 401) headers['www-authenticate'] = 'Bearer';
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };
    const denyRpc = (status, code, message, reason, extra) =>
      deny(status, reason, rpcError(null, code, message), extra);

    if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (path !== '/mcp') return denyRpc(404, -32601, 'claude-mem guard: unknown path', 'unknown_path', { path });

    // GET opens the server-notification SSE stream and DELETE tears the session
    // down; both are session-bound rather than discovery, so both need an identity.
    if (req.method === 'GET' || req.method === 'DELETE') {
      if (!identity) return denyRpc(401, 401, 'claude-mem guard: a valid caller token is required', 'unauthenticated', { method: req.method });
      const up = await fetch(cfg.upstream, { method: req.method, headers: forwardHeaders(req) }).catch(() => undefined);
      if (!up) return denyRpc(502, -32000, 'claude-mem guard: upstream MCP server unreachable', 'upstream_unreachable', { method: req.method });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      return res.end();
    }
    if (req.method !== 'POST') return denyRpc(405, -32600, 'claude-mem guard: method not allowed', 'bad_method', { method: req.method });

    const raw = await readBody(req, cfg.maxBody);
    if (raw === undefined) return denyRpc(413, -32600, 'claude-mem guard: request body too large', 'body_too_large');
    let message;
    try {
      message = JSON.parse(raw === '' ? '{}' : raw);
    } catch {
      return denyRpc(400, -32700, 'claude-mem guard: invalid JSON', 'bad_json');
    }

    const verdict = enforceRpcMessage(message, identity);
    const tool = verdict.tool ?? '';
    if (verdict.decision === 'reject') {
      const status = verdict.reason === 'unauthenticated' ? 401 : 403;
      return deny(status, verdict.reason ?? 'rejected', verdict.body, { tool, id: message.id ?? null });
    }

    const up = await fetch(cfg.upstream, { method: 'POST', headers: forwardHeaders(req), body: JSON.stringify(verdict.body) }).catch(() => undefined);
    if (!up) return denyRpc(502, -32000, 'claude-mem guard: upstream MCP server unreachable', 'upstream_unreachable', { tool });

    const outHeaders = { 'content-type': up.headers.get('content-type') ?? 'application/json' };
    const outSid = up.headers.get('mcp-session-id');
    if (outSid) outHeaders['mcp-session-id'] = outSid;
    log({ decision: verdict.decision, tool, sub: identity?.sub ?? '', project: identity?.project ?? '', status: up.status, peer, ms: Date.now() - started });
    res.writeHead(up.status, outHeaders);
    if (!up.body) return res.end();
    // Stream the reply through: supergateway answers tools/call with SSE frames, and
    // a buffered proxy would add latency to every recall call.
    try {
      for await (const chunk of up.body) res.write(chunk);
      res.end();
    } catch (err) {
      log({ decision: 'stream_error', tool, error: err instanceof Error ? err.message : String(err) });
      res.end();
    }
  });

  server.listen(cfg.port, '0.0.0.0', () => log({ decision: 'listening', port: cfg.port, upstream: cfg.upstream }));
  return server;
}

// Start when run as the program, not when imported (test/guard.test.ts and t33's
// minting both import these exports). Compare basenames rather than the URL and
// argv[1]: a ConfigMap mount is a symlink farm, so inside the pod import.meta.url is
// file:///guard/..2026_.../guard.mjs while argv[1] is /guard/guard.mjs — an exact
// comparison silently exits 0 and the pod never listens.
const invokedDirectly =
  process.argv[1] !== undefined &&
  basename(process.argv[1]) === basename(fileURLToPath(import.meta.url));
if (invokedDirectly) startGuard();
