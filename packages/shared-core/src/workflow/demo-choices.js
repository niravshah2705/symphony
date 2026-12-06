'use strict';

// The guest demo's decision model — deliberately rule-based, no LLM.
//
// A signed-out visitor is asked ONE question ("which game?") with a fixed set
// of answers. Each choice id maps to one deterministic prompt; unknown or
// empty ids resolve to the default. Because the routing is a lookup table, the
// gateway can build the prompt server-side from a bare `choiceId` — no
// client-supplied text ever reaches the agent, and the same click always
// produces the same run.
//
// The ids here and GAMES_SYSTEM_PROMPT in workflow-defaults.js are one
// contract: the prompt names exactly these slugs. demo-choices.test.js pins it.

const DEMO_ORG_ID = 'demo';
const DEMO_PROJECT_ID = 'games-demo';

const GAMES_CHOICES = Object.freeze([
  Object.freeze({
    id: 'arcade-runner',
    label: 'Arcade Runner',
    description: 'An endless side-scroller: jump the obstacles, chase the high score.',
    prompt: 'Build the arcade-runner game: an endless side-scrolling runner drawn on a canvas. The player jumps obstacles with the space bar and arrow keys, the speed increases over time, and the best score persists in localStorage. Scaffold it under games/arcade-runner as index.html, game.js, and style.css, then deploy the preview as described in your rules.',
  }),
  Object.freeze({
    id: 'snake-neon',
    label: 'Snake Neon',
    description: 'Classic snake with a neon glow — eat, grow, don\'t hit yourself.',
    prompt: 'Build the snake-neon game: the classic snake on a neon-styled grid canvas. Arrow keys (and swipe on touch) steer, food grows the tail, hitting a wall or yourself ends the run, and the score is shown live. Scaffold it under games/snake-neon as index.html, game.js, and style.css, then deploy the preview as described in your rules.',
  }),
  Object.freeze({
    id: 'puzzle-blocks',
    label: 'Puzzle Blocks',
    description: 'A drag-to-fit block puzzle: clear rows, plan ahead, beat your best.',
    prompt: 'Build the puzzle-blocks game: a drag-and-drop block puzzle on a grid. The player drags polyomino pieces onto the board, completed rows and columns clear, and the game ends when no piece fits; keep a best score in localStorage. Scaffold it under games/puzzle-blocks as index.html, game.js, and style.css, then deploy the preview as described in your rules.',
  }),
  Object.freeze({
    id: 'breakout-classic',
    label: 'Breakout Classic',
    description: 'Paddle, ball, colored bricks — the original brick-breaker.',
    prompt: 'Build the breakout-classic game: paddle-and-ball brick breaker on a canvas. Mouse and arrow keys move the paddle, bricks are color-coded by row, the ball speeds up slightly each hit tier, and clearing all bricks wins the level. Scaffold it under games/breakout-classic as index.html, game.js, and style.css, then deploy the preview as described in your rules.',
  }),
]);

const DEFAULT_CHOICE_ID = GAMES_CHOICES[0].id;

/** Deterministic lookup: a known id → that choice; anything else → the default. */
function resolveDemoChoice(id) {
  const wanted = typeof id === 'string' ? id.trim().toLowerCase() : '';
  return GAMES_CHOICES.find((choice) => choice.id === wanted) || GAMES_CHOICES.find((choice) => choice.id === DEFAULT_CHOICE_ID);
}

module.exports = { GAMES_CHOICES, DEFAULT_CHOICE_ID, resolveDemoChoice, DEMO_ORG_ID, DEMO_PROJECT_ID };
