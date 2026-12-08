import { clear, el, toast } from '../dom.js';
import { icon } from '../icons.js';
import {
  activeWorkspaceOrganization,
  getWorkspaceContext,
} from '../workspace-context.js';
import { api } from '../api.js';
import { getAuthenticationState } from '../auth.js';
import { createWorkflowSync } from '../workflow-sync.mjs';
import * as workflowCaps from '../workflow-capabilities.mjs';
import { gateConfigFrom, gateSummaryText, gateVerdict } from '../workflow-gate.mjs';
import { openGateReview } from './workflow-gate-modal.mjs';
import * as designerModel from '../workflow-designer-model.mjs';
import {
  addEdge,
  addNode,
  cloneWorkflow,
  createCustomAgent,
  createCustomContext,
  createWorkflow,
  deleteCustomAgent,
  deleteCustomContext,
  deleteEdge,
  deleteNode,
  deleteWorkflow,
  findAgentProfile,
  findContextProfile,
  getAgentCatalog,
  getContextCatalog,
  graphSummary,
  moveNode,
  personaAllowsCategory,
  resetSeededWorkflows,
  updateCustomAgent,
  updateCustomContext,
  updateEdge,
  updateNode,
  upsertWorkflow,
} from '../workflow-designer-model.mjs';

// One reader for the module: the namespace does not change while the tab is
// open, and forty agent nodes must not cost forty reads.
const kagentCapabilities = workflowCaps.createCapabilitiesReader({
  read: () => api.kagentCapabilities(),
});

// The platform-wide component catalog (runtime images, plugin/skill bundles)
// and the global LLM preset list are the same for every org: one read each.
const globalComponents = workflowCaps.createCatalogReader({
  read: () => api.getWorkflowCatalog(),
});
let presetCache = null;
function loadLlmPresets() {
  if (presetCache) return Promise.resolve(presetCache);
  return api.getLlmPresets()
    .then((payload) => {
      presetCache = Array.isArray(payload && payload.presets) ? payload.presets : [];
      return presetCache;
    })
    .catch(() => {
      presetCache = [];
      return presetCache;
    });
}
function peekLlmPresets() {
  return presetCache;
}

let activeGateReview = null;

function describePublishFailure(error) {
  const payload = (error && error.payload) || {};
  if (payload.error === 'kagent_not_configured' || payload.error === 'substrate_not_configured') {
    return 'This deployment has no runtime configured, so nothing was rendered. An operator turns the switch on (docs/GCP_DEPLOY.md); the binding you saved stays saved.';
  }
  if (payload.code === 'persona_denied') {
    return `Your persona is not granted this agent: ${(payload.violations || []).join(' ') || (error && error.message) || ''}`;
  }
  const detail = payload.detail
    || (Array.isArray(payload.errors) ? payload.errors.join(' ') : '');
  return `${(error && error.message) || 'The publish failed.'}${detail ? ` — ${detail}` : ''}`;
}

const CANVAS_WIDTH = 2500;
const CANVAS_HEIGHT = 1040;
const NODE_WIDTH = 310;
// A decision gate is a waypoint on the lane, not a card: it is drawn as the
// compact diamond so it fits the gutter between two agent cards.
const GATE_NODE_WIDTH = 150;
const NODE_ANCHOR_Y = 58;
const GATE_NODE_ANCHOR_Y = 29;
// Start and End are lane markers rather than steps: a compact pill, so the lane
// reads as begin → work → done instead of three cards of identical weight.
const MARKER_NODE_WIDTH = 178;
const MARKER_NODE_ANCHOR_Y = 28;
const GRID_SIZE = 20;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 1.4;
const ZOOM_STEP = 0.1;
const SAVE_DELAY_MS = 280;
const NODE_BINDING_ROWS_MAX = 4;
const GATE_CRITERIA_MAX = 2;
const SVG_NS = 'http://www.w3.org/2000/svg';

const APPROVER_ROLES = Object.freeze([
  ['ORG_ADMIN', 'Organization Admin'],
  ['PROJECT_ADMIN', 'Project Admin'],
  ['RELEASE_MANAGER', 'Release Manager'],
  ['COMMERCIAL_LEAD', 'Commercial Lead'],
  ['RESEARCH_LEAD', 'Research Lead'],
  ['INCIDENT_COMMANDER', 'Incident Commander'],
  ['ON_CALL_LEAD', 'On-call Lead'],
  ['HUMAN_REVIEWER', 'Human Reviewer'],
]);

// The category vocabulary is served data, not a list this view keeps: see
// `categoryChoices` in the designer closure.

let fieldSequence = 0;
let flushPendingDesignerSave = null;
let onDesignerReconnect = null;
let persistenceEventsBound = false;

/**
 * A workspace switch drops the queued designer save instead of flushing it.
 *
 * The save flushes on `pagehide`, and a switch reloads the page — by which point
 * `changeWorkspaceOrganization` has already repointed every request header at the
 * new organization. Flushing would therefore re-file organization A's workflow
 * under organization B's context (or 404 trying), which is the worse failure: the
 * draft does not belong to the tenant the user is standing in either way.
 */
export function invalidate() {
  flushPendingDesignerSave = null;
}

function bindPersistenceEvents() {
  if (persistenceEventsBound) return;
  persistenceEventsBound = true;
  const flush = () => flushPendingDesignerSave?.();
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  // A reconnect is the only retry: keystrokes must not re-open a request while
  // the browser still knows it is offline.
  window.addEventListener('online', () => onDesignerReconnect?.());
}

function browserStorage() {
  try {
    return window.localStorage;
  } catch (_) {
    return null;
  }
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || minimum));
}

function snap(value) {
  return Math.round((Number(value) || 0) / GRID_SIZE) * GRID_SIZE;
}

function commaList(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean).slice(0, 20);
}

function lines(value) {
  if (Array.isArray(value)) return value.join('\n');
  return String(value || '');
}

function lineList(value) {
  return String(value || '').split(/\r?\n/).map((item) => item.trim()).filter(Boolean).slice(0, 20);
}

function deepClone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function svgElement(name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function field(label, control, help = '') {
  const controlId = control.getAttribute('id') || `workflow-field-${++fieldSequence}`;
  control.setAttribute('id', controlId);
  return el('div', { class: 'workflow-field' }, [
    el('label', { for: controlId }, label),
    control,
    help ? el('small', { class: 'workflow-field-help' }, help) : null,
  ]);
}

function textInput(value, attrs = {}) {
  return el('input', { type: 'text', name: 'workflow-text', value: value || '', ...attrs });
}

function textArea(value, attrs = {}) {
  return el('textarea', { name: 'workflow-textarea', rows: '3', ...attrs }, value || '');
}

function option(value, label, selected = false) {
  return el('option', { value, selected }, label);
}

function safeId(value) {
  return String(value || '').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 100);
}

/**
 * The env rows a publish would actually carry. Everything else is already gone:
 * the model drops unnamed rows, reserved names and credential-shaped pairs on
 * normalize, so the editor must not offer back what the CRD will refuse.
 */
function envRowsOf(node) {
  const rows = node && node.kagentSpec && Array.isArray(node.kagentSpec.env) ? node.kagentSpec.env : [];
  return rows.filter((row) => row && typeof row.name === 'string' && row.name);
}

/**
 * Card footer: which runtime a publish of this node would target. A node says
 * "Agent profile" without that and the canvas then looks identical whether it
 * will render kagent CRDs or a substrate actor — which is the one thing an
 * operator needs before clicking publish.
 */
function agentRuntimeSummary(node) {
  const parts = [node.backend === 'kagent' ? 'kagent' : 'substrate'];
  if (node.backend === 'kagent' && node.harness) parts.push(node.harness);
  parts.push(node.taskTier || 'medium');
  return parts.join(' · ');
}

function nodeLabel(node, state) {
  if (node.name) return node.name;
  if (node.kind === 'agent') return findAgentProfile(node.refId, state)?.name || 'Agent';
  if (node.kind === 'environment') return findContextProfile(node.refId, state)?.name || 'Context';
  if (node.kind === 'start') return 'Start';
  if (node.kind === 'end') return 'End';
  return 'Human approval';
}

function nodeDescription(node, state) {
  if (node.description) return node.description;
  if (node.kind === 'agent') {
    const profile = findAgentProfile(node.refId, state);
    return profile?.description || profile?.purpose || 'Organization agent';
  }
  if (node.kind === 'environment') return findContextProfile(node.refId, state)?.description || 'Execution context';
  if (node.kind === 'gate') return gateSummaryText(node.gateConfig?.cards);
  if (node.kind === 'start') return 'Where this lane begins: the request that opens it.';
  if (node.kind === 'end') return 'Where this lane is done: what it hands back.';
  return Array.isArray(node.reviewCriteria) && node.reviewCriteria.length
    ? node.reviewCriteria.join(' · ')
    : 'Review evidence before downstream work continues.';
}

/** How close this gate is to letting the lane continue, counted on its card. */
function gateBadge(node) {
  const verdict = gateVerdict(node.gateConfig?.cards);
  if (!verdict.total) return 'No assessment cards';
  if (verdict.unassessed) return `${verdict.total} cards · ${verdict.unassessed} not assessed`;
  return verdict.passed
    ? `${verdict.total} cards met · ${verdict.overall}% overall`
    : `${verdict.met}/${verdict.total} cards met`;
}

function isMarkerNode(node) {
  return Boolean(node) && (node.kind === 'start' || node.kind === 'end');
}

function nodeWidth(node) {
  if (!node) return NODE_WIDTH;
  if (node.kind === 'gate') return GATE_NODE_WIDTH;
  return isMarkerNode(node) ? MARKER_NODE_WIDTH : NODE_WIDTH;
}

function nodeAnchorY(node) {
  if (!node) return NODE_ANCHOR_Y;
  if (node.kind === 'gate') return GATE_NODE_ANCHOR_Y;
  return isMarkerNode(node) ? MARKER_NODE_ANCHOR_Y : NODE_ANCHOR_Y;
}

/** What the gate actually scores — the caption lists the cards, not a restate of the verdict. */
function gateCriteriaTitles(node) {
  const titles = (node.gateConfig?.cards || [])
    .map((card) => String(card.title || '').trim())
    .filter(Boolean);
  if (titles.length > GATE_CRITERIA_MAX) titles.splice(GATE_CRITERIA_MAX, 0, `+${titles.length - GATE_CRITERIA_MAX} more`);
  return titles.slice(0, GATE_CRITERIA_MAX + 1);
}

function nodeKindLabel(node, state) {
  if (node.kind === 'approval') return 'Human gate';
  if (node.kind === 'gate') return 'Decision gate';
  if (node.kind === 'environment') return 'Environment';
  if (node.kind === 'start') return 'Start';
  if (node.kind === 'end') return 'End';
  return findAgentProfile(node.refId, state)?.category || 'Agent';
}

function nodeIconName(node) {
  if (node.kind === 'approval') return 'check';
  if (node.kind === 'gate') return 'board';
  if (node.kind === 'environment') return 'sliders';
  if (node.kind === 'start') return 'node-start';
  if (node.kind === 'end') return 'node-end';
  return 'spark';
}

/**
 * The served family record behind one saved value, for the label/icon the card
 * shows. Null when the catalog has not been read — the caller falls back to the
 * bare id rather than to a list this file no longer carries.
 */
function modelFamilyRecord(id) {
  if (!id) return null;
  const catalog = globalComponents.peek();
  const families = catalog && catalog.ok ? catalog.modelFamilies : [];
  return (Array.isArray(families) ? families : []).find((family) => family && family.id === id) || null;
}

/**
 * Header chip. Every card carries exactly one `.workflow-node-status`: the
 * canvas is scanned by the tests as "one status per node", so a second chip on
 * any card would make the count meaningless.
 */
function nodeStatusChip(node, summary) {
  if (summary.standaloneNodeIds.includes(node.id)) return 'Standalone';
  if (node.kind === 'gate') {
    const verdict = gateVerdict(node.gateConfig?.cards);
    if (!verdict.total) return 'No cards';
    if (verdict.unassessed) return 'Awaiting review';
    return verdict.passed ? 'Gate met' : 'Below threshold';
  }
  if (node.kind === 'approval') return node.requiredRole || 'Human gate';
  if (node.kind === 'environment') return 'Context';
  if (node.kind === 'start') return 'Entry';
  if (node.kind === 'end') return 'Exit';
  const spec = node.kagentSpec || {};
  return node.refId || spec.modelConfig || node.systemPrompt ? 'Configured' : 'Needs config';
}

/** Display name + pin for an immutable artifact source, for a card's binding row. */
function artifactSourceLabel(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.oci) {
    const [image, digest = ''] = String(source.oci).split('@sha256:');
    return { name: image.split('/').pop() || image, detail: digest ? digest.slice(0, 12) : '' };
  }
  if (source.git) {
    const url = String(source.git.url || '');
    return { name: url.split('/').pop()?.replace(/\.git$/, '') || url, detail: String(source.git.commit || '').slice(0, 12) };
  }
  const s3 = source.bucket && source.bucket.s3;
  if (s3) {
    const key = String(s3.key || '');
    return { name: key.split('/').pop() || key, detail: String(s3.bucket || '') };
  }
  return null;
}

/**
 * The bindings a card lists under "Plugins & connectors": what the agent pulls,
 * what it may call, and which connectors it is wired to. Everything here is a
 * field the graph already persists — the card only reads it, never invents it,
 * so a row that shows is a row the publish will actually emit.
 */
function nodeBindingRows(node) {
  const spec = node.kagentSpec || {};
  const rows = [];
  for (const plugin of spec.plugins || []) {
    const label = artifactSourceLabel(plugin.source);
    if (!label) continue;
    const skills = Array.isArray(plugin.skills) ? plugin.skills.length : 0;
    rows.push({ icon: 'folder', kind: 'plugin', name: label.name, detail: [label.detail, skills ? `${skills} skills` : ''].filter(Boolean).join(' · ') });
  }
  for (const tool of spec.tools || []) {
    if (tool.kind === 'mcp') {
      rows.push({
        icon: 'code', kind: 'mcp', name: tool.server,
        detail: [`${(tool.tools || []).length} tools`, tool.requireApproval ? 'approval' : ''].filter(Boolean).join(' · '),
      });
    } else if (tool.kind === 'subAgent') {
      rows.push({ icon: 'user', kind: 'subAgent', name: tool.name, detail: tool.templateRef || '' });
    }
  }
  for (const name of node.connectors || []) rows.push({ icon: 'paperclip', kind: 'connector', name, detail: 'connector' });
  return rows;
}

function workflowById(state, id) {
  return state.workflows.find((workflow) => workflow.id === id) || state.workflows[0] || null;
}

/**
 * Organization workflow designer. Graphs persist per organization through
 * /api/workflows; localStorage keeps the draft that lets an offline or closed
 * tab pick up where it left off. Graphs stay design drafts — saving never
 * starts an agent run.
 */
export async function renderWorkflows(view) {
  // A dialog is not part of the next view: navigating away closes it, and an
  // un-answered review must not linger over a different page.
  activeGateReview?.close();
  flushPendingDesignerSave?.();
  flushPendingDesignerSave = null;
  onDesignerReconnect = null;
  const workspace = getWorkspaceContext();
  const organization = activeWorkspaceOrganization(workspace);
  const session = getAuthenticationState();
  // No organization and no session is the demo visitor: the gateway answers an
  // anonymous GET /api/workflows with the frozen single-agent demo surface —
  // Games Archagentix on the deepagent runtime in the `demo` namespace — so the
  // canvas renders it read-only instead of showing an organization picker to
  // someone who has no organization.
  const demoView = !organization && !session.authenticated;
  if (!organization && !demoView) {
    clear(view).append(el('section', { class: 'workflow-page workflow-empty-state' }, [
      el('div', { class: 'workflow-empty' }, [
        icon('graph', { size: 28 }),
        el('h1', {}, 'Select an organization to design workflows'),
        el('p', { class: 'muted' }, 'Workflow drafts are isolated by organization. Select or create one before opening the designer.'),
        el('a', { class: 'btn primary', href: '#/organization' }, 'Open Organization'),
      ]),
    ]));
    return;
  }

  // Two different answers, deliberately kept apart. `orgCanEdit` is whether this caller
  // may write ANYTHING for this organization; editability of the graph under the cursor
  // is per workflow — a platform lane is read-only even for an org admin, and so is every
  // graph in the locked default project. `canEdit` tracks the active graph and is what
  // the canvas, palette, and inspector gate on.
  const orgCanEdit = organization ? String(organization.role || '').toUpperCase() === 'ORG_ADMIN' : false;
  let canEdit = orgCanEdit;
  const storage = browserStorage();
  const sync = createWorkflowSync({
    client: api, model: designerModel, storage,
    organizationId: organization ? organization.id : '', canWrite: orgCanEdit,
  });
  // The graph and the platform catalog arrive together, deliberately: a node
  // card labels its model family from the served records, so painting the
  // canvas before that read answers would put bare ids on every card — and
  // repainting once it lands would throw away the focus and any double-click
  // the operator is mid-way through.
  const [loaded] = await Promise.all([sync.load(), globalComponents.load()]);
  let state = loaded.state;
  // A step whose agent profile the canvas model refuses is dropped in silence,
  // but the server still holds it — so the first saved edit would write it away.
  // Say which profiles are missing before anything else on the page can save.
  const hiddenProfiles = loaded.hiddenProfiles || [];
  let hiddenSyncWarned = false;
  // Grants only filter the palette; the gateway is what refuses a write the
  // persona may not make, so nothing here is a security boundary.
  const persona = loaded.context.persona;
  const grants = loaded.context.grants;
  // The tenant's assessment-card template: what a new gate node is seeded with,
  // so the org's review criteria are the starting point rather than a blank form.
  const gateTemplate = loaded.context.gateTemplate;
  let syncedWithServer = loaded.source === 'server' || loaded.source === 'imported';
  let selected = { kind: 'workflow', id: state.activeWorkflowId };
  let connectSource = '';
  let paletteQuery = '';
  let persistTimer = null;
  let scrollTimer = null;
  let pendingViewportSave = null;
  let designer = null;
  let paletteHost = null;
  let canvasHost = null;
  let inspectorHost = null;
  let workflowSelect = null;
  let statusHost = null;
  let summaryHost = null;
  let saveButton = null;
  let pageSection = null;
  let lockBanner = null;
  let scopeBadge = null;
  let projectButtons = [];
  let dirty = false;

  function currentWorkflow() {
    return workflowById(state, state.activeWorkflowId);
  }

  /**
   * Re-derive `canEdit` from the graph now on the canvas and repaint the chrome that
   * depends on it. Switching workflows must not leave the previous graph's affordances
   * live: the platform lane is selectable precisely so an operator can read it.
   */
  function syncEditability() {
    const workflow = currentWorkflow();
    canEdit = orgCanEdit && Boolean(workflow) && !sync.isLocked(workflow.id);
    updateChrome();
    return canEdit;
  }

  function readOnlyReason() {
    if (demoView) {
      return 'Demo workflow, shown read-only. Sign in to compose your own lane; the demo runs Games Archagentix as a deep agent in the demo namespace.';
    }
    if (!orgCanEdit) return 'Read-only organization view. An organization admin can edit these workflows.';
    if (sync.isProjectLocked()) {
      const where = sync.context().namespace ? ` Its components run in ${sync.context().namespace}.` : '';
      return `This project runs the locked platform workflow: nobody edits it, so every project starts from the same lane.${where} Create a new project to change its components.`;
    }
    return 'Platform workflow: shared by every project, so it cannot be edited here. Duplicate it to change this project\'s components.';
  }

  /** The switcher names the scope before the graph is selected: a platform lane reads
   * differently, and an operator should not have to click into it to find that out. */
  function workflowLabel(workflow) {
    const tags = [];
    if (workflow.scope === 'global') tags.push(demoView ? 'demo' : 'platform');
    else if (workflow.exampleId) tags.push('example');
    if (workflow.scope !== 'global' && sync.isLocked(workflow.id)) tags.push('read-only');
    return tags.length ? `${workflow.name} · ${tags.join(' · ')}` : workflow.name;
  }

  function updateChrome() {
    const workflow = currentWorkflow();
    if (pageSection) {
      pageSection.classList.toggle('is-readonly', !canEdit);
      pageSection.setAttribute('aria-readonly', String(!canEdit));
      pageSection.dataset.editable = String(canEdit);
    }
    if (lockBanner) {
      lockBanner.hidden = canEdit;
      const message = lockBanner.querySelector('span');
      if (message) message.textContent = readOnlyReason();
    }
    if (scopeBadge) {
      const global = workflow && workflow.scope === 'global';
      scopeBadge.hidden = !global;
      if (global) scopeBadge.textContent = demoView ? 'Demo · platform lane' : 'Platform lane · read-only';
    }
    const projectLocked = sync.isProjectLocked();
    for (const button of projectButtons) button.disabled = !orgCanEdit || projectLocked;
    if (saveButton) saveButton.disabled = !canEdit;
  }

  function setSaveStatus(message, tone = '') {
    if (!statusHost) return;
    statusHost.textContent = message;
    statusHost.dataset.state = tone === 'ok' ? 'saved' : tone === 'error' ? 'error' : 'dirty';
  }

  function applySyncStatus(result) {
    syncedWithServer = result.status === 'saved' || syncedWithServer;
    if (result.status === 'saved') {
      dirty = false;
      // A component the server refused is not a failed save — the graphs went out — but
      // it is a profile whose server copy now differs from this canvas, and the next
      // reload will show that difference. Say so instead of claiming a clean save.
      const refused = (result.componentProblems || []).length;
      if (refused) {
        const what = refused === 1 ? 'component' : 'components';
        setSaveStatus(`Saved · ${refused} ${what} not accepted by the server`, 'error');
        if (saveButton) saveButton.textContent = 'Saved';
        return;
      }
      setSaveStatus(`Saved · in database${persona ? ` · ${persona}` : ''}`, 'ok');
      if (saveButton) saveButton.textContent = 'Saved';
      return;
    }
    if (result.status === 'readonly') {
      setSaveStatus('Read-only view · changes not saved');
      return;
    }
    if (result.status === 'conflict') {
      setSaveStatus('Someone saved a newer copy · reload to compare', 'error');
      toast('This workflow changed on the server since you loaded it. Your draft is kept on this device; reload the page to compare before saving again.', 'err');
      return;
    }
    if (result.status === 'offline') {
      setSaveStatus('Offline · saved on this device', 'error');
      return;
    }
    setSaveStatus('Could not save · draft kept on this device', 'error');
  }

  let pushing = false;
  let pushAgain = false;
  let lastSyncResult = null;
  let pushSettled = Promise.resolve(null);

  function pushToServer() {
    if (pushing) {
      pushAgain = true;
      return pushSettled;
    }
    pushing = true;
    pushSettled = (async () => {
      do {
        pushAgain = false;
        try {
          lastSyncResult = await sync.flush(state);
          applySyncStatus(lastSyncResult);
        } catch (error) {
          lastSyncResult = { status: 'error' };
          // An auth refusal is the session handler's problem, not a save failure.
          if (error && (error.status === 401 || error.status === 403)) {
            setSaveStatus(error.status === 403 ? 'Not allowed to save this workflow' : 'Sign in again to save', 'error');
          } else {
            setSaveStatus('Could not reach the server · draft kept', 'error');
          }
        }
      } while (pushAgain);
      pushing = false;
      return lastSyncResult;
    })();
    return pushSettled;
  }

  /** Explicit save: flush the draft, then wait for the database to accept it. */
  async function saveNow() {
    persistPendingViewport();
    if (persistTimer) persistNow({ silent: true, deferPush: true });
    if (saveButton) {
      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
    }
    if (hiddenProfiles.length) {
      setSaveStatus('Draft saved on this device · hidden steps block syncing', 'error');
    }
    const result = await pushToServer();
    if (saveButton) {
      saveButton.disabled = !canEdit;
      if (!result || result.status !== 'saved') saveButton.textContent = 'Save';
    }
    return result;
  }

  function persistNow({ silent = false, deferPush = false } = {}) {
    if (persistTimer) window.clearTimeout(persistTimer);
    persistTimer = null;
    // Draft first, always: a failed request must never cost the user the edit.
    const result = sync.writeDraft(state);
    if (!result.ok) {
      setSaveStatus('Could not save · session copy retained', 'error');
      if (!silent) toast(result.error || 'Browser storage is unavailable. Your current session is still usable.', 'err');
      return result;
    }
    if (deferPush) {
      dirty = true;
      if (saveButton) saveButton.textContent = 'Save';
      setSaveStatus('Draft saved on this device · press Save to sync', 'error');
      return result;
    }
    if (!syncedWithServer && !sync.isOffline()) setSaveStatus('Saving…');
    if (hiddenProfiles.length) {
      // The canvas cannot see every step the server holds, so a push here would
      // rewrite the graph without the hidden ones. The draft stays on this device.
      setSaveStatus('Draft saved on this device · hidden steps block syncing', 'error');
      if (!hiddenSyncWarned) {
        hiddenSyncWarned = true;
        if (!silent) toast('Some steps use an agent profile this canvas does not know, so changes are not synced to your organization yet.', 'err');
      }
      return result;
    }
    pushToServer();
    return result;
  }

  function schedulePersist() {
    dirty = true;
    if (saveButton) saveButton.textContent = 'Save';
    setSaveStatus(syncedWithServer ? 'Unsaved changes · press Save' : 'Saving locally…', syncedWithServer ? '' : 'error');
    if (persistTimer) window.clearTimeout(persistTimer);
    persistTimer = window.setTimeout(() => persistNow({ deferPush: true }), SAVE_DELAY_MS);
  }

  const capabilities = kagentCapabilities;

  /**
   * Publish one agent node. The graph is saved first and the save has to
   * settle: the gateway renders the graph it has, so publishing an unsaved
   * binding would answer 200 about a CR that is not what is on the screen.
   */
  async function publishNode(node, graphId, host) {
    const show = (lines, tone) => {
      const list = el('ul', { class: `workflow-publish-lines workflow-publish-lines--${tone}` });
      for (const line of lines) list.append(el('li', {}, line));
      host.replaceChildren(list);
    };
    try {
      persistPendingViewport();
      if (persistTimer) persistNow({ silent: true });
      await pushToServer();
      if (!syncedWithServer) {
        show(['The graph could not be saved, so nothing was published. The runtime renders the saved copy, not this tab.'], 'err');
        return;
      }
      const outcome = await api.publishWorkflowNode(graphId, node.id);
      const lines = [`${outcome.created ? 'Created' : 'Updated'} ${outcome.namespace || 'kagent'}/${outcome.name}.`];
      for (const warning of outcome.warnings || []) lines.push(`Warning: ${warning}`);
      if (outcome.harnessWarning) {
        lines.push(outcome.harnessWarning);
        for (const row of outcome.harnessEnv || []) lines.push(`${row.name}=${row.value}`);
      }
      show(lines, 'ok');
      toast(`Published ${outcome.name} to ${outcome.namespace || 'the kagent namespace'}.`, 'ok');
    } catch (error) {
      show([describePublishFailure(error)], 'err');
      toast('The publish did not complete.', 'err');
    }
  }

  function persistPendingViewport() {
    if (scrollTimer) window.clearTimeout(scrollTimer);
    scrollTimer = null;
    const pending = pendingViewportSave;
    pendingViewportSave = null;
    if (!pending || currentWorkflow()?.id !== pending.workflowId) return;
    updateViewport({ x: pending.x, y: pending.y }, { rerender: false });
  }

  flushPendingDesignerSave = () => {
    persistPendingViewport();
    if (persistTimer) persistNow({ silent: true });
  };
  onDesignerReconnect = async () => {
    sync.setOnline();
    if (syncedWithServer && !persistTimer) return;
    await pushToServer();
  };
  bindPersistenceEvents();

  function renderWorkflowOptions() {
    if (!workflowSelect) return;
    workflowSelect.replaceChildren(...state.workflows.map((workflow) => option(
      workflow.id,
      workflowLabel(workflow),
      workflow.id === state.activeWorkflowId,
    )));
  }

  function updateSummary() {
    if (!summaryHost) return;
    const workflow = currentWorkflow();
    const summary = graphSummary(workflow);
    const agents = workflow.nodes.filter((node) => node.kind === 'agent').length;
    const approvals = workflow.nodes.filter((node) => node.kind === 'approval').length;
    const gates = workflow.nodes.filter((node) => node.kind === 'gate').length;
    summaryHost.textContent = `${agents} agents · ${approvals} approvals · ${gates} gates · `
      + `${summary.componentCount} ${summary.componentCount === 1 ? 'lane' : 'independent lanes'}`;
  }

  function acceptState(nextState, {
    palette = false,
    canvas = true,
    inspector = true,
    controls = true,
    persist = true,
  } = {}) {
    state = nextState;
    syncEditability();
    if (persist && canEdit) schedulePersist();
    if (controls) renderWorkflowOptions();
    if (palette) renderPalette();
    if (canvas) renderCanvas();
    if (inspector) renderInspector();
    updateSummary();
  }

  function acceptWorkflow(workflow, opts = {}) {
    const result = upsertWorkflow(state, workflow);
    if (!result.ok) {
      toast(result.error || 'The workflow could not be updated.', 'err');
      return false;
    }
    result.state.activeWorkflowId = result.workflow.id;
    acceptState(result.state, opts);
    return true;
  }

  function activateWorkflow(id) {
    const workflow = workflowById(state, id);
    if (!workflow) return;
    state = { ...state, activeWorkflowId: workflow.id };
    selected = { kind: 'workflow', id: workflow.id };
    connectSource = '';
    syncEditability();
    if (canEdit) schedulePersist();
    renderWorkflowOptions();
    renderCanvas();
    renderInspector();
    updateSummary();
  }

  function selectItem(kind, id) {
    // Re-selecting the node under the cursor must not rebuild the canvas: the
    // replacement element is a different node in the DOM, and Chrome dispatches
    // dblclick on the common ancestor when a click pair lands on two different
    // elements — so a click-then-redraw eats the gate review's double-click.
    if (kind === 'node' && selected.kind === 'node' && selected.id === id) return;
    selected = { kind, id };
    renderCanvas();
    renderInspector();
    if (window.matchMedia('(max-width: 1080px)').matches && designer) {
      designer.classList.remove('is-palette-open');
      designer.classList.add('is-inspector-open');
    }
  }

  function restoreCanvasFocus(kind, id) {
    window.requestAnimationFrame(() => {
      const selector = kind === 'edge' ? '[data-edge-id]' : '[data-node-id]';
      const container = Array.from(canvasHost?.querySelectorAll(selector) || [])
        .find((candidate) => candidate.dataset[kind === 'edge' ? 'edgeId' : 'nodeId'] === id);
      const target = kind === 'edge' ? container?.querySelector('.workflow-edge-hit') : container;
      target?.focus({ preventScroll: true });
    });
  }

  function openGateReviewFor(node) {
    activeGateReview?.close();
    activeGateReview = openGateReview({
      node,
      gateTemplate,
      canEdit,
      onApply: (config) => {
        const result = updateNode(currentWorkflow(), node.id, { gateConfig: config });
        if (!result.ok) return toast(result.error || 'The gate cards could not be saved.', 'err');
        acceptWorkflow(result.workflow, { inspector: false, controls: false });
        schedulePersist();
        return undefined;
      },
      onClose: () => {
        activeGateReview = null;
        renderInspector();
        renderCanvas();
      },
    });
  }

  function addNodeFromPalette(kind, refId, position = null) {
    if (!canEdit) return;
    const viewport = canvasHost?.querySelector('.workflow-canvas-viewport');
    const workflow = currentWorkflow();
    const zoom = workflow.viewport?.zoom || 1;
    const suggested = position || {
      x: snap(((viewport?.scrollLeft || 0) + (viewport?.clientWidth || 760) / 2) / zoom - NODE_WIDTH / 2),
      y: snap(((viewport?.scrollTop || 0) + (viewport?.clientHeight || 560) / 2) / zoom - NODE_ANCHOR_Y),
    };
    let input;
    if (kind === 'agent') {
      const profile = findAgentProfile(refId, state);
      input = { kind, refId, x: suggested.x, y: suggested.y, name: profile?.name, description: profile?.description || profile?.purpose };
    } else if (kind === 'environment') {
      const context = findContextProfile(refId, state);
      input = { kind, refId, x: suggested.x, y: suggested.y, name: context?.name, description: context?.description };
    } else if (kind === 'gate') {
      input = {
        kind: 'gate', x: suggested.x, y: suggested.y, name: 'Decision gate',
        description: 'Advance this lane only when every assessment card reaches its threshold.',
        gateConfig: gateConfigFrom(gateTemplate), gateRef: gateTemplate?.id || '',
      };
    } else if (kind === 'start') {
      input = {
        kind: 'start', x: suggested.x, y: suggested.y, name: 'Start',
        description: 'Where this lane begins: the request that opens it.',
      };
    } else if (kind === 'end') {
      input = {
        kind: 'end', x: suggested.x, y: suggested.y, name: 'End',
        description: 'Where this lane is done: what it hands back.',
      };
    } else {
      input = {
        kind: 'approval', x: suggested.x, y: suggested.y, name: 'Human approval',
        description: 'Review evidence before downstream work continues.', requiredRole: 'Organization Admin',
        reviewCriteria: ['Evidence and risk are ready for a human decision.'], rejectionHandling: 'Stop this lane and return the work for revision.',
      };
    }
    const result = addNode(workflow, input);
    if (!result.ok) return toast(result.error || 'The node could not be added.', 'err');
    selected = { kind: 'node', id: result.node.id };
    acceptWorkflow(result.workflow);
  }

  function beginConnection(nodeId) {
    if (!canEdit) return;
    connectSource = connectSource === nodeId ? '' : nodeId;
    renderCanvas();
    renderInspector();
    if (connectSource) toast(`Choose an input port for ${nodeLabel(currentWorkflow().nodes.find((node) => node.id === nodeId), state)}.`);
  }

  function finishConnection(targetId) {
    if (!canEdit || !connectSource) return;
    const result = addEdge(currentWorkflow(), { source: connectSource, target: targetId });
    if (!result.ok) {
      toast(result.error || 'Those nodes cannot be connected.', 'err');
      return;
    }
    connectSource = '';
    selected = { kind: 'edge', id: result.edge.id };
    acceptWorkflow(result.workflow);
  }

  function moveSelectedNode(nodeId, dx, dy) {
    if (!canEdit) return;
    const workflow = currentWorkflow();
    const node = workflow.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return;
    const result = moveNode(workflow, nodeId, { x: snap(node.x + dx), y: snap(node.y + dy) });
    if (!result.ok) return toast(result.error || 'The node could not be moved.', 'err');
    if (acceptWorkflow(result.workflow, { inspector: false, controls: false })) restoreCanvasFocus('node', nodeId);
  }

  function updateSelectedNode(patch, { redrawInspector = false } = {}) {
    if (!canEdit || selected.kind !== 'node') return;
    const result = updateNode(currentWorkflow(), selected.id, patch);
    if (!result.ok) return toast(result.error || 'The node could not be updated.', 'err');
    acceptWorkflow(result.workflow, { inspector: redrawInspector, controls: false });
  }

  function paletteItem({ kind, id, name, description, category, custom = false }) {
    const add = el('button', {
      type: 'button', class: 'workflow-palette-add', disabled: !canEdit,
      'aria-label': `Add ${name} to workflow`, title: `Add ${name}`,
    }, icon('right', { size: 15 }));
    add.addEventListener('click', () => addNodeFromPalette(kind, id));
    const row = el('article', {
      class: 'workflow-palette-item', draggable: canEdit ? 'true' : 'false',
      dataset: { paletteKind: kind, paletteId: id },
    }, [
      el('span', { class: `workflow-palette-icon workflow-palette-icon--${kind}` }, icon(
        kind === 'environment' ? 'sliders'
          : kind === 'gate' ? 'board'
            : kind === 'approval' ? 'check'
              : kind === 'start' ? 'node-start'
                : kind === 'end' ? 'node-end' : 'spark',
        { size: 16 },
      )),
      el('div', { class: 'workflow-palette-copy' }, [
        el('strong', {}, name),
        el('small', {}, description || 'Available organization resource'),
        el('span', { class: 'workflow-palette-meta' }, [category || (kind === 'environment' ? 'Context' : 'Agent'), custom ? ' · Custom' : '']),
      ]),
      el('div', { class: 'workflow-palette-actions' }, [
        custom ? (() => {
          const edit = el('button', { type: 'button', class: 'workflow-icon-button', disabled: !canEdit, 'aria-label': `Edit ${name}`, title: 'Edit profile' }, icon('sliders', { size: 14 }));
          edit.addEventListener('click', () => selectItem(kind === 'agent' ? 'agent-profile' : 'context-profile', id));
          return edit;
        })() : null,
        add,
      ]),
    ]);
    row.addEventListener('dragstart', (event) => {
      if (!canEdit || !event.dataTransfer) return;
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('application/x-ai-fleet-workflow-node', JSON.stringify({ kind, refId: id }));
      event.dataTransfer.setData('text/plain', `${kind}:${id}`);
    });
    return row;
  }

  function paletteSection(title, items) {
    return el('section', { class: 'workflow-palette-section' }, [
      el('h3', {}, title),
      el('div', { class: 'workflow-palette-list' }, items.length ? items : [el('p', { class: 'muted workflow-palette-none' }, 'No matching items.')]),
    ]);
  }

  function renderPalette() {
    if (!paletteHost) return;
    const query = paletteQuery.trim().toLowerCase();
    const matches = (item) => !query || [item.name, item.description, item.purpose, item.category]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
    // Grants filter this list for convenience only — the gateway is what actually
    // refuses a save the persona may not make. In the demo there is nothing to
    // filter: the served surface IS the whole palette (the one Games
    // Archagentix profile from packages/shared-core/src/workflow/demo.js), so
    // the static curated catalog — and its "N agents are hidden" note — never
    // reaches an anonymous visitor.
    const allowedByPersona = (profile) => !grants || personaAllowsCategory(persona, profile.category, grants);
    const searchableAgents = (demoView ? (loaded.context.agents || []) : getAgentCatalog(state)).filter(matches);
    const agents = demoView ? searchableAgents : searchableAgents.filter(allowedByPersona);
    const withheld = demoView ? 0 : searchableAgents.length - agents.length;
    const contexts = getContextCatalog(state).filter(matches);
    const search = el('input', {
      name: 'agent-palette-search', type: 'search', value: paletteQuery, placeholder: 'Search agents and contexts',
      'aria-label': 'Search agents and contexts',
    });
    search.addEventListener('input', () => {
      paletteQuery = search.value;
      renderPalette();
      window.requestAnimationFrame(() => {
        const next = paletteHost.querySelector('input[type="search"]');
        next?.focus();
        next?.setSelectionRange(paletteQuery.length, paletteQuery.length);
      });
    });
    const newAgent = el('button', { type: 'button', disabled: !canEdit }, 'New custom agent');
    newAgent.addEventListener('click', () => selectItem('new-agent', ''));
    const newContext = el('button', { type: 'button', disabled: !canEdit }, 'New context');
    newContext.addEventListener('click', () => selectItem('new-context', ''));
    const close = el('button', { type: 'button', class: 'workflow-icon-button workflow-panel-close', 'aria-label': 'Close agent palette' }, icon('close', { size: 15 }));
    close.addEventListener('click', () => designer?.classList.remove('is-palette-open'));

    clear(paletteHost).append(
      el('div', { class: 'workflow-panel-header' }, [
        el('div', {}, [el('strong', {}, 'Agent palette'), el('small', {}, 'Drag or add to the canvas')]),
        close,
      ]),
      el('div', { class: 'workflow-palette-tools' }, [search, el('div', { class: 'workflow-palette-create' }, [newAgent, newContext])]),
      el('div', { class: 'workflow-panel-body' }, [
        withheld ? el('p', { class: 'muted workflow-palette-note' }, `${withheld} agent${withheld === 1 ? '' : 's'} outside the ${persona || 'default'} persona ${withheld === 1 ? 'is' : 'are'} hidden; the organization can grant them.`) : null,
        paletteSection('Agents', agents.map((profile) => paletteItem({ kind: 'agent', ...profile, custom: profile.source === 'custom' || state.customAgents.some((item) => item.id === profile.id) }))),
        paletteSection('Execution contexts', contexts.map((context) => paletteItem({ kind: 'environment', ...context, category: 'Context', custom: context.source === 'custom' || state.customContexts.some((item) => item.id === context.id) }))),
        paletteSection('Control', query && !'human approval role gate review decision criteria threshold card pass rate start end begin finish entry exit lane marker'.includes(query) ? [] : [
          paletteItem({
            kind: 'start', id: '', name: 'Start', category: 'Control',
            description: 'Where the lane begins — the request that opens it.',
          }),
          paletteItem({
            kind: 'end', id: '', name: 'End', category: 'Control',
            description: 'Where the lane is done — what it hands back.',
          }),
          paletteItem({
            kind: 'approval', id: '', name: 'Human approval', category: 'Control',
            description: 'Pause a designed lane for a role-based approve or reject decision.',
          }),
          paletteItem({
            kind: 'gate', id: '', name: 'Decision gate', category: 'Control',
            description: 'Assessment cards with thresholds: a lane continues when every card passes.',
          }),
        ]),
      ]),
    );
  }

  function drawEdges(svg, workflow) {
    svg.replaceChildren();
    const defs = svgElement('defs');
    for (const [id, selectedMarker] of [['workflow-arrow', false], ['workflow-arrow-selected', true]]) {
      const marker = svgElement('marker', {
        id, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse',
      });
      marker.append(svgElement('path', {
        d: 'M 0 0 L 10 5 L 0 10 z',
        class: `workflow-edge-arrow${selectedMarker ? ' is-selected' : ''}`,
      }));
      defs.append(marker);
    }
    svg.append(defs);
    const nodes = new Map(workflow.nodes.map((node) => [node.id, node]));
    for (const edge of workflow.edges) {
      const source = nodes.get(edge.source);
      const target = nodes.get(edge.target);
      if (!source || !target) continue;
      const x1 = source.x + nodeWidth(source);
      const y1 = source.y + nodeAnchorY(source);
      const x2 = target.x;
      const y2 = target.y + nodeAnchorY(target);
      const bend = Math.max(70, Math.abs(x2 - x1) * 0.42);
      const direction = x2 >= x1 ? 1 : -1;
      const d = `M ${x1} ${y1} C ${x1 + bend * direction} ${y1}, ${x2 - bend * direction} ${y2}, ${x2} ${y2}`;
      const isSelected = selected.kind === 'edge' && selected.id === edge.id;
      const group = svgElement('g', {
        class: `workflow-edge-group${isSelected ? ' is-selected' : ''}`,
        'data-edge-id': edge.id,
      });
      const visible = svgElement('path', {
        d,
        class: 'workflow-edge',
        'marker-end': `url(#workflow-arrow${isSelected ? '-selected' : ''})`,
      });
      const hit = svgElement('path', {
        d, class: 'workflow-edge-hit', tabindex: '0', role: 'button',
        'aria-label': `Connection from ${nodeLabel(source, state)} to ${nodeLabel(target, state)}`,
      });
      const choose = (restoreFocus = false) => {
        selectItem('edge', edge.id);
        if (restoreFocus) restoreCanvasFocus('edge', edge.id);
      };
      hit.addEventListener('click', () => choose());
      hit.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(true); }
      });
      group.append(visible, hit);
      if (edge.outcome) {
        const text = svgElement('text', {
          x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) - 8, class: 'workflow-edge-label', 'text-anchor': 'middle',
        });
        text.textContent = edge.outcome;
        group.append(text);
      }
      svg.append(group);
    }
  }

  function attachNodeDrag(nodeElement, node, workflow, svg) {
    const handle = nodeElement.querySelector('.workflow-node-header');
    if (!handle || !canEdit) return;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('button')) return;
      event.preventDefault();
      selected = { kind: 'node', id: node.id };
      const working = deepClone(workflow);
      const moving = working.nodes.find((candidate) => candidate.id === node.id);
      const zoom = workflow.viewport?.zoom || 1;
      const start = { x: event.clientX, y: event.clientY, nodeX: moving.x, nodeY: moving.y };
      nodeElement.classList.add('is-dragging');
      document.body.classList.add('workflow-dragging');
      const onMove = (moveEvent) => {
        moving.x = clamp(snap(start.nodeX + (moveEvent.clientX - start.x) / zoom), 0, CANVAS_WIDTH - nodeWidth(node));
        moving.y = clamp(snap(start.nodeY + (moveEvent.clientY - start.y) / zoom), 0, CANVAS_HEIGHT - 150);
        nodeElement.style.left = `${moving.x}px`;
        nodeElement.style.top = `${moving.y}px`;
        drawEdges(svg, working);
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        document.body.classList.remove('workflow-dragging');
        const result = moveNode(workflow, node.id, { x: moving.x, y: moving.y });
        if (result.ok) acceptWorkflow(result.workflow, { inspector: true, controls: false });
        else renderCanvas();
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
    });
  }

  /**
   * The agent card's body blocks, in the order an operator reads them: which
   * harness runs it, which model family it draws on, how hard a tier it is
   * cleared for, what it is wired to, and the instruction it carries. Each block
   * is omitted when the field is empty — a card must not imply a binding the
   * saved graph does not have.
   */
  function agentCardSections(node) {
    const spec = node.kagentSpec || {};
    const out = [];
    const metaRow = (label, value, iconName) => el('div', { class: 'workflow-node-field' }, [
      el('span', { class: 'workflow-node-field-label' }, label),
      el('span', { class: 'workflow-node-pill' }, [iconName ? icon(iconName, { size: 12 }) : null, el('span', {}, value)]),
    ]);

    if (node.harness) out.push(metaRow('Harness', node.harness, node.harness === 'deepagent' ? 'deepagent' : 'code'));
    if (node.modelFamily) {
      const family = modelFamilyRecord(node.modelFamily);
      out.push(metaRow('Model family', family ? family.label : node.modelFamily, (family && family.icon) || 'byom'));
    }
    if (node.taskTier) {
      out.push(el('div', { class: 'workflow-node-field workflow-node-field--tiers' }, [
        el('span', { class: 'workflow-node-field-label' }, 'Task tier'),
        el('div', { class: 'workflow-node-tiers' }, designerModel.TASK_TIERS.map((tier) => el('span', {
          class: `workflow-node-tier${tier === node.taskTier ? ' is-active' : ''}`,
        }, tier))),
      ]));
    }

    const advanced = [
      (spec.tools || []).length ? `${spec.tools.length} tool${spec.tools.length === 1 ? '' : 's'}` : '',
      envRowsOf(node).length ? `${envRowsOf(node).length} env var${envRowsOf(node).length === 1 ? '' : 's'}` : '',
      (spec.egressPolicyRefs || []).length ? `${spec.egressPolicyRefs.length} egress polic${spec.egressPolicyRefs.length === 1 ? 'y' : 'ies'}` : '',
    ].filter(Boolean);
    if (advanced.length) {
      out.push(el('button', {
        type: 'button', class: 'workflow-node-advanced', disabled: !canEdit,
        'aria-label': `Open the advanced configuration for ${nodeLabel(node, state)}`,
      }, [icon('sliders', { size: 13 }), el('span', {}, 'Advanced config'), el('span', { class: 'workflow-node-advanced-count' }, advanced.join(', ')), icon('chevron', { size: 13 })]));
      out[out.length - 1].addEventListener('click', (event) => {
        event.stopPropagation();
        selectItem('node', node.id);
      });
    }

    const rows = nodeBindingRows(node);
    if (rows.length) {
      const shown = rows.slice(0, NODE_BINDING_ROWS_MAX);
      out.push(el('div', { class: 'workflow-node-bindings' }, [
        el('span', { class: 'workflow-node-field-label' }, 'Plugins & connectors'),
        ...shown.map((row) => el('div', { class: `workflow-node-binding workflow-node-binding--${row.kind}` }, [
          icon(row.icon, { size: 12 }),
          el('span', { class: 'workflow-node-binding-name' }, row.name),
          row.detail ? el('span', { class: 'workflow-node-binding-detail' }, row.detail) : null,
        ])),
        rows.length > shown.length ? el('span', { class: 'workflow-node-binding-more' }, `+${rows.length - shown.length} more`) : null,
      ]));
    }

    if (node.systemPrompt) {
      out.push(el('div', { class: 'workflow-node-prompt' }, [
        el('span', { class: 'workflow-node-field-label' }, 'System prompt'),
        el('p', { class: 'workflow-node-prompt-text', title: node.systemPrompt }, node.systemPrompt),
      ]));
    }
    return out;
  }

  function renderNode(node, workflow, summary, svg) {
    const standalone = summary.standaloneNodeIds.includes(node.id);
    const active = selected.kind === 'node' && selected.id === node.id;
    const inputPort = el('button', {
      type: 'button', class: 'workflow-port workflow-port--input',
      disabled: !canEdit || !connectSource || connectSource === node.id,
      'aria-label': connectSource ? `Connect selected node to ${nodeLabel(node, state)}` : `Input port for ${nodeLabel(node, state)}`,
      title: connectSource ? 'Complete connection' : 'Select another node output first',
    });
    inputPort.addEventListener('click', (event) => { event.stopPropagation(); finishConnection(node.id); });
    const outputPort = el('button', {
      type: 'button', class: 'workflow-port workflow-port--output', disabled: !canEdit,
      'aria-label': `Start connection from ${nodeLabel(node, state)}`,
      'aria-pressed': connectSource === node.id ? 'true' : 'false', title: 'Start connection',
    });
    outputPort.addEventListener('click', (event) => { event.stopPropagation(); beginConnection(node.id); });
    const egressRefs = (node.kagentSpec && node.kagentSpec.egressPolicyRefs) || [];
    const profile = node.kind === 'agent' ? findAgentProfile(node.refId, state) : null;
    const gateTitles = node.kind === 'gate' ? gateCriteriaTitles(node) : [];
    const article = el('article', {
      class: `workflow-node workflow-node--${node.kind}${active ? ' is-selected' : ''}${standalone ? ' is-standalone' : ''}${canEdit ? '' : ' is-readonly'}`,
      style: `left:${node.x}px;top:${node.y}px`, tabindex: '0', role: 'group',
      title: node.kind === 'gate' ? 'Double-click to review the assessment cards' : undefined,
      'aria-label': `${nodeLabel(node, state)}, ${nodeKindLabel(node, state)}${standalone ? ', standalone' : ''}`,
      dataset: {
        nodeId: node.id,
        nodeKind: node.kind,
        selected: String(active),
        standalone: String(standalone),
        readonly: String(!canEdit),
      },
    }, [
      inputPort,
      // A gate is a waypoint between two lanes, so it is drawn as the diamond
      // plus a caption that names what it scores; the full assessment lives in
      // the review dialog that a double-click opens.
      node.kind === 'gate' ? el('div', { class: 'workflow-node-header workflow-node-gate-diamond' }, [
        el('span', { class: 'workflow-node-gate-mark' }, '?'),
        el('span', { class: 'workflow-node-gate-ping' }),
      ]) : null,
      node.kind === 'gate' ? el('div', { class: 'workflow-node-gate' }, [
        el('span', { class: 'workflow-node-kind' }, nodeKindLabel(node, state)),
        el('strong', { class: 'workflow-node-title' }, nodeLabel(node, state)),
        el('div', { class: 'workflow-node-gate-criteria' }, gateTitles.length
          ? gateTitles.map((title) => el('span', {}, title))
          : [el('span', {}, 'No assessment cards yet')]),
        el('div', { class: 'workflow-node-gate-foot' }, [
          el('span', { class: 'workflow-node-status' }, nodeStatusChip(node, summary)),
          canEdit ? el('button', {
            type: 'button', class: 'workflow-node-configure', 'aria-label': `Configure the ${nodeLabel(node, state)} gate`,
          }, 'Click to configure') : null,
        ]),
      ]) : null,
      // Start and End bound the lane instead of doing work in it, so they render
      // as the compact marker pill: one row of icon, name and status.
      node.kind === 'gate' ? null : el('div', { class: `workflow-node-header${isMarkerNode(node) ? ' workflow-node-marker' : ''}` }, [
        el('span', { class: 'workflow-node-icon' }, icon(nodeIconName(node), { size: 16 })),
        el('div', { class: 'workflow-node-copy' }, [
          el('span', { class: 'workflow-node-kind' }, nodeKindLabel(node, state)),
          el('strong', { class: 'workflow-node-title' }, nodeLabel(node, state)),
        ]),
        el('span', { class: 'workflow-node-status' }, nodeStatusChip(node, summary)),
      ]),
      node.kind === 'gate' ? null : el('p', { class: `workflow-node-body${isMarkerNode(node) ? ' workflow-node-marker-body' : ''}` }, nodeDescription(node, state)),
      node.kind === 'agent' ? el('div', { class: 'workflow-node-spec' }, agentCardSections(node)) : null,
      // The graph refuses cycles, so a lane that returns to an earlier step
      // cannot be drawn as an edge. Where an approval gate names where rejected
      // work goes, that is the loopback — shown on the card, not left in a field
      // the canvas otherwise never reads.
      node.kind === 'approval' && String(node.rejectionHandling || '').trim()
        ? el('div', { class: 'workflow-node-return' }, [
          icon('history', { size: 12 }), el('span', {}, node.rejectionHandling),
        ])
        : null,
      isMarkerNode(node) ? null : el('footer', { class: 'workflow-node-footer' }, [
        node.kind === 'approval' ? el('span', {}, node.requiredRole || 'Human reviewer') : null,
        node.kind === 'gate' ? el('span', {}, gateBadge(node)) : null,
        node.kind === 'environment' ? el('span', {}, 'Execution context') : null,
        node.kind === 'agent' ? el('span', { class: 'workflow-node-runtime' }, agentRuntimeSummary(node)) : null,
        egressRefs.length ? el('span', { class: 'workflow-node-egress' }, [
          icon('external', { size: 12 }), egressRefs.slice(0, 2).join(', '),
          egressRefs.length > 2 ? ` +${egressRefs.length - 2}` : '',
        ]) : null,
        profile ? el('button', {
          type: 'button', class: 'workflow-node-profile', disabled: !canEdit,
          'aria-label': `Open the agent profile for ${nodeLabel(node, state)}`,
        }, [el('span', {}, 'Agent profile'), icon('external', { size: 12 })]) : null,
      ]),
      outputPort,
    ]);
    const configure = article.querySelector('.workflow-node-configure');
    if (configure) configure.addEventListener('click', (event) => { event.stopPropagation(); openGateReviewFor(node); });
    const profileButton = article.querySelector('.workflow-node-profile');
    if (profileButton) profileButton.addEventListener('click', (event) => { event.stopPropagation(); selectItem('agent-profile', node.refId); });
    article.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      selectItem('node', node.id);
    });
    if (node.kind === 'gate') {
      // A single click selects, like every other node; the review is a
      // deliberate second act, so it is double-click or the inspector button.
      article.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openGateReviewFor(node);
      });
    }
    article.addEventListener('keydown', (event) => {
      if (event.target !== article) return;
      const directions = { ArrowLeft: [-GRID_SIZE, 0], ArrowRight: [GRID_SIZE, 0], ArrowUp: [0, -GRID_SIZE], ArrowDown: [0, GRID_SIZE] };
      if (directions[event.key] && canEdit) {
        event.preventDefault();
        moveSelectedNode(node.id, ...directions[event.key]);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        selectItem('node', node.id);
        restoreCanvasFocus('node', node.id);
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
        event.preventDefault();
        selected = { kind: 'confirm-node-delete', id: node.id };
        renderInspector();
      }
    });
    attachNodeDrag(article, node, workflow, svg);
    return article;
  }

  function updateViewport(patch, { rerender = true } = {}) {
    const workflow = deepClone(currentWorkflow());
    workflow.viewport = { ...workflow.viewport, ...patch };
    acceptWorkflow(workflow, {
      canvas: rerender,
      inspector: false,
      controls: false,
      persist: canEdit,
    });
  }

  function renderCanvas() {
    if (!canvasHost) return;
    const workflow = currentWorkflow();
    if (!workflow) return;
    const summary = graphSummary(workflow);
    const zoom = clamp(workflow.viewport?.zoom || 1, MIN_ZOOM, MAX_ZOOM);
    const paletteToggle = el('button', { type: 'button', class: 'workflow-panel-toggle', 'aria-label': 'Open agent palette' }, [icon('menu', { size: 15 }), ' Agents']);
    paletteToggle.addEventListener('click', () => {
      if (!designer) return;
      designer.classList.remove('is-inspector-open');
      designer.classList.toggle('is-palette-open');
    });
    const inspectorToggle = el('button', { type: 'button', class: 'workflow-panel-toggle', 'aria-label': 'Open inspector' }, [icon('panel', { size: 15 }), ' Inspector']);
    inspectorToggle.addEventListener('click', () => {
      if (!designer) return;
      designer.classList.remove('is-palette-open');
      designer.classList.toggle('is-inspector-open');
    });
    const zoomOut = el('button', { type: 'button', class: 'workflow-icon-button', 'aria-label': 'Zoom out', disabled: zoom <= MIN_ZOOM }, el('span', { 'aria-hidden': 'true' }, '−'));
    zoomOut.addEventListener('click', () => updateViewport({ zoom: clamp(zoom - ZOOM_STEP, MIN_ZOOM, MAX_ZOOM) }));
    const zoomIn = el('button', { type: 'button', class: 'workflow-icon-button', 'aria-label': 'Zoom in', disabled: zoom >= MAX_ZOOM }, el('span', { 'aria-hidden': 'true' }, '+'));
    zoomIn.addEventListener('click', () => updateViewport({ zoom: clamp(zoom + ZOOM_STEP, MIN_ZOOM, MAX_ZOOM) }));
    const fit = el('button', { type: 'button' }, 'Fit');
    const viewport = el('div', {
      class: 'workflow-canvas-viewport', tabindex: '0',
      'aria-label': `${workflow.name} workflow canvas. Use arrow keys on a focused node to move it.`,
    });
    fit.addEventListener('click', () => {
      const nextZoom = clamp(Math.min((viewport.clientWidth - 36) / CANVAS_WIDTH, (viewport.clientHeight - 36) / CANVAS_HEIGHT), MIN_ZOOM, 1);
      updateViewport({ zoom: nextZoom, x: 0, y: 0 });
    });
    const cancelConnection = el('button', { type: 'button', hidden: !connectSource }, 'Cancel connection');
    cancelConnection.addEventListener('click', () => { connectSource = ''; renderCanvas(); renderInspector(); });
    const toolbar = el('div', { class: 'workflow-canvas-toolbar' }, [
      el('div', { class: 'workflow-canvas-tools-start' }, [paletteToggle, el('span', { class: 'workflow-canvas-summary' }, `${summary.componentCount} ${summary.componentCount === 1 ? 'lane' : 'lanes'} · ${summary.standaloneNodeIds.length} standalone`), cancelConnection]),
      el('div', { class: 'workflow-zoom' }, [zoomOut, el('output', { class: 'workflow-zoom-output', 'aria-label': 'Canvas zoom' }, `${Math.round(zoom * 100)}%`), zoomIn, fit, inspectorToggle]),
    ]);
    const stage = el('div', { class: 'workflow-canvas-stage', style: `width:${CANVAS_WIDTH * zoom}px;height:${CANVAS_HEIGHT * zoom}px` });
    const canvas = el('div', {
      class: 'workflow-canvas', style: `width:${CANVAS_WIDTH}px;height:${CANVAS_HEIGHT}px;transform:scale(${zoom})`,
      dataset: { workflowCanvas: 'true' },
    });
    const svg = svgElement('svg', {
      class: 'workflow-edge-layer', width: CANVAS_WIDTH, height: CANVAS_HEIGHT, viewBox: `0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}`,
      'aria-label': 'Workflow connections', role: 'group',
    });
    drawEdges(svg, workflow);
    canvas.append(svg, ...workflow.nodes.map((node) => renderNode(node, workflow, summary, svg)));
    stage.append(canvas);
    viewport.append(stage);
    viewport.addEventListener('dragover', (event) => {
      if (!canEdit) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    viewport.addEventListener('drop', (event) => {
      if (!canEdit || !event.dataTransfer) return;
      event.preventDefault();
      try {
        const payload = JSON.parse(event.dataTransfer.getData('application/x-ai-fleet-workflow-node'));
        const rect = canvas.getBoundingClientRect();
        addNodeFromPalette(payload.kind, payload.refId, {
          x: clamp(snap((event.clientX - rect.left) / zoom - NODE_WIDTH / 2), 0, CANVAS_WIDTH - NODE_WIDTH),
          y: clamp(snap((event.clientY - rect.top) / zoom - NODE_ANCHOR_Y), 0, CANVAS_HEIGHT - 150),
        });
      } catch (_) {
        toast('That palette item could not be added.', 'err');
      }
    });
    let pan = null;
    viewport.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('.workflow-node, .workflow-edge-hit, button')) return;
      pan = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop };
      viewport.classList.add('is-panning');
      const onMove = (moveEvent) => {
        viewport.scrollLeft = pan.left - (moveEvent.clientX - pan.x);
        viewport.scrollTop = pan.top - (moveEvent.clientY - pan.y);
      };
      const onUp = () => {
        viewport.classList.remove('is-panning');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
    });
    const renderedWorkflowId = workflow.id;
    viewport.addEventListener('scroll', () => {
      if (scrollTimer) window.clearTimeout(scrollTimer);
      pendingViewportSave = {
        workflowId: renderedWorkflowId,
        x: viewport.scrollLeft,
        y: viewport.scrollTop,
      };
      scrollTimer = window.setTimeout(() => persistPendingViewport(), 180);
    }, { passive: true });
    clear(canvasHost).append(toolbar, viewport);
    window.requestAnimationFrame(() => {
      viewport.scrollLeft = Number(workflow.viewport?.x) || 0;
      viewport.scrollTop = Number(workflow.viewport?.y) || 0;
    });
  }

  function inspectorHeader(title, subtitle = '') {
    const close = el('button', { type: 'button', class: 'workflow-icon-button workflow-panel-close', 'aria-label': 'Close inspector' }, icon('close', { size: 15 }));
    close.addEventListener('click', () => designer?.classList.remove('is-inspector-open'));
    return el('div', { class: 'workflow-panel-header' }, [
      el('div', {}, [el('strong', {}, title), subtitle ? el('small', {}, subtitle) : null]),
      close,
    ]);
  }

  function inlineConfirm({ title, body, confirmLabel, danger = true, onConfirm, onCancel }) {
    const confirm = el('button', { type: 'button', class: danger ? 'danger' : 'primary' }, confirmLabel);
    confirm.addEventListener('click', onConfirm);
    const cancel = el('button', { type: 'button' }, 'Cancel');
    cancel.addEventListener('click', onCancel);
    return el('section', { class: `workflow-inline-confirm${danger ? ' workflow-inline-confirm--danger' : ''}`, role: 'alert' }, [
      el('strong', {}, title), el('p', {}, body), el('div', { class: 'workflow-inline-confirm-actions' }, [cancel, confirm]),
    ]);
  }

  function workflowInspector(workflow) {
    const name = textInput(workflow.name, { name: 'workflow-name', maxlength: '100', disabled: !canEdit });
    const description = textArea(workflow.description, { name: 'workflow-description', maxlength: '600', rows: '4', disabled: !canEdit });
    name.addEventListener('input', () => {
      const next = { ...deepClone(currentWorkflow()), name: name.value };
      acceptWorkflow(next, { canvas: false, inspector: false });
      renderWorkflowOptions();
    });
    description.addEventListener('input', () => acceptWorkflow(
      { ...deepClone(currentWorkflow()), description: description.value },
      { canvas: false, inspector: false, controls: false },
    ));
    const deleteButton = el('button', { type: 'button', class: 'danger', disabled: !canEdit || state.workflows.length < 2 }, 'Delete workflow');
    deleteButton.addEventListener('click', () => { selected = { kind: 'confirm-workflow-delete', id: workflow.id }; renderInspector(); });
    return [
      inspectorHeader('Workflow', workflow.exampleId ? 'Seeded ADLC example' : 'Organization draft'),
      el('div', { class: 'workflow-panel-body' }, [
        field('Name', name),
        field('Description', description),
        el('section', { class: 'workflow-inspector-section' }, [
          el('h3', {}, 'Graph rules'),
          el('p', { class: 'muted' }, 'Multiple roots and disconnected lanes are valid. Connections must remain acyclic.'),
        ]),
        kagentReadinessSection(workflow),
        deleteButton,
      ]),
    ];
  }

  const PREFLIGHT_LEVELS = ['error', 'warning', 'info'];
  const PREFLIGHT_LABELS = {
    error: 'Blocks the publish',
    warning: 'Will publish, worth reading',
    info: 'Notes',
  };

  /**
   * One rendered object against the binding row. The two hash sources are the same
   * `nodeFingerprint` materialize skips a node on, so this is the cluster's own
   * answer to "would this write change anything" — and without a hash on one side it
   * says only that the name exists, rather than guessing that it is current.
   */
  function placementState(row) {
    const held = (sync.context().crs || []).find((item) => item && item.name === row.name);
    if (!held) return { key: 'absent', label: 'not created' };
    if (!row.hash || !held.hash) return { key: 'held', label: 'created' };
    return row.hash === held.hash
      ? { key: 'same', label: 'unchanged' }
      : { key: 'drift', label: 'changed since' };
  }

  function preflightReport(rawReport) {
    // A body that is not a report — a route that answered with an object the
    // gateway never returns — is shown as a failure rather than thrown over,
    // because the panel sits in an inspector the operator still needs to use.
    const report = rawReport && Array.isArray(rawReport.issues) && Array.isArray(rawReport.wouldWrite) ? rawReport : null;
    if (!report) {
      return el('p', { class: 'workflow-preflight-verdict workflow-preflight-verdict--error' }, 'The check answered without a report.');
    }
    const crs = report.wouldWrite.length;
    const blockers = report.issues.filter((issue) => issue.level === 'error');
    const rows = (level) => report.issues.filter((issue) => issue.level === level);
    const engines = report.harnessEngines || [];
    const pool = report.workerPool || {};
    const body = el('div', { class: 'workflow-preflight-report', dataset: { verdict: report.ok ? 'ready' : 'blocked' } }, [
      el('p', { class: 'workflow-preflight-verdict' }, [
        icon(report.ok ? 'check' : 'alert', { size: 14 }),
        report.ok
          ? `Ready to materialize ${crs} object${crs === 1 ? '' : 's'} in ${report.namespace}.`
          : `${blockers.length} thing${blockers.length === 1 ? '' : 's'} must be fixed before this lane runs.`,
      ]),
      el('p', { class: 'muted workflow-preflight-crd' }, report.crds && report.crds.read
        ? `api.kagent.dev serving ${(report.crds.served || []).join(', ') || 'nothing'} · CRs written as ${report.crds.expected}`
        : 'The cluster was not read, so no name below is confirmed to exist.'),
      ...PREFLIGHT_LEVELS.filter((level) => rows(level).length).map((level) => el('div', { class: `workflow-preflight-group workflow-preflight-group--${level}` }, [
        el('h4', {}, PREFLIGHT_LABELS[level]),
        el('ul', {}, rows(level).map((issue) => el('li', {}, [
          el('code', {}, issue.code),
          ' ',
          issue.message,
          issue.node ? el('small', { class: 'muted' }, ` · ${issue.node}`) : null,
        ]))),
      ])),
      // The object list is the part an operator pastes into a review: it says the
      // names that will exist, not that "something was created".
      el('details', { class: 'workflow-preflight-crs' }, [
        el('summary', {}, `${crs} kagent object${crs === 1 ? '' : 's'} in ${report.namespace}`),
        el('table', {}, [
          el('thead', {}, el('tr', {}, [
            el('th', {}, 'Kind'), el('th', {}, 'Name'), el('th', {}, 'Step'), el('th', {}, 'In the namespace'),
          ])),
          el('tbody', {}, report.wouldWrite.map((row) => el('tr', {}, [
            el('td', {}, row.kind),
            el('td', {}, el('code', {}, row.name)),
            el('td', {}, row.node || '—'),
            el('td', { dataset: { state: placementState(row).key } }, placementState(row).label),
          ]))),
        ]),
      ]),
      engines.length ? el('p', { class: 'muted' }, [
        'Engines: ',
        engines.map((row) => `${row.harness}→${row.engine}${row.mapped ? '' : ' (fallback)'}`).join(', '),
        ` · WorkerPool ${pool.name || 'default'}${pool.known === false ? ' (missing)' : ''}`,
      ]) : null,
    ]);
    return body;
  }

  /**
   * The lane as the namespace holds it, from the project's binding row. Deliberately
   * apart from the preflight table: preflight is what this canvas *would* write, this
   * is what a finalise *did* write, and the two differ the moment someone edits a
   * card without re-running it. Saying so here is what keeps "published" from reading
   * as "up to date".
   */
  function placementReport(workflow) {
    const rows = (sync.context().crs || []).filter((row) => row && row.name);
    const where = sync.context().namespace || 'the kagent namespace';
    if (!rows.length) {
      return el('p', { class: 'workflow-placement workflow-placement--none' },
        `Nothing has been created in ${where} for this project yet. Preflight renders the objects; finalise writes them.`);
    }
    const when = sync.context().materializedAt;
    return el('div', { class: 'workflow-placement' }, [
      el('p', { class: 'workflow-placement-title' }, [
        icon('check', { size: 14 }),
        `${rows.length} object${rows.length === 1 ? '' : 's'} in ${where}${when ? ` · ${when.slice(0, 10)}` : ''}`,
      ]),
      el('table', {}, [
        el('thead', {}, el('tr', {}, [el('th', {}, 'Kind'), el('th', {}, 'Name'), el('th', {}, 'Step')])),
        el('tbody', {}, rows.map((row) => el('tr', {}, [
          el('td', {}, String(row.kind || 'agent')),
          el('td', {}, el('code', {}, row.name)),
          el('td', {}, row.node || '—'),
        ]))),
      ]),
      el('p', { class: 'muted' }, 'These are the objects a finalise wrote. Editing a card here changes the design, not the namespace, until finalise runs again.'),
    ]);
  }

  /** What one `POST /:id/materialize` did, in the same terms the operator drew. */
  function materializeReport(outcome) {
    const applied = (outcome && outcome.applied) || [];
    const skipped = (outcome && outcome.skipped) || [];
    const warnings = (outcome && outcome.warnings) || [];
    return el('div', { class: 'workflow-preflight-report', dataset: { verdict: warnings.length ? 'blocked' : 'ready' } }, [
      el('p', { class: 'workflow-preflight-verdict' }, [
        icon('check', { size: 14 }),
        `${applied.filter((row) => row.created).length} created · ${applied.filter((row) => !row.created).length} updated`
        + `${skipped.length ? ` · ${skipped.length} unchanged` : ''} in ${outcome.namespace || 'the kagent namespace'}`,
      ]),
      applied.length ? el('ul', { class: 'workflow-placement-lines' }, applied.map((row) => el('li', {}, [
        el('code', {}, `${row.kind || 'agent'}/${row.name}`),
        row.node ? ` · ${row.node}` : '',
      ]))) : null,
      warnings.length ? el('ul', { class: 'workflow-placement-lines' }, warnings.map((row) => el('li', {}, `${row.message}${row.node ? ` · ${row.node}` : ''}`))) : null,
    ]);
  }

  /**
   * The lane-level answer to "will this run?". Preflight is a read: it renders the
   * CRs and checks every name they reference against the namespace, and changes
   * nothing, so it is offered on a locked project too — the read-only default
   * project is exactly the caller that needs to know which Harness is missing.
   *
   * It saves first because the gateway preflights the STORED graph, not this
   * canvas; a report on an unsaved draft would describe a lane nobody wrote down.
   *
   * Finalise is the write that read describes. Like publish it is gated on the ROLE
   * rather than the graph's editability, because placing a lane changes no graph.
   */
  function kagentReadinessSection(workflow) {
    const host = el('div', { class: 'workflow-preflight-result', role: 'status' }, '');
    const placement = el('div', {}, placementReport(workflow));
    const button = el('button', { type: 'button', class: 'btn' }, 'Check against the cluster (preflight)');
    button.addEventListener('click', async () => {
      button.disabled = true;
      clear(host).append(el('p', { class: 'muted' }, 'Saving the draft, then reading the namespace…'));
      try {
        await saveNow();
        const report = await api.preflightWorkflow(workflow.id);
        clear(host).append(preflightReport(report));
      } catch (error) {
        clear(host).append(el('p', { class: 'workflow-preflight-verdict workflow-preflight-verdict--error' }, `The check failed: ${(error && error.message) || 'no response'}`));
      } finally {
        // Re-armed unconditionally: on a read-only lane the save is refused by
        // design, and preflight is precisely the check that lane still needs.
        button.disabled = false;
      }
    });
    const live = currentWorkflow().nodes.some((node) => node.backend === 'kagent');
    const finalise = el('button', {
      type: 'button', class: 'btn primary', disabled: !orgCanEdit,
      title: live
        ? 'Render this lane and create its objects in the kagent namespace'
        : 'No kagent-backed step is on this lane, so this would create nothing',
    }, 'Finalise & create in kagent');
    finalise.addEventListener('click', () => {
      finalise.disabled = true;
      clear(host).append(el('p', { class: 'muted' }, 'Saving the graph, then creating the objects…'));
      (async () => {
        try {
          await saveNow();
          const outcome = await api.materializeWorkflow(workflow.id, {});
          sync.recordMaterialized(outcome.binding);
          clear(placement).append(placementReport(workflow));
          clear(host).append(materializeReport(outcome));
          toast(`Finalised ${workflow.name} in ${outcome.namespace || 'kagent'}.`, 'ok');
        } catch (error) {
          clear(host).append(el('p', {
            class: 'workflow-preflight-verdict workflow-preflight-verdict--error',
          }, `Nothing was created: ${(error && error.message) || 'the control plane did not answer'}`));
        } finally {
          finalise.disabled = !orgCanEdit;
        }
      })();
    });
    return el('section', { class: 'workflow-inspector-section' }, [
      el('h3', {}, 'kagent readiness'),
      el('p', { class: 'muted' }, 'Renders this lane as the CRs materialize would write, and reports which referenced objects the namespace does not have. Nothing is created.'),
      el('div', { class: 'workflow-preflight-actions' }, [button, finalise]),
      host,
      placement,
    ]);
  }

  /**
   * Runtime binding for an agent node. These live on the NODE rather than the
   * profile because one curated agent can run on either backend, and a publish
   * reads exactly these four names. The env editor appears only under kagent
   * because a substrate run ignores those bindings — but the state keeps
   * `kagentSpec` when the backend changes, so switching over to compare patterns
   * and back does not quietly delete a teammate's harness configuration.
   */
  function agentRuntimeSection(node) {
    const live = () => (currentWorkflow().nodes.find((candidate) => candidate.id === node.id) || node);
    const patch = (next, { redraw = false } = {}) => updateSelectedNode(next, { redrawInspector: redraw });
    const patchEnv = (rows) => {
      const spec = { ...deepClone(live().kagentSpec || {}), env: rows };
      patch({ kagentSpec: spec });
    };

    const segmented = el('div', { class: 'workflow-segmented', role: 'group', 'aria-label': 'Execution backend' });
    for (const value of designerModel.WORKFLOW_NODE_BACKENDS) {
      const button = el('button', {
        type: 'button',
        disabled: !canEdit,
        'aria-pressed': String(value === (node.backend || 'substrate')),
      }, value === 'kagent' ? 'Kagent (in-cluster CRDs)' : 'Substrate (sandbox actors)');
      button.addEventListener('click', () => {
        if (!canEdit || value === live().backend) return;
        patch({ backend: value }, { redraw: true });
      });
      segmented.append(button);
    }

    const choice = (label, values, current, key, emptyLabel, { redraw = false, thenFocus = '' } = {}) => {
      const items = values.map((item) => (typeof item === 'string' ? { value: item, label: item, source: 'platform' } : item));
      const select = el('select', { name: `workflow-choice-${key}`, disabled: !canEdit, dataset: { choice: key } }, [
        ...(emptyLabel ? [option('', emptyLabel, !current)] : []),
        ...items.map((item) => option(
          item.value,
          item.source === 'cluster' ? `${item.label} · in the namespace` : item.label,
          item.value === current,
        )),
      ]);
      select.addEventListener('change', () => {
        patch({ [key]: select.value }, { redraw });
        // A redraw replaces the inspector, so focus would land on the body and
        // a keyboard operator would have to tab back through the whole panel to
        // reach the dependent field this choice just made possible.
        if (redraw && thenFocus) {
          inspectorHost.querySelector(`select[data-choice="${thenFocus}"]`)?.focus();
        }
      });
      return field(label, select);
    };

    // Env rows commit on `change`, not on every keystroke. The editor keeps the
    // list it has already written rather than re-reading the node, because the
    // save normalizes asynchronously: a row checked against state immediately
    // after a write reads as "not saved", and the next write then sends the same
    // name twice — and the model keeps the first entry, so the value the user
    // just typed would be dropped. `normalizeKagentSpec` is the same function
    // the save path runs, so the editor's list and the saved list cannot diverge.
    const rows = el('div', { class: 'workflow-env-rows' });
    const dropped = el('p', { class: 'workflow-env-dropped', role: 'status' }, '');
    const envCountNote = el('small', { class: 'muted' }, '');
    const accepted = (next) => (designerModel.normalizeKagentSpec({ env: next }).spec || {}).env || [];
    let envDraft = accepted(envRowsOf(live()));

    const envRow = (row) => {
      const name = textInput(row.name, {
        name: 'workflow-env-name', maxlength: '128', placeholder: 'NAME', disabled: !canEdit, 'aria-label': 'Environment variable name',
      });
      const value = textInput(row.value, {
        name: 'workflow-env-value', maxlength: '2048', placeholder: 'literal value', disabled: !canEdit, 'aria-label': `Value for ${row.name}`,
      });
      const commit = () => {
        const index = envDraft.findIndex((item) => item.name === name.dataset.committed);
        if (index < 0) return renderRows();
        const next = [...envDraft];
        next[index] = { name: name.value.trim(), value: value.value };
        writeEnv(next);
        renderRows();
      };
      name.dataset.committed = row.name;
      name.addEventListener('change', commit);
      value.addEventListener('change', commit);
      const remove = el('button', {
        type: 'button', class: 'workflow-icon-button', disabled: !canEdit,
        'aria-label': `Remove ${row.name}`,
      }, icon('close', { size: 13 }));
      remove.addEventListener('click', () => {
        writeEnv(envDraft.filter((item) => item.name !== name.dataset.committed));
        renderRows();
      });
      return el('div', { class: 'workflow-env-row' }, [name, value, remove]);
    };

    // The row you are adding to is a fixed element with its own commit, not a
    // `change` handler: a name change and a value change are two separate blurs,
    // and committing on the first would clear the row before the value is typed
    // while committing on the second would send a nameless row the model drops.
    const scratchName = textInput('', {
      name: 'workflow-scratch-name', maxlength: '128', placeholder: 'NAME', disabled: !canEdit, 'aria-label': 'New environment variable name',
    });
    const scratchValue = textInput('', {
      name: 'workflow-scratch-value', maxlength: '2048', placeholder: 'literal value', disabled: !canEdit, 'aria-label': 'New environment variable value',
    });
    const addVar = el('button', {
      type: 'button', class: 'workflow-env-add', disabled: !canEdit,
    }, 'Add variable');
    const scratch = el('div', { class: 'workflow-env-row workflow-env-row--new' }, [
      scratchName, scratchValue, addVar,
    ]);
    rows.append(scratch);
    const commitScratch = () => {
      const updated = { name: scratchName.value.trim(), value: scratchValue.value };
      addVar.blur();
      if (!updated.name) return;
      writeEnv([...envDraft, updated]);
      const saved = envDraft.find((item) => item.name === updated.name);
      if (!saved) {
        dropped.textContent = `"${updated.name}" was not saved: the name or the value reads like a credential, or the name is not a valid environment variable. Keys belong in a ModelConfig apiKeySecret or a RemoteMCPServer header reference.`;
      } else if (saved.value !== updated.value) {
        dropped.textContent = `"${updated.name}" already has a value. Edit that row instead of adding a second one.`;
      } else {
        scratchName.value = '';
        scratchValue.value = '';
        dropped.textContent = '';
      }
      renderRows();
    };
    addVar.addEventListener('click', commitScratch);
    for (const input of [scratchName, scratchValue]) {
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        commitScratch();
      });
    }

    const writeEnv = (next) => {
      envDraft = accepted(next);
      patchEnv(envDraft);
    };

    function renderRows() {
      const onScreen = Array.from(rows.children).filter((child) => child !== scratch);
      const agrees = onScreen.length === envDraft.length
        && onScreen.every((row, i) => row.children[0].value.trim() === envDraft[i].name);
      if (agrees) {
        // Only values moved: patch them in place so the caret stays where the
        // user put it. A row the model rewrote (truncated or refused) is the
        // only input this touches.
        onScreen.forEach((row, i) => {
          if (row.children[1].value !== envDraft[i].value) row.children[1].value = envDraft[i].value;
          row.children[0].dataset.committed = envDraft[i].name;
        });
      } else {
        // Rebuilt around the scratch row rather than into it: replacing the
        // container's children would detach the input being typed into.
        onScreen.forEach((row) => row.remove());
        for (const row of envDraft.map(envRow)) rows.insertBefore(row, scratch);
      }
      scratch.hidden = !canEdit || envDraft.length >= designerModel.KAGENT_ENV_MAX;
      envCountNote.textContent = `${envDraft.length} of ${designerModel.KAGENT_ENV_MAX} variables. PLUGIN_ROOT and PLUGIN_DATA are reserved by the runtime; a name that reads like a credential is refused.`;
    }
    renderRows();

    const caps = capabilities.peek(organization?.id);
    if (organization && !caps) {
      capabilities.load(organization?.id).then((value) => {
        // A refusal is not a redraw: it changes one sentence, and the section
        // already says it. Redrawing on every refusal would replace the
        // inspector while the operator is typing into it.
        if (!value.enabled) return;
        if (selected.kind !== 'node' || selected.id !== node.id) return;
        // The read answers when the cluster feels like it, not when the operator
        // is done typing, and this redraw replaces the whole inspector: never
        // pull the field out from under the caret for a list of names.
        const active = document.activeElement;
        if (active && active.closest && active.closest('.workflow-env-rows')) return;
        renderInspector();
      });
    }
    const reread = el('button', { type: 'button', class: 'workflow-caps-reread' }, 'Read the cluster again');
    reread.addEventListener('click', () => {
      reread.disabled = true;
      capabilities.load(organization?.id, { force: true }).finally(() => {
        reread.disabled = false;
        if (selected.kind === 'node' && selected.id === node.id) renderInspector();
      });
    });

    // The global component catalog and the LLM preset list populate the
    // Harness / family / model dropdowns. First read is session-wide; when it
    // answers, redraw this inspector once so the choices appear.
    const catalog = globalComponents.peek();
    if (!catalog) {
      globalComponents.load().then(() => {
        if (selected.kind !== 'node' || selected.id !== node.id) return;
        const active = document.activeElement;
        if (active && active.closest && active.closest('.workflow-env-rows')) return;
        renderInspector();
      });
    }
    const presets = peekLlmPresets();
    if (!presets) {
      loadLlmPresets().then(() => {
        if (selected.kind !== 'node' || selected.id !== node.id) return;
        const active = document.activeElement;
        if (active && active.closest && active.closest('.workflow-env-rows')) return;
        renderInspector();
      });
    }

    const specOf = () => {
      const spec = live().kagentSpec;
      return spec && typeof spec === 'object' ? spec : {};
    };
    const patchSpec = (changes) => patch({ kagentSpec: { ...deepClone(specOf()), ...changes } });
    const boundServers = () => (Array.isArray(specOf().tools) ? specOf().tools : [])
      .filter((tool) => tool && tool.kind === 'mcp').map((tool) => tool.server);

    const modelConfig = el('select', { name: 'node-model-config', disabled: !canEdit }, [
      option('', workflowCaps.modelConfigEmptyLabel(caps), !specOf().modelConfig),
      ...workflowCaps.modelConfigChoices(caps)
        .map((item) => option(item.value, item.value, specOf().modelConfig && specOf().modelConfig.name === item.value)),
    ]);
    modelConfig.addEventListener('change', () => patchSpec({ modelConfig: modelConfig.value ? { name: modelConfig.value } : null }));

    const mcpList = el('div', { class: 'workflow-check-list' });
    const mcpChoices = workflowCaps.mcpChoices(caps);
    for (const item of mcpChoices) {
      const box = el('input', { name: 'workflow-mcp-binding', type: 'checkbox', disabled: !canEdit });
      box.checked = boundServers().includes(item.value);
      box.addEventListener('change', () => {
        const kept = (Array.isArray(specOf().tools) ? specOf().tools : [])
          .filter((tool) => !(tool && tool.kind === 'mcp' && tool.server === item.value));
        patchSpec({ tools: box.checked ? [...kept, { kind: 'mcp', server: item.value, tools: [] }] : kept });
      });
      mcpList.append(el('label', { class: 'workflow-check' }, [box, el('span', {}, item.value)]));
    }
    if (!mcpChoices.length) {
      mcpList.append(el('p', { class: 'muted' }, caps && caps.enabled
        ? 'This namespace has no RemoteMCPServer, so an MCP binding has nothing to point at.'
        : 'Server names appear once the namespace has been read.'));
    }

    // An EgressPolicy is a reference the Agent CR carries without creating, so a
    // name that is not in the namespace is a policy that silently never applies —
    // the one failure mode the cluster does not report back as an error.
    const egressList = el('div', { class: 'workflow-check-list' });
    const egressChoices = workflowCaps.egressPolicyChoices(caps);
    const boundPolicies = () => (Array.isArray(specOf().egressPolicyRefs) ? specOf().egressPolicyRefs : []);
    for (const item of egressChoices) {
      const box = el('input', { name: 'workflow-egress-policy', type: 'checkbox', disabled: !canEdit });
      box.checked = boundPolicies().includes(item.value);
      box.addEventListener('change', () => patchSpec({
        egressPolicyRefs: box.checked ? [...boundPolicies(), item.value] : boundPolicies().filter((name) => name !== item.value),
      }));
      egressList.append(el('label', { class: 'workflow-check' }, [box, el('span', {}, item.value)]));
    }
    if (!egressChoices.length) {
      egressList.append(el('p', { class: 'muted' }, caps && caps.enabled
        ? 'This namespace has no EgressPolicy, so the Agent runs on the cluster default.'
        : 'Policy names appear once the namespace has been read.'));
    }

    const publishResult = el('div', { class: 'workflow-publish-result', role: 'status' }, '');
    // Publishing is gated on the ROLE, not the graph's editability: the locked default
    // project still has to place its Agents, and the gateway keeps that path open for
    // exactly the same reason (rendering a runtime changes no graph).
    const publishButton = el('button', {
      type: 'button', class: 'btn primary', disabled: !orgCanEdit,
      title: node.backend === 'kagent'
        ? 'Render this node as an Agent CR in the kagent namespace'
        : 'Publish the profile behind this node as a substrate actor',
    }, node.backend === 'kagent' ? 'Publish this node to kagent' : 'Publish this profile to substrate');
    publishButton.addEventListener('click', () => {
      publishButton.disabled = true;
      publishResult.textContent = 'Saving the graph, then rendering…';
      publishNode(node, currentWorkflow().id, publishResult).finally(() => {
        publishButton.disabled = !orgCanEdit;
      });
    });

    const packSourceKey = (source) => {
      if (!source || typeof source !== 'object') return '';
      if (source.oci) return `oci:${source.oci}`;
      if (source.git) return `git:${source.git.url}@${source.git.commit}`;
      if (source.bucket && source.bucket.s3) return `s3:${source.bucket.s3.key}`;
      return '';
    };
    const boundPlugins = () => (Array.isArray(specOf().plugins) ? specOf().plugins : []);
    const boundSkills = () => (Array.isArray(specOf().skills) ? specOf().skills : []);
    const pluginList = el('div', { class: 'workflow-check-list' });
    const skillList = el('div', { class: 'workflow-check-list' });
    for (const record of (catalog && catalog.ok ? catalog.plugins : [])) {
      const key = packSourceKey(record.source);
      const box = el('input', { name: 'workflow-plugin-binding', type: 'checkbox', disabled: !canEdit || !key });
      box.checked = Boolean(key) && boundPlugins().some((entry) => packSourceKey(entry.source) === key);
      box.addEventListener('change', () => {
        const kept = boundPlugins().filter((entry) => packSourceKey(entry.source) !== key);
        const entry = {
          source: record.source,
          ...(Array.isArray(record.skills) && record.skills.length ? { skills: record.skills } : {}),
          ...(record.promptAppend ? { promptAppend: record.promptAppend } : {}),
        };
        patchSpec({ plugins: box.checked ? [...kept, entry] : kept });
      });
      pluginList.append(el('label', { class: 'workflow-check' }, [
        box,
        el('span', {}, record.label || record.id),
        el('small', { class: 'muted' }, key
          ? `${record.version || 'unversioned'} · ${(record.skills || []).length} skills`
          : 'not published yet'),
      ]));
    }
    for (const record of (catalog && catalog.ok ? catalog.skills : [])) {
      const key = packSourceKey(record.source);
      const box = el('input', { name: 'workflow-skill-binding', type: 'checkbox', disabled: !canEdit || !key });
      box.checked = boundSkills().some((entry) => entry && entry.name === record.id);
      box.addEventListener('change', () => {
        const kept = boundSkills().filter((entry) => !(entry && entry.name === record.id));
        const entry = {
          name: record.id,
          source: { ...record.source, ...(record.path ? { path: record.path } : {}) },
          ...(record.promptAppend ? { promptAppend: record.promptAppend } : {}),
        };
        patchSpec({ skills: box.checked ? [...kept, entry] : kept });
      });
      skillList.append(el('label', { class: 'workflow-check' }, [
        box,
        el('span', {}, record.label || record.id),
        el('small', { class: 'muted' }, key ? String(record.version || '') : 'not published yet'),
      ]));
    }
    if (!catalog) {
      pluginList.append(el('p', { class: 'muted' }, 'Reading the global component catalog…'));
    } else if (!catalog.ok) {
      pluginList.append(el('p', { class: 'muted' }, `The global catalog could not be read (${catalog.error || 'no response'}).`));
    } else if (!catalog.plugins.length) {
      pluginList.append(el('p', { class: 'muted' }, 'The platform has published no plugin bundles yet.'));
    }
    if (!catalog) {
      skillList.append(el('p', { class: 'muted' }, 'Reading the global component catalog…'));
    } else if (catalog.ok && !catalog.skills.length) {
      skillList.append(el('p', { class: 'muted' }, 'The platform has published no skill bundles yet.'));
    }

    // The family list is served data (registry/model-families.json), so an
    // unread catalog means an empty dropdown — not a browser-side guess.
    const families = (catalog && catalog.ok && catalog.modelFamilies) || [];
    const sections = [
      el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, 'Runtime binding'),
        field('Execution backend', segmented),
        choice('Harness', workflowCaps.harnessChoices(caps, designerModel.HARNESS_OPTIONS, catalog && catalog.ok ? catalog.harnesses : []), node.harness, 'harness', 'Platform default'),
        // The Model list is filtered by this family, and `patch()` does not redraw
        // on its own — without the redraw the operator picks a family and the
        // Model field keeps showing nothing.
        choice('Model family', workflowCaps.modelFamilyChoices(families, node.modelFamily), node.modelFamily, 'modelFamily', 'Inherit from the profile', { redraw: true, thenFocus: 'model' }),
        choice('Model', workflowCaps.modelChoices(presets || [], node.modelFamily, families), node.model, 'model', 'Inherit from the profile'),
        // An empty family dropdown is otherwise indistinguishable from a
        // deployment that really lists no families, and the refused read is
        // remembered for the session — so say so, and offer the way back.
        catalog && !catalog.ok ? el('p', { class: 'muted' }, [
          `The model catalog could not be read (${catalog.error || 'no response'}), so only the value this node already holds is shown.`,
          ' ',
          el('button', {
            type: 'button', class: 'workflow-caps-reread',
            onClick: (event) => {
              event.target.disabled = true;
              globalComponents.forget();
              globalComponents.load().then(() => {
                if (selected.kind === 'node' && selected.id === node.id) renderInspector();
              });
            },
          }, 'Read the catalog again'),
        ]) : null,
        choice('Task tier', designerModel.TASK_TIERS, node.taskTier || 'medium', 'taskTier', ''),
        el('p', { class: 'muted' }, 'Harness and model names come from the platform runtime images and the global model catalog. A kagent publish renders from this node; Substrate runs the curated profile as an actor, so its kagent bindings are ignored.'),
        // Not field(): a <label for> would rename the button to "Runtime" and
        // the only thing saying what the click does would be its own title.
        el('div', { class: 'workflow-field' }, [
          el('div', { class: 'workflow-field-label' }, 'Publish to runtime'),
          publishButton,
        ]),
        publishResult,
      ]),
      el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, 'Plugins & skills'),
        field('Plugin bundles', pluginList),
        field('Skill bundles', skillList),
        el('p', { class: 'muted' }, 'Selected from the global bundle catalog, pinned by digest; a kagent publish carries them into the Agent CR.'),
      ]),
    ];

    if (node.backend === 'kagent') {
      sections.push(el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, 'Cluster bindings'),
        el('p', { class: 'workflow-kagent-caps' }, workflowCaps.capabilitiesSummary(caps)),
        workflowCaps.clusterReadProblem(caps) ? el('p', { class: 'workflow-kagent-caps workflow-kagent-caps--problem' }, workflowCaps.clusterReadProblem(caps)) : null,
        caps && caps.enabled ? null : reread,
        field('ModelConfig', modelConfig),
        field('Remote MCP servers', mcpList),
        field('Egress policies', egressList),
        el('p', { class: 'muted' }, 'Names here are the ones this namespace holds. A name typed anywhere else saves, and then fails to resolve when the Agent is applied.'),
      ]));
      sections.push(el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, 'Harness environment'),
        rows,
        dropped,
        el('p', { class: 'workflow-secret-warning' }, 'Literal values only. A name or value that looks like a credential is dropped here — keys belong in a ModelConfig apiKeySecret or a RemoteMCPServer header reference.'),
        envCountNote,
      ]));
    }
    return sections;
  }

  /**
   * A gate is configured in its own dialog, not in the inspector: six cards of
   * criteria do not fit a side panel, and the verdict is what the approver
   * reads. The inspector therefore reports the state and opens the review.
   */
  function gateInspectorSection(node) {
    const open = el('button', { type: 'button', class: 'btn primary', disabled: !canEdit }, 'Open gate review');
    open.addEventListener('click', () => openGateReviewFor(node));
    return [el('section', { class: 'workflow-inspector-section' }, [
      el('h3', {}, 'Assessment cards'),
      el('p', { class: 'workflow-gate-verdict', role: 'status' }, gateSummaryText(node.gateConfig?.cards)),
      el('small', { class: 'muted' }, node.gateRef
        ? `Seeded from the platform template ${node.gateRef}; edits here apply to this gate only.`
        : 'Cards and thresholds belong to this gate, so editing them changes no other workflow.'),
      open,
    ])];
  }

  /**
   * The one place an author says "this step is something you can talk to".
   *
   * Nothing is offered by default: a v2 graph has no `chat` field at all, so the
   * picker starts empty and is populated by intent. The checkbox is an opt-in,
   * not a grant — the gateway re-derives persona and gate state on every read, so
   * ticking this here cannot widen who sees the agent.
   */
  function chatOfferSection(node) {
    const box = el('input', { name: 'node-chat-offer', type: 'checkbox', disabled: !canEdit });
    box.checked = node.chat === true;
    box.addEventListener('change', () => updateSelectedNode({ chat: box.checked || undefined }));
    return [el('section', { class: 'workflow-inspector-section' }, [
      el('h3', {}, 'Chat'),
      el('label', { class: 'workflow-check' }, [
        box,
        el('span', {}, 'Offer this agent in the chat picker'),
      ]),
      el('p', { class: 'muted' }, 'It appears in the agent view only for someone whose persona is granted this '
        + 'agent\'s category, and only once every decision gate upstream of it has passed. Saving the graph never '
        + 'changes who may use it.'),
    ])];
  }

  function nodeInspector(node) {
    const workflow = currentWorkflow();
    const name = textInput(node.name || nodeLabel(node, state), { name: 'node-name', maxlength: '100', disabled: !canEdit });
    const description = textArea(node.description || nodeDescription(node, state), { name: 'node-description', maxlength: '600', rows: '4', disabled: !canEdit });
    name.addEventListener('input', () => updateSelectedNode({ name: name.value }));
    description.addEventListener('input', () => updateSelectedNode({ description: description.value }));
    const body = [field('Card name', name), field('Description', description)];

    if (node.kind === 'approval') {
      const role = el('select', { name: 'node-approver-role', disabled: !canEdit }, APPROVER_ROLES.map(([, label]) => option(label, label, label === node.requiredRole)));
      role.addEventListener('change', () => updateSelectedNode({ requiredRole: role.value }));
      const criteria = textArea(lines(node.reviewCriteria), { name: 'node-review-criteria', maxlength: '1000', rows: '4', disabled: !canEdit });
      criteria.addEventListener('input', () => updateSelectedNode({ reviewCriteria: lineList(criteria.value) }));
      const instructions = textArea(node.instructions, { name: 'node-instructions', maxlength: '1000', rows: '3', disabled: !canEdit });
      instructions.addEventListener('input', () => updateSelectedNode({ instructions: instructions.value }));
      const rejection = textArea(node.rejectionHandling, { name: 'node-rejection-handling', maxlength: '1000', rows: '3', disabled: !canEdit });
      rejection.addEventListener('input', () => updateSelectedNode({ rejectionHandling: rejection.value }));
      body.push(field('Approver role', role), field('Review criteria', criteria), field('Approval instructions', instructions), field('On rejection', rejection));
    } else if (node.kind === 'gate') {
      body.push(...gateInspectorSection(node));
    } else if (node.kind === 'start' || node.kind === 'end') {
      body.push(el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, node.kind === 'start' ? 'Lane entry' : 'Lane exit'),
        el('p', {}, node.kind === 'start'
          ? 'Marks where this lane is entered.'
          : 'Marks where this lane is considered done.'),
        el('small', { class: 'muted' }, 'A marker carries no agent, prompt or runtime, so nothing is created in kagent for it.'),
      ]));
    } else {
      const profile = node.kind === 'agent' ? findAgentProfile(node.refId, state) : findContextProfile(node.refId, state);
      body.push(el('section', { class: 'workflow-inspector-section' }, [
        el('h3', {}, node.kind === 'agent' ? 'Agent profile' : 'Execution context'),
        el('p', {}, profile?.purpose || profile?.description || 'Profile details unavailable.'),
        el('small', { class: 'muted' }, profile?.custom ? 'Custom organization profile' : 'Curated platform profile'),
      ]));
      if (canEdit && profile?.custom) {
        const edit = el('button', { type: 'button' }, `Edit ${node.kind === 'agent' ? 'profile' : 'context'}`);
        edit.addEventListener('click', () => {
          selected = { kind: node.kind === 'agent' ? 'agent-profile' : 'context-profile', id: profile.id };
          renderInspector();
        });
        body.push(edit);
      }
      if (node.kind === 'agent') {
        body.push(...agentRuntimeSection(node));
        body.push(...chatOfferSection(node));
      }
    }

    const dependency = el('select', { name: 'node-dependency', disabled: !canEdit }, [
      option('', 'Choose an upstream node'),
      ...workflow.nodes.filter((candidate) => candidate.id !== node.id).map((candidate) => option(candidate.id, nodeLabel(candidate, state))),
    ]);
    const addDependency = el('button', { type: 'button', disabled: !canEdit }, 'Add dependency');
    addDependency.addEventListener('click', () => {
      if (!dependency.value) return;
      const result = addEdge(currentWorkflow(), { source: dependency.value, target: node.id });
      if (!result.ok) return toast(result.error || 'That dependency is not valid.', 'err');
      selected = { kind: 'edge', id: result.edge.id };
      acceptWorkflow(result.workflow);
    });
    body.push(el('section', { class: 'workflow-inspector-section' }, [
      el('h3', {}, 'Dependencies'),
      el('p', { class: 'muted' }, 'Keyboard alternative to drawing a connection.'),
      dependency,
      addDependency,
    ]));
    const remove = el('button', { type: 'button', class: 'danger', disabled: !canEdit }, 'Delete node');
    remove.addEventListener('click', () => { selected = { kind: 'confirm-node-delete', id: node.id }; renderInspector(); });
    body.push(remove);
    return [inspectorHeader(nodeLabel(node, state), nodeKindLabel(node, state)), el('div', { class: 'workflow-panel-body' }, body)];
  }

  function edgeInspector(edge) {
    const workflow = currentWorkflow();
    const source = workflow.nodes.find((node) => node.id === edge.source);
    const target = workflow.nodes.find((node) => node.id === edge.target);
    const supportsOutcome = source?.kind === 'approval';
    const outcome = el('select', { name: 'node-outcome', disabled: !canEdit || !supportsOutcome }, [
      option('', 'Default continuation', !edge.outcome),
      option('approved', 'Approved', edge.outcome === 'approved'),
      option('rejected', 'Rejected', edge.outcome === 'rejected'),
    ]);
    outcome.addEventListener('change', () => {
      const result = updateEdge(currentWorkflow(), edge.id, { outcome: outcome.value || undefined });
      if (!result.ok) return toast(result.error || 'The connection could not be updated.', 'err');
      acceptWorkflow(result.workflow, { inspector: false, controls: false });
    });
    const remove = el('button', { type: 'button', class: 'danger', disabled: !canEdit }, 'Delete connection');
    remove.addEventListener('click', () => { selected = { kind: 'confirm-edge-delete', id: edge.id }; renderInspector(); });
    return [
      inspectorHeader('Connection', `${nodeLabel(source, state)} → ${nodeLabel(target, state)}`),
      el('div', { class: 'workflow-panel-body' }, [
        el('section', { class: 'workflow-inspector-section workflow-connection-summary' }, [
          el('strong', {}, nodeLabel(source, state)), icon('right', { size: 15 }), el('strong', {}, nodeLabel(target, state)),
        ]),
        field(
          'Outcome label',
          outcome,
          supportsOutcome
            ? 'Use approval/rejection labels for explicit decision branches.'
            : 'Outcome labels are available only on connections leaving an approval node.',
        ),
        remove,
      ]),
    ];
  }

  /**
   * The categories a profile may be tagged with.
   *
   * This used to be a hardcoded list of nine that disagreed with the platform
   * catalog: "DevOps / deployment", "Requirements" and every tenant-created
   * category were missing, so editing such a profile reset its category to the
   * first option and a rename quietly relabelled the agent — after which the
   * palette hid it, because the persona grant named the category it used to
   * have. The vocabulary is now the union of what the personas are granted and
   * what this tenant's profiles already carry, run through the same synonym map
   * the gateway applies on save so the two sides cannot disagree.
   *
   * Persona filtering belongs to the palette, not this select: an Org Admin
   * grants categories, and a Builder tagging a profile they cannot use is
   * visible the moment they look for it.
   */
  function categoryChoices(current) {
    const names = new Set();
    for (const table of [designerModel.DEFAULT_PERSONA_GRANTS, grants].filter(Boolean)) {
      for (const key of designerModel.PERSONAS) {
        for (const category of designerModel.allowedCategoriesForPersona(key, table) || []) {
          names.add(designerModel.normalizeCategory(category));
        }
      }
    }
    for (const profile of getAgentCatalog(state)) names.add(designerModel.normalizeCategory(profile.category));
    const chosen = designerModel.normalizeCategory(current || 'Custom');
    if (!names.has(chosen)) names.add(chosen);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  function agentProfileForm(existing = null) {
    const name = textInput(existing?.name, { name: 'agent-name', required: true, maxlength: '80', placeholder: 'e.g. Accessibility reviewer' });
    const chosenCategory = designerModel.normalizeCategory(existing?.category || 'Custom');
    const category = el('select', { name: 'agent-category' }, categoryChoices(existing?.category).map((value) => option(value, value, value === chosenCategory)));
    const description = textArea(existing?.description, { name: 'agent-description', maxlength: '300', rows: '3', placeholder: 'Short palette description' });
    const purpose = textArea(existing?.purpose, { name: 'agent-purpose', maxlength: '800', rows: '4', placeholder: 'What decision or outcome does this agent own?' });
    const inputs = textArea(lines(existing?.inputs), { name: 'agent-inputs', maxlength: '1200', rows: '3', placeholder: 'One expected input per line' });
    const outputs = textArea(lines(existing?.outputs), { name: 'agent-outputs', maxlength: '1200', rows: '3', placeholder: 'One expected output per line' });
    const guardrails = textArea(lines(existing?.guardrails), { name: 'agent-guardrails', maxlength: '1600', rows: '4', placeholder: 'One non-negotiable guardrail per line' });
    const runtime = el('select', { name: 'agent-runtime' }, [
      option('organization-default', 'Organization default', !existing?.runtime || existing?.runtime === 'organization-default'),
      option('deep-agent', 'DeepAgent', existing?.runtime === 'deep-agent'),
      option('codex-sdk', 'Codex SDK', existing?.runtime === 'codex-sdk'),
      option('claude-agent-sdk', 'Claude Agent SDK', existing?.runtime === 'claude-agent-sdk'),
      option('manual', 'Manual handoff', existing?.runtime === 'manual'),
    ]);
    const model = el('select', { name: 'agent-model' }, [
      option('organization-default', 'Organization default', !existing?.modelPreference || existing?.modelPreference === 'organization-default'),
      option('quality', 'Quality', existing?.modelPreference === 'quality'),
      option('balanced', 'Balanced', existing?.modelPreference === 'balanced'),
      option('fast', 'Fast', existing?.modelPreference === 'fast'),
      option('economy', 'Economy', existing?.modelPreference === 'economy'),
    ]);
    const tools = textInput((existing?.tools || []).join(', '), { name: 'agent-tools', maxlength: '500', placeholder: 'e.g. web_search, test_run' });
    const skills = textInput((existing?.skills || []).join(', '), { name: 'agent-skills', maxlength: '500', placeholder: 'e.g. web-research, software-planning' });
    const form = el('form', { class: 'workflow-profile-form' }, [
      field('Name', name), field('Category', category), field('Description', description),
      field('Purpose', purpose), field('Inputs', inputs), field('Outputs', outputs), field('Guardrails', guardrails),
      el('details', { class: 'workflow-advanced' }, [
        el('summary', {}, 'Advanced profile'),
        el('div', { class: 'workflow-advanced-body' }, [
          field('Runtime', runtime), field('Model preference', model), field('Tools', tools, 'Names only; no arguments.'), field('Skills', skills),
          el('p', { class: 'workflow-secret-warning' }, 'Do not enter credentials, executable code, HTML, or tool arguments. A profile is stored as graph data and read back by the lane runner, which resolves its secrets from the organization vault.'),
        ]),
      ]),
      el('div', { class: 'workflow-form-actions' }, [
        el('button', { type: 'button', dataset: { cancel: 'true' } }, 'Cancel'),
        el('button', { type: 'submit', class: 'primary' }, existing ? 'Save agent' : 'Create agent'),
      ]),
    ]);
    form.querySelector('[data-cancel]').addEventListener('click', () => { selected = { kind: 'workflow', id: state.activeWorkflowId }; renderInspector(); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const payload = {
        name: name.value, category: category.value, description: description.value, purpose: purpose.value,
        inputs: lineList(inputs.value), outputs: lineList(outputs.value), guardrails: lineList(guardrails.value),
        runtime: runtime.value, modelPreference: model.value, tools: commaList(tools.value), skills: commaList(skills.value),
      };
      const result = existing ? updateCustomAgent(state, existing.id, payload) : createCustomAgent(state, payload);
      if (!result.ok) return toast(result.error || 'The custom agent could not be saved.', 'err');
      selected = { kind: 'agent-profile', id: result.agent.id };
      acceptState(result.state, { palette: true, canvas: true, inspector: true });
      toast(existing ? 'Custom agent updated.' : 'Custom agent created.');
    });
    return form;
  }

  function contextProfileForm(existing = null) {
    const name = textInput(existing?.name, { name: 'environment-name', required: true, maxlength: '80', placeholder: 'e.g. Staging environment' });
    const description = textArea(existing?.description, { name: 'environment-description', maxlength: '500', rows: '4', placeholder: 'Describe this non-secret execution context.' });
    const form = el('form', { class: 'workflow-profile-form' }, [
      field('Context name', name), field('Description', description),
      el('p', { class: 'workflow-secret-warning' }, 'Context profiles are descriptive only. Never store credentials or environment-variable values here.'),
      el('div', { class: 'workflow-form-actions' }, [
        el('button', { type: 'button', dataset: { cancel: 'true' } }, 'Cancel'),
        el('button', { type: 'submit', class: 'primary' }, existing ? 'Save context' : 'Create context'),
      ]),
    ]);
    form.querySelector('[data-cancel]').addEventListener('click', () => { selected = { kind: 'workflow', id: state.activeWorkflowId }; renderInspector(); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const payload = { name: name.value, description: description.value };
      const result = existing ? updateCustomContext(state, existing.id, payload) : createCustomContext(state, payload);
      if (!result.ok) return toast(result.error || 'The context could not be saved.', 'err');
      selected = { kind: 'context-profile', id: result.context.id };
      acceptState(result.state, { palette: true, canvas: true, inspector: true });
      toast(existing ? 'Context updated.' : 'Context created.');
    });
    return form;
  }

  function profileInspector(kind, id) {
    const isAgent = kind === 'agent-profile';
    const existing = isAgent ? state.customAgents.find((item) => item.id === id) : state.customContexts.find((item) => item.id === id);
    if (!existing) return [inspectorHeader('Profile unavailable'), el('div', { class: 'workflow-panel-body' }, 'This custom profile no longer exists.')];
    const remove = el('button', { type: 'button', class: 'danger', disabled: !canEdit }, `Delete ${isAgent ? 'agent' : 'context'}`);
    remove.addEventListener('click', () => { selected = { kind: isAgent ? 'confirm-agent-delete' : 'confirm-context-delete', id }; renderInspector(); });
    return [
      inspectorHeader(existing.name, isAgent ? 'Custom agent profile' : 'Custom execution context'),
      el('div', { class: 'workflow-panel-body' }, [isAgent ? agentProfileForm(existing) : contextProfileForm(existing), remove]),
    ];
  }

  function confirmationInspector() {
    const workflow = currentWorkflow();
    if (selected.kind === 'confirm-node-delete') {
      const node = workflow.nodes.find((item) => item.id === selected.id);
      const references = workflow.edges.filter((edge) => edge.source === selected.id || edge.target === selected.id).length;
      return [inspectorHeader('Delete node', nodeLabel(node, state)), el('div', { class: 'workflow-panel-body' }, [inlineConfirm({
        title: `Delete ${nodeLabel(node, state)}?`,
        body: references ? `This also removes ${references} connected ${references === 1 ? 'edge' : 'edges'}.` : 'This standalone node will be removed from the canvas.',
        confirmLabel: 'Delete node',
        onCancel: () => { selected = { kind: 'node', id: node.id }; renderInspector(); },
        onConfirm: () => {
          const result = deleteNode(workflow, node.id);
          if (!result.ok) return toast(result.error || 'The node could not be deleted.', 'err');
          selected = { kind: 'workflow', id: workflow.id };
          acceptWorkflow(result.workflow);
        },
      })])];
    }
    if (selected.kind === 'confirm-edge-delete') {
      return [inspectorHeader('Delete connection'), el('div', { class: 'workflow-panel-body' }, [inlineConfirm({
        title: 'Delete this connection?', body: 'The two nodes remain on the canvas.', confirmLabel: 'Delete connection',
        onCancel: () => { selected = { kind: 'edge', id: selected.id }; renderInspector(); },
        onConfirm: () => {
          const result = deleteEdge(workflow, selected.id);
          if (!result.ok) return toast(result.error || 'The connection could not be deleted.', 'err');
          selected = { kind: 'workflow', id: workflow.id };
          acceptWorkflow(result.workflow);
        },
      })])];
    }
    if (selected.kind === 'confirm-workflow-delete') {
      return [inspectorHeader('Delete workflow'), el('div', { class: 'workflow-panel-body' }, [inlineConfirm({
        title: `Delete ${workflow.name}?`, body: 'This removes the workflow for everyone in your organization, along with all of its nodes.', confirmLabel: 'Delete workflow',
        onCancel: () => { selected = { kind: 'workflow', id: workflow.id }; renderInspector(); },
        onConfirm: () => {
          const result = deleteWorkflow(state, workflow.id);
          if (!result.ok) return toast(result.error || 'The workflow could not be deleted.', 'err');
          sync.forget(workflow.id);
          selected = { kind: 'workflow', id: result.state.activeWorkflowId };
          acceptState(result.state, { palette: false, canvas: true, inspector: true });
        },
      })])];
    }
    const isAgent = selected.kind === 'confirm-agent-delete';
    if (isAgent || selected.kind === 'confirm-context-delete') {
      const profile = isAgent ? state.customAgents.find((item) => item.id === selected.id) : state.customContexts.find((item) => item.id === selected.id);
      return [inspectorHeader(`Delete ${isAgent ? 'agent' : 'context'}`), el('div', { class: 'workflow-panel-body' }, [inlineConfirm({
        title: `Delete ${profile?.name || 'this profile'}?`, body: 'Deletion is blocked while any workflow node references this profile.', confirmLabel: 'Delete profile',
        onCancel: () => { selected = { kind: isAgent ? 'agent-profile' : 'context-profile', id: selected.id }; renderInspector(); },
        onConfirm: () => {
          const result = isAgent ? deleteCustomAgent(state, selected.id) : deleteCustomContext(state, selected.id);
          if (!result.ok) return toast(result.error || 'Remove referencing nodes before deleting this profile.', 'err');
          // Before acceptState: the local delete happens first, so without this marker the
          // next load would take the server row back and the profile would come un-deleted.
          sync.forgetComponent(isAgent ? 'agent' : 'context', selected.id);
          selected = { kind: 'workflow', id: state.activeWorkflowId };
          acceptState(result.state, { palette: true, canvas: true, inspector: true });
        },
      })])];
    }
    return [];
  }

  function renderInspector() {
    if (!inspectorHost) return;
    const workflow = currentWorkflow();
    let content;
    if (selected.kind.startsWith('confirm-')) content = confirmationInspector();
    else if (selected.kind === 'node') {
      const node = workflow.nodes.find((item) => item.id === selected.id);
      content = node ? nodeInspector(node) : workflowInspector(workflow);
    } else if (selected.kind === 'edge') {
      const edge = workflow.edges.find((item) => item.id === selected.id);
      content = edge ? edgeInspector(edge) : workflowInspector(workflow);
    } else if (selected.kind === 'new-agent') content = [inspectorHeader('New custom agent', 'Organization-local prototype profile'), el('div', { class: 'workflow-panel-body' }, agentProfileForm())];
    else if (selected.kind === 'new-context') content = [inspectorHeader('New context', 'Non-secret execution context'), el('div', { class: 'workflow-panel-body' }, contextProfileForm())];
    else if (selected.kind === 'agent-profile' || selected.kind === 'context-profile') content = profileInspector(selected.kind, selected.id);
    else if (selected.kind === 'confirm-reset') content = [inspectorHeader('Reset examples'), el('div', { class: 'workflow-panel-body' }, [inlineConfirm({
      title: 'Reset all seeded examples?', body: 'Example graphs return to their original layout. Custom workflows and profiles remain.', confirmLabel: 'Reset examples',
      onCancel: () => { selected = { kind: 'workflow', id: workflow.id }; renderInspector(); },
      onConfirm: () => {
        const result = resetSeededWorkflows(state);
        if (!result.ok) return toast(result.error || 'Examples could not be reset.', 'err');
        selected = { kind: 'workflow', id: result.state.activeWorkflowId };
        acceptState(result.state, { palette: true, canvas: true, inspector: true });
        toast('Seeded examples reset.');
      },
    })])];
    else content = workflowInspector(workflow);
    clear(inspectorHost).append(...content);
  }

  /**
   * Anonymous gallery: the default tenant workflow shown as one card per
   * single-harness step (workflow/cards.js on the server). Selecting a card
   * activates that card's projected graph — the same switcher the select uses,
   * so the canvas keeps a single rendering path.
   */
  function demoCardGallery(cards) {
    const list = el('div', { class: 'workflow-card-list', role: 'list' });
    for (const card of cards) {
      const cardButton = el('button', { type: 'button', class: 'workflow-card', role: 'listitem', 'data-card-id': card.id }, [
        el('strong', {}, card.title),
        card.summary ? el('p', { class: 'muted' }, card.summary) : null,
        el('div', { class: 'workflow-card-tags' }, [
          el('span', { class: 'workflow-card-tag' }, card.node?.harness || card.node?.backend || 'agent'),
          el('span', { class: 'workflow-card-tag' }, card.router?.mode === 'custom' ? 'custom router' : 'default router'),
          (card.node?.kagentSpec?.skills || []).length ? el('span', { class: 'workflow-card-tag' }, `${card.node.kagentSpec.skills.length} skills`) : null,
        ]),
        card.implementation?.objective ? el('p', { class: 'workflow-card-impl' }, card.implementation.objective) : null,
      ]);
      cardButton.addEventListener('click', () => {
        activateWorkflow(card.id);
        for (const node of list.children) node.classList.toggle('active', node === cardButton);
      });
      list.append(cardButton);
    }
    return el('section', { class: 'workflow-card-gallery', 'aria-label': 'Default workflow steps' }, [
      el('h2', {}, 'Default workflow — one harness per step'),
      list,
    ]);
  }

  function mount() {
    workflowSelect = el('select', { name: 'active-workflow', 'aria-label': 'Active workflow' });
    workflowSelect.addEventListener('change', () => activateWorkflow(workflowSelect.value));
    const newWorkflowButton = el('button', { type: 'button', disabled: !orgCanEdit }, 'New blank');
    newWorkflowButton.addEventListener('click', () => {
      const workflow = createWorkflow({ name: 'Untitled workflow', description: 'A new organization ADLC workflow.' });
      const result = upsertWorkflow(state, workflow);
      if (!result.ok) return toast(result.error || 'A workflow could not be created.', 'err');
      result.state.activeWorkflowId = workflow.id;
      selected = { kind: 'workflow', id: workflow.id };
      acceptState(result.state, { palette: false, canvas: true, inspector: true });
    });
    const duplicateButton = el('button', { type: 'button', disabled: !orgCanEdit }, 'Duplicate');
    duplicateButton.addEventListener('click', () => {
      const source = currentWorkflow();
      const copy = cloneWorkflow(source, { name: `${source.name} copy`, exampleId: null });
      const result = upsertWorkflow(state, copy);
      if (!result.ok) return toast(result.error || 'The workflow could not be duplicated.', 'err');
      result.state.activeWorkflowId = copy.id;
      selected = { kind: 'workflow', id: copy.id };
      acceptState(result.state, { palette: false, canvas: true, inspector: true });
    });
    const resetButton = el('button', { type: 'button', disabled: !orgCanEdit }, 'Reset examples');
    resetButton.addEventListener('click', () => {
      selected = { kind: 'confirm-reset', id: '' };
      renderInspector();
      designer?.classList.remove('is-palette-open');
      designer?.classList.add('is-inspector-open');
    });
    // The three buttons that act on the organization's collection rather than the graph
    // under the cursor: a locked lane still permits a new workflow or a copy of itself,
    // which is how a project customizes without touching what everyone shares.
    projectButtons = [newWorkflowButton, duplicateButton, resetButton];
    saveButton = el('button', {
      type: 'button', class: 'btn primary', disabled: !canEdit,
      title: 'Save this workflow to the organization database',
    }, 'Save');
    saveButton.addEventListener('click', () => { saveNow(); });
    statusHost = el('span', { class: 'workflow-toolbar-status', role: 'status', 'aria-live': 'polite' }, 'Loading…');
    summaryHost = el('span', { class: 'workflow-summary' });
    scopeBadge = el('span', { class: 'workflow-scope-badge', hidden: true });
    lockBanner = el('div', { class: 'workflow-readonly-banner', role: 'note', hidden: canEdit }, [
      icon('info', { size: 16 }), el('span', {}, readOnlyReason()),
    ]);
    paletteHost = el('aside', { class: 'workflow-panel workflow-palette', 'aria-label': 'Agent palette' });
    canvasHost = el('section', { class: 'workflow-canvas-shell', 'aria-label': 'Workflow canvas' });
    inspectorHost = el('aside', { class: 'workflow-panel workflow-inspector', 'aria-label': 'Workflow inspector' });
    designer = el('div', { class: 'workflow-designer' }, [paletteHost, canvasHost, inspectorHost]);
    const header = el('header', { class: 'workflow-header' }, [
      el('div', { class: 'workflow-header-copy' }, [
        el('span', { class: 'workflow-eyebrow' }, demoView ? 'Demo workflow' : 'ADLC designer'),
        el('div', { class: 'workflow-title-row' }, [
          el('h1', { class: 'workflow-title' }, organization ? `${organization.name} workflows` : 'Platform workflow'),
          scopeBadge,
          el('span', {
            class: 'workflow-prototype-badge',
            title: 'This page draws and saves the graph. A lane runs from the Lane tab of the Agent page, against the published kagent runtime.',
          }, 'Design only'),
        ]),
        el('p', {}, demoView
          ? 'One agent — Games Archagentix — builds a small browser game in the demo repository and ships a playable preview on the deepagent harness, shown read-only. Sign in to compose your own lane.'
          : 'Compose curated and custom agents, execution contexts, and human decisions. Disconnected lanes are valid independent workflows.'),
        summaryHost,
      ]),
      el('div', { class: 'workflow-toolbar' }, [
        el('div', { class: 'workflow-toolbar-group' }, [workflowSelect, newWorkflowButton, duplicateButton, resetButton, saveButton]),
        statusHost,
      ]),
    ]);
    pageSection = el('section', {
      class: `workflow-page${canEdit ? '' : ' is-readonly'}`,
      'aria-readonly': String(!canEdit),
      dataset: { organizationId: organization ? organization.id : 'demo', editable: String(canEdit) },
    }, [
      header,
      lockBanner,
      loaded.source === 'offline' ? el('div', { class: 'workflow-recovery-banner', role: 'status' }, [
        icon('info', { size: 16 }),
        el('span', {}, 'Working offline — showing the draft saved on this device. Edits resume syncing when the connection returns.'),
      ]) : null,
      hiddenProfiles.length ? el('div', { class: 'workflow-recovery-banner', role: 'alert' }, [
        icon('info', { size: 16 }),
        el('span', {}, `${hiddenProfiles.length} step${hiddenProfiles.length === 1 ? '' : 's'} reference${hiddenProfiles.length === 1 ? 's' : ''} an agent profile this canvas does not know (${hiddenProfiles.join(', ')}) and ${hiddenProfiles.length === 1 ? 'is' : 'are'} hidden. Saving rewrites the graph without ${hiddenProfiles.length === 1 ? 'it' : 'them'} — have an administrator publish the missing profile first.`),
      ]) : null,
      !storage && organization ? el('div', { class: 'workflow-recovery-banner', role: 'status' }, [
        icon('info', { size: 16 }),
        el('span', {}, 'This browser will not store a local draft, so unsaved edits are lost if the tab closes.'),
      ]) : null,
      demoView && (loaded.context.cards || []).length ? demoCardGallery(loaded.context.cards) : null,
      designer,
    ]);
    clear(view).append(pageSection);
    // Chrome last: the canvas was painted with the load-time flags, and the active
    // graph's editability is what the toolbar and banner must reflect on first paint.
    syncEditability();
    renderWorkflowOptions();
    renderPalette();
    renderCanvas();
    renderInspector();
    updateSummary();
    if (loaded.sync) applySyncStatus(loaded.sync);
    else if (loaded.source === 'offline') setSaveStatus('Offline · saved on this device', 'error');
    else if (loaded.source === 'seed') setSaveStatus('Example workflow · not saved yet');
    else setSaveStatus(`Saved · in database${persona ? ` · ${persona}` : ''}`, 'ok');
  }

  mount();
}
