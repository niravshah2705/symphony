'use strict';

/**
 * Games Archagentix — the anonymous demo agent's fixed rules, as a deepagent
 * workflow descriptor.
 *
 * Same contract as beep.workflow.js: a substrate run takes its rules from this
 * file (harnesses/deepagent.js reads `workflow.systemPrompt` off the
 * descriptor), so the descriptor and the GAMES_AGENT_PROFILE display card in
 * workflow-defaults.js import the ONE constant and cannot drift.
 *
 * The agent scaffolds games/slug in the checked-out demo repository and pushes
 * a demo branch, so it needs the shell skills; the caller owns the workspace
 * and passes it as rootDir. The repo is empty on first run — seeding the
 * initial commit is the agent's first step, not the broker's.
 */

const { GAMES_SYSTEM_PROMPT } = require('@software-factory/shared-core/workflow-defaults');
const { TOOL_NAMES } = require('../tools/index');

module.exports = Object.freeze({
  name: 'games',
  description: 'Demo agent: builds one picked browser game in the demo repository and deploys a playable GitHub Pages preview.',
  stage: 'planning',
  backend: 'shell',
  skills: ['commit', 'push', 'pull'],
  tools: [...TOOL_NAMES],
  // Playwright is declared but structurally off in cloud deployments
  // (agent/mcp.js gates on EGRESS_PROXY_URL/NODE_ENV): locally it produces the
  // games/<slug>/preview.png screenshot; in production the branch-scoped
  // repository broker is the only remote path, and a broad GitHub MCP would put
  // a raw token in reach of model-written code.
  mcp: ['playwright'],
  recursionLimit: 24,
  tags: ['demo', 'games'],
  systemPrompt: () => GAMES_SYSTEM_PROMPT,
});
