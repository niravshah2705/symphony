'use strict';

const { fetchJson, isMissing } = require('./http');

// LiteLLM's management API, dialed with the master key. The key itself lives in the BFF's
// existing Secret (fleet-local/apps/control-plane/src/config.ts:187 already spends it on
// /key/delete, /key/update and /team/delete), so this service is a second consumer of an
// existing credential rather than a new home for it — no second rotation path.
//
// Organizations are Enterprise-only on this OSS proxy (/organization/* answers a license
// error, per clients/litellm.ts:10-13), so the org level has no LiteLLM object to block. The team
// does, and a fleet project IS a team: projects.id is adopted verbatim as team_id
// (fleet-local/apps/control-plane/src/db/projects.ts:22) and every key is minted with team_id
// (onboarding/steps/key.ts:60, :127). So /team/block covers a project's keys, including ones minted
// after the block — measured on this build (fleet-local/docs/TROUBLESHOOTING.md, gates E/F/G).
// The per-key sweep below is therefore not what stops the spend; it is what the requirement asks
// for: "block all active project keys", individually attributed, so a project's keys read as blocked
// in the console rather than only inheriting a refusal from a team row nobody can see in a key list.
//
// Whether THIS build (chart 1.109.1, image tag lts) gates these endpoints behind a license is
// answered by probe.js gate A, not by anything below.

function headers(config) {
  return { authorization: `Bearer ${config.litellm.masterKey}` };
}

function dial(config, path, opts = {}) {
  return fetchJson(`${config.litellm.url}${path}`, {
    ...opts,
    headers: headers(config),
    timeoutMs: config.timeoutMs,
  });
}

// The attribution marker. With no tables of its own, this service's identity as the author of
// a block has to live on the blocked object, so that a block placed by a human — for fraud,
// abuse, or a manual suspension — is never lifted by a reconcile that believes the org paid
// up. It rides the same field the fleet already stamps at mint (key metadata fleet_org /
// fleet_project, onboarding/steps/key.ts:64) because the marker is authored by us and cannot be
// asserted by a caller — a value a request could set would be a claim, not an attribution.
const MARKER_KEY = 'fleet_block_reason';
const MARKER_VALUE = 'org_wallet_zero';

// These three read `blocked` + `metadata`, and a key row from /key/list has both under the same
// names, so the same predicates answer "is this ours" for a team and for a key. One marker spelling
// also means one thing for an operator to learn: fleet_block_reason=org_wallet_zero anywhere in
// LiteLLM means this service wrote it.
function isOurBlock(team) {
  return isBlocked(team) && hasMarker(team);
}

function isBlocked(team) {
  return Boolean(team) && team.blocked === true;
}

// The marker on a team that is NOT blocked: crash residue from the marker-first ordering below.
// It is not a state to enforce, it is a false attribution to erase — while it stands, the next
// human block on that team reads as one this service authored, and a reconcile would lift it.
function hasMarker(team) {
  const meta = team && team.metadata;
  return Boolean(meta) && typeof meta === 'object' && meta[MARKER_KEY] === MARKER_VALUE;
}

// /team/list answers the recovery question the state table would otherwise own: which blocks
// are ours. Every team row carries blocked + metadata, so the index is LiteLLM's own.
async function listTeams(config) {
  const res = await dial(config, '/team/list');
  const rows = Array.isArray(res) ? res : res.teams || res.items || [];
  return rows.filter((t) => t && (t.team_id || t.teamId));
}

async function teamInfo(config, teamId) {
  try {
    const res = await dial(config, `/team/info?team_id=${encodeURIComponent(teamId)}`);
    // MEASURED 2026-12-10 on chart 1.109.1/lts: this route answers the WRAPPER
    // `{team_id, team_info, keys, team_memberships}`, and the state fields live on the nested
    // record. Picking the wrapper because it also carries `team_id` would hand every caller an
    // object where `blocked` is undefined and `metadata` is empty — which reads as "not blocked,
    // nothing stamped" for a team that is blocked, and (on the marker write) overwrites the
    // team's real metadata with an object built from nothing. So: prefer the record that actually
    // carries state, and fall back to the flat shape older builds answer with.
    const inner = res && res.team_info && typeof res.team_info === 'object' ? res.team_info : undefined;
    const flat = res && res.team_id ? res : undefined;
    const rec = inner && (inner.blocked !== undefined || inner.metadata !== undefined) ? inner : (flat || inner);
    return rec || undefined;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

// Metadata is merged, never replaced. /team/update takes a metadata object and writes it, so
// sending only our own key would erase whatever another writer stamped on the team — and on
// the unblock path, erasing a field onboarding or the console owns is a silent regression on
// a live tenant.
async function writeMarker(config, teamId, present) {
  const current = await teamInfo(config, teamId);
  const metadata = { ...((current && typeof current.metadata === 'object' && current.metadata) || {}) };
  if (present) metadata[MARKER_KEY] = MARKER_VALUE;
  else delete metadata[MARKER_KEY];
  return dial(config, '/team/update', { body: { team_id: teamId, metadata } });
}

// --- the two writes, and the ordering that makes them crash-safe -------------------------
//
// BLOCK: marker first, then /team/block. A crash in between leaves a marked-but-unblocked
// team, which the recovery pass ignores (it only lifts teams that ARE blocked) and which the
// next detect pass blocks again. The reverse order would leave a blocked team with no
// author — indistinguishable from an operator's manual block, and so stranded by design.
//
// UNBLOCK: /team/unblock first, then clear the marker. A crash in between leaves an
// unblocked team still marked ours, which is inert. The reverse order would leave a live
// block nobody owns.

async function blockTeam(config, teamId) {
  await writeMarker(config, teamId, true);
  return dial(config, '/team/block', { body: { team_id: teamId } });
}

async function unblockTeam(config, teamId) {
  const res = await dial(config, '/team/unblock', { body: { team_id: teamId } });
  await writeMarker(config, teamId, false);
  return res;
}

// --- the per-key sweep -------------------------------------------------------------------------
//
// Measured on this build (fleet-local/docs/TROUBLESHOOTING.md, gates F/G/H):
//   * /key/block and /key/unblock take the key's HASH, which is exactly what /key/list hands back —
//     the sk-... value never crosses this boundary at all.
//   * the refusal lands inside a second (355 ms observed), so a tick is not racing a key cache.
//   * /key/list defaults to size=10 and truncates without saying so. A project's eleventh key would
//     otherwise read as "this project has ten keys" — which, in the block direction, is the precise
//     failure the requirement names. Hence size and page below, capped so one pathological team
//     cannot hold the advisory lock past the tick.
//   * return_full_object=true is what carries blocked + metadata. Without it the rows are bare hash
//     strings, and per-key attribution — the thing that makes a block reversible — is unanswerable.
const KEY_PAGE_SIZE = 100;
const KEY_MAX_PAGES = 5;

// An identifier safe for a log line and for an /admin response: the hash prefix, and never a
// credential even if a caller hands one over. The rule is explicit — the virtual key appears in no
// log and no client-facing response — and the sweep argues in hashes, so the only way an sk- value
// reaches here is a future caller mistake. This makes that mistake inert instead of leaky.
function keyRef(token) {
  const value = String(token == null ? '' : token);
  if (/^sk-/.test(value)) return 'sk-••••';
  return value.slice(0, 8);
}

// Both list shapes answer `{ token, blocked, metadata, team }`. A row that comes back as a bare
// string (a build ignoring return_full_object) keeps `blocked: false`, which is the safe direction
// to be wrong in: the block pass then re-issues an idempotent write, and the recovery pass skips
// rather than lifting a block it could not see.
function keyRow(row) {
  if (!row) return null;
  if (typeof row === 'string') return row ? { token: row, blocked: false, metadata: {}, team: '' } : null;
  const token = String(row.token || row.key || '');
  if (!token) return null;
  return {
    token,
    blocked: row.blocked === true,
    metadata: row.metadata && typeof row.metadata === 'object' ? row.metadata : {},
    team: String(row.team_id || row.teamId || ''),
  };
}

function keyRows(payload) {
  const rows = Array.isArray(payload) ? payload : [];
  const list = Array.isArray(payload && payload.keys) ? payload.keys : rows;
  return list.map(keyRow).filter(Boolean);
}

// Every live key of one project, blocked or not: the status filter is deliberately absent, because
// the sweep needs both halves at once — the keys to bring down and the ones of ours to raise.
// Deleted keys are not returned, which is the correct answer: there is nothing left to block.
async function listKeysForTeam(config, teamId) {
  const keys = [];
  for (let page = 1; ; page += 1) {
    const res = await dial(config, `/key/list?team_id=${encodeURIComponent(teamId)}&return_full_object=true&size=${KEY_PAGE_SIZE}&page=${page}`);
    keys.push(...keyRows(res));
    const pages = Number(res && res.total_pages) || page;
    if (page >= pages || page >= KEY_MAX_PAGES) return { keys, truncated: page < pages };
  }
}

// The supplemental recovery index: keys that are blocked AND marked ours, across every team, in one
// paged read (status=revoked means blocked on this build). It exists because the team marker is not
// the only way our authorship can go missing — a human can lift the team block, or a console write
// can replace the team metadata, and either one blinds the marker-driven candidate list to the keys
// this service blocked. Without this index those keys stay down forever with nobody's name on them.
async function listMarkedKeys(config) {
  const ours = [];
  for (let page = 1; ; page += 1) {
    const res = await dial(config, `/key/list?status=revoked&return_full_object=true&size=${KEY_PAGE_SIZE}&page=${page}`);
    for (const row of keyRows(res)) if (hasMarker(row)) ours.push(row);
    const pages = Number(res && res.total_pages) || page;
    if (page >= pages || page >= KEY_MAX_PAGES) return ours;
  }
}

async function keyInfo(config, token) {
  try {
    const res = await dial(config, `/key/info?key=${encodeURIComponent(token)}`);
    // This build answers the key record itself for one id; the console's shape nests it under info.
    // The identity comes from the argument, not the body: this call exists to read blocked +
    // metadata for a token we already hold, and a record that does not echo its own hash is still a
    // readable answer.
    const src = res && res.info ? res.info : res;
    if (!src || typeof src !== 'object') return undefined;
    return {
      token: String(src.token || src.key || token),
      blocked: src.blocked === true,
      metadata: src.metadata && typeof src.metadata === 'object' ? src.metadata : {},
      team: String(src.team_id || src.teamId || ''),
    };
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

// /key/update's metadata REPLACES the stored object wholesale, and every fleet key carries
// fleet_org / fleet_project / fleet_harness from mint (onboarding/steps/key.ts:64). So the merge
// reads before it writes, exactly like writeMarker — and it re-reads rather than reusing the list
// row for the same reason the team half does: writing back a stale copy is a silent erasure of
// whatever moved in between. A key that cannot be read authorizes no metadata write.
async function writeKeyMarker(config, token, present) {
  const current = await keyInfo(config, token);
  if (!current) throw new Error('key_marker_metadata_unreadable');
  const metadata = { ...current.metadata };
  if (present) metadata[MARKER_KEY] = MARKER_VALUE;
  else delete metadata[MARKER_KEY];
  return dial(config, '/key/update', { body: { key: token, metadata } });
}

// The same ordering as the team half, for the same reasons. BLOCK: marker then block, so a crash
// leaves a marked-but-unblocked key (inert, and still erased by the next sweep of this team).
// UNBLOCK: block lifted then marker cleared, so a crash leaves an unblocked key still marked —
// which listMarkedKeys cannot strand, because it asks for revoked keys, and which the team sweep
// below erases as residue.
async function blockKey(config, row) {
  const key = keyRow(row) || { token: '', blocked: false, metadata: {} };
  if (!hasMarker(key)) await writeKeyMarker(config, key.token, true);
  return dial(config, '/key/block', { body: { key: key.token } });
}

async function unblockKey(config, row) {
  const key = keyRow(row) || { token: '', blocked: false, metadata: {} };
  const res = await dial(config, '/key/unblock', { body: { key: key.token } });
  await writeKeyMarker(config, key.token, false);
  return res;
}

module.exports = {
  MARKER_KEY,
  MARKER_VALUE,
  isOurBlock,
  isBlocked,
  hasMarker,
  writeMarker,
  listTeams,
  teamInfo,
  blockTeam,
  unblockTeam,
  listKeysForTeam,
  listMarkedKeys,
  keyInfo,
  writeKeyMarker,
  blockKey,
  unblockKey,
  keyRef,
};
