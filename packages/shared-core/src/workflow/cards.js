'use strict';

// Workflow gallery cards: the anonymous (signed-out) view of the workflow
// designer is built from THIS collection, not from tenant or global graphs.
//
// A card is one step of the default tenant workflow (`default-adlc`) expressed
// as a single-harness workflow: 1 agent node carrying its harness + skills, an
// optional custom router prompt, and an implementation brief. Cards live in the
// LEGACY SINGLETON root (`workflowCards`), like `globalWorkflows`
// (global-store.js) — never in a tenant root, so an organization's private
// graphs can never surface to unauthenticated traffic. The stored collection is
// the visibility boundary: anything not seeded/listed here simply does not
// exist for anonymous callers.
//
// `cardGraph(card)` projects a card into a valid schema-v3 single-node
// workflow so the designer keeps ONE renderer for demo and real graphs (the
// same reason demo.js mimics the authenticated payload shape).
//
// Invariant: `workflowType: 'default-adlc'` marks the default tenant workflow —
// only cards of that type are servable to anonymous visitors; other types are
// authorable for future gallery surfaces and stay invisible there.

const { readLegacyStore, writeLegacyStore } = require('../store.js');
const model = require('./model.js');
const defaults = require('../workflow-defaults.js');

const CARD_SCHEMA_VERSION = 1;
const DEFAULT_CARD_WORKFLOW_TYPE = 'default-adlc';
const ROUTER_MODES = ['default', 'custom'];
const ROUTER_PROMPT_MAX = 4000;
const ROUTER_EXAMPLE_MAX = 8;
const OBJECTIVE_MAX = 1000;
const STEP_MAX = 12;
const CRITERIA_MAX = 8;
const LIST_ITEM_MAX = 300;

function nowIso() {
  return new Date().toISOString();
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function textList(value, { maxItems, maxLength }) {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n|,/) : [];
  const result = [];
  for (const item of source) {
    const text = model.plainText(item, maxLength);
    if (!text || result.includes(text)) continue;
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

function positiveInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Re-shape one stored document into a servable card, or drop it.
 *
 * Normalize-on-READ mirrors global-store.js hydrate(): the collection is
 * console-editable, and a hand-broken card must not be served to anonymous
 * traffic — it is skipped instead.
 */
function normalizeCard(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const id = model.stableId(input.id);
  const title = model.plainText(input.title, 120);
  const workflowType = model.stableId(input.workflowType);
  if (!id || !title || !workflowType) return null;
  const node = model.normalizeNode(asRecord(input.node));
  if (!node || node.kind !== 'agent') return null;
  const source = asRecord(input.source);
  const router = asRecord(input.router);
  const routerMode = ROUTER_MODES.includes(router.mode) ? router.mode : 'default';
  const implementation = asRecord(input.implementation);
  return {
    schemaVersion: CARD_SCHEMA_VERSION,
    id,
    title,
    summary: model.plainText(input.summary, 600),
    workflowType,
    source: {
      workflowId: model.stableId(source.workflowId) || null,
      nodeId: model.stableId(source.nodeId) || null,
    },
    node,
    router: {
      mode: routerMode,
      prompt: routerMode === 'custom' ? model.plainText(router.prompt, ROUTER_PROMPT_MAX) : '',
      examples: textList(router.examples, { maxItems: ROUTER_EXAMPLE_MAX, maxLength: LIST_ITEM_MAX }),
    },
    implementation: {
      objective: model.plainText(implementation.objective, OBJECTIVE_MAX),
      steps: textList(implementation.steps, { maxItems: STEP_MAX, maxLength: LIST_ITEM_MAX }),
      acceptanceCriteria: textList(implementation.acceptanceCriteria, { maxItems: CRITERIA_MAX, maxLength: LIST_ITEM_MAX }),
    },
    listed: input.listed !== false,
    order: positiveInt(input.order),
  };
}

function validateCard(input) {
  const card = normalizeCard(input);
  if (!card) return { ok: false, errors: ['Card must have a valid id, title, workflowType, and one agent node.'], card: null };
  const errors = [];
  if (card.router.mode === 'custom' && !card.router.prompt) errors.push('A custom router needs a prompt.');
  return { ok: errors.length === 0, errors, card };
}

/** Build the display card for one agent node of a (default) workflow graph. */
function cardFromGraphNode(workflow, node) {
  const normalized = model.normalizeNode(node);
  if (!workflow || !normalized || normalized.kind !== 'agent') return null;
  const profile = (defaults.cloneDefaults().agentProfiles || [])
    .find((p) => p && (p.id === normalized.refId || p.id === normalized.id)) || null;
  return normalizeCard({
    id: `card-${normalized.id}`,
    title: normalized.name || 'Untitled step',
    summary: normalized.description || (profile && profile.purpose) || '',
    workflowType: DEFAULT_CARD_WORKFLOW_TYPE,
    source: { workflowId: workflow.id, nodeId: normalized.id },
    node: normalized,
    router: { mode: 'default', prompt: '', examples: [] },
    implementation: {
      objective: (profile && profile.purpose) || normalized.description || '',
      steps: (profile && profile.inputs) || [],
      acceptanceCriteria: (profile && profile.outputs) || [],
    },
    listed: true,
    order: positiveInt(workflow.nodes.indexOf(node)),
  });
}

/** Project a card into a valid schema-v3 single-harness workflow document. */
function cardGraph(card) {
  const normalized = normalizeCard(card);
  if (!normalized) return null;
  const stamp = new Date(0).toISOString();
  return {
    schemaVersion: model.WORKFLOW_SCHEMA_VERSION_V3,
    id: normalized.id,
    name: normalized.title,
    description: normalized.summary,
    createdAt: stamp,
    updatedAt: stamp,
    viewport: { x: 40, y: 40, zoom: 0.82 },
    nodes: [normalized.node],
    edges: [],
  };
}

function hydrate(stored) {
  const card = normalizeCard(stored);
  if (!card) return null;
  return {
    ...card,
    revision: Number(stored.revision) || 0,
    updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    updatedBy: typeof stored.updatedBy === 'string' ? stored.updatedBy : null,
  };
}

function listCards({ workflowType = null, listedOnly = false } = {}) {
  const stored = readLegacyStore().workflowCards;
  return (Array.isArray(stored) ? stored : [])
    .map(hydrate)
    .filter(Boolean)
    .filter((card) => !workflowType || card.workflowType === workflowType)
    .filter((card) => !listedOnly || card.listed)
    .sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title));
}

function getCard(id) {
  const wanted = model.stableId(id);
  if (!wanted) return null;
  return listCards().find((card) => card.id === wanted) || null;
}

/** Create or replace one card. Platform-admin only — the route enforces the role. */
function putCard(input, { expectedRevision = null, actor = null } = {}) {
  const validated = validateCard(input);
  if (!validated.ok) return { error: validated.errors[0] || 'Card is invalid.', errors: validated.errors };
  const current = readLegacyStore();
  const stored = Array.isArray(current.workflowCards) ? current.workflowCards : [];
  const existing = stored.find((item) => item && item.id === validated.card.id) || null;
  const storedRevision = existing ? Number(existing.revision) || 0 : 0;
  if (expectedRevision != null && Number(expectedRevision) !== storedRevision) {
    return { conflict: true, card: hydrate(existing) };
  }
  const card = {
    ...validated.card,
    revision: storedRevision + 1,
    updatedAt: nowIso(),
    updatedBy: actor ? String(actor) : null,
  };
  const workflowCards = existing
    ? stored.map((item) => (item && item.id === card.id ? card : item))
    : [...stored, card];
  writeLegacyStore({ ...current, workflowCards });
  return { ok: true, card };
}

function deleteCard(id) {
  const wanted = model.stableId(id);
  if (!wanted) return { ok: false, removed: false };
  const current = readLegacyStore();
  const stored = Array.isArray(current.workflowCards) ? current.workflowCards : [];
  if (!stored.some((item) => item && item.id === wanted)) return { ok: true, removed: false };
  writeLegacyStore({ ...current, workflowCards: stored.filter((item) => item && item.id !== wanted) });
  return { ok: true, removed: true };
}

/**
 * Seed the gallery once per deployment from the shipped default tenant
 * workflow. The marker distinguishes "never seeded" from "operator deleted
 * it"; called at gateway startup, never on the request path.
 */
function seedWorkflowCards({ force = false } = {}) {
  const current = readLegacyStore();
  if (current.workflowCardsSeededAt && !force) {
    return { seeded: false, cards: listCards().length };
  }
  const stamp = nowIso();
  const existing = Array.isArray(current.workflowCards) ? current.workflowCards : [];
  const existingIds = new Set(existing.map((item) => item && item.id));
  const workflow = defaults.cloneDefaults().workflows.find((w) => w.id === DEFAULT_CARD_WORKFLOW_TYPE)
    || defaults.DEFAULT_ADLC_WORKFLOW;
  const fresh = (workflow.nodes || [])
    .filter((n) => n && n.kind === 'agent')
    .map((n) => cardFromGraphNode(workflow, n))
    .filter(Boolean)
    .map((card) => ({ ...card, revision: 1, updatedAt: stamp, updatedBy: null }))
    .filter((card) => !existingIds.has(card.id));
  writeLegacyStore({
    ...current,
    workflowCards: [...existing, ...fresh],
    workflowCardsSeededAt: current.workflowCardsSeededAt || stamp,
  });
  return { seeded: fresh.length > 0, added: fresh.length, cards: listCards().length };
}

module.exports = {
  CARD_SCHEMA_VERSION,
  DEFAULT_CARD_WORKFLOW_TYPE,
  normalizeCard,
  validateCard,
  cardFromGraphNode,
  cardGraph,
  listCards,
  getCard,
  putCard,
  deleteCard,
  seedWorkflowCards,
};
