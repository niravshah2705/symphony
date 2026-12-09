'use strict';

const db = require('./db');
const flexprice = require('./flexprice');
const litellm = require('./litellm');
const log = require('./log');
const { describeError, isMissing } = require('./http');

// One pass: build the team index, pick the orgs worth looking at, and reconcile each org's teams
// against its live wallet. Both directions run over the same orgs with the same reads, because
// fleet-local has NO refill signal of any kind — no recharge route, no balance poller, no
// billing_status column. A pass that could only block would be the fleet's first persisted billing
// state with nothing able to lift it. So recovery is not an emergency path bolted on; it is the
// same loop, and that is what makes "no tables" survivable: the state is re-derived every tick.
//
// THE RULE EVERY BRANCH OBEYS: an unreadable answer authorizes no write, in either direction.
// That is why flexprice.verdict keeps `unknown` distinct from `exhausted` and why http.js orders
// unreachable before missing — a vendor blip must not block a solvent org, and must not unblock a
// broke one. The same rule governs the per-key sweep below at the level of a single /key/list: the
// team block is issued on the wallet's answer, and a key list that cannot be read writes no keys.
//
// The one deliberate asymmetry (fail-OPEN on transport, fail-SAFE on lifecycle): a read failure
// does nothing, while a non-active org KEEPS its block even if its wallet shows credit. Blocking a
// paying org is a support ticket; restoring model access to an org a human suspended is the exact
// thing the suspension was for.

function newReport(config) {
  return {
    event: 'tick',
    mode: config.mode,
    detect: config.detect,
    orgs: 0,
    teams: 0,
    teams_seen: 0,
    blocked: 0,
    unblocked: 0,
    would_block: 0,
    would_unblock: 0,
    no_change: 0,
    // The key sweep, one level below the team counters. Separate on purpose: a team-level
    // `blocked: 1` is one /team/block call, and whoever reconciles these lines against LiteLLM's own
    // audit rows must be able to tell that apart from nine key writes.
    keys_seen: 0,
    keys_blocked: 0,
    keys_unblocked: 0,
    keys_would_block: 0,
    keys_would_unblock: 0,
    keys_no_change: 0,
    keys_skipped_foreign: 0,
    skipped_unknown: 0,
    skipped_foreign: 0,
    skipped_inactive: 0,
    failed: 0,
    errors: [],
  };
}

function fail(report, target, event, err) {
  report.failed += 1;
  report.errors.push({ ...target, event, ...describeError(err) });
  log.error({ event, ...target, err });
}

async function buildIndex(config) {
  const rows = await litellm.listTeams(config);
  const index = new Map();
  for (const row of rows) {
    const teamId = String(row.team_id || row.teamId || '');
    if (teamId) index.set(teamId, row);
  }
  return index;
}

// /team/list is not guaranteed to contain a team created moments ago, and `/team/list` on some
// builds is capped. A miss therefore costs one extra read rather than reading as "not blocked" —
// which, in the block direction, is the difference between a no-op and a second block write.
async function teamState(config, index, teamId) {
  if (index.has(teamId)) return index.get(teamId);
  const team = await litellm.teamInfo(config, teamId);
  if (team) index.set(teamId, team);
  return team;
}

// --- the per-team decision -------------------------------------------------------------------
//
// Two inputs only: what the wallet says right now, and what the team row says right now. There is
// no third input to consult, because there is no stored intent — which is the point of a stateless
// reconcile, and why the table has no "what was I planning to do" branch.
//
//   blocked by someone else  -> never touched, in either direction — and neither are its keys.
//                               This is the vendor guide's "do not unblock keys that were blocked
//                               for another reason", and it holds BEFORE the wallet is consulted, so
//                               a fraud block survives a recharge.
//   stop  (exhausted/negative) -> block the team, then block every key of it that is live and not
//                               somebody else's. The sweep runs even when the team was already
//                               blocked: a key minted after that block is covered by the team row at
//                               auth time, but it is not yet blocked under its own name, which is
//                               what the requirement asks for.
//   go    (available)          -> lift our keys first, then the team (see sweepKeys for why that
//                               order is the one that cannot strand a key).
//   unknown                    -> handled by the caller, which returns before reaching here.

// --- the key sweep of one team -----------------------------------------------------------------
//
// Attribution per key, marker before block, block before unblock — the same discipline as the team
// half, for the same reasons. `block` is the direction, not the action: true means "these keys
// should be down", false means "the ones WE put down should come up".
//
// Returns false when the list could not be read. The two callers treat that differently, and the
// difference is the point: at the block step the team row is already the guarantee (gate E), so a
// failed read costs the sweep and nothing else; at the recovery step the team marker is the only
// thing that made these keys findable, so clearing it on top of a failed read would strand the keys
// under nobody's name.
async function sweepKeys(config, report, teamId, block) {
  let scan;
  try {
    scan = await litellm.listKeysForTeam(config, teamId);
  } catch (err) {
    fail(report, { team: teamId }, 'key_scan_failed', err);
    return false;
  }
  if (scan.truncated) {
    // "Block all active project keys" was not met, and a silent cap is how a sweep starts lying
    // about that. Recorded as a failure so the tick is not readable as complete work.
    fail(report, { team: teamId }, 'key_scan_truncated', new Error('key list page cap reached'));
  }
  report.keys_seen += scan.keys.length;
  for (const key of scan.keys) {
    // Never key.token itself: this ref is written into a log line and into report.errors, which
    // /admin/tick hands back to whoever calls it.
    const ref = litellm.keyRef(key.token);
    const ours = litellm.hasMarker(key);
    // The vendor rule, one level down, checked before the direction splits: a blocked key nobody
    // authored is neither lifted on a recharge nor re-stamped with our marker on a stop.
    if (key.blocked && !ours) {
      report.keys_skipped_foreign += 1;
      log.warn({ event: 'key_skipped_foreign', team: teamId, key: ref });
      continue;
    }
    if (block) {
      // Ours and already down. A LIVE key is the target here, marked or not: "all active project
      // keys" is the requirement, and the marked-but-unblocked row is crash residue from the
      // marker-first ordering, which this same branch now completes.
      if (key.blocked) {
        report.keys_no_change += 1;
        continue;
      }
      if (report.mode === 'shadow') {
        report.keys_would_block += 1;
        log.info({ event: 'key_would_block', team: teamId, key: ref, marked_only: ours });
        continue;
      }
      try {
        await litellm.blockKey(config, key);
        report.keys_blocked += 1;
        log.info({ event: 'key_blocked', team: teamId, key: ref });
      } catch (err) {
        fail(report, { team: teamId, key: ref }, 'key_block_failed', err);
      }
      continue;
    }
    if (!key.blocked && !ours) {
      report.keys_no_change += 1;
      continue;
    }
    if (report.mode === 'shadow') {
      report.keys_would_unblock += 1;
      log.info({ event: 'key_would_unblock', team: teamId, key: ref, marked_only: !key.blocked });
      continue;
    }
    try {
      await litellm.unblockKey(config, key);
      report.keys_unblocked += 1;
      log.info({ event: 'key_unblocked', team: teamId, key: ref, marked_only: !key.blocked });
    } catch (err) {
      // The team unblock still runs after a failed key write, which leaves this key blocked under a
      // marker that the team row no longer carries. That is a strand, not a leak — and listMarkedKeys
      // is what finds it on the next tick, which is why the supplemental index exists.
      fail(report, { team: teamId, key: ref }, 'key_unblock_failed', err);
    }
  }
  return true;
}

async function decideTeam(config, report, teamId, team, stop, keyTeams = new Set()) {
  const blocked = litellm.isBlocked(team);
  const ours = litellm.isOurBlock(team);
  if (blocked && !ours) {
    report.skipped_foreign += 1;
    log.warn({ event: 'skipped_foreign', team: teamId });
    return;
  }
  if (stop) {
    if (!blocked) {
      if (report.mode === 'shadow') {
        report.would_block += 1;
        log.info({ event: 'would_block', team: teamId });
      } else {
        try {
          await litellm.blockTeam(config, teamId);
          report.blocked += 1;
          log.info({ event: 'blocked', team: teamId });
        } catch (err) {
          // The team write is the guarantee; without it a per-key block would be a fleet of holes.
          // Stop here and let the next tick retry rather than sweeping against a team that refused.
          fail(report, { team: teamId }, 'block_failed', err);
          return;
        }
      }
    } else {
      report.no_change += 1;
    }
    await sweepKeys(config, report, teamId, true);
    return;
  }
  // A team that is neither blocked nor marked looks untouched, and for the team itself it is. The one
  // thing that can still be ours underneath is a key this service blocked, left by a partial failure
  // or by a human who lifted the team row — which is exactly what keyTeams (src/litellm.js:listMarkedKeys)
  // is able to say, and the only reason this branch consults it.
  const untouched = !blocked && !litellm.hasMarker(team);
  if (untouched && !keyTeams.has(teamId)) {
    report.no_change += 1;
    return;
  }
  if (!(await sweepKeys(config, report, teamId, false))) return;
  if (untouched) {
    report.no_change += 1;
    return;
  }
  if (report.mode === 'shadow') {
    report.would_unblock += 1;
    log.info({ event: 'would_unblock', team: teamId, marked_only: !blocked });
    return;
  }
  try {
    await litellm.unblockTeam(config, teamId);
    report.unblocked += 1;
    log.info({ event: 'unblocked', team: teamId, marked_only: !blocked });
  } catch (err) {
    fail(report, { team: teamId }, 'unblock_failed', err);
  }
}

// Reconcile ONE org, both directions. Returns the outcome name so the caller can count orgs rather
// than guess from counters.
async function applyOrg(config, orgId, index, report, pool, keyTeams = new Set()) {
  // An alert-derived org id has not passed the route's shape check, and `orgs.id = $1` with a
  // non-uuid is a Postgres 22P02, not an empty result: MEASURED 2026-12-10, two customers whose
  // external_id was a bare name turned every tick into org_failed. A spelling that is not a fleet
  // org uuid is therefore an unknown org, which is what the route already says.
  if (!db.isOrgUuid(orgId)) {
    report.skipped_unknown += 1;
    log.warn({ event: 'skipped_unknown', org: String(orgId).slice(0, 40), why: 'not_an_org_uuid' });
    return 'unknown';
  }
  const status = await db.orgStatus(pool, orgId);
  if (!status) {
    report.skipped_unknown += 1;
    log.warn({ event: 'skipped_unknown', org: orgId, why: 'no_org_row' });
    return 'unknown';
  }
  // The lifecycle gate is checked before the wallet read, not after: an org a human took out of
  // service is not this service's business, and that stays true whatever its balance says.
  if (status !== 'active') {
    report.skipped_inactive += 1;
    log.info({ event: 'skipped_inactive', org: orgId, status });
    return 'inactive';
  }

  const verdict = await flexprice.verdict(config, orgId);
  if (verdict.state === flexprice.STATE.unknown) {
    report.skipped_unknown += 1;
    log.warn({ event: 'skipped_unknown', org: orgId, why: verdict.why });
    return 'unknown';
  }
  const stop = verdict.state === flexprice.STATE.exhausted || verdict.state === flexprice.STATE.negative;
  const teamIds = await db.teamIdsForOrg(pool, orgId);
  if (!teamIds.length) {
    // An org with projects is the normal case; an org with none has nothing to block, and that is
    // a provisioning state rather than a verdict. Recorded so a tick is distinguishable from a tick
    // that read nothing (src/log.js:10-12).
    log.info({ event: 'no_teams', org: orgId, state: verdict.state });
    return 'no_teams';
  }
  report.teams += teamIds.length;
  for (const teamId of teamIds) {
    const team = await teamState(config, index, teamId);
    if (!team) {
      report.skipped_unknown += 1;
      log.warn({ event: 'skipped_unknown', org: orgId, team: teamId, why: 'no_team' });
      continue;
    }
    await decideTeam(config, report, teamId, team, stop, keyTeams);
  }
  return stop ? 'stop' : 'go';
}

// --- candidate selection ---------------------------------------------------------------------
//
// The two sources are UNIONED, not chosen between. `alerts` can miss (Flexprice writes alert rows
// asynchronously, behind a 1 msg/s per-customer rate limit, and whether a wallet crossing zero
// lands one on this build is gate I — never measured); `recover` can name orgs the alert list
// never mentions. An org in neither list is an org whose state LiteLLM already reflects, so
// skipping it is not a gap.
async function detectOrgIds(config, report, pool) {
  if (config.detect === 'scan') {
    return db.activeOrgIds(pool, config.maxOrgsPerTick);
  }
  const rows = await flexprice.inAlarmWallets(config);
  const orgIds = new Set();
  for (const row of rows) {
    if (!row.customerId) {
      report.skipped_unknown += 1;
      continue;
    }
    try {
      // An alert row names Flexprice's INTERNAL customer id; everything downstream speaks the org
      // uuid. A row that does not resolve is dropped, never guessed at: guessing here means
      // blocking whoever happens to share the prefix.
      const customer = await flexprice.customerById(config, row.customerId);
      const externalId = String((customer && (customer.external_id || customer.externalId)) || '');
      if (externalId) orgIds.add(externalId);
      else {
        report.skipped_unknown += 1;
        log.warn({ event: 'skipped_unknown', customer: row.customerId, why: 'no_external_id' });
      }
    } catch (err) {
      // Two different answers, and only one of them is an alert we can ignore: a customer that does
      // not exist is an unattributable row (skipped, like every other unknown), while an error
      // talking to Flexprice means the candidate list is incomplete and this tick cannot be read as
      // "nothing was in alarm".
      if (isMissing(err)) {
        report.skipped_unknown += 1;
        log.warn({ event: 'skipped_unknown', customer: row.customerId, why: 'no_customer_row' });
      } else {
        fail(report, { customer: row.customerId }, 'resolve_customer_failed', err);
      }
    }
  }
  return [...orgIds].slice(0, config.maxOrgsPerTick);
}

// The teams with a key this service blocked, read from LiteLLM rather than from a table it does not
// have. One paged call, and its failure costs only the extra safety net: the team-marker index below
// still runs, so a /key/list that cannot be reached must not fail the pass — a missing net is a
// skipped recovery, which is the direction that cannot hurt a paying org.
async function markedKeyTeams(config) {
  const teams = new Set();
  try {
    for (const key of await litellm.listMarkedKeys(config)) if (key.team) teams.add(key.team);
  } catch (err) {
    log.warn({ event: 'key_index_failed', err });
  }
  return teams;
}

// Orgs owning a block this service authored — the recovery half of the candidate list, answered
// without a state table by asking LiteLLM whose metadata carries our marker. Two sources, unioned:
// the team rows (the primary index, and the one that also finds marked-but-unblocked residue) and
// the blocked keys carrying our marker, which is the only way to find a key whose team row has since
// been cleaned by someone else.
async function recoverOrgIds(config, index, report, pool) {
  const keyTeams = await markedKeyTeams(config);
  const ours = [...index.entries()].filter(([, team]) => litellm.isOurBlock(team)).map(([teamId]) => teamId);
  const teamIds = [...new Set([...ours, ...keyTeams])];
  if (!teamIds.length) return { orgIds: [], keyTeams };
  const orgByTeam = await db.orgIdsForTeams(pool, teamIds);
  const orgIds = new Set();
  for (const teamId of teamIds) {
    const orgId = orgByTeam.get(teamId);
    if (orgId) orgIds.add(orgId);
    else {
      // Our marker on a team no fleet project owns: an unattributable block, so it stays exactly
      // where it is. Unblocking on an unproven wallet is the failure this whole pass exists to avoid.
      report.skipped_unknown += 1;
      log.warn({ event: 'skipped_unknown', team: teamId, why: 'no_org_for_team' });
    }
  }
  return { orgIds: [...orgIds], keyTeams };
}

// --- the pass --------------------------------------------------------------------------------

async function runPass(config, deps = {}) {
  const pool = deps.pool || db.poolFor(config);
  const report = newReport(config);
  if (config.mode === 'off') {
    log.info({ event: 'tick_skipped', reason: 'mode_off' });
    return { ...report, action: 'skipped', reason: 'mode_off' };
  }
  const listTeams = deps.listTeams || buildIndex;
  let index;
  try {
    index = await listTeams(config);
  } catch (err) {
    // The one failure that stops the entire pass rather than one org: an unreachable LiteLLM reads
    // as "nothing is blocked", and a pass believing that blocks blind while recovering nothing.
    // fleet-local/apps/control-plane/src/offboarding/steps.ts:43-57 is the same rule, aimed the
    // other way — a teardown that mistakes "could not ask" for "already gone" reports success while
    // the spend path stays live.
    log.error({ event: 'tick_failed', stage: 'team_list', err });
    return { ...report, action: 'failed', reason: 'litellm_unreachable', error: describeError(err) };
  }
  report.teams_seen = index.size;

  let candidates;
  let keyTeams = new Set();
  try {
    const [detected, recovering] = await Promise.all([
      detectOrgIds(config, report, pool),
      recoverOrgIds(config, index, report, pool),
    ]);
    candidates = [...new Set([...detected, ...recovering.orgIds])];
    keyTeams = recovering.keyTeams;
  } catch (err) {
    log.error({ event: 'tick_failed', stage: 'candidates', err });
    return { ...report, action: 'failed', reason: 'flexprice_unreachable', error: describeError(err) };
  }
  report.orgs = candidates.length;

  for (const orgId of candidates) {
    try {
      await applyOrg(config, orgId, index, report, pool, keyTeams);
    } catch (err) {
      fail(report, { org: orgId }, 'org_failed', err);
    }
  }

  report.action = config.mode === 'shadow' ? 'shadow' : 'applied';
  return report;
}

// The admin route's single-org form: the same decision table, scoped to one org, with nothing
// skipped and no bypass. An operator who has just recharged a wallet gets the answer now instead of
// on the next tick, which is the only difference from a sweep.
async function syncOrg(config, orgId, deps = {}) {
  const pool = deps.pool || db.poolFor(config);
  const report = newReport(config);
  if (config.mode === 'off') {
    return { ...report, org: orgId, action: 'skipped', reason: 'mode_off' };
  }
  const index = await buildIndex(config);
  const outcome = await applyOrg(config, orgId, index, report, pool, await markedKeyTeams(config));
  report.org = orgId;
  report.outcome = outcome;
  report.action = config.mode === 'shadow' ? 'shadow' : 'applied';
  return report;
}

// A tick is the locked form of a pass. Two replicas reconciling concurrently are two writers
// moving the same team's metadata, and blockTeam's marker-then-block ordering is only crash-safe
// when it is the only one running.
async function runTick(config, deps = {}) {
  const started = Date.now();
  try {
    const pool = deps.pool || db.poolFor(config);
    const outcome = await db.withLock(pool, config.lockKey, () => runPass(config, { ...deps, pool }));
    if (!outcome.acquired) {
      log.info({ event: 'tick_skipped', reason: 'lock_held' });
      return { mode: config.mode, detect: config.detect, action: 'skipped', reason: 'lock_held' };
    }
    const report = outcome.value;
    report.durationMs = Date.now() - started;
    log.info(report);
    return report;
  } catch (err) {
    log.error({ event: 'tick_error', err, durationMs: Date.now() - started });
    return { mode: config.mode, detect: config.detect, action: 'error', error: describeError(err) };
  }
}

module.exports = {
  newReport,
  buildIndex,
  runPass,
  runTick,
  syncOrg,
  applyOrg,
  decideTeam,
  sweepKeys,
  markedKeyTeams,
  detectOrgIds,
  recoverOrgIds,
};
