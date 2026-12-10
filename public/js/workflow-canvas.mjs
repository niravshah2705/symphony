// The workflow canvas, extracted from views/workflows.js so a second page can
// draw the same graph without a second copy of drawEdges.
//
// Two rules govern this module. First: no implicit closure. Every fact that
// belongs to the caller — whether the graph is editable, what is selected, where
// a connection is mid-way from, which model families the catalog served — arrives
// through an explicit `ctx` object at render time, never through a variable this
// file captured. Second: this module renders and reports; it never persists. A
// drag that ends calls `onCommit` and the caller decides whether that is a draft,
// a push, or a refusal, because the rules for that differ per page.
//
// The visual identity is load-bearing: e2e/workflow-designer.spec.js drives drag,
// connect, zoom, palette drop and scroll persistence against the exact DOM this
// produces (`workflow-node`, `workflow-edge-hit`, `data-node-id`), and
// nodeStatusChip's "exactly one status chip per card" rule is what the canvas
// tests scan. Reordering a card here is a behaviour change, not a refactor.

import { clear, el, toast } from './dom.js';
import { brandIcon, brandIconNames, icon } from './icons.js';
import { gateSummaryText, gateVerdict } from './workflow-gate.mjs';
import {
  TASK_TIERS,
  findAgentProfile,
  findContextProfile,
  graphSummary,
  moveNode,
} from './workflow-designer-model.mjs';

// The single source of the stage's geometry. A second page that lays out cards
// must read these, not re-spell them, or two canvases silently disagree.
export const CANVAS = Object.freeze({
  WIDTH: 2500,
  HEIGHT: 1040,
  NODE_WIDTH: 310,
  // A decision gate is a waypoint on the lane, not a card: it is drawn as the
  // compact diamond so it fits the gutter between two agent cards.
  GATE_NODE_WIDTH: 150,
  NODE_ANCHOR_Y: 58,
  GATE_NODE_ANCHOR_Y: 29,
  // Start and End are lane markers rather than steps: a compact pill, so the lane
  // reads as begin → work → done instead of three cards of identical weight.
  MARKER_NODE_WIDTH: 178,
  MARKER_NODE_ANCHOR_Y: 28,
  GRID_SIZE: 20,
  MIN_ZOOM: 0.3,
  MAX_ZOOM: 1.4,
  ZOOM_STEP: 0.1,
  NODE_BINDING_ROWS_MAX: 4,
  GATE_CRITERIA_MAX: 2,
  SVG_NS: 'http://www.w3.org/2000/svg',
});

export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || minimum));
}

export function snap(value) {
  return Math.round((Number(value) || 0) / CANVAS.GRID_SIZE) * CANVAS.GRID_SIZE;
}

export function deepClone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

export function svgElement(name, attrs = {}) {
  const node = document.createElementNS(CANVAS.SVG_NS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

// ------------------------------------------------------------------ card labels

/**
 * The env rows a publish would actually carry. Everything else is already gone:
 * the model drops unnamed rows, reserved names and credential-shaped pairs on
 * normalize, so the editor must not offer back what the CRD will refuse.
 */
export function envRowsOf(node) {
  const rows = node && node.kagentSpec && Array.isArray(node.kagentSpec.env) ? node.kagentSpec.env : [];
  return rows.filter((row) => row && typeof row.name === 'string' && row.name);
}

/**
 * Card footer: which runtime a publish of this node would target. A node says
 * "Agent profile" without that and the canvas then looks identical whether it
 * will render kagent CRDs or a substrate actor — which is the one thing an
 * operator needs before clicking publish.
 */
export function agentRuntimeSummary(node) {
  const parts = [node.backend === 'kagent' ? 'kagent' : 'substrate'];
  if (node.backend === 'kagent' && node.harness) parts.push(node.harness);
  parts.push(node.taskTier || 'medium');
  return parts.join(' · ');
}

export function nodeLabel(node, state) {
  if (node.name) return node.name;
  if (node.kind === 'agent') return findAgentProfile(node.refId, state)?.name || 'Agent';
  if (node.kind === 'environment') return findContextProfile(node.refId, state)?.name || 'Context';
  if (node.kind === 'start') return 'Start';
  if (node.kind === 'end') return 'End';
  return 'Human approval';
}

export function nodeDescription(node, state) {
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
export function gateBadge(node) {
  const verdict = gateVerdict(node.gateConfig?.cards);
  if (!verdict.total) return 'No assessment cards';
  if (verdict.unassessed) return `${verdict.total} cards · ${verdict.unassessed} not assessed`;
  return verdict.passed
    ? `${verdict.total} cards met · ${verdict.overall}% overall`
    : `${verdict.met}/${verdict.total} cards met`;
}

export function isMarkerNode(node) {
  return Boolean(node) && (node.kind === 'start' || node.kind === 'end');
}

export function nodeWidth(node) {
  if (!node) return CANVAS.NODE_WIDTH;
  if (node.kind === 'gate') return CANVAS.GATE_NODE_WIDTH;
  return isMarkerNode(node) ? CANVAS.MARKER_NODE_WIDTH : CANVAS.NODE_WIDTH;
}

export function nodeAnchorY(node) {
  if (!node) return CANVAS.NODE_ANCHOR_Y;
  if (node.kind === 'gate') return CANVAS.GATE_NODE_ANCHOR_Y;
  return isMarkerNode(node) ? CANVAS.MARKER_NODE_ANCHOR_Y : CANVAS.NODE_ANCHOR_Y;
}

/** What the gate actually scores — the caption lists the cards, not a restate of the verdict. */
export function gateCriteriaTitles(node) {
  const titles = (node.gateConfig?.cards || [])
    .map((card) => String(card.title || '').trim())
    .filter(Boolean);
  if (titles.length > CANVAS.GATE_CRITERIA_MAX) titles.splice(CANVAS.GATE_CRITERIA_MAX, 0, `+${titles.length - CANVAS.GATE_CRITERIA_MAX} more`);
  return titles.slice(0, CANVAS.GATE_CRITERIA_MAX + 1);
}

export function nodeKindLabel(node, state) {
  if (node.kind === 'approval') return 'Human gate';
  if (node.kind === 'gate') return 'Decision gate';
  if (node.kind === 'environment') return 'Environment';
  if (node.kind === 'start') return 'Start';
  if (node.kind === 'end') return 'End';
  return findAgentProfile(node.refId, state)?.category || 'Agent';
}

export function nodeIconName(node) {
  if (node.kind === 'approval') return 'check';
  if (node.kind === 'gate') return 'board';
  if (node.kind === 'environment') return 'sliders';
  if (node.kind === 'start') return 'node-start';
  if (node.kind === 'end') return 'node-end';
  return 'spark';
}

/**
 * Header chip. Every card carries exactly one `.workflow-node-status`: the
 * canvas is scanned by the tests as "one status per node", so a second chip on
 * any card would make the count meaningless.
 */
export function nodeStatusChip(node, summary) {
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
export function artifactSourceLabel(source) {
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
export function nodeBindingRows(node) {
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

// ------------------------------------------------------------------ edge layer

/**
 * Connections as cubic beziers from the source's right edge to the target's left,
 * anchored per node kind so a gate diamond and a lane marker connect at their own
 * middle rather than an agent card's header. The svg is emptied and rebuilt: an
 * edge's geometry depends on two nodes, so a partial update could not be correct.
 *
 * `ctx` carries the selection and the state at the moment of drawing, because a
 * drag re-draws edges against a working clone while the selection must not move.
 */
export function drawEdges(svg, workflow, ctx = {}) {
  const selected = ctx.selected || { kind: '', id: '' };
  const state = ctx.state;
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
    // An edge into or out of a card the caller's view filter dims fades with it, so
    // the tree reads as one filtered picture rather than dimmed cards still wired up
    // with full-strength arrows.
    const faded = source.dimmed === true || target.dimmed === true;
    const group = svgElement('g', {
      class: `workflow-edge-group${isSelected ? ' is-selected' : ''}${faded ? ' is-dimmed' : ''}`,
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
      if (ctx.onSelect) ctx.onSelect('edge', edge.id);
      if (restoreFocus && ctx.onRestoreFocus) ctx.onRestoreFocus('edge', edge.id);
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
  // A loopback the graph cannot hold. The model refuses cycles, so a lane that
  // returns to an earlier step is drawn here instead of stored: same anchor and
  // bezier math as a real edge, `is-pending` styling rather than a solid one, and
  // deliberately no hit path — an overlay that cannot be selected cannot be
  // saved, which is the whole reason it is an overlay.
  for (const loop of ctx.pendingEdges || []) {
    const source = nodes.get(loop.source);
    const target = nodes.get(loop.target);
    if (!source || !target) continue;
    const x1 = source.x + nodeWidth(source);
    const y1 = source.y + nodeAnchorY(source);
    const x2 = target.x;
    const y2 = target.y + nodeAnchorY(target);
    const bend = Math.max(70, Math.abs(x2 - x1) * 0.42);
    const direction = x2 >= x1 ? 1 : -1;
    const group = svgElement('g', { class: 'workflow-edge-group is-pending', 'aria-hidden': 'true' });
    group.append(svgElement('path', {
      d: `M ${x1} ${y1} C ${x1 + bend * direction} ${y1}, ${x2 - bend * direction} ${y2}, ${x2} ${y2}`,
      class: 'workflow-edge is-pending',
      'marker-end': 'url(#workflow-arrow)',
    }));
    if (loop.label) {
      const text = svgElement('text', {
        x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) - 8, class: 'workflow-edge-label', 'text-anchor': 'middle',
      });
      text.textContent = loop.label;
      group.append(text);
    }
    svg.append(group);
  }
}

// ------------------------------------------------------------------ node cards

/**
 * A pill glyph, chosen by the registry that actually knows the name. Served
 * family icons are a mix — `anthropic`, `openai`, `gemini`, `byom` are
 * BRAND_ICON_PATHS entries while `graph` (Bedrock) and `chart` are line icons —
 * and `icon()` silently substitutes the `info` circle for a name it does not
 * carry, which is how every family pill on the Workflow page rendered the same
 * grey disc. Picking by membership rather than by call site means a line-icon
 * family keeps its mark and a brand keeps its glyph.
 */
export function pillGlyph(name, fallback) {
  const value = name || fallback;
  return brandIconNames.includes(value) ? brandIcon(value, { size: 12 }) : icon(value, { size: 12 });
}

/**
 * The agent card's body blocks, in the order an operator reads them: which
 * harness runs it, which model family it draws on, how hard a tier it is
 * cleared for, what it is wired to, and the instruction it carries. Each block
 * is omitted when the field is empty — a card must not imply a binding the
 * saved graph does not have.
 */
export function agentCardSections(node, ctx = {}) {
  const spec = node.kagentSpec || {};
  const state = ctx.state;
  const canEdit = Boolean(ctx.canEdit);
  const out = [];
  const metaRow = (label, value, glyph) => el('div', { class: 'workflow-node-field' }, [
    el('span', { class: 'workflow-node-field-label' }, label),
    el('span', { class: 'workflow-node-pill' }, [glyph || null, el('span', {}, value)]),
  ]);

  if (node.harness) out.push(metaRow('Harness', node.harness, pillGlyph(node.harness === 'deepagent' ? 'deepagent' : 'code')));
  if (node.modelFamily) {
    const family = ctx.modelFamilyRecord ? ctx.modelFamilyRecord(node.modelFamily) : null;
    out.push(metaRow('Model family', family ? family.label : node.modelFamily, pillGlyph(family && family.icon, 'byom')));
  }
  if (node.taskTier) {
    out.push(el('div', { class: 'workflow-node-field workflow-node-field--tiers' }, [
      el('span', { class: 'workflow-node-field-label' }, 'Task tier'),
      el('div', { class: 'workflow-node-tiers' }, TASK_TIERS.map((tier) => el('span', {
        class: `workflow-node-tier${tier === node.taskTier ? ' is-active' : ''}`,
      }, tier))),
    ]));
  }

  // A caller's own card block. The harness page states which kagent engine a
  // harness really renders on, which is a fact about that page's purpose and not
  // about every graph — so it arrives as a callback rather than as a field the
  // canvas knows the name of.
  if (ctx.cardSections) out.push(...(ctx.cardSections(node) || []));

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
      if (ctx.onSelect) ctx.onSelect('node', node.id);
    });
  }

  const rows = nodeBindingRows(node);
  if (rows.length) {
    const shown = rows.slice(0, CANVAS.NODE_BINDING_ROWS_MAX);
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

export function attachNodeDrag(nodeElement, node, workflow, svg, ctx = {}) {
  const handle = nodeElement.querySelector('.workflow-node-header');
  if (!handle || !ctx.canEdit) return;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target.closest('button')) return;
    event.preventDefault();
    if (ctx.markSelected) ctx.markSelected('node', node.id);
    const working = deepClone(workflow);
    const moving = working.nodes.find((candidate) => candidate.id === node.id);
    const zoom = workflow.viewport?.zoom || 1;
    const start = { x: event.clientX, y: event.clientY, nodeX: moving.x, nodeY: moving.y };
    nodeElement.classList.add('is-dragging');
    document.body.classList.add('workflow-dragging');
    const onMove = (moveEvent) => {
      moving.x = clamp(snap(start.nodeX + (moveEvent.clientX - start.x) / zoom), 0, CANVAS.WIDTH - nodeWidth(node));
      moving.y = clamp(snap(start.nodeY + (moveEvent.clientY - start.y) / zoom), 0, CANVAS.HEIGHT - 150);
      nodeElement.style.left = `${moving.x}px`;
      nodeElement.style.top = `${moving.y}px`;
      drawEdges(svg, working, ctx);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.classList.remove('workflow-dragging');
      const result = moveNode(workflow, node.id, { x: moving.x, y: moving.y });
      if (result.ok && ctx.onCommit) ctx.onCommit(result.workflow, { inspector: true, controls: false });
      else if (ctx.onRedrawCanvas) ctx.onRedrawCanvas();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  });
}

export function renderNode(node, workflow, summary, svg, ctx = {}) {
  const state = ctx.state;
  const canEdit = Boolean(ctx.canEdit);
  const connectSource = ctx.connectSource || '';
  const selected = ctx.selected || { kind: '', id: '' };
  const standalone = summary.standaloneNodeIds.includes(node.id);
  const active = selected.kind === 'node' && selected.id === node.id;
  const inputPort = el('button', {
    type: 'button', class: 'workflow-port workflow-port--input',
    disabled: !canEdit || !connectSource || connectSource === node.id,
    'aria-label': connectSource ? `Connect selected node to ${nodeLabel(node, state)}` : `Input port for ${nodeLabel(node, state)}`,
    title: connectSource ? 'Complete connection' : 'Select another node output first',
  });
  inputPort.addEventListener('click', (event) => { event.stopPropagation(); if (ctx.onFinishConnection) ctx.onFinishConnection(node.id); });
  const outputPort = el('button', {
    type: 'button', class: 'workflow-port workflow-port--output', disabled: !canEdit,
    'aria-label': `Start connection from ${nodeLabel(node, state)}`,
    'aria-pressed': connectSource === node.id ? 'true' : 'false', title: 'Start connection',
  });
  outputPort.addEventListener('click', (event) => { event.stopPropagation(); if (ctx.onBeginConnection) ctx.onBeginConnection(node.id); });
  const egressRefs = (node.kagentSpec && node.kagentSpec.egressPolicyRefs) || [];
  const profile = node.kind === 'agent' ? findAgentProfile(node.refId, state) : null;
  const gateTitles = node.kind === 'gate' ? gateCriteriaTitles(node) : [];
  // A caller's view filter, painted on and nothing else: the harness page dims the
  // cards outside the selected sovereign origin, and a card that is dimmed is still
  // the same node with the same configuration. Nothing here reads or writes node
  // data, which is what keeps a filter from being saved onto a graph.
  const dimmed = node.dimmed === true;
  const article = el('article', {
    class: `workflow-node workflow-node--${node.kind}${active ? ' is-selected' : ''}${standalone ? ' is-standalone' : ''}${canEdit ? '' : ' is-readonly'}${dimmed ? ' is-dimmed' : ''}`,
    style: `left:${node.x}px;top:${node.y}px`, tabindex: '0', role: 'group',
    title: node.kind === 'gate' ? 'Double-click to review the assessment cards' : undefined,
    'aria-label': `${nodeLabel(node, state)}, ${nodeKindLabel(node, state)}${standalone ? ', standalone' : ''}`,
    dataset: {
      nodeId: node.id,
      nodeKind: node.kind,
      selected: String(active),
      standalone: String(standalone),
      readonly: String(!canEdit),
      dimmed: String(dimmed),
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
    node.kind === 'agent' ? el('div', { class: 'workflow-node-spec' }, agentCardSections(node, ctx)) : null,
    // The graph refuses cycles, so a lane that returns to an earlier step
    // cannot be drawn as an edge. Where a step names where rejected or rolled-
    // back work goes, that is the loopback — shown on the card, not left in a
    // field the canvas otherwise never reads. Any kind may carry it: an approval
    // gate is the usual author, but a deploy step that hands a defect back is the
    // same fact.
    String(node.rejectionHandling || '').trim()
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
  if (configure) configure.addEventListener('click', (event) => { event.stopPropagation(); if (ctx.onOpenGateReview) ctx.onOpenGateReview(node); });
  const profileButton = article.querySelector('.workflow-node-profile');
  if (profileButton) profileButton.addEventListener('click', (event) => { event.stopPropagation(); if (ctx.onSelect) ctx.onSelect('agent-profile', node.refId); });
  article.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    if (ctx.onSelect) ctx.onSelect('node', node.id);
  });
  if (node.kind === 'gate') {
    // A single click selects, like every other node; the review is a
    // deliberate second act, so it is double-click or the inspector button.
    article.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (ctx.onOpenGateReview) ctx.onOpenGateReview(node);
    });
  }
  article.addEventListener('keydown', (event) => {
    if (event.target !== article) return;
    const directions = { ArrowLeft: [-CANVAS.GRID_SIZE, 0], ArrowRight: [CANVAS.GRID_SIZE, 0], ArrowUp: [0, -CANVAS.GRID_SIZE], ArrowDown: [0, CANVAS.GRID_SIZE] };
    if (directions[event.key] && canEdit) {
      event.preventDefault();
      if (ctx.onMoveSelected) ctx.onMoveSelected(node.id, ...directions[event.key]);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (ctx.onSelect) ctx.onSelect('node', node.id);
      if (ctx.onRestoreFocus) ctx.onRestoreFocus('node', node.id);
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && canEdit) {
      event.preventDefault();
      if (ctx.onDeleteRequest) ctx.onDeleteRequest(node.id);
    }
  });
  attachNodeDrag(article, node, workflow, svg, ctx);
  return article;
}

// ------------------------------------------------------------------ controller

/**
 * Owns the canvas DOM: toolbar, stage, edge layer, cards, pan, zoom, palette
 * drop, scroll persistence. `render()` repaints the whole shell — the same
 * all-or-nothing rule as the edges, because a card's position, a selection and
 * the zoom all read the one workflow.
 *
 * Every fact that is not this module's arrives through a prop, and every graph
 * mutation leaves through one: `updateViewport` and `onCommit` are the caller's
 * persistence path, so the canvas never writes a draft or pushes a save itself.
 * The selection getters are read at render time rather than captured, because
 * switching workflows resets it and the controller outlives that switch.
 */
export function createCanvasController(props) {
  const {
    host,
    getWorkflow,
    getState = () => undefined,
    getSelected = () => ({ kind: '', id: '' }),
    getConnectSource = () => '',
    getCanEdit = () => false,
    modelFamilyRecord = () => null,
    updateViewport = () => {},
    onSelect,
    paletteButton = { label: 'Agents', ariaLabel: 'Open agent palette' },
    cardSections = null,
    getPendingEdges = () => [],
    onTogglePalette = () => {},
    onToggleInspector = () => {},
    onDrop,
    onToast = toast,
  } = props;

  let scrollTimer = null;
  let pendingViewportSave = null;

  /** The debounced scroll write, flushed on save or pagehide like the draft. */
  function flushViewport() {
    if (scrollTimer) window.clearTimeout(scrollTimer);
    scrollTimer = null;
    const pending = pendingViewportSave;
    pendingViewportSave = null;
    if (!pending || getWorkflow()?.id !== pending.workflowId) return;
    updateViewport({ x: pending.x, y: pending.y }, { rerender: false });
  }

  function render() {
    if (!host) return;
    const workflow = getWorkflow();
    if (!workflow) return;
    const canEdit = getCanEdit();
    const state = getState();
    const summary = graphSummary(workflow);
    const zoom = clamp(workflow.viewport?.zoom || 1, CANVAS.MIN_ZOOM, CANVAS.MAX_ZOOM);
    const ctx = {
      canEdit,
      state,
      selected: getSelected(),
      connectSource: getConnectSource(),
      modelFamilyRecord,
      cardSections,
      pendingEdges: getPendingEdges(),
      onSelect,
      markSelected: props.markSelected,
      onRestoreFocus: props.onRestoreFocus,
      onBeginConnection: props.onBeginConnection,
      onFinishConnection: props.onFinishConnection,
      onOpenGateReview: props.onOpenGateReview,
      onMoveSelected: props.onMoveSelected,
      onDeleteRequest: props.onDeleteRequest,
      onCommit: props.onCommit,
      onRedrawCanvas: render,
    };
    const paletteToggle = el('button', { type: 'button', class: 'workflow-panel-toggle', 'aria-label': paletteButton.ariaLabel }, [icon('menu', { size: 15 }), ` ${paletteButton.label}`]);
    paletteToggle.addEventListener('click', onTogglePalette);
    const inspectorToggle = el('button', { type: 'button', class: 'workflow-panel-toggle', 'aria-label': 'Open inspector' }, [icon('panel', { size: 15 }), ' Inspector']);
    inspectorToggle.addEventListener('click', onToggleInspector);
    const zoomOut = el('button', { type: 'button', class: 'workflow-icon-button', 'aria-label': 'Zoom out', disabled: zoom <= CANVAS.MIN_ZOOM }, el('span', { 'aria-hidden': 'true' }, '−'));
    zoomOut.addEventListener('click', () => updateViewport({ zoom: clamp(zoom - CANVAS.ZOOM_STEP, CANVAS.MIN_ZOOM, CANVAS.MAX_ZOOM) }));
    const zoomIn = el('button', { type: 'button', class: 'workflow-icon-button', 'aria-label': 'Zoom in', disabled: zoom >= CANVAS.MAX_ZOOM }, el('span', { 'aria-hidden': 'true' }, '+'));
    zoomIn.addEventListener('click', () => updateViewport({ zoom: clamp(zoom + CANVAS.ZOOM_STEP, CANVAS.MIN_ZOOM, CANVAS.MAX_ZOOM) }));
    const fit = el('button', { type: 'button' }, 'Fit');
    const viewport = el('div', {
      class: 'workflow-canvas-viewport', tabindex: '0',
      // The arrow-key sentence is only true of an editable graph, and the label is
      // what a screen reader announces before the first card, so a read-only canvas
      // says what it is instead of inviting a move that does nothing.
      'aria-label': canEdit
        ? `${workflow.name} workflow canvas. Use arrow keys on a focused node to move it.`
        : `${workflow.name} workflow canvas. Read-only: select a card to read its configuration.`,
    });
    fit.addEventListener('click', () => {
      const nextZoom = clamp(Math.min((viewport.clientWidth - 36) / CANVAS.WIDTH, (viewport.clientHeight - 36) / CANVAS.HEIGHT), CANVAS.MIN_ZOOM, 1);
      updateViewport({ zoom: nextZoom, x: 0, y: 0 });
    });
    const cancelConnection = el('button', { type: 'button', hidden: !ctx.connectSource }, 'Cancel connection');
    cancelConnection.addEventListener('click', () => { if (props.onClearConnection) props.onClearConnection(); });
    const toolbar = el('div', { class: 'workflow-canvas-toolbar' }, [
      el('div', { class: 'workflow-canvas-tools-start' }, [paletteToggle, el('span', { class: 'workflow-canvas-summary' }, `${summary.componentCount} ${summary.componentCount === 1 ? 'lane' : 'lanes'} · ${summary.standaloneNodeIds.length} standalone`), cancelConnection]),
      el('div', { class: 'workflow-zoom' }, [zoomOut, el('output', { class: 'workflow-zoom-output', 'aria-label': 'Canvas zoom' }, `${Math.round(zoom * 100)}%`), zoomIn, fit, inspectorToggle]),
    ]);
    const stage = el('div', { class: 'workflow-canvas-stage', style: `width:${CANVAS.WIDTH * zoom}px;height:${CANVAS.HEIGHT * zoom}px` });
    const canvas = el('div', {
      class: 'workflow-canvas', style: `width:${CANVAS.WIDTH}px;height:${CANVAS.HEIGHT}px;transform:scale(${zoom})`,
      dataset: { workflowCanvas: 'true' },
    });
    const svg = svgElement('svg', {
      class: 'workflow-edge-layer', width: CANVAS.WIDTH, height: CANVAS.HEIGHT, viewBox: `0 0 ${CANVAS.WIDTH} ${CANVAS.HEIGHT}`,
      'aria-label': 'Workflow connections', role: 'group',
    });
    drawEdges(svg, workflow, ctx);
    canvas.append(svg, ...workflow.nodes.map((node) => renderNode(node, workflow, summary, svg, ctx)));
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
        if (onDrop) onDrop(payload, {
          x: clamp(snap((event.clientX - rect.left) / zoom - CANVAS.NODE_WIDTH / 2), 0, CANVAS.WIDTH - CANVAS.NODE_WIDTH),
          y: clamp(snap((event.clientY - rect.top) / zoom - CANVAS.NODE_ANCHOR_Y), 0, CANVAS.HEIGHT - 150),
        });
      } catch (_) {
        onToast('That palette item could not be added.', 'err');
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
      scrollTimer = window.setTimeout(() => flushViewport(), 180);
    }, { passive: true });
    clear(host).append(toolbar, viewport);
    window.requestAnimationFrame(() => {
      viewport.scrollLeft = Number(workflow.viewport?.x) || 0;
      viewport.scrollTop = Number(workflow.viewport?.y) || 0;
    });
  }

  return { render, flushViewport };
}
