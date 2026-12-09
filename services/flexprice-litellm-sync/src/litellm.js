'use strict';

const { fetchJson, isMissing } = require('./http');

// LiteLLM's management API, dialed with the master key. The key itself lives in the BFF's
// existing Secret (fleet-local/apps/control-plane/src/config.ts:187 already spends it on
// /key/delete, /key/update and /team/delete), so this service is a second consumer of an
// existing credential rather than a new home for it — no second rotation path.
//
// Organizations are Enterprise-only on this OSS proxy (/organization/* answers a license
// error, per clients/litellm.ts:10-13), so the org level has no LiteLLM object to block.
// The team does, and a fleet project IS a team: projects.id is adopted verbatim as team_id
// (fleet-local/apps/control-plane/src/db/projects.ts:22) and every key is minted with
// team_id (onboarding/steps/key.ts:60, :127). Blocking the team therefore blocks every
// virtual key of that project, including ones minted later — one call per project, no key
// enumeration. Enforced at auth by auth_checks.py:1478-1480 on upstream main.
//
// Whether THIS build (chart 1.109.1, image tag lts) has these endpoints unlicensed is
// unprobed: the repo has never called them. probe.js gate A answers it; nothing here should
// be trusted until it does.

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
    // This build returns the team record itself for one id; older shapes nest it.
    return res && res.team_id ? res : (res && res.team_info) || undefined;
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

// --- the per-key fallback, used only if probe gate E says a team block does not cover keys
// minted after it. /key/block takes the raw sk-... value OR its hash
// (key_management_endpoints.py:8838), so the hashes /key/list returns on this build
// (fleet-local/docs/TROUBLESHOOTING.md:718-724, item 27(a)) are valid arguments.

async function listKeysForTeam(config, teamId) {
  const res = await dial(config, `/key/list?team_id=${encodeURIComponent(teamId)}`);
  const rows = res && res.keys;
  if (!Array.isArray(rows)) return [];
  return rows.map((entry) => (typeof entry === 'string' ? entry : (entry && (entry.token || entry.key)) || '')).filter(Boolean);
}

async function blockKey(config, key) {
  return dial(config, '/key/block', { body: { key } });
}

async function unblockKey(config, key) {
  return dial(config, '/key/unblock', { body: { key } });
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
  blockKey,
  unblockKey,
};
