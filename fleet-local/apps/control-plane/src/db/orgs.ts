import { randomUUID } from 'node:crypto';
import { one, query } from './client.ts';
import { orgToken } from '../onboarding/names.ts';
import type { OrgOnboardConfig } from '@fleet-local/shared';

export type OrgStatus = 'active' | 'disabled' | 'offboarding' | 'deleted';

export interface OrgRow {
  id: string;
  slug: string;
  name: string;
  status: OrgStatus;
  dedicated_pool: boolean;
  /** Catalog ids this org was restricted to at create; empty means the whole catalog. */
  agent_ids: string[];
  /** Saved Harness-tab selections; {} renders the pre-feature document. */
  onboard_config: OrgOnboardConfig;
}

const COLS = 'id, slug, name, status, dedicated_pool, agent_ids, onboard_config';

export async function findOrgById(id: string): Promise<OrgRow | undefined> {
  return one<OrgRow>(`SELECT ${COLS} FROM orgs WHERE id = $1`, [id]);
}

// The single-column read the agent-call gate needs on every turn: cheaper than a
// full row, and it keeps the gate from depending on what OrgRow carries.
export async function orgStatus(id: string): Promise<OrgStatus | undefined> {
  return one<{ status: OrgStatus }>('SELECT status FROM orgs WHERE id = $1', [id])
    .then((row) => row?.status);
}

// A shared-mode org's objects are told apart from its neighbours in tenant-common by an
// 8-character token of this id, and names — not labels — are what kagent resolves. Two
// live orgs wearing the same token would therefore have one release adopt the other's
// agents, templates and Secret. The uuid itself cannot collide; the truncated prefix can,
// so the token is what is checked. A deleted org's objects are gone, so its token is free.
async function tokenTaken(token: string): Promise<boolean> {
  const row = await one<{ taken: number }>(
    `SELECT 1 AS taken FROM orgs
      WHERE status <> 'deleted' AND left(replace(id::text, '-', ''), 8) = $1
      LIMIT 1`,
    [token],
  );
  return row !== undefined;
}

// The DB mints the canonical org UUID and the slug IS that uuid: nothing derived from
// user input names a cluster object any more. onboarding/names.ts turns the id into the
// namespace/release/Secret/object names, so a row alone reproduces every name — which is
// what lets offboarding rebuild them without reading the projects table.
export async function createOrg(
  name: string,
  dedicatedPool = false,
  agentIds: readonly string[] = [],
  onboardConfig: OrgOnboardConfig = {},
): Promise<OrgRow> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const id = randomUUID();
    if (await tokenTaken(orgToken(id))) continue;
    // The two casts are load-bearing, not decoration: `id` is uuid and `slug` is text, and
    // Postgres deduces ONE type per numbered parameter — `$1, $1` fails with
    // "inconsistent types deduced for parameter $1" before a row is ever written.
    // `onboard_config` rides the same INSERT so a create-with-setup cannot leave a row
    // with restriction ids and no config (or vice versa) if the second write is lost.
    const row = await one<OrgRow>(
      `INSERT INTO orgs (id, slug, name, dedicated_pool, agent_ids, onboard_config) VALUES ($1::uuid, $1::text, $2, $3, $4::text[], $5::jsonb)
       RETURNING ${COLS}`,
      [id, name, dedicatedPool, agentIds, JSON.stringify(onboardConfig)],
    );
    if (row) return row;
  }
  throw new Error('could not mint an organisation id whose name token is unique — retry the request');
}

// The org step runs inside a resumable machine, so it must adopt the row the route
// created rather than assume it is missing. name only is written on conflict: a re-run
// must never reset a lifecycle status or flip the pool mode.
export async function ensureOrgById(orgId: string, name: string): Promise<OrgRow> {
  const row = await one<OrgRow>(
    `INSERT INTO orgs (id, slug, name) VALUES ($1::uuid, $1::text, $2)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
     RETURNING ${COLS}`,
    [orgId, name],
  );
  if (!row) throw new Error('org upsert returned no row');
  return row;
}

// Slug uniqueness used to be the guard that made a repeated create mean the same org.
// With an immutable uuid slug that is structurally impossible — every attempt mints a new
// id — so the human name is what a double submit is caught on.
export async function orgNameTaken(name: string, excludeId?: string): Promise<boolean> {
  const row = await one<{ taken: number }>(
    `SELECT 1 AS taken FROM orgs
      WHERE status <> 'deleted' AND lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2::uuid)
      LIMIT 1`,
    [name, excludeId ?? null],
  );
  return row !== undefined;
}

// A guarded transition: the WHERE clause is the concurrency check, so 0 rows means
// someone else moved the org (or the transition was illegal) and the caller must
// not assume its write landed.
export async function setOrgStatus(
  id: string,
  from: readonly OrgStatus[],
  to: OrgStatus,
): Promise<OrgRow | undefined> {
  return one<OrgRow>(
    `UPDATE orgs SET status = $3, status_updated_at = now()
      WHERE id = $1 AND status = ANY($2::text[])
      RETURNING ${COLS}`,
    [id, from, to],
  );
}

export async function addMember(orgId: string, userId: string, role = 'owner'): Promise<void> {
  await query(
    `INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, user_id) DO NOTHING`,
    [orgId, userId, role],
  );
}

// The whole document is replaced, never merged: a field the user cleared must not
// survive from the previous save. Callers validate with resolveOnboardConfig first.
export async function setOrgOnboardConfig(
  orgId: string,
  config: OrgOnboardConfig,
  agentIds: readonly string[],
): Promise<OrgRow | undefined> {
  return one<OrgRow>(
    `UPDATE orgs SET onboard_config = $2::jsonb, agent_ids = $3::text[]
      WHERE id = $1
      RETURNING ${COLS}`,
    [orgId, JSON.stringify(config), [...agentIds]],
  );
}
