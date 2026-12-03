// The tenant's own guard credential, and the RemoteMCPServer header that carries it.
//
// A tenant's memory binding needs a token it cannot choose or edit. So the control
// plane mints one at onboarding into the tenant's existing Secret, and the CRD
// references it by name/key: `headersFrom: [{ name: authorization, valueFrom: Secret }]`.
// The substrate egress gateway substitutes it on the wire, which is what keeps the
// value out of the release manifest and out of the Actor — the same shape the Qoder
// job token uses, for the same reason.
//
// It pins ONE project: the org's onboarding project. A tenant namespace is an org, and
// an Agent in it is not scoped to a project (one Agent serves every project's chats), so
// the strongest claim the guard can honour from a static CR is the org's default. Every
// capture write that agent's hooks make is attributed to that same pinned project.

import { config } from '../config.ts';
import { patchSecret } from '../clients/k8s.ts';
import { memoryGuardSecretKey } from '../onboarding/names.ts';
import { memoryEnabled, memoryProjectKey, mintGuardToken } from './claudeMem.ts';

export interface TenantTokenRef {
  namespace: string;
  secretName: string;
  orgId: string;
  projectId: string;
}

// Write the binding token before `helm upgrade`, the way the Qoder step mints before
// the EgressPolicy applies: a header pointing at a Secret key that does not exist yet is
// an MCP server that answers 401 until somebody re-runs onboarding. Returns false and
// writes nothing when memory is off, so a memory-free deployment renders exactly the
// release it rendered before this feature existed.
export async function ensureTenantGuardToken(ref: TenantTokenRef): Promise<boolean> {
  if (!memoryEnabled()) return false;
  const token = await mintGuardToken({
    sub: `tenant:${ref.orgId}`,
    project: memoryProjectKey(ref.orgId, ref.projectId),
    ttlSeconds: config.claudeMemTenantTokenTtlSeconds,
  });
  await patchSecret(ref.secretName, ref.namespace, { data: { [memoryGuardSecretKey]: Buffer.from(token).toString('base64') } });
  return true;
}
