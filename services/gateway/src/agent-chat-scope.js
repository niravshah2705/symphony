'use strict';

/**
 * Authorization for a chat message addressed to a workflow agent.
 *
 * The browser chooses an agent, but it does not decide whether that agent is
 * reachable: the graph, the persona, and the gate verdicts live in this
 * service's workspace store and nowhere the page can edit. So the ids in the
 * request body are a *claim*, and this module is what turns them into either a
 * refusal or a server-resolved identity that gets written back into the body
 * before the orchestrator ever sees it. Without that last step the agent service
 * would be trusting a client-supplied workflow/step pair it cannot check.
 *
 * Three refusals, and each is a different kind of "no":
 *   403 persona_denied   — the caller's persona is not granted this category.
 *   409 gate_*           — an upstream decision gate is unassessed or below bar.
 *   404 unknown_agent    — no such graph, no such step, or the step was never
 *                          offered in chat. A stale id from a tab that predates
 *                          an edit must not read as an access failure.
 * Then 501 runtime_not_bound for a kagent step: it is offered because the author
 * meant it to be, but a chat message is not the road to that runtime. The step is
 * dialled over A2A as part of a lane run, from the Lane tab of the Agent page, with
 * the graph revision and the scope a single message does not carry. Pretending the
 * message was answered would be the worse failure, so this says so plainly.
 */

const wfStore = require('@software-factory/shared-core/workflow/store');
const { requestContext } = require('./request-context');

function callerUid(req) {
  const user = req.auth && req.auth.user;
  if (user && user.sub) return String(user.sub);
  if (user && user.email) return String(user.email);
  return 'local-operator';
}

/**
 * Resolve the claim, or answer for it. Returns the agent row when the caller may
 * talk to that step; returns null after writing the response.
 */
function authorizeChatTarget(req, res) {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const workflowId = String(body.workflowId || '').trim();
  const nodeId = String(body.agentId || '').trim();
  // An unscoped message is the ordinary omnibox path: not this module's business.
  if (!workflowId && !nodeId) return true;
  if (!workflowId || !nodeId) {
    res.status(400).json({ error: 'A chat message addressed to an agent needs both workflowId and agentId.', code: 'incomplete_scope' });
    return null;
  }

  // The caller's project view of the graph, not the bare tenant row: a project
  // pinned to the shared lane carries binding overrides on its nodes, and a gate
  // verdict or a backend computed from the un-merged copy would be a statement
  // about a graph the caller is not running.
  const { projectId, isDefaultProject } = requestContext(req);
  const graph = wfStore.getEffectiveWorkflow(workflowId, { projectId, isDefaultProject });
  if (!graph) {
    res.status(404).json({ error: 'Workflow was not found.', code: 'unknown_workflow' });
    return null;
  }
  const uid = callerUid(req);
  const decision = wfStore.chatAgentById(graph, nodeId, {
    persona: wfStore.getUserPersona(uid).persona,
    grants: wfStore.personaGrants(),
  });
  if (!decision.ok) {
    res.status(decision.status).json({
      error: decision.reason === 'persona_denied'
        ? 'Your persona is not granted this agent.'
        : 'This workflow agent is not available for chat right now.',
      code: decision.reason,
      detail: decision.detail || undefined,
    });
    return null;
  }
  if (decision.agent.backend === 'kagent') {
    res.status(501).json({
      error: 'This step runs on kagent, and a chat message does not reach that runtime.',
      code: 'runtime_not_bound',
      detail: `Publish the step, then start the lane from the Lane tab of the Agent page. "${decision.agent.name}" stays listed here so the graph reads honestly.`,
    });
    return null;
  }

  // Stamped, not passed through: the identity the orchestrator records is the one
  // this service resolved, so a renamed node or a re-drawn graph cannot be
  // smuggled in by the page.
  req.body = {
    ...body,
    agent: {
      workflowId: graph.id,
      workflowName: graph.name,
      nodeId: decision.agent.nodeId,
      name: decision.agent.name,
      profileId: decision.agent.profileId,
      category: decision.agent.category,
      backend: decision.agent.backend,
      crdName: decision.agent.crdName,
    },
  };
  return true;
}

/** Express middleware form, for mounting ahead of the agent proxy. */
function requireChatAgentScope(req, res, next) {
  return authorizeChatTarget(req, res) === null ? undefined : next();
}

module.exports = { authorizeChatTarget, requireChatAgentScope };
