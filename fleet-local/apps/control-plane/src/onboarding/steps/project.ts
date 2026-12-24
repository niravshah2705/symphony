import { config } from '../../config.ts';
import { isAlreadyExists, litellm } from '../../clients/litellm.ts';
import { ensureProject } from '../../db/projects.ts';
import { byokKeyGrants, litellmMcpGrant } from '../names.ts';
import type { StepExecutor } from '../machine.ts';

export const DEFAULT_PROJECT_SLUG = 'default';

// Diagram 2: the canonical project UUID adopted verbatim by LiteLLM as team_id
// under the org, with its own native budget.
export const projectStep: StepExecutor = async (ctx) => {
  const project = await ensureProject(ctx.orgId, DEFAULT_PROJECT_SLUG, 'Default project');
  // The same grant list the project's key gets (steps/key.ts): LiteLLM refuses a key a model the
  // team does not carry, so a team minted without the org's OpenRouter pattern would make that
  // grant unreachable — the prefix would sit on the key and be rejected at authorization.
  const models = byokKeyGrants(ctx.orgId, config.modelCatalog);
  // The MCP half of the same rule, and it is a hard one: a key naming a server its team does not
  // allow is a 403 at /key/generate (validate_key_mcp_servers_against_team), so the team has to be
  // widened before any of this tenant's keys can be. Empty means no row opted in, and then nothing
  // is sent at all — an untouched team object_permission is what keeps a fleet that does not use the
  // gateway MCP front byte-identical to before it existed.
  const mcpServers = litellmMcpGrant(config.modelCatalog, undefined, ctx.config?.pluginIds);
  const budget = { max_budget: config.defaultProjectBudgetCredits, budget_duration: config.budgetDuration };
  if (!(await litellm.teamInfo(project.id))) {
    try {
      await litellm.newTeam(project.id, models, budget, mcpServers);
    } catch (err) {
      if (!isAlreadyExists(err)) throw err;
    }
  } else if (mcpServers.length > 0) {
    // Re-runnable on purpose: enabling a row on a live tenant has to converge without deleting and
    // recreating the team, which would orphan every key under it. This is a REPLACE of the team's
    // mcp_servers with the derived set, and nothing else in this repo writes that field, so the
    // derived set is the whole truth.
    await litellm.updateTeamMcp(project.id, mcpServers);
  }
  return { projectId: project.id, slug: project.slug };
};