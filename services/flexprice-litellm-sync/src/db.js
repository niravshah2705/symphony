'use strict';

// The common database, read. This service has NO tables of its own: not a new table, not a new
// column on an existing one. Everything it needs is already somewhere else — orgs/projects for
// "who exists and what teams they have", Flexprice for "how much is left", LiteLLM's team rows for
// "who is blocked and by whom". This file is only the first of the three, and it is SELECT-only.
//
// SELECT-only by construction is not SELECT-only by grant. The deployment should hand this
// service's role SELECT on orgs and projects and nothing else, so that a bug here cannot write
// someone else's billing state — schema.sql:1-2 says these tables are the BFF's, and a second
// writer is what makes that comment false rather than merely inconvenient.
//
// Nothing here creates or migrates a table. schema.sql is idempotent and runs on the BFF's boot, so
// calling it from a second process would be tempting; it is not called, because "the schema belongs
// to whoever last migrated it" is the only thing keeping a shared database legible.

let sharedPool;

// The pool is a parameter rather than a module singleton for the same reason it is in
// packages/shared/src/agent/memory-store/postgres-backend.js:96-115 — the alternative is a unit
// test that needs a live Postgres, and then the SQL is never exercised by anything that runs on
// every commit.
function poolFor(config, override) {
  if (override) return override;
  if (!sharedPool) {
    // max 2, because this is a serial sweep, not a request handler: one client is held by the
    // advisory lock for the whole pass, and one is enough for anything else. Larger would just be
    // a second pool competing with the BFF's max:10 (fleet-local/apps/control-plane/src/db/
    // client.ts:7) for the same server-side slots.
    const { Pool } = require('pg');
    sharedPool = new Pool({ connectionString: config.databaseUrl, max: 2 });
  }
  return sharedPool;
}

async function closePool() {
  if (sharedPool) {
    await sharedPool.end();
    sharedPool = undefined;
  }
}

// --- the reads -----------------------------------------------------------------------------

// An org id is a uuid column value (schema.sql:14), and Postgres answers a non-uuid with error
// 22P02 rather than with no rows. MEASURED 2026-12-10 on kind: two Flexprice customers whose
// external_id was a plain name (`verify-invoiced-tmp`) turned every tick into `org_failed`, because
// orgStatus's `$1` hit a uuid column. That is the vendor guide's own suggested spelling
// (`litellm-org:<uuid>` is in LiteLLM's org docs), so it will recur; the route that takes an org id
// from a caller pins the same shape for the same reason (src/app.js).
const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isOrgUuid(orgId) {
  return ORG_ID.test(String(orgId == null ? '' : orgId));
}

// Org lifecycle (schema.sql:14-16): active -> disabled -> active, or -> offboarding -> deleted.
// An empty string means the org row does not exist, which is an unknown, not a status.
async function orgStatus(pool, orgId) {
  const { rows } = await pool.query('SELECT status FROM orgs WHERE id = $1', [orgId]);
  return rows && rows.length ? String(rows[0].status || '') : '';
}

// team_id IS projects.id, verbatim — no mapping table and no prefix (schema.sql:1-2 states the
// canonical-UUID rule; db/projects.ts:22 adopts it). If the fleet ever starts spelling team ids
// differently, this read shows up as an empty list, which fails closed: nothing to block.
async function teamIdsForOrg(pool, orgId) {
  const { rows } = await pool.query('SELECT id::text AS team_id FROM projects WHERE org_id = $1 ORDER BY created_at', [orgId]);
  return (rows || []).map((r) => String(r.team_id));
}

// Scan mode's candidate list, bounded so one tick cannot stall on a large tenant table.
async function activeOrgIds(pool, limit) {
  const { rows } = await pool.query("SELECT id::text AS org_id FROM orgs WHERE status = 'active' ORDER BY created_at LIMIT $1", [limit]);
  return (rows || []).map((r) => String(r.org_id));
}

// The recovery pass has the inverse problem: it starts from a blocked team read out of LiteLLM and
// must name the org whose wallet authorizes lifting it. The comparison is cast to text rather than
// passed as uuid[] so that a team id which is not a fleet project at all — a team an operator made
// by hand in the LiteLLM UI — returns no row instead of erroring the entire query.
async function orgIdsForTeams(pool, teamIds) {
  if (!teamIds.length) return new Map();
  const { rows } = await pool.query('SELECT id::text AS team_id, org_id::text AS org_id FROM projects WHERE id::text = ANY($1::text[])', [teamIds]);
  return new Map((rows || []).map((r) => [String(r.team_id), String(r.org_id)]));
}

// --- the tick lock -------------------------------------------------------------------------

// Same hazard, same answer, as fleet-local/apps/control-plane/src/db/advisory.ts:3-11: an advisory
// lock is owned by a SESSION, and pool.query returns its connection to the pool the moment it
// resolves. A lock taken through pool.query is therefore released before the pass finishes, and the
// second holder acquires it happily — so the lock is taken on a dedicated client kept for the whole
// critical section.
//
// try, not plain: a pass that starts late runs on the next tick, while a pass that runs twice is
// two writers issuing /team/block against live tenants.
async function withLock(pool, lockKey, fn) {
  const client = await pool.connect();
  let releaseError;
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS got', [lockKey]);
    if (!rows || !rows[0] || rows[0].got !== true) return { acquired: false };
    try {
      return { acquired: true, value: await fn() };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]);
      } catch (err) {
        releaseError = err instanceof Error ? err : new Error(String(err));
        throw err;
      }
    }
  } finally {
    // Releasing a client that still holds a lock would lend the next borrower a contended lock
    // table, so the error is passed through and pg destroys the connection instead.
    client.release(releaseError);
  }
}

module.exports = {
  ORG_ID,
  isOrgUuid,
  poolFor,
  closePool,
  orgStatus,
  teamIdsForOrg,
  activeOrgIds,
  orgIdsForTeams,
  withLock,
};
