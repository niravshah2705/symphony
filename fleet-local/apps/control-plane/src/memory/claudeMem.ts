// claude-mem identity + scoping for fleet-local.
//
// The BFF no longer reads or writes memory. Capture happens as designed: the lifecycle hooks
// inside the harness runtime POST to the worker through the guard, and recall is the bound
// MCP server (see deploy/claude-mem + onboarding/tenant-values.ts). What remains here is the
// one thing the platform must own for both paths: the project key and the token that pins it.
//
// HARD RULE: memory is an enhancement, never a dependency. Nothing in a chat turn calls into
// the memory service from this process, so a dead, slow, or version-mismatched worker cannot
// fail or delay a turn; the hooks deliver from a client-local outbox and the MCP binding fails
// closed on its own.

import { SignJWT } from 'jose';
import { config } from '../config.ts';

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
