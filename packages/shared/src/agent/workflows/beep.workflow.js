'use strict';

/**
 * Beep — the demo agent's fixed rules, as a deepagent workflow descriptor.
 *
 * A deepagent run takes its fixed rules from this file: harnesses/deepagent.js
 * reads `workflow.systemPrompt` off the descriptor object and nothing on the run
 * path resolves an agent profile, so a designer profile's `systemPrompt` is
 * display + kagent data and never reaches a substrate run's model. The descriptor
 * is therefore the one place the demo's rules can be fixed; the `beep` profile in
 * workflow-defaults.js imports the same constant so the two cannot drift.
 *
 * The agent edits one theme file and one title slot in a checked-out repository,
 * so it needs the shell; the caller owns the workspace and passes it as rootDir.
 */

const { BEEP_SYSTEM_PROMPT } = require('@software-factory/shared-core/workflow-defaults');
const { TOOL_NAMES } = require('../tools/index');

module.exports = Object.freeze({
  name: 'beep',
  description: 'Demo agent: re-skins a game from the demo repository and opens a PR that deploys a preview.',
  stage: 'planning',
  backend: 'shell',
  skills: ['commit', 'push', 'pull'],
  tools: [...TOOL_NAMES],
  // No MCP servers: the branch-scoped repository broker is the only remote path,
  // and a broad GitHub MCP would put a raw token in reach of model-written code.
  mcp: [],
  recursionLimit: 24,
  tags: ['demo', 'beep'],
  systemPrompt: () => BEEP_SYSTEM_PROMPT,
  BEEP_SYSTEM_PROMPT,
});
