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
// broke one.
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
//   blocked by someone else  -> never touched, in either direction. This is the vendor guide's
//                               "do not unblock keys that were blocked for another reason", and it
//                               holds BEFORE the wallet is consulted, so a fraud block survives a
//                               recharge.
//   stop  (exhausted/negative) -> block if not already blocked.
//   go    (available)          -> unblock if blocked OR merely marked (the residue case, which is
//                                 a false attribution rather than an inert one — see litellm.hasMarker).
//   unknown                    -> handled by the caller, which returns before reaching here.

async function decideTeam(config, report, teamId, team, stop) {
  const blocked = litellm.isBlocked(team);
  const ours = litellm.isOurBlock(team);
  if (blocked && !ours) {
    report.skipped_foreign += 1;
    log.warn({ event: 'skipped_foreign', team: teamId });
    return;
  }
  if (stop) {
    if (blocked) {
      report.no_change += 1;
      return;
    }
    if (report.mode === 'shadow') {
      report.would_block += 1;
      log.info({ event: 'would_block', team: teamId });
      return;
    }
    try {
      await litellm.blockTeam(config, teamId);
      report.blocked += 1;
      log.info({ event: 'blocked', team: teamId });
    } catch (err) {
      fail(report, { team: teamId }, 'block_failed', err);
    }
    return;
  }
  if (!blocked && !litellm.hasMarker(team)) {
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
async function applyOrg(config, orgId, index, report, pool) {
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
    await decideTeam(config, report, teamId, team, stop);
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

// Orgs owning a team this service blocked — the recovery half of the candidate list, answered
// without a state table by asking LiteLLM whose metadata carries our marker.
async function recoverOrgIds(config, index, report, pool) {
  const ours = [...index.entries()].filter(([, team]) => litellm.isOurBlock(team)).map(([teamId]) => teamId);
  if (!ours.length) return [];
  const orgByTeam = await db.orgIdsForTeams(pool, ours);
  const orgIds = new Set();
  for (const teamId of ours) {
    const orgId = orgByTeam.get(teamId);
    if (orgId) orgIds.add(orgId);
    else {
      // Our marker on a team no fleet project owns: an unattributable block, so it stays exactly
      // where it is. Unblocking on an unproven wallet is the failure this whole pass exists to avoid.
      report.skipped_unknown += 1;
      log.warn({ event: 'skipped_unknown', team: teamId, why: 'no_org_for_team' });
    }
  }
  return [...orgIds];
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
  try {
    const [detected, recovering] = await Promise.all([
      detectOrgIds(config, report, pool),
      recoverOrgIds(config, index, report, pool),
    ]);
    candidates = [...new Set([...detected, ...recovering])];
  } catch (err) {
    log.error({ event: 'tick_failed', stage: 'candidates', err });
    return { ...report, action: 'failed', reason: 'flexprice_unreachable', error: describeError(err) };
  }
  report.orgs = candidates.length;

  for (const orgId of candidates) {
    try {
      await applyOrg(config, orgId, index, report, pool);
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
  const outcome = await applyOrg(config, orgId, index, report, pool);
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
  detectOrgIds,
  recoverOrgIds,
};
