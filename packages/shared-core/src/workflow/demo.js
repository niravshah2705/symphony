'use strict';

// The anonymous (non-logged-in) view of the workflow designer.
//
// The demo is ONE agent: Games Archagentix. The card and its graph are built
// in code from the GAMES_* constants in workflow-defaults.js — the stored
// `workflowCards` gallery is deliberately NOT read here, so no API write,
// console edit, or tenant state can change what a visitor sees. The gallery
// collection stays an admin surface for authenticated reads only.
//
// Two things the requirement asks for are expressed here:
//   - the `demo` namespace, reported as display state. The projection itself
//     never runs anything; the anonymous run path is services/gateway
//     routes/demo.js, which executes only this agent against only the demo repo.
//   - the deepagent runtime. Unlike the old claude re-skin, the games node is
//     served with the backend it actually runs on (substrate + deepagent), so
//     the card describes the executable demo rather than a look-alike.

const defaults = require('../workflow-defaults.js');
const model = require('./model.js');
const cards = require('./cards.js');
const demoChoices = require('./demo-choices.js');

const DEMO_NAMESPACE = 'demo';
const DEMO_HARNESS = 'deepagent';
const DEMO_PERSONA = 'builder';
const GAMES_CARD_ID = 'card-games-archagentix';

/** One graph shaped for the demo canvas: locked, read-only, demo namespace. */
function demoGraph(workflow) {
  return {
    ...workflow,
    scope: 'global',
    locked: true,
    readOnly: true,
    namespace: DEMO_NAMESPACE,
    canEdit: false,
  };
}

/** The single demo card, normalized exactly like a stored one would be. */
function gamesDemoCard() {
  const card = cards.normalizeCard({
    id: GAMES_CARD_ID,
    title: 'Games Archagentix',
    summary: 'Watch an agent build a small browser game and deploy a live preview you can play.',
    workflowType: cards.DEFAULT_CARD_WORKFLOW_TYPE,
    source: { workflowId: 'games-demo', nodeId: 'games' },
    node: {
      id: 'games',
      kind: 'agent',
      refId: 'games-archagentix',
      name: 'Games Archagentix',
      description: 'Builds one picked game in the demo repository and ships a playable preview.',
      x: 40,
      y: 40,
      backend: 'substrate',
      harness: DEMO_HARNESS,
      modelFamily: 'byok',
      taskTier: 'medium',
      connectors: ['github'],
      chat: true,
    },
    router: { mode: 'default' },
    implementation: {
      objective: 'Turn one multiple-choice pick into a small self-contained browser game, deployed as a live preview from the demo repository.',
      steps: [
        'Read the demo repository, seeding an initial commit when it is empty.',
        'Scaffold the picked game under games/slug as static HTML, JS, and CSS.',
        'Commit the deployment manifest and the preview workflow, push a demo branch.',
        'Deploy through GitHub Actions and report the preview URL.',
      ],
      acceptanceCriteria: [
        'The preview URL loads the picked game in a browser.',
        'Only the demo branch and the picked game directory were touched.',
        'No credential ever appears in output, logs, or the repository.',
      ],
    },
    listed: true,
    order: 0,
  });
  if (!card) throw new Error('the games demo card failed to normalize — the builder drifted from cards.js');
  return card;
}

/**
 * The demo payload, in the same shape `GET /api/workflows` answers with so the
 * designer needs only the read-only flags rather than a second rendering path.
 * `agents` carries the ONE profile the demo exposes — the palette renders from
 * it, so there is nothing withheld and no "agents outside the persona" note.
 */
function demoSurface() {
  const fixtures = defaults.cloneDefaults();
  const card = gamesDemoCard();
  return {
    workflows: [demoGraph(cards.cardGraph(card))],
    cards: [card],
    agents: [defaults.GAMES_AGENT_PROFILE],
    // The decision model's fixed answers, served with the surface so the guest
    // choice card renders exactly the options the server can resolve (ids are
    // display data; resolution stays in demo-choices.js).
    demoChoices: demoChoices.GAMES_CHOICES.map(({ id, label, description }) => ({ id, label, description })),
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

module.exports = { demoSurface, demoGraph, gamesDemoCard, GAMES_CARD_ID, DEMO_NAMESPACE, DEMO_HARNESS };
