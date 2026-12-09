'use strict';

// The measurement script for the ten things this service assumes and the repo has never verified.
//
// Nothing in fleet-local has ever called /team/block: the endpoint names appear in vendored docs
// and nowhere in executable code. The chart is 1.109.1 with the `lts` image tag and no digest pin,
// which means the binary answering today was not necessarily the one read upstream. So every claim
// in src/litellm.js is a hypothesis until this script runs against the deployed proxy, and gate C in
// particular is a hard stop: an org blocked because its wallet read zero, which cannot be unblocked
// by the documented call, is a customer outage that this service caused and cannot undo.
//
// Usage:
//   node --env-file-if-exists=../../.env probe.js              # read-only gates only
//   node --env-file-if-exists=../../.env probe.js --new-team   # create a throwaway team, run the
//                                                              #   write gates, delete it again
//   node --env-file-if-exists=../../.env probe.js --team <id>  # use an existing probe team
//   node --env-file-if-exists=../../.env probe.js --chat       # also spend model calls to prove
//                                                              #   enforcement (needs PROBE_MODEL)
//
// Writes are opt-in because this script dials the master key: it is pointed at a live proxy, and a
// probe that blocks a real project's team to see whether the endpoint works is worse than the bug
// it is looking for. The team it touches is either created here or named on the command line, and it
// is deleted at the end unless deletion itself fails.

const { loadConfig, configErrors } = require('./src/config');
const litellm = require('./src/litellm');
const flexprice = require('./src/flexprice');
const { fetchJson, isUnreachable, isMissing } = require('./src/http');

const PASS = 'PASS';
const FAIL = 'FAIL';
const MANUAL = 'MANUAL';
const SKIP = 'SKIP';

const results = [];

function note(gate, status, detail) {
  results.push({ gate, status, detail });
  const mark = { [PASS]: 'ok  ', [FAIL]: 'FAIL', [MANUAL]: 'hand', [SKIP]: 'skip' }[status] || '?????';
  console.log(`[${mark}] ${gate}: ${detail}`);
}

function dial(config, path, opts = {}) {
  return fetchJson(`${config.litellm.url}${path}`, {
    ...opts,
    headers: { authorization: `Bearer ${config.litellm.masterKey}` },
    timeoutMs: config.timeoutMs,
  });
}

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);

// --- the gates -------------------------------------------------------------------------------

// A — are /team/block and /team/unblock callable at all, or does this build answer the Enterprise
// license error the way it answers /organization/* (clients/litellm.ts:10-13)? A license refusal here
// means the entire mechanism is wrong and the fallback is a per-key sweep.
async function gateA(config, teamId) {
  if (!teamId) return note('A team/block callable', SKIP, 'needs --new-team or --team');
  try {
    await dial(config, '/team/block', { body: { team_id: teamId } });
    await dial(config, '/team/unblock', { body: { team_id: teamId } });
    note('A team/block callable', PASS, 'both accepted on this build');
    return true;
  } catch (err) {
    if (isUnreachable(err)) return note('A team/block callable', FAIL, `${err.path} -> ${err.status} (license? auth? see the body above)`);
    return note('A team/block callable', FAIL, `${err.path} -> ${err.status}`);
  }
}

// D — does /team/info answer, and does its row carry BOTH fields the reconcile reads? The whole
// stateless design rests on this one read: `blocked` is the current state and `metadata` is the
// attribution. If either is absent from the response, there is no index to recover from.
// MEASURED 2026-12-10: this route answers the WRAPPER `{team_id, team_info, keys, team_memberships}`,
// and `team_id` appears at BOTH levels while the state fields appear only inside `team_info`. A
// normalizer that picks on `res.team_id` therefore reads a blocked team as live — which is what this
// gate exists to catch, and it caught it: gate D failed on the shape `teamInfo` originally chose.
async function gateD(config, teamId) {
  if (!teamId) return note('D team/info shape', SKIP, 'needs --team');
  const info = await litellm.teamInfo(config, teamId);
  if (!info) return note('D team/info shape', FAIL, 'no row for the team that exists');
  const has = (k) => Object.prototype.hasOwnProperty.call(info, k);
  const detail = `keys: ${Object.keys(info).sort().join(',')}`;
  if (!has('blocked')) return note('D team/info shape', FAIL, `no blocked field; ${detail}`);
  note('D team/info shape', has('metadata') ? PASS : FAIL, `blocked present${has('metadata') ? ', metadata present' : ', metadata MISSING; ' + detail}`);
}

// D2 — does the marker survive the round trip? Attribution is the only thing separating "lift this"
// from "never lift this". A metadata field that /team/update accepts and then drops would make every
// human block look like ours after one tick.
async function gateD2(config, teamId) {
  if (!teamId) return note('D2 metadata persists', SKIP, 'needs --team');
  await litellm.writeMarker(config, teamId, true);
  const afterWrite = await litellm.teamInfo(config, teamId);
  const stored = afterWrite && afterWrite.metadata && afterWrite.metadata[litellm.MARKER_KEY];
  await litellm.writeMarker(config, teamId, false);
  const afterClear = await litellm.teamInfo(config, teamId);
  const cleared = !(afterClear && afterClear.metadata && afterClear.metadata[litellm.MARKER_KEY]);
  if (stored !== litellm.MARKER_VALUE) return note('D2 metadata persists', FAIL, `wrote and read back ${JSON.stringify(stored)}`);
  note('D2 metadata persists', cleared ? PASS : MANUAL, `round-trips; delete ${cleared ? 'worked' : 'did NOT clear — merge semantics differ on this build'}`);
}

// E — is a key minted AFTER the block also covered? /team/block sets a boolean the auth path reads
// per request. MEASURED 2026-12-10 on chart 1.109.1/lts: YES — a key minted under a blocked team was
// refused with `Team=<id> is blocked`, so the team row is the guarantee and the per-key sweep in
// src/litellm.js is the audit trail the requirement asks for, not the thing that stops the spend.
// Re-run this on any proxy upgrade: the answer is what decides whether a missed key sweep can hurt.
async function gateE(config, teamId) {
  if (!teamId || !flag('chat')) return note('E post-block mint covered', SKIP, 'needs --team --chat');
  const key = await mintKey(config, teamId);
  if (!key) return note('E post-block mint covered', MANUAL, '/key/new refused or unhandled');
  await dial(config, '/team/block', { body: { team_id: teamId } });
  try {
    const fresh = await mintKey(config, teamId);
    const answer = await chat(config, fresh || key);
    note('E post-block mint covered', answer.refused ? PASS : FAIL, answer.detail);
  } finally {
    await dial(config, '/team/unblock', { body: { team_id: teamId } }).catch(() => {});
    if (key) await dropKey(config, key).catch(() => {});
  }
}

// F — how long after /team/block does a request actually stop? A cached key object can keep a
// blocked team spending for the length of the local cache, and that number is what an operator needs
// when they ask why the invoice kept growing after the block.
async function gateF(config, teamId) {
  if (!teamId || !flag('chat')) return note('F cache invalidation latency', SKIP, 'needs --team --chat');
  const key = await mintKey(config, teamId);
  if (!key) return note('F cache invalidation latency', MANUAL, 'no key to test with');
  const started = Date.now();
  await dial(config, '/team/block', { body: { team_id: teamId } });
  let attempts = 0;
  let answer = await chat(config, key);
  while (!answer.refused && Date.now() - started < 60_000 && attempts < 12) {
    await new Promise((r) => setTimeout(r, 5000));
    answer = await chat(config, key);
    attempts += 1;
  }
  await dial(config, '/team/unblock', { body: { team_id: teamId } }).catch(() => {});
  await dropKey(config, key).catch(() => {});
  const ms = Date.now() - started;
  note('F cache invalidation latency', answer.refused ? PASS : FAIL, answer.refused
    ? `refused after ${ms}ms in ${attempts + 1} attempts`
    : `still accepting traffic 60s after the block: ${answer.detail}`);
}

// C — THE HARD STOP. Does /team/unblock restore a key that /team/block stopped? A block that cannot
// be lifted is not a billing control; it is an outage with a mechanism attached, and no reconcile
// frequency can undo it. This gate must pass before MODE=enforce is set anywhere.
async function gateC(config, teamId) {
  if (!teamId || !flag('chat')) return note('C unblock restores (HARD STOP)', SKIP, 'needs --team --chat');
  const key = await mintKey(config, teamId);
  if (!key) return note('C unblock restores (HARD STOP)', MANUAL, 'no key to test with');
  const before = await chat(config, key);
  await dial(config, '/team/block', { body: { team_id: teamId } });
  await new Promise((r) => setTimeout(r, 1000));
  const blocked = await chat(config, key);
  await dial(config, '/team/unblock', { body: { team_id: teamId } });
  await new Promise((r) => setTimeout(r, 2000));
  const after = await chat(config, key);
  await dropKey(config, key).catch(() => {});
  const ladder = before.refused === false && blocked.refused === true && after.refused === false;
  note('C unblock restores (HARD STOP)', ladder ? PASS : FAIL, `open=${!before.refused} blocked=${blocked.refused} restored=${!after.refused} (${after.detail})`);
}

// G — does /key/block accept the hash that /key/list returns? MEASURED 2026-12-10: YES, and the
// refusal lands inside a second (gate F observed 355ms). /key/list answers bare hash strings unless
// return_full_object=true, and the raw sk- values exist only at mint time, so the sweep is built out
// of hashes — which is also why src/litellm.js:keyRef exists: an identifier is safe to log and the
// credential is not.
async function gateG(config, teamId) {
  if (!teamId) return note('G key/block accepts hash', SKIP, 'needs --team');
  const { keys } = await litellm.listKeysForTeam(config, teamId);
  if (!keys.length) return note('G key/block accepts hash', MANUAL, 'no keys on the probe team; mint one with --chat');
  const hash = keys[0].token;
  try {
    await dial(config, '/key/block', { body: { key: hash } });
    await dial(config, '/key/unblock', { body: { key: hash } }).catch(() => {});
    note('G key/block accepts hash', PASS, `blocked and released ${litellm.keyRef(hash)}… (hash, not a secret value)`);
  } catch (err) {
    note('G key/block accepts hash', isMissing(err) ? FAIL : MANUAL, `${err.path || '?'} -> ${err.status || err.code || err.name}: the sweep must then carry raw keys, which never leave mint time`);
  }
}

// H — does /v1/alerts/search answer on this Flexprice build at all? The alert endpoint is EE code,
// and this deployment has never called it. A 404 means DETECT=scan is the only mode that works, and
// the O(orgs) read becomes the standing cost of a tick rather than a fallback.
async function gateH(config) {
  if (!config.flexprice.url) return note('H alert search answers', SKIP, 'FLEXPRICE_API_URL unset');
  try {
    const res = await fetchJson(`${config.flexprice.url}/v1/alerts/search`, {
      method: 'POST',
      headers: { 'x-api-key': config.flexprice.apiKey, ...(config.flexprice.environmentId ? { 'X-Environment-ID': config.flexprice.environmentId } : {}) },
      body: { entity_type: 'wallet', alert_status: 'in_alarm', limit: 10 },
    });
    const rows = res.items || res.data || res.results || [];
    note('H alert search answers', PASS, `${rows.length} row(s); keys: ${Object.keys(rows[0] || res).slice(0, 8).join(',')}`);
  } catch (err) {
    note('H alert search answers', isMissing(err) ? FAIL : MANUAL, `${err.path || '?'} -> ${err.status || err.code || err.name}${isMissing(err) ? ' — DETECT=alerts is unusable, use scan' : ''}`);
  }
}

// I — does a wallet crossing zero actually PRODUCE an alert row? This is the question that decides
// whether candidate narrowing is an optimization or a trap: the EE worker is Kafka self-produce/
// self-consume behind a 1 msg/s per-customer rate limit, and a missing row means an org stays live
// on empty credit until the scan catches it. It cannot be answered by a read, only by draining a
// wallet, so it reports MANUAL unless someone has already drained one.
async function gateI(config) {
  if (!config.flexprice.url) return note('I zero lands in_alarm', SKIP, 'FLEXPRICE_API_URL unset');
  note('I zero lands in_alarm', MANUAL, 'drain a test wallet to 0, then re-run: the row must appear in /v1/alerts/search within one minute');
}

// J — can an alert row be traced back to an org? The row names Flexprice internal ids; the reconcile
// speaks org uuids, and the join is /v1/customers/:id -> external_id. If external_id comes back
// empty, every alert candidate is dropped and DETECT=alerts silently blocks nobody.
async function gateJ(config, orgId) {
  if (!orgId) return note('J alert resolves to org', SKIP, 'needs PROBE_ORG');
  try {
    const customer = await flexprice.findCustomer(config, orgId);
    if (!customer) return note('J alert resolves to org', MANUAL, `no customer for external_id=${orgId} — is the org onboarded?`);
    const back = await flexprice.customerById(config, customer.id);
    const external = back && (back.external_id || back.externalId);
    note('J alert resolves to org', external === orgId ? PASS : FAIL, external
      ? 'cust -> external_id round-trips'
      : `/v1/customers/:id returned no external_id, so alerts cannot be attributed`);
  } catch (err) {
    note('J alert resolves to org', isMissing(err) ? FAIL : MANUAL, `${err.path || '?'} -> ${err.status || err.code || err.name}`);
  }
}

// --- the key and chat helpers ----------------------------------------------------------------

async function mintKey(config, teamId) {
  try {
    const res = await dial(config, '/key/generate', {
      body: { team_id: teamId, key_alias: `fleet-sync-probe-${Date.now()}`, models: [process.env.PROBE_MODEL || '*'] },
    });
    return res && (res.key || (res.info && res.info.key));
  } catch (err) {
    console.log(`  (key/generate -> ${err.status || err.code || err.name})`);
    return null;
  }
}

async function dropKey(config, key) {
  return dial(config, '/key/delete', { body: { keys: [key] } });
}

// A chat call is the only way to learn whether the block is ENFORCED rather than merely recorded,
// so it reports the status class instead of throwing: 401/403 is the answer we want.
async function chat(config, key) {
  try {
    const res = await fetch(`${config.litellm.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.PROBE_MODEL || 'gpt-4o-mini', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const text = await res.text();
    return { refused: res.status === 401 || res.status === 403, detail: `HTTP ${res.status} ${text.slice(0, 120)}` };
  } catch (err) {
    return { refused: false, detail: `request failed: ${err.name || err.code}` };
  }
}

async function makeProbeTeam(config) {
  const teamId = `fleet-sync-probe-${Date.now()}`;
  await dial(config, '/team/new', { body: { team_id: teamId, team_alias: teamId, models: [] } });
  return teamId;
}

async function main() {
  const config = loadConfig();
  if (!config.litellm.url || !config.litellm.masterKey) {
    console.error('probe needs LITELLM_URL and LITELLM_MASTER_KEY in the environment');
    process.exitCode = 2;
    return;
  }
  const errors = configErrors(config);
  console.log(`probing ${new URL(config.litellm.url).host} (flexprice ${config.flexprice.url ? new URL(config.flexprice.url).host : 'unset'}); config warnings: ${errors.length ? errors.join(',') : 'none'}`);

  let teamId = flag('team') ? args[args.indexOf('--team') + 1] : undefined;
  let created = false;
  if (!teamId && flag('new-team')) {
    try {
      teamId = await makeProbeTeam(config);
      created = true;
      console.log(`  created throwaway team ${teamId}`);
    } catch (err) {
      note('0 probe team creatable', FAIL, `/team/new -> ${err.status || err.code || err.name}: every write gate needs a team of its own`);
    }
  }

  // Read-only first, so a run without --new-team still learns something.
  await gateD(config, teamId);
  await gateH(config);
  await gateJ(config, process.env.PROBE_ORG);
  await gateI(config);

  if (teamId) {
    const writable = await gateA(config, teamId);
    if (writable) {
      await gateD2(config, teamId);
      await gateG(config, teamId);
      await gateC(config, teamId);
      await gateE(config, teamId);
      await gateF(config, teamId);
    }
  } else {
    for (const gate of ['A team/block callable', 'D2 metadata persists', 'C unblock restores (HARD STOP)', 'E post-block mint covered', 'F cache invalidation latency', 'G key/block accepts hash']) {
      note(gate, SKIP, 'needs --new-team (or --team <id>)');
    }
  }

  if (created) {
    try {
      await dial(config, '/team/delete', { body: { team_id: teamId } });
      console.log(`  deleted probe team ${teamId}`);
    } catch (err) {
      note('Z probe team cleaned up', MANUAL, `${teamId} left behind (/team/delete -> ${err.status || err.code || err.name}) — delete it before it holds keys`);
    }
  }

  const hardStop = results.find((r) => r.gate.startsWith('C '));
  const failed = results.filter((r) => r.status === FAIL);
  console.log('\nsummary: ' + results.map((r) => `${r.gate.split(' ')[0]}=${r.status}`).join(' '));
  if (failed.length) console.log(`FAILING: ${failed.map((f) => f.gate).join('; ')}`);
  if (results.some((r) => r.status === MANUAL)) console.log('MANUAL items remain — the design is not verified until they are answered.');
  if (hardStop && hardStop.status === SKIP) console.log('HARD STOP: gate C was not exercised. Do not set FLSYNC_MODE=enforce on the strength of this run.');
  process.exitCode = failed.length || (hardStop && hardStop.status === FAIL) ? 1 : 0;
}

main().catch((err) => {
  console.error(`probe crashed: ${err && err.stack}`);
  process.exitCode = 1;
});
