import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { enforceRpcMessage, mintGuardToken, PROJECT_TOOLS, startGuard, verifyGuardToken } from '../../../deploy/claude-mem/guard.mjs';
import { config } from '../src/config.ts';
import { memoryProjectKey, mintGuardToken as mintBffToken } from '../src/memory/claudeMem.ts';

// The server half of the claude-mem isolation story. deploy/claude-mem/guard.mjs is the
// sidecar that turns claude-mem's caller-supplied `project` argument into a
// server-decided one, and these tests run the REAL deployed artifact (imported from the
// path the ConfigMap mounts) rather than a reimplementation, so a change to the guard is
// caught here instead of in a cluster.
//
// What is load-bearing: a caller cannot name a project. Everything else — truncation,
// timeouts — is tuning.

const SECRET = 'unit-test-guard-secret-0123456789-abcdefghij';
const PINNED = 'fleet:orgA:projA';
const OTHER = 'fleet:orgB:projB';

const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });

test('a token minted for one project verifies to that project and nothing else', () => {
  const token = mintGuardToken({ sub: 'tenant:orgA', project: PINNED }, SECRET);
  const checked = verifyGuardToken(token, SECRET);
  assert.equal(checked.ok, true);
  assert.equal(checked.project, PINNED);
  assert.equal(checked.sub, 'tenant:orgA');
});

// The BFF mints with jose, the guard verifies with node:crypto. Two implementations of a
// token format is exactly where an algorithm or claim-name drift hides, so the pair is
// tested against each other rather than against a fixture.
test('the control plane mints what the guard accepts', async () => {
  const fromBff = await mintBffToken({ sub: 'fleet-bff', project: memoryProjectKey('org1', 'proj2'), ttlSeconds: 900 });
  const checked = verifyGuardToken(fromBff, config.claudeMemGuardSecret);
  assert.equal(checked.ok, true, `guard rejected the BFF token: ${checked.reason}`);
  assert.equal(checked.project, 'fleet:org1:proj2');
});

const rejects: [string, (token: string) => { ok: boolean; reason?: string }][] = [
  ['a foreign signing key', (t) => verifyGuardToken(t, 'another-guard-secret-0123456789-abcdefghijklmnop')],
  ['the wrong audience', (t) => verifyGuardToken(t, SECRET, { audience: 'something-else' })],
  ['the wrong issuer', (t) => verifyGuardToken(t, SECRET, { issuer: 'someone-else' })],
];
for (const [label, verify] of rejects) {
  test(`${label} is refused`, () => {
    const checked = verify(mintGuardToken({ sub: 'x', project: PINNED }, SECRET));
    assert.equal(checked.ok, false);
    assert.ok(checked.reason);
  });
}

test('alg:none, a tampered signature and an expired token are refused', () => {
  const alg = (value: string) => Buffer.from(JSON.stringify({ alg: value, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: 'fleet-local-claude-mem', aud: 'claude-mem-mcp', project: PINNED })).toString('base64url');
  assert.equal(verifyGuardToken(`${alg('none')}.${body}.AAAA`, SECRET).reason, 'bad_alg');
  // RS256-by-key-confusion: the HS256 secret presented as an RSA public key must not
  // verify, and the guard must not consult any key type it was not configured with.
  assert.equal(verifyGuardToken(`${alg('RS256')}.${body}.${SECRET}`, SECRET).reason, 'bad_alg');

  const [h, b, s] = mintGuardToken({ sub: 'x', project: PINNED }, SECRET).split('.');
  assert.notEqual(s.length, 0);
  assert.equal(verifyGuardToken(`${h}.${b}.${'A'.repeat(s.length)}`, SECRET).reason, 'bad_signature');

  const expired = mintGuardToken({ sub: 'x', project: PINNED, exp: Math.floor(Date.now() / 1000) - 3600 }, SECRET);
  assert.equal(verifyGuardToken(expired, SECRET).reason, 'expired');
});

// A token that verifies but names no project authorizes nothing: without this, an
// operator-minted "service" token would silently inherit the server's own checkout.
test('a token without a project claim authorizes nothing', () => {
  assert.equal(verifyGuardToken(mintGuardToken({ sub: 'x' }, SECRET), SECRET).reason, 'no_project_claim');
  assert.equal(verifyGuardToken('', SECRET).reason, 'missing_token');
  assert.equal(verifyGuardToken('not.a.jwt.at.all', SECRET).reason, 'malformed_token');
});

test('a project argument is rewritten to the caller token, never honoured as given', () => {
  const verdict = enforceRpcMessage(call('save_memory', { text: 'note', project: OTHER }), { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(verdict.body.params.arguments.project, PINNED);
});

// The other opt-out routes: claude-mem accepts projectId (server runtime), projects (a
// context chain) and a cwd, all of which resolve to a scope the caller picked.
test('every alternative scope selector is stripped', () => {
  const verdict = enforceRpcMessage(
    call('search', { query: 'q', projectId: '99', projects: [OTHER, 'third'], cwd: '/home/elsewhere', project: OTHER }),
    { project: PINNED, sub: 't' },
  );
  const args = verdict.body.params.arguments;
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(args.project, PINNED);
  for (const key of ['projectId', 'projects', 'cwd']) assert.equal(key in args, false, `${key} survived`);
});

// An omitted project is the dangerous default: the server falls back to its own checkout
// directory, which belongs to no tenant. The guard writes the claim in rather than
// leaving it absent.
test('an omitted project is filled in from the token', () => {
  const verdict = enforceRpcMessage(call('session_start_context', {}), { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'rewrite');
  assert.equal(verdict.body.params.arguments.project, PINNED);
});

test('a call already in its own project passes through untouched', () => {
  const message = call('timeline', { anchor: 12, project: PINNED });
  const verdict = enforceRpcMessage(message, { project: PINNED, sub: 't' });
  assert.equal(verdict.decision, 'allow');
  assert.equal(verdict.body, message);
});

test('an unauthenticated tools/call is refused, but discovery is not', () => {
  const refused = enforceRpcMessage(call('search', { query: 'anything' }), undefined);
  assert.equal(refused.decision, 'reject');
  assert.equal(refused.reason, 'unauthenticated');
  assert.equal(refused.body.error.code, 401);

  for (const method of ['initialize', 'notifications/initialized', 'ping', 'tools/list']) {
    assert.equal(enforceRpcMessage({ jsonrpc: '2.0', id: 1, method }, undefined).decision, 'allow', method);
  }
  // Anything else — resources/list, prompts/list, logging — needs an identity too.
  assert.equal(enforceRpcMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, undefined).decision, 'reject');
});

// The rest of claude-mem's surface (corpus builders, team brain, work state, review
// stack) derives its scope from the server's cwd rather than an argument, so pinning
// args.project would do nothing: refusing is the only correct answer.
test('tools whose scope is not an argument are refused', () => {
  for (const name of ['team_search', 'work_state_read', 'build_corpus', 'get_review_stack', 'observation_add', '']) {
    assert.equal(PROJECT_TOOLS.has(name), false, `${name} is unexpectedly allowlisted`);
    const verdict = enforceRpcMessage(call(name, { project: PINNED }), { project: PINNED, sub: 't' });
    assert.equal(verdict.decision, 'reject', name);
    assert.equal(verdict.reason, 'tool_not_allowed', name);
  }
  // The allowlisted family is exactly what the guard can pin, and nothing else.
  assert.equal(enforceRpcMessage(call('search', { query: 'q', project: PINNED }), { project: PINNED, sub: 't' }).decision, 'allow');
});

test('a JSON-RPC batch is refused rather than half-enforced', () => {
  for (const body of [[call('search', { query: 'q' })], 'not-an-object', null]) {
    const verdict = enforceRpcMessage(body as unknown, { project: PINNED, sub: 't' });
    assert.equal(verdict.decision, 'reject');
  }
});

// A guard that cannot verify is an open door wearing a lock, so it exits instead of
// listening — and the pod goes to CrashLoopBackOff rather than serving unscoped memory.
test('the guard refuses to start without a verification key', () => {
  const prev = process.exitCode;
  const base = { port: 0, upstream: 'http://127.0.0.1:1/mcp', issuer: 'fleet-local-claude-mem', audience: 'claude-mem-mcp', maxBody: 1024, allowUnsigned: false };
  assert.equal(startGuard({ ...base, secret: '' }), undefined);
  assert.equal(process.exitCode, 1);
  assert.equal(startGuard({ ...base, secret: 'too-short-to-use' }), undefined, 'a short key is as unusable as none');
  process.exitCode = prev;
});
// The pod runs `node /guard/guard.mjs`, and a ConfigMap mount is a symlink farm: the file
// at that path resolves to /guard/..2026_<ts>/guard.mjs, so comparing import.meta.url
// against argv[1] does not match and the module loads as a library — the container exits 0
// and never listens. Spawn the deployed layout to keep that from coming back.
test('run through a ConfigMap-style symlink mount, the guard listens', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '..2026_01_01'));
  copyFileSync(fileURLToPath(new URL('../../../deploy/claude-mem/guard.mjs', import.meta.url)), join(dir, '..2026_01_01', 'guard.mjs'));
  symlinkSync(join('..2026_01_01', 'guard.mjs'), join(dir, 'guard.mjs'));

  const port = 41000 + (process.pid % 9000);
  const child = spawn(process.execPath, [join(dir, 'guard.mjs')], {
    stdio: 'ignore',
    env: { ...process.env, GUARD_PORT: String(port), GUARD_UPSTREAM: 'http://127.0.0.1:1/mcp', CLAUDE_MEM_GUARD_SECRET: SECRET },
  });
  t.after(() => child.kill());

  let listening = false;
  for (let attempt = 0; attempt < 40 && !listening; attempt += 1) {
    listening = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok).catch(() => false);
    if (!listening) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(listening, `guard did not bind :${port} when invoked through a symlinked path`);
});
