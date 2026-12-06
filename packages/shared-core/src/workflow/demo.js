'use strict';

// The anonymous (non-logged-in) view of the workflow designer.
//
// Built from the platform-global `workflowCards` gallery collection
// (workflow/cards.js) — the explicit visibility boundary for anonymous
// traffic: a visitor sees ONLY the cards of the default tenant workflow type,
// and nothing else, because nothing else is served. Tenant roots are never
// read; card writes never happen on the request path.
//
// Before the gallery was seeded (or if an operator empties it) the surface
// falls back to cards derived IN CODE from the shipped DEFAULT_ADLC_WORKFLOW
// fixture, so the demo can never be mutated from the API or the console.
//
// Two things the requirement asks for are expressed here:
//   - the `demo` namespace, reported as display state. Nothing is provisioned
//     in it: a demo visitor sees where a lane would run, and does not run it.
//   - the claude actor/harness. Every agent node is rewritten to the `claude-code`
//     runtime (`HARNESS_OPTIONS` in model.js — the CRD engine name for that binding
//     is `claude`), so the lane an anonymous visitor reads is the lane the platform
//     can actually run for a first-time user.

const defaults = require('../workflow-defaults.js');
const model = require('./model.js');
const cards = require('./cards.js');

const DEMO_NAMESPACE = 'demo';
const DEMO_HARNESS = 'claude-code';
const DEMO_PERSONA = 'builder';

/** One graph shaped for the demo canvas: claude on every step, locked, read-only. */
function demoGraph(workflow) {
  const nodes = (Array.isArray(workflow.nodes) ? workflow.nodes : []).map((node) => {
    if (!node || node.kind !== 'agent') return { ...node };
    const kagentSpec = node.backend === 'kagent' && node.kagentSpec
      ? { ...node.kagentSpec, modelConfig: { name: 'default-model-config' } }
      : node.kagentSpec;
    return {
      ...node,
      backend: 'kagent',
      harness: DEMO_HARNESS,
      modelFamily: 'anthropic',
      kagentSpec,
    };
  });
  return {
    ...workflow,
    scope: 'global',
    locked: true,
    readOnly: true,
    namespace: DEMO_NAMESPACE,
    canEdit: false,
    nodes,
  };
}

/**
 * The demo payload, in the same shape `GET /api/workflows` answers with so the
 * designer needs only the read-only flags rather than a second rendering path.
 * `agents` are the platform profiles: an anonymous visitor has no tenant, so there
 * are no tenant overrides and no persona grants to merge.
 *
 * `cards` is the gallery list the visitor may browse; each card is also projected
 * into `workflows` (one single-harness graph per card) so the canvas needs no
 * second renderer. Other workflow types are absent by construction.
 */
function demoSurface() {
  const fixtures = defaults.cloneDefaults();
  const stored = cards.listCards({ workflowType: cards.DEFAULT_CARD_WORKFLOW_TYPE, listedOnly: true });
  const adlc = fixtures.workflows.find((workflow) => workflow.id === cards.DEFAULT_CARD_WORKFLOW_TYPE)
    || defaults.DEFAULT_ADLC_WORKFLOW;
  const effective = stored.length ? stored : (adlc.nodes || [])
    .filter((node) => node && node.kind === 'agent')
    .map((node) => cards.cardFromGraphNode(adlc, node))
    .filter(Boolean);
  const graphs = effective
    .map((card) => cards.cardGraph(card))
    .filter(Boolean)
    .map((graph) => demoGraph(graph));
  return {
    workflows: graphs,
    cards: effective,
    agents: fixtures.agentProfiles,
    persona: DEMO_PERSONA,
    displayName: '',
    grants: model.DEFAULT_PERSONA_GRANTS,
    personas: [...model.PERSONAS],
    gateTemplate: fixtures.gateTemplate,
    canAdminDefaults: false,
    readOnly: true,
    // Same key the authenticated read answers with (`locked: true` for the whole
    // surface, not only per graph), so the designer has one thing to check.
    locked: true,
    namespace: DEMO_NAMESPACE,
    scope: 'demo',
  };
}

module.exports = { demoSurface, demoGraph, DEMO_NAMESPACE, DEMO_HARNESS };
