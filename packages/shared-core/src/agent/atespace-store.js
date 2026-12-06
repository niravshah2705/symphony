'use strict';

// Platform-wide display mirror of the default agents in atespace.
//
// The authoritative actor state lives in the substrate control plane (and per-org
// `actorSessions` records); this collection exists so the anonymous gallery can
// show "agents in the atespace" WITHOUT a public route ever querying the
// substrate or a tenant root. Records are display data only: `runtimeState` is a
// snapshot an operator or sync writes, never read back as truth.
//
// Storage mirrors workflow/cards.js: the LEGACY SINGLETON root (`atespaceAgents`,
// one document per record), normalize-on-read, seed-once behind
// `atespaceAgentsSeededAt`. Field names deliberately line up with `actorSessions`
// (docs/FIRESTORE_STRUCTURE.md) — id, agentId, atespace — so the mirror is
// joinable by agentId without inventing a second vocabulary.

const { readLegacyStore, writeLegacyStore } = require('../store.js');
const model = require('../workflow/model.js');
const defaults = require('../workflow-defaults.js');
const { DEFAULT_ATESPACE } = require('./substrate.js');

const AGENT_SCHEMA_VERSION = 1;

function nowIso() {
  return new Date().toISOString();
}

function positiveInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function normalizeAtespaceAgent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const id = model.stableId(input.id);
  const agentId = model.stableId(input.agentId);
  if (!id || !agentId) return null;
  return {
    schemaVersion: AGENT_SCHEMA_VERSION,
    id,
    agentId,
    atespace: model.plainText(input.atespace, 63) || DEFAULT_ATESPACE,
    name: model.plainText(input.name, 120) || agentId,
    description: model.plainText(input.description, 600),
    category: model.plainText(input.category, 120),
    harness: model.HARNESS_OPTIONS.includes(input.harness) ? input.harness : '',
    modelFamily: model.normalizeModelFamily ? (model.normalizeModelFamily(input.modelFamily) || '') : '',
    runtimeState: model.plainText(input.runtimeState, 40),
    listed: input.listed !== false,
    order: positiveInt(input.order),
  };
}

function hydrate(stored) {
  const agent = normalizeAtespaceAgent(stored);
  if (!agent) return null;
  return {
    ...agent,
    revision: Number(stored.revision) || 0,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    updatedBy: typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
  };
}

function listAtespaceAgents({ listedOnly = false } = {}) {
  const stored = readLegacyStore().atespaceAgents;
  return (Array.isArray(stored) ? stored : [])
    .map(hydrate)
    .filter(Boolean)
    .filter((agent) => !listedOnly || agent.listed)
    .sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name));
}

function getAtespaceAgent(id) {
  const wanted = model.stableId(id);
  if (!wanted) return null;
  return listAtespaceAgents().find((agent) => agent.id === wanted) || null;
}

/** Create or replace one display record. Platform-admin only — the route enforces. */
function putAtespaceAgent(input, { expectedRevision = null, actor = null } = {}) {
  const agent = normalizeAtespaceAgent(input);
  if (!agent) return { error: 'Atespace agent must have a valid id and agentId.' };
  const current = readLegacyStore();
  const stored = Array.isArray(current.atespaceAgents) ? current.atespaceAgents : [];
  const existing = stored.find((item) => item && item.id === agent.id) || null;
  const storedRevision = existing ? Number(existing.revision) || 0 : 0;
  if (expectedRevision != null && Number(expectedRevision) !== storedRevision) {
    return { conflict: true, agent: hydrate(existing) };
  }
  const record = {
    ...agent,
    revision: storedRevision + 1,
    updatedAt: nowIso(),
    updatedBy: actor ? String(actor) : null,
  };
  const atespaceAgents = existing
    ? stored.map((item) => (item && item.id === record.id ? record : item))
    : [...stored, record];
  writeLegacyStore({ ...current, atespaceAgents });
  return { ok: true, agent: record };
}

/**
 * Seed once from the platform's curated agent profiles. The marker keeps a
 * deliberate operator deletion from being resurrected by the next boot.
 */
function seedAtespaceAgents({ force = false } = {}) {
  const current = readLegacyStore();
  if (current.atespaceAgentsSeededAt && !force) {
    return { seeded: false, agents: listAtespaceAgents().length };
  }
  const stamp = nowIso();
  const existing = Array.isArray(current.atespaceAgents) ? current.atespaceAgents : [];
  const existingIds = new Set(existing.map((item) => item && item.id));
  const fresh = defaults.cloneDefaults().agentProfiles
    .map((profile, index) => normalizeAtespaceAgent({
      id: `atespace-${profile.id}`,
      agentId: profile.id,
      name: profile.name,
      description: profile.purpose,
      category: profile.category,
      harness: profile.harness,
      modelFamily: profile.modelFamily,
      order: index,
      listed: true,
    }))
    .filter(Boolean)
    .map((agent) => ({ ...agent, revision: 1, updatedAt: stamp, updatedBy: null }))
    .filter((agent) => !existingIds.has(agent.id));
  writeLegacyStore({
    ...current,
    atespaceAgents: [...existing, ...fresh],
    atespaceAgentsSeededAt: current.atespaceAgentsSeededAt || stamp,
  });
  return { seeded: fresh.length > 0, added: fresh.length, agents: listAtespaceAgents().length };
}

module.exports = {
  AGENT_SCHEMA_VERSION,
  normalizeAtespaceAgent,
  listAtespaceAgents,
  getAtespaceAgent,
  putAtespaceAgent,
  seedAtespaceAgents,
};
