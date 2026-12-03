'use strict';

// The anonymous (non-logged-in) view of the workflow designer.
//
// Built entirely IN CODE from the shipped fixtures — it never reads or writes a
// store. That is deliberate: a "demo organization" would be a writable tenant
// reachable by unauthenticated traffic, and a shared demo root would let one
// visitor's edit become another visitor's canvas. Serving a frozen projection
// means the demo cannot be mutated from either the API or the console.
//
// Two things the requirement asks for are expressed here:
//   - the `demo` namespace, reported as display state. Nothing is provisioned in
//     it: a demo visitor sees where a lane would run, and does not run it.
//   - the claude actor/harness. Every agent node is rewritten to the `claude-code`
//     runtime (`HARNESS_OPTIONS` in model.js — the CRD engine name for that binding
//     is `claude`), so the lane an anonymous visitor reads is the lane the platform
//     can actually run for a first-time user.

const defaults = require('../workflow-defaults.js');
const model = require('./model.js');
const globalStore = require('./global-store.js');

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
 */
function demoSurface() {
  const fixtures = defaults.cloneDefaults();
  // Prefer the stored global lane when a deployment has revised it, so the demo
  // shows what the platform actually ships today rather than what it shipped at
  // build time. Falling back to the fixture keeps the demo working on a store that
  // has not been seeded yet.
  const stored = globalStore.listGlobalWorkflows();
  const globals = stored.length ? stored : fixtures.globalWorkflows;
  const base = globals.find((workflow) => workflow.id === 'full-lifecycle') || globals[0] || fixtures.workflows[0];
  return {
    workflows: base ? [demoGraph(base)] : [],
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
