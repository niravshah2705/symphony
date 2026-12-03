import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { jwtVerify } from 'jose';
import { config } from '../src/config.ts';
import { memoryEnabled, memoryProjectKey, mintGuardToken } from '../src/memory/claudeMem.ts';

// The BFF is no longer in the memory path: the hooks inside the runtime image capture and
// the bound MCP server recalls. What this process still owns is the only two things that
// make either of them tenant-safe — the project key, and the token that pins it. So these
// tests cover exactly that, and nothing dials the memory service from here.

function withMemoryUrl(t: TestContext, url: string): void {
  const cfg = config as { claudeMemUrl: string };
  const prev = cfg.claudeMemUrl;
  cfg.claudeMemUrl = url;
  t.after(() => {
    cfg.claudeMemUrl = prev;
  });
}

test('an empty URL disables the feature, and a set one enables it', (t) => {
  withMemoryUrl(t, '');
  assert.equal(memoryEnabled(), false);
  withMemoryUrl(t, 'http://claude-mem.claude-mem.svc.cluster.local:3124/mcp');
  assert.equal(memoryEnabled(), true);
});

test('the project key is tenant-scoped so one org never reads another', () => {
  assert.equal(memoryProjectKey('org1', 'proj1'), 'fleet:org1:proj1');
  assert.equal(memoryProjectKey('org2', 'proj1'), 'fleet:org2:proj1');
  assert.notEqual(memoryProjectKey('org1', 'proj1'), memoryProjectKey('org1', 'proj2'));
});

// The client half of the guard contract: the guard (deploy/claude-mem/guard.mjs) derives the
// pinned project from this token and rewrites whatever the caller asked for, so a harness —
// or a prompt that instructs one — cannot name another tenant's key. test/guard.test.ts pins
// the enforcing side; here we pin that what we mint verifies and carries the right claims.
test('a minted token verifies against the guard key and carries its project claim', async () => {
  const token = await mintGuardToken({
    sub: 'fleet-bff',
    project: memoryProjectKey('org1', 'proj2'),
    ttlSeconds: 900,
  });
  const { payload } = await jwtVerify(token, new TextEncoder().encode(config.claudeMemGuardSecret), {
    issuer: config.claudeMemGuardIssuer,
    audience: config.claudeMemGuardAudience,
  });
  assert.equal(payload.project, 'fleet:org1:proj2');
  assert.equal(payload.sub, 'fleet-bff');
  assert.ok(typeof payload.exp === 'number' && payload.exp > Math.floor(Date.now() / 1000), 'token must outlive the call it signs');

  // A different key must not verify: the secret is the boundary, not the issuer string.
  await assert.rejects(() => jwtVerify(token, new TextEncoder().encode('x'.repeat(32))));
});
