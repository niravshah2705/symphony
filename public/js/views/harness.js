// The read-only Harness page: every pre-stored harness template as a real
// schema-v3 card on the Workflow designer's canvas, arranged as the lifecycle
// decision tree (gates and loopbacks) rather than a flat chooser, with the kagent
// CRDs each configuration would actually render.
//
// It writes nothing. The whole point is that an operator can see which harness
// turns into which Harness CR — and which one turns into nothing — before
// deciding to open the designer at all.
import { clear, el, toast } from '../dom.js';
import { icon } from '../icons.js';
import {
  createCanvasController,
  deepClone,
  nodeKindLabel,
  nodeLabel,
  pillGlyph,
} from '../workflow-canvas.mjs';
import { activeWorkspaceOrganization, getWorkspaceContext } from '../workspace-context.js';
import { api } from '../api.js';
import * as workflowCaps from '../workflow-capabilities.mjs';
import { gateConfigFrom } from '../workflow-gate.mjs';
import { openGateReview } from './workflow-gate-modal.mjs';
import { buildHarnessBundle } from '../harness-bundle.mjs';

// The gateway validates both query params with cleanContextId (packages/shared-core/src/messaging/events.js);
// matching it here only saves a round trip, it is not a boundary.
const TARGET_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/;

// One reader for the module: the served catalog does not change while the tab is open.
const globalComponents = workflowCaps.createCatalogReader({
  read: () => api.getWorkflowCatalog(),
});

// Same three-level vocabulary as the designer's preflight panel
// (public/js/views/workflows.js), reworded because nothing here is being published:
// an error on this page blocks a *template*, and the operator has not chosen one yet.
const PREVIEW_LEVELS = ['error', 'warning', 'info'];
const PREVIEW_LABELS = {
  error: 'Blocks this template',
  warning: 'Materializes, worth reading first',
  info: 'Notes',
};

// Sovereign origins, from the same region vocabulary the model-family registry uses
// (packages/shared-core/src/agent/model-families.js: usa | eu | china | india).
const ORIGIN_LABELS = Object.freeze({
  usa: 'USA',
  eu: 'Europe',
  china: 'China',
  india: 'India',
});

/**
 * The tree, authored rather than generated.
 *
 * The stage is 2500x1040 and an agent card measures 430-500px tall, so exactly two
 * card rows fit: the spine runs along the top, and each stage's alternatives sit in
 * the row beneath the node that accepts them. A template with no entry here is still
 * listed in the legend panel and still previews, it is just not placed on the canvas —
 * silently piling a new card on top of an existing one would be worse than an
 * unplaced row.
 */
const PLACEMENT = Object.freeze({
  'gemini-cli': { x: 40, y: 20, lane: 'spine', stage: 'Ideation' },
  'claude-code': { x: 560, y: 20, lane: 'spine', stage: 'Planning' },
  codex: { x: 1200, y: 20, lane: 'spine', stage: 'Development' },
  opencode: { x: 1520, y: 20, lane: 'spine', stage: 'Testing' },
  'github-actions': { x: 2160, y: 20, lane: 'spine', stage: 'Deployment' },
  deepagent: { x: 40, y: 540, lane: 'alternate', stage: 'Ideation' },
  openspec: { x: 360, y: 540, lane: 'alternate', stage: 'Planning' },
  qoder: { x: 880, y: 540, lane: 'alternate', stage: 'Development' },
  'codex-sarvam': { x: 1200, y: 540, lane: 'alternate', stage: 'Development' },
  otel: { x: 2160, y: 540, lane: 'alternate', stage: 'Monitoring' },
});

// The two human decisions. Their `refId` is a lane stage, so the same card renders
// whether the graph came from here or from the designer.
const DECISIONS = Object.freeze([
  {
    id: 'specs-gate',
    kind: 'gate',
    x: 360,
    y: 300,
    name: 'Specs gate',
    refId: 'specs',
  },
  {
    id: 'build-approval',
    kind: 'approval',
    x: 880,
    y: 20,
    name: 'Build approval',
    refId: 'approval',
    description: 'A human signs the approved spec and its budget before any code is written.',
    requiredRole: 'Engineering lead',
    reviewCriteria: ['Spec covers every acceptance case', 'Model family and egress chosen', 'Cost ceiling agreed'],
  },
  {
    id: 'qa-signoff',
    kind: 'approval',
    x: 1840,
    y: 20,
    name: 'QA sign-off',
    refId: 'approval',
    description: 'The reviewer accepts the test evidence, or returns the defect report to Development.',
    requiredRole: 'QA owner',
    reviewCriteria: ['Suite green or waived in writing', 'No unreviewed security finding'],
    rejectionHandling: 'Return the defect report to the Development stage, on the same harness that wrote the change.',
  },
]);

// Every drawn connection runs forward. The lane's one return path is the rollback
// below, which the graph model forbids as an edge and so the canvas draws as an overlay.
const CONNECTIONS = Object.freeze([
  ['gemini-cli', 'specs-gate'],
  ['deepagent', 'specs-gate'],
  ['specs-gate', 'claude-code'],
  ['specs-gate', 'openspec'],
  ['claude-code', 'build-approval'],
  ['openspec', 'build-approval'],
  ['build-approval', 'codex'],
  ['build-approval', 'qoder'],
  ['build-approval', 'codex-sarvam'],
  ['codex', 'opencode'],
  ['qoder', 'opencode'],
  ['codex-sarvam', 'opencode'],
  ['opencode', 'qa-signoff'],
  ['qa-signoff', 'github-actions', 'approved'],
  ['github-actions', 'otel'],
]);

const LOOPBACKS = Object.freeze([
  { source: 'github-actions', target: 'codex', label: 'rolled back' },
]);

const LEGEND_ROWS = Object.freeze([
  ['gate', 'Decision gate', 'A scored waypoint. Double-click it for the tenant assessment cards and the pass thresholds.'],
  ['approval', 'Human gate', 'A person signs before the lane continues; the card footer names the role it needs.'],
  ['spine', 'Default harness', 'The harness this stage runs on when the org has not chosen otherwise.'],
  ['alternate', 'Alternative harness', 'A different way to fill the same stage, with a different model family or origin.'],
]);

function originLabel(sovereign) {
  return ORIGIN_LABELS[String(sovereign || '')] || '';
}

/**
 * Dimming is a paint-only property: it lives on the in-memory card, the page never
 * saves a graph, and nothing on the card's face changes. Writing the filter into the
 * node data would be the bug — an org that filters to India and then copies the card
 * into the designer would carry an origin claim on a node that has nothing to do with
 * one.
 */
function applyOriginFilter(nodes, filter) {
  for (const node of nodes) {
    if (node.kind !== 'agent') continue;
    node.dimmed = filter !== 'all' && String(node.sovereign || '') !== filter;
  }
}

/** The graph, from the served templates plus the two human decisions. */
function buildGraph(templates, gateTemplate) {
  const byId = new Map(templates.map((template) => [template.id, template]));
  const nodes = [];

  for (const decision of DECISIONS) {
    const node = deepClone(decision);
    if (node.kind === 'gate') {
      // Seeded from the tenant's own assessment-card template, exactly as the
      // designer seeds a dropped gate — so the gate here scores the criteria this
      // org actually uses rather than invented ones.
      node.gateConfig = gateConfigFrom(gateTemplate);
      node.gateRef = gateTemplate?.id || '';
    }
    nodes.push(node);
  }

  for (const [id, placement] of Object.entries(PLACEMENT)) {
    const template = byId.get(id);
    if (!template) continue;
    const node = deepClone(template.node);
    node.x = placement.x;
    node.y = placement.y;
    node.lane = placement.lane;
    node.sovereign = template.sovereign || '';
    nodes.push(node);
  }

  const known = new Set(nodes.map((node) => node.id));
  const edges = CONNECTIONS
    .filter(([source, target]) => known.has(source) && known.has(target))
    .map(([source, target, outcome], index) => ({
      id: `harness-edge-${index + 1}`,
      source,
      target,
      kind: 'default',
      optional: false,
      parallel: false,
      ...(outcome ? { outcome } : {}),
    }));

  // A registry that gained a template is a layout decision still to be made, not a
  // card to drop: an unplaced template stays in the index and keeps its preview.
  return {
    id: 'harness-catalog',
    name: 'Harness lifecycle decision tree',
    description: 'Every pre-stored harness template on the stage it fills, with the human decisions between them.',
    version: 3,
    nodes,
    edges,
  };
}

export function invalidate() {
  globalComponents.forget();
}

export async function renderHarness(view) {
  const workspace = getWorkspaceContext();
  const organization = activeWorkspaceOrganization(workspace);
  // The catalog, the gate card template and the CR preview are all served per
  // organization (the mount asks for workspace:read plus an org context), so there is
  // nothing to show before one is chosen — unlike the designer, which answers an
  // anonymous read with the frozen demo lane.
  if (!organization) {
    clear(view).append(el('section', { class: 'workflow-page harness-page workflow-empty-state' }, [
      el('div', { class: 'workflow-empty' }, [
        icon('spark', { size: 28 }),
        el('h1', {}, 'Select an organization to read its harness catalog'),
        el('p', { class: 'muted' }, 'Harness templates, their ModelConfigs and their cluster names are served for an organization. Nothing here is written, and nothing depends on which project is open.'),
        el('a', { class: 'btn primary', href: '#/organization' }, 'Open Organization'),
      ]),
    ]));
    return;
  }
  const catalog = await globalComponents.load();
  const templates = catalog.harnessTemplates;
  // The tenant's gate card template is what a gate node is seeded with. Read with a
  // fallback: a harness page that cannot reach the tenant's criteria says so on the
  // gate rather than inventing six cards.
  const graphRead = await api.getWorkflows().catch(() => null);
  const gateTemplate = graphRead && graphRead.gateTemplate ? graphRead.gateTemplate : null;

  if (!catalog.ok || !templates.length) {
    const retry = el('button', { type: 'button', class: 'btn primary' }, 'Retry');
    retry.addEventListener('click', async () => {
      retry.disabled = true;
      await globalComponents.load({ force: true });
      await renderHarness(view);
    });
    clear(view).append(el('section', { class: 'workflow-page harness-page workflow-empty-state' }, [
      el('div', { class: 'workflow-empty' }, [
        icon('spark', { size: 28 }),
        el('h1', {}, 'The harness catalog could not be read'),
        el('p', { class: 'muted' }, catalog.error
          ? `The platform answered: ${catalog.error}`
          : 'The served catalog holds no harness templates, so there is nothing to show. This is a registry problem, not an organization one.'),
        el('p', { class: 'muted' }, 'Nothing on this page was written; reload once the catalog is served again.'),
        retry,
      ]),
    ]));
    return;
  }

  let graph = buildGraph(templates, gateTemplate);
  let filter = 'all';
  let selected = { kind: 'node', id: 'gemini-cli' };
  let canvasController = null;
  let activeGateReview = null;
  const previews = new Map();
  // What the operator asked the renderer for, and what the renderer reported back. They differ
  // until the first preview resolves — the page has no namespace before then — and they differ
  // permanently whenever a field is left blank, because blank means "the server default".
  const target = { namespace: '', workerPool: '' };
  const resolved = { namespace: '', workerPool: '' };
  const hosts = {
    palette: null,
    canvas: null,
    inspector: null,
    status: null,
    summary: null,
    filters: null,
    namespaceInput: null,
    workerPoolInput: null,
    download: null,
  };
  let designer = null;
  applyOriginFilter(graph.nodes, filter);

  const templateOf = (nodeId) => templates.find((template) => template.id === nodeId) || null;
  const modelFamilyRecord = (id) => (catalog.modelFamilies || []).find((family) => family.id === id) || null;
  // The index rows follow the same view filter as the cards, and for the same reason:
  // a filter is a way of looking at the catalog, not a property of a template.
  const isDimmed = (template) => filter !== 'all' && String(template.sovereign || '') !== filter;

  /**
   * Where an origin claim comes from: the family's LiteLLM provider, and that
   * provider's row in the bindings data the served catalog is built from. Stated on
   * the page rather than assumed, because "sovereign" is otherwise just a word on a
   * card — and a family with no provider row gets no claim here at all.
   */
  function originEvidence(template) {
    const family = modelFamilyRecord(template.modelFamily);
    const provider = (family?.litellmProviders || [])[0] || (family?.providers || [])[0] || '';
    const record = provider ? (catalog.sovereignProviders || {})[provider] : null;
    if (!record) return '';
    return `${record.origin_country}${record.cloud_provider ? ` · ${record.cloud_provider}` : ''}`
      + ` · ${record.model_count} models listed for ${provider}`;
  }

  function selectItem(kind, id) {
    if (kind === 'node' && selected.kind === 'node' && selected.id === id) return;
    selected = { kind, id };
    canvasController?.render();
    renderInspector();
    if (window.matchMedia('(max-width: 1080px)').matches && designer) {
      designer.classList.remove('is-palette-open');
      designer.classList.add('is-inspector-open');
    }
    if (kind === 'node') requestPreview(id);
  }

  function togglePanel(openClass, closeClass) {
    if (!designer) return;
    designer.classList.remove(closeClass);
    designer.classList.toggle(openClass);
  }

  function mountCanvas() {
    canvasController = createCanvasController({
      host: hosts.canvas,
      getWorkflow: () => graph,
      getState: () => undefined,
      getSelected: () => selected,
      getConnectSource: () => '',
      getCanEdit: () => false,
      modelFamilyRecord,
      paletteButton: { label: 'Legend', ariaLabel: 'Open the harness legend' },
      cardSections: engineSection,
      getPendingEdges: () => LOOPBACKS.map((loop) => ({ ...loop })),
      onTogglePalette: () => togglePanel('is-palette-open', 'is-inspector-open'),
      onToggleInspector: () => togglePanel('is-inspector-open', 'is-palette-open'),
      onSelect: selectItem,
      onOpenGateReview: openGate,
    });
  }

  function openGate(node) {
    activeGateReview?.close();
    activeGateReview = openGateReview({
      node,
      gateTemplate,
      canEdit: false,
      onClose: () => {
        activeGateReview = null;
        renderInspector();
        canvasController?.render();
      },
    });
  }

  /**
   * The engine row on the card face. The designer's canvas has no reason to state
   * which kagent engine a harness resolves to; this page exists to state it, and
   * "(fallback)" on the preflight's engines line is too quiet a way to tell someone
   * their Harness CR will not name the CLI they picked. The card carries the short
   * form; the full sentence belongs to the inspector, where it does not compete with
   * the card's own configuration for the two rows of the stage.
   */
  function engineSection(node) {
    const template = templateOf(node.id);
    if (!template) return [];
    const detail = engineDetail(template);
    return [el('div', { class: 'workflow-node-field harness-node-engine' }, [
      el('span', { class: 'workflow-node-field-label' }, 'kagent engine'),
      el('span', { class: 'workflow-node-pill' }, [pillGlyph(detail.pill, 'code'), el('span', {}, detail.pill)]),
      detail.short ? el('small', { class: `harness-engine-note harness-engine-note--${detail.tone}` }, [
        icon(detail.icon, { size: 11 }), detail.short,
      ]) : null,
      originChip(node, template),
    ])];
  }

  function engineDetail(template) {
    const engine = template.engine || {};
    if (!template.materializable) {
      return {
        pill: 'no CR',
        tone: 'warn',
        icon: 'info',
        short: 'no CR is rendered',
        text: 'No kagent CR is rendered for this harness: materialize skips the step, so it marks a stage in the lane rather than a runtime that executes there.',
      };
    }
    if (engine.mapped) {
      return {
        pill: String(engine.expected || 'byo'),
        tone: 'ok',
        icon: 'check',
        short: '',
        text: `This harness is one of the HARNESS_ENGINES entries, so its Harness CR names the ${engine.expected} engine directly.`,
      };
    }
    return {
      pill: 'byo',
      tone: 'warn',
      icon: 'alert',
      short: `${engine.expected || 'this harness'} falls back`,
      text: `This harness is not in HARNESS_ENGINES, so the Harness CR falls back to the generic ${engine.expected || 'byo'} engine: the CLI still runs inside the sandbox, but kagent does not name it, and nothing in the namespace says which harness a run used.`,
    };
  }

  function originChip(node, template) {
    const origin = originLabel(template.sovereign || node.sovereign);
    if (origin) return el('span', { class: 'harness-origin-chip' }, `${origin} · sovereign`);
    if (template.modelFamily === 'byok') return el('span', { class: 'harness-origin-chip harness-origin-chip--bring' }, 'origin depends on what you bring');
    return el('span', { class: 'harness-origin-chip harness-origin-chip--none' }, 'no sovereign claim');
  }

  // --- CR preview -------------------------------------------------------------

  /**
   * Renders one template's manifests and caches the served document strings. Returns the promise so
   * the bundle download can wait for every card in view; a card already settled or in flight is not
   * re-requested.
   */
  function requestPreview(nodeId) {
    const template = templateOf(nodeId);
    if (!template) return Promise.resolve();
    const existing = previews.get(template.id);
    if (existing) return existing.pending || Promise.resolve();
    const pending = api.crPreviewHarnessTemplate(template.id, { ...target })
      .then((payload) => {
        previews.set(template.id, { status: 'ready', payload, pending });
        rememberTarget(payload);
      })
      .catch((cause) => previews.set(template.id, {
        status: 'error',
        message: String((cause && cause.message) || cause),
        pending,
      }))
      .finally(() => {
        if (selected.kind === 'node' && selected.id === nodeId) renderInspector();
      });
    previews.set(template.id, { status: 'loading', pending });
    renderInspector();
    return pending;
  }

  /**
   * The names the renderer used, echoed back into the fields' placeholders. The bundle header prints
   * these rather than what was typed, so a blank field cannot make the file claim an empty namespace.
   */
  function rememberTarget(report) {
    if (!report || !Array.isArray(report.issues)) return;
    resolved.namespace = report.namespace || resolved.namespace;
    resolved.workerPool = report.workerPool || resolved.workerPool;
    hosts.namespaceInput.placeholder = resolved.namespace || 'namespace pending';
    hosts.workerPoolInput.placeholder = resolved.workerPool || 'pool pending';
    updateSummary();
  }

  function setTarget(key, field, raw) {
    const value = String(raw || '').trim();
    if (value && !TARGET_PATTERN.test(value)) {
      field.value = target[key];
      toast(`${key === 'namespace' ? 'The namespace' : 'The worker pool'} must be letters, digits, dot, dash, underscore or colon, up to 160 characters.`, 'err');
      return;
    }
    if (value === target[key]) return;
    target[key] = value;
    // Every cached report was rendered for the previous tenant namespace or pool, so none of it is
    // the page's truth anymore. The selected card refetches; the rest refetch when opened or bundled.
    previews.clear();
    requestPreview(selected.id);
    updateSummary();
    status(value
      ? `Re-rendering for ${key === 'namespace' ? value : `pool ${value}`}`
      : `Reverted ${key} to the platform default`, 'saved');
  }

  function targetField(key, label, id) {
    const input = el('input', {
      type: 'text',
      class: 'harness-target-input',
      id,
      name: id,
      spellcheck: 'false',
      autocomplete: 'off',
      maxlength: '160',
      'aria-label': label,
      placeholder: 'pending',
    });
    input.addEventListener('change', () => setTarget(key, input, input.value));
    hosts[`${key}Input`] = input;
    return el('label', {}, [label, input]);
  }

  /** The templates the origin filter leaves in view, in the order the cards are placed on the canvas. */
  function visibleTemplates() {
    const order = Object.keys(PLACEMENT);
    const rank = (id) => {
      const at = order.indexOf(id);
      return at < 0 ? order.length : at;
    };
    return templates.filter((template) => !isDimmed(template)).sort((a, b) => rank(a.id) - rank(b.id));
  }

  function saveYaml(fileName, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/yaml;charset=utf-8' }));
    const link = el('a', { href: url, download: fileName });
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  /**
   * Bundles every card in view. The manifests come from the same cached strings the aside prints, so
   * the downloaded file and the page cannot disagree — but only for a preview that has resolved, which
   * is why the whole visible set is awaited first. Nothing here posts: the route is GET-only.
   */
  async function downloadBundle() {
    const shown = visibleTemplates();
    if (!shown.length) {
      toast('No card is in view, so there is nothing to bundle. Clear the origin filter first.', 'err');
      return;
    }
    hosts.download.disabled = true;
    status(`Rendering ${shown.length} harness manifests…`);
    try {
      await Promise.all(shown.map((template) => requestPreview(template.id)));
      const bundle = buildHarnessBundle({
        templates: shown.map((template) => ({
          ...template,
          stage: PLACEMENT[template.id]?.stage || '',
          lane: PLACEMENT[template.id]?.lane || '',
        })),
        previews,
        organization,
        fallback: resolved,
      });
      if (!bundle.objects) {
        status(`${bundle.commented} harnesses in view render no CR`, 'error');
        toast(`None of the ${shown.length} harnesses in view renders a kagent object, so there is no manifest to download.`, 'err');
        return;
      }
      const tenant = String(resolved.namespace || 'tenant').replace(/[^A-Za-z0-9._-]/g, '_');
      saveYaml(`kagent-harnesses-${tenant}-${bundle.included}-${new Date().toISOString().slice(0, 10)}.yaml`, bundle.text);
      const gaps = [
        bundle.commented ? `${bundle.commented} render no CR` : '',
        bundle.missing ? `${bundle.missing} did not resolve` : '',
      ].filter(Boolean).join(' · ');
      status(`${bundle.objects} manifests · ${bundle.included} of ${shown.length} harnesses${gaps ? ` · ${gaps}` : ''}`, 'saved');
      toast(`Downloaded ${bundle.objects} manifests from ${bundle.included} harnesses${gaps ? ` (${gaps})` : ''}.`, 'ok');
    } catch (cause) {
      status('The bundle could not be rendered', 'error');
      toast(`Download failed: ${String((cause && cause.message) || cause)}`, 'err');
    } finally {
      hosts.download.disabled = false;
    }
  }

  function retryPreview(templateId) {
    previews.delete(templateId);
    renderInspector();
    requestPreview(templateId);
  }

  function copyButton(text, label) {
    const button = el('button', { type: 'button', class: 'btn harness-copy' }, 'Copy');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        toast(`${label} copied to the clipboard.`, 'ok');
      } catch {
        toast('This browser blocked the clipboard. Select the manifest and copy it manually.', 'err');
      }
    });
    return button;
  }

  function documentBlock(doc, owner) {
    return el('details', { class: 'harness-cr-doc' }, [
      el('summary', {}, [
        el('code', {}, `${doc.kind.toLowerCase()}/${doc.name}`),
        owner ? el('small', { class: 'muted' }, ` · ${owner}`) : null,
      ]),
      el('div', { class: 'harness-cr-actions' }, [copyButton(doc.yaml, `${doc.kind} ${doc.name}`)]),
      el('pre', { class: 'harness-cr-yaml', tabindex: '0' }, doc.yaml),
    ]);
  }

  function placementCell(state) {
    if (state === 'unchanged') return { key: 'same', label: 'unchanged' };
    if (state === 'changed') return { key: 'drift', label: 'changed since' };
    return { key: 'absent', label: 'not created' };
  }

  function previewBody(template) {
    const entry = previews.get(template.id);
    if (!entry || entry.status === 'loading') {
      return el('p', { class: 'muted harness-preview-status' }, 'Rendering the manifests this template would produce…');
    }
    if (entry.status === 'error') {
      const retry = el('button', { type: 'button', class: 'btn' }, 'Try again');
      retry.addEventListener('click', () => retryPreview(template.id));
      return el('div', { class: 'harness-preview-failed', role: 'alert' }, [
        el('p', {}, `The preview could not be rendered: ${entry.message}`),
        el('p', { class: 'muted' }, 'Nothing was written. The registry entry above still describes the configuration.'),
        retry,
      ]);
    }
    const report = entry.payload && Array.isArray(entry.payload.issues) ? entry.payload : null;
    if (!report) {
      return el('p', { class: 'harness-preview-status harness-preview-status--error' }, 'The preview answered without a report.');
    }
    const rows = (level) => report.issues.filter((issue) => issue.level === level);
    // Rows that compare this template's declaration against the rendered body are the
    // materialize path's gap, not the operator's choice: that path builds the
    // ModelConfig from the lane's model and emits no EgressPolicy at all. Saying so
    // keeps an operator from hunting a mistake they never made.
    const rendererGap = report.issues.some((issue) => issue.code === 'egressPolicyNotRendered'
      || (typeof issue.field === 'string' && issue.field.startsWith('modelConfig.')));
    const documents = [
      ...(report.runtime || []).map((doc) => documentBlock(doc, 'runtime')),
      ...(report.agents || []).flatMap((agent) => (agent.documents || []).map((doc) => documentBlock(doc, agent.node || 'agent'))),
    ];
    const drift = report.drift || [];
    return el('div', { class: 'workflow-preflight-report harness-preview', dataset: { verdict: report.ok ? 'ready' : 'blocked' } }, [
      el('p', { class: 'workflow-preflight-verdict' }, [
        icon(report.ok ? 'check' : 'alert', { size: 14 }),
        report.ok
          ? `Materializes ${documents.length} kagent object${documents.length === 1 ? '' : 's'} in ${report.namespace}.`
          : `${rows('error').length} thing${rows('error').length === 1 ? '' : 's'} stand${rows('error').length === 1 ? 's' : ''} between this template and a run.`,
      ]),
      rendererGap ? el('p', { class: 'harness-preview-caveat' }, [
        icon('info', { size: 13 }),
        el('span', {}, 'The model-config and egress rows are the platform’s renderer diverging from this template, not a value you set: materialize builds the ModelConfig from the lane’s model and writes no EgressPolicy object. The registry entry above is the configuration the template asks for.'),
      ]) : null,
      // The renderer's own answer, read off the Harness body rather than the registry's
      // claim — so the row that says "no engine mapping" is one the cluster agrees with.
      (report.harnessEngines || []).length ? el('ul', { class: 'harness-preview-engines' }, report.harnessEngines.map((row) => el('li', {}, [
        el('code', {}, row.harness),
        icon('right', { size: 11 }),
        el('code', {}, row.engine),
        el('small', { class: `harness-engine-state harness-engine-state--${row.mapped ? 'ok' : 'warn'}` },
          row.mapped ? 'named in the Harness CR' : 'unmapped: the generic kagent engine runs it'),
      ]))) : null,
      ...PREVIEW_LEVELS.filter((level) => rows(level).length).map((level) => el('div', {
        class: `workflow-preflight-group workflow-preflight-group--${level}`,
      }, [
        el('h4', {}, PREVIEW_LABELS[level]),
        el('ul', {}, rows(level).map((issue) => el('li', {}, [
          el('code', {}, issue.code),
          ' ',
          issue.message,
          issue.node ? el('small', { class: 'muted' }, ` · ${issue.node}`) : null,
        ]))),
      ])),
      drift.length ? el('details', { class: 'workflow-preflight-crs' }, [
        el('summary', {}, `Against the namespace: ${drift.length} Agent${drift.length === 1 ? '' : 's'}`),
        el('table', {}, [
          el('thead', {}, el('tr', {}, [el('th', {}, 'Step'), el('th', {}, 'Name'), el('th', {}, 'In the namespace')])),
          el('tbody', {}, drift.map((row) => el('tr', {}, [
            el('td', {}, row.node || '—'),
            el('td', {}, el('code', {}, row.name)),
            el('td', { dataset: { state: placementCell(row.state).key } }, placementCell(row.state).label),
          ]))),
        ]),
      ]) : null,
      documents.length ? el('div', { class: 'harness-cr-list' }, [
        el('h4', {}, `Manifests · ${report.apiVersion} · prefix ${report.prefix}`),
        ...documents,
      ]) : null,
      !documents.length ? el('p', { class: 'muted' }, 'This template renders no kagent objects at all.') : null,
    ]);
  }

  // --- panels -----------------------------------------------------------------

  function panelHeader(title, subtitle, closeLabel, closeClass) {
    const close = el('button', {
      type: 'button', class: 'workflow-icon-button workflow-panel-close', 'aria-label': closeLabel,
    }, icon('close', { size: 15 }));
    close.addEventListener('click', () => designer?.classList.remove(closeClass));
    return el('div', { class: 'workflow-panel-header' }, [
      el('div', {}, [el('strong', {}, title), subtitle ? el('small', {}, subtitle) : null]),
      close,
    ]);
  }

  function renderPalette() {
    if (!hosts.palette) return;
    const sections = [
      el('section', { class: 'workflow-palette-section' }, [
        el('h3', {}, 'Reading this tree'),
        el('div', { class: 'harness-legend' }, LEGEND_ROWS.map(([key, title, text]) => el('div', {
          class: `harness-legend-row harness-legend-row--${key}`,
        }, [
          el('span', { class: 'harness-legend-swatch', 'aria-hidden': 'true' }),
          el('div', {}, [el('strong', {}, title), el('small', {}, text)]),
        ]))),
        el('p', { class: 'muted harness-legend-loop' }, [
          icon('history', { size: 12 }),
          ' The dashed amber edge is a rollback the graph cannot hold: workflow edges may not point backwards, so it is drawn as an overlay and no lane can save it.',
        ]),
      ]),
      el('section', { class: 'workflow-palette-section' }, [
        el('h3', {}, 'All harness templates'),
        el('div', { class: 'workflow-palette-list' }, templates.map((template) => templateRow(template))),
      ]),
    ];
    if (catalog.harnessTemplateProblems.length) {
      sections.push(el('section', { class: 'workflow-palette-section' }, [
        el('h3', {}, 'Registry problems'),
        el('ul', { class: 'harness-problems', role: 'alert' }, catalog.harnessTemplateProblems.map((problem) => el('li', {}, problem))),
      ]));
    }
    if (catalog.harnessTemplateGaps.length) {
      sections.push(el('section', { class: 'workflow-palette-section' }, [
        el('h3', {}, 'Harnesses without a template'),
        el('div', { class: 'workflow-palette-list' }, catalog.harnessTemplateGaps.map((gap) => el('article', {
          class: 'workflow-palette-item harness-gap',
        }, [
          el('span', { class: 'workflow-palette-icon workflow-palette-icon--agent' }, icon('info', { size: 16 })),
          el('div', { class: 'workflow-palette-copy' }, [
            el('strong', {}, gap.harness),
            el('small', {}, gap.reason),
          ]),
        ]))),
      ]));
    }
    clear(hosts.palette).append(
      panelHeader('Harness legend', 'What the cards, edges and chips mean', 'Close the harness legend', 'is-palette-open'),
      el('div', { class: 'workflow-panel-body' }, [
        el('p', { class: 'muted' }, 'One card per pre-stored template: the harness, its model family, its ModelConfig, egress, tools, plugins and context window, as one configuration — not a matrix of every combination.'),
        ...sections,
      ]),
    );
  }

  function templateRow(template) {
    const active = selected.kind === 'node' && selected.id === template.id;
    const row = el('button', {
      type: 'button',
      class: `workflow-palette-item harness-template-row${active ? ' is-selected' : ''}${isDimmed(template) ? ' is-dimmed' : ''}`,
      'aria-pressed': String(active),
      dataset: { harnessTemplate: template.id },
    }, [
      el('span', { class: 'workflow-palette-icon workflow-palette-icon--agent' }, pillGlyph(template.harness, 'code')),
      el('div', { class: 'workflow-palette-copy' }, [
        el('strong', {}, template.label),
        el('small', {}, template.summary),
        el('span', { class: 'workflow-palette-meta' }, [
          template.harness,
          originLabel(template.sovereign) ? ` · ${originLabel(template.sovereign)}` : ' · bring your own key',
          template.materializable ? '' : ' · no kagent CR',
          PLACEMENT[template.id] ? '' : ' · not on the canvas',
        ]),
      ]),
    ]);
    row.addEventListener('click', () => {
      selectItem('node', template.id);
      renderPalette();
    });
    return row;
  }

  function configList(template) {
    const rows = [];
    if (template.modelConfig) {
      rows.push(['ModelConfig', template.modelConfig.name, template.modelConfig.provider
        ? `${template.modelConfig.provider} · ${template.modelConfig.model}` : '']);
    }
    if ((template.egress || []).length) {
      rows.push(['Egress', template.egress.map((policy) => policy.name).join(', '), '']);
    }
    if ((template.tools || []).length) {
      rows.push(['Tools', template.tools.map((tool) => tool.server || tool.name || tool.kind).join(', '), '']);
    }
    if ((template.plugins || []).length) {
      rows.push(['Plugins', `${template.plugins.length} bundle${template.plugins.length === 1 ? '' : 's'}`,
        template.plugins.map((plugin) => String(plugin.source?.oci || plugin.source?.name || '').split('/').pop()).filter(Boolean).join(' · ')]);
    }
    if (template.context) {
      rows.push(['Context', `${template.context.contextWindow?.toLocaleString?.() ?? template.context.contextWindow} in · ${template.context.maxOutputTokens?.toLocaleString?.() ?? template.context.maxOutputTokens} out`, '']);
    }
    if (!rows.length) {
      return el('p', { class: 'muted' }, 'This entry configures no kagent runtime object: it marks a step in the lane only.');
    }
    return el('dl', { class: 'harness-config' }, rows.flatMap(([label, value, detail]) => [
      el('dt', {}, label),
      el('dd', {}, [el('code', {}, value), detail ? el('small', { class: 'muted' }, ` ${detail}`) : null]),
    ]));
  }

  function renderInspector() {
    if (!hosts.inspector) return;
    const template = templateOf(selected.id);
    const node = graph.nodes.find((candidate) => candidate.id === selected.id);
    if (!template && !node) {
      clear(hosts.inspector).append(
        panelHeader('Harness inspector', 'Select a card', 'Close inspector', 'is-inspector-open'),
        el('div', { class: 'workflow-panel-body' }, [
          el('p', { class: 'muted' }, 'Nothing is selected. Every card on this canvas is one pre-stored harness template, a decision gate, or a human sign-off.'),
        ]),
      );
      return;
    }
    if (!template) {
      clear(hosts.inspector).append(
        panelHeader(nodeLabel(node), nodeKindLabel(node)),
        el('div', { class: 'workflow-panel-body' }, decisionBody(node)),
      );
      return;
    }
    const detail = engineDetail(template);
    clear(hosts.inspector).append(
      panelHeader(template.label, `${template.harness} · ${originLabel(template.sovereign) || 'origin not sovereign'}`),
      el('div', { class: 'workflow-panel-body' }, [
        el('p', {}, template.summary),
        el('p', { class: 'muted harness-stage' }, `${PLACEMENT[template.id]?.stage || 'No stage'} stage · fills the lane step "${template.node.refId}"`),
        el('p', { class: `harness-engine-explainer harness-engine-explainer--${detail.tone}` }, [
          icon(detail.icon, { size: 13 }), detail.text,
        ]),
        !PLACEMENT[template.id] ? el('p', { class: 'harness-unplaced' }, 'This template has no position on the canvas above: the tree is authored, and a new registry entry needs a stage chosen for it. Everything below still describes it.') : null,
        originEvidence(template) ? el('p', { class: 'muted harness-origin-evidence' }, [
          icon('graph', { size: 12 }),
          el('span', {}, `Origin evidence: ${originEvidence(template)}`),
        ]) : null,
        configList(template),
        previewHeading(template),
        previewBody(template),
        (template.notes || []).length ? el('details', { class: 'harness-notes' }, [
          el('summary', {}, `${template.notes.length} configuration note${template.notes.length === 1 ? '' : 's'} from the registry`),
          el('ul', {}, template.notes.map((note) => el('li', {}, note))),
        ]) : null,
        el('p', { class: 'muted harness-cta' }, [
          'This page renders and reads; it never writes. To run one of these, copy the configuration onto a lane in the ',
          el('a', { href: '#/workflows' }, 'Workflow designer'), '.',
        ]),
      ]),
    );
  }

  function previewHeading(template) {
    const heading = el('h4', { class: 'harness-preview-title' }, [
      icon('board', { size: 13 }),
      template.crKinds.length ? `kagent CRs: ${template.crKinds.join(', ')}` : 'kagent CRs: none',
    ]);
    return heading;
  }

  function decisionBody(node) {
    if (node.kind === 'gate') {
      const cards = node.gateConfig?.cards || [];
      return [
        el('p', {}, 'The gate between the specification stage and any planning harness: no lane continues until every card meets its own threshold.'),
        cards.length ? el('ul', { class: 'harness-criteria' }, cards.map((card) => el('li', {}, [
          el('strong', {}, card.title),
          card.threshold ? ` · pass at ${card.threshold}%` : '',
        ]))) : el('p', { class: 'workflow-inline-warning' }, 'No assessment-card template reached this organization, so this gate has no criteria to show. The Workflow designer seeds one from the tenant review.'),
        el('p', { class: 'muted' }, 'Double-click the diamond on the canvas to open the same review the designer uses. It is read-only here.'),
      ];
    }
    return [
      el('p', {}, node.description || 'A human decision between two stages.'),
      (node.reviewCriteria || []).length ? el('ul', { class: 'harness-criteria' }, node.reviewCriteria.map((row) => el('li', {}, row))) : null,
      el('p', { class: 'muted' }, `Role required: ${node.requiredRole || 'human reviewer'}.`),
      node.rejectionHandling ? el('p', { class: 'harness-return' }, [icon('history', { size: 12 }), node.rejectionHandling]) : null,
    ];
  }

  function setFilter(next) {
    filter = next;
    applyOriginFilter(graph.nodes, filter);
    renderFilters();
    renderPalette();
    canvasController?.render();
    updateSummary();
  }

  function renderFilters() {
    if (!hosts.filters) return;
    const present = ['all', ...Object.keys(ORIGIN_LABELS).filter((region) => templates.some((template) => template.sovereign === region))];
    clear(hosts.filters).append(...present.map((value) => {
      const button = el('button', {
        type: 'button',
        class: `harness-filter${filter === value ? ' is-active' : ''}`,
        'aria-pressed': String(filter === value),
      }, value === 'all' ? 'All origins' : originLabel(value));
      button.addEventListener('click', () => setFilter(value));
      return button;
    }));
  }

  function updateSummary() {
    const materializable = templates.filter((template) => template.materializable).length;
    const shown = graph.nodes.filter((node) => node.kind === 'agent' && !node.dimmed).length;
    hosts.summary.textContent = `${templates.length} templates · ${materializable} materialize on kagent`
      + `${filter === 'all' ? '' : ` · ${shown} of ${templates.length} cards from this origin`}`
      // Stated because the manifests below are for one tenant namespace and one pool, and an operator
      // who typed neither still needs to see which ones the renderer used.
      + ` · ${resolved.namespace || 'namespace pending'} · pool ${resolved.workerPool || 'pending'}`;
  }

  function status(text, state = '') {
    hosts.status.textContent = text;
    hosts.status.dataset.state = state;
  }

  function mount() {
    hosts.filters = el('div', { class: 'harness-filters', role: 'group', 'aria-label': 'Filter cards by sovereign origin' });
    const namespaceField = targetField('namespace', 'Tenant namespace', 'harness-tenant-namespace');
    const workerPoolField = targetField('workerPool', 'Worker pool', 'harness-worker-pool');
    hosts.download = el('button', {
      type: 'button',
      class: 'btn harness-download',
      title: 'Downloads one YAML file holding every manifest shown above, for the tenant namespace and worker pool the previews were rendered against. GET requests only; nothing is applied.',
    }, 'Download harnesses');
    hosts.download.addEventListener('click', () => { downloadBundle(); });
    hosts.summary = el('span', { class: 'workflow-summary' });
    hosts.status = el('span', { class: 'workflow-toolbar-status', role: 'status', 'aria-live': 'polite' }, 'Read-only');
    hosts.palette = el('aside', { class: 'workflow-panel workflow-palette', 'aria-label': 'Harness legend and template index' });
    hosts.canvas = el('section', { class: 'workflow-canvas-shell', 'aria-label': 'Harness decision tree canvas' });
    hosts.inspector = el('aside', { class: 'workflow-panel workflow-inspector', 'aria-label': 'Harness inspector' });
    designer = el('div', { class: 'workflow-designer' }, [hosts.palette, hosts.canvas, hosts.inspector]);
    const header = el('header', { class: 'workflow-header' }, [
      el('div', { class: 'workflow-header-copy' }, [
        el('span', { class: 'workflow-eyebrow' }, 'Harness catalog'),
        el('div', { class: 'workflow-title-row' }, [
          el('h1', { class: 'workflow-title' }, `${organization.name} harness templates`),
          el('span', { class: 'workflow-scope-badge' }, 'Read-only'),
          el('span', {
            class: 'workflow-prototype-badge',
            title: 'Harnesses run on the kagent runtime of a published lane. This page shows what each one would render; a lane is built in the Workflow designer.',
          }, 'No writes'),
        ]),
        el('p', {}, 'One card per pre-stored harness: the harness, its model family, its ModelConfig, egress, tools, plugins and context window, placed on the lifecycle stage it fills — with the kagent custom resources each configuration really renders.'),
        hosts.filters,
        hosts.summary,
      ]),
      el('div', { class: 'workflow-toolbar' }, [
        el('div', { class: 'workflow-toolbar-group harness-target-group' }, [namespaceField, workerPoolField]),
        el('div', { class: 'workflow-toolbar-group' }, [
          el('a', { class: 'btn', href: '#/workflows' }, 'Open the designer'),
          hosts.download,
        ]),
        hosts.status,
      ]),
    ]);
    const page = el('section', {
      class: 'workflow-page harness-page is-readonly',
      'aria-readonly': 'true',
      dataset: { organizationId: organization.id, editable: 'false' },
    }, [
      header,
      el('div', { class: 'workflow-readonly-banner', role: 'note' }, [
        icon('info', { size: 16 }),
        el('span', {}, 'This page reads the platform registry and renders manifests. It saves nothing: no draft, no workflow, no kagent object.'),
      ]),
      !gateTemplate ? el('div', { class: 'workflow-recovery-banner', role: 'status' }, [
        icon('info', { size: 16 }),
        el('span', {}, 'The tenant assessment-card template could not be read, so the Specs gate shows no criteria. The harness cards and their manifests are unaffected.'),
      ]) : null,
      designer,
    ]);
    clear(view).append(page);
    mountCanvas();
    renderFilters();
    renderPalette();
    renderInspector();
    canvasController.render();
    updateSummary();
    status(`Catalog · ${templates.length} templates`, 'saved');
    requestPreview(selected.id);
  }

  mount();
}
