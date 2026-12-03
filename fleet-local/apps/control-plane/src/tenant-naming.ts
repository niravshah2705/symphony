import { config } from './config.ts';
import { resolveNaming, type OrgNamingInput, type TenantMode, type TenantNaming } from './onboarding/names.ts';

export type { TenantMode, TenantNaming };

// resolveNaming plus the one input that lives in configuration rather than in the org row:
// the shared namespace this cluster was provisioned with. Every consumer — the onboarding
// and offboarding machines, the chat facade — goes through here, so a tenant's names have
// exactly one spelling in the product. That is the thing the fix scripts got wrong.
//
// A caller holding a project row should pass its agent_namespace: it is the belt that keeps
// a legacy tenant on the names its objects already have.
export function tenantNaming(input: Omit<OrgNamingInput, 'sharedNamespace'>): TenantNaming {
  return resolveNaming({ ...input, sharedNamespace: config.sharedNamespace });
}
