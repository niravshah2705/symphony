'use strict';

/**
 * Phase A of the Context Inspector: the attribution spine is only real if the trace
 * that leaves `createRuntimeDispatcher` carries it. Everything upstream of this file
 * (attribution objects, the substrate request body, an actor's re-entry) is invisible
 * in Langfuse unless these five fields are populated, so they are asserted here rather
 * than trusted.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createRuntimeDispatcher } = require('./dispatch');

/** A registry that runs nothing external, so the assertion is about the trace opts. */
function fakeRegistry(runtime, harness) {
  return {
    resolveAgentRuntime: () => ({ requestedRuntime: runtime, runtime, fallbackReason: null }),
    get: () => ({
      label: harness,
      createExecutor: () => async () => ({
        finalText: 'done', runtime, usage: null, costUsd: null, messages: [],
      }),
    }),
    harnessLabel: () => harness,
  };
}

/** Run one dispatch and hand back what the trace was asked to carry. */
async function traceOptionsFor(options, runtime = 'deepagent', harness = 'DeepAgent') {
  let seen = null;
  const executeAgentRuntime = createRuntimeDispatcher(fakeRegistry(runtime, harness));
  await executeAgentRuntime({
    runtime,
    prompt: 'do the thing',
    llm: { provider: 'claude', model: 'claude-sonnet-4-5' },
    skillRouterMetrics: { routed: 0 },
    traceRun: async (opts) => { seen = opts; return { finalText: 'done', messages: [] }; },
    ...options,
  });
  assert.ok(seen, 'the dispatcher must call the trace seam');
  return seen;
}

test('a planner run traces its org, project, agent and per-run session', async () => {
  const trace = await traceOptionsFor({
    workflow: 'planning',
    attribution: { orgId: 'org:acme', projectId: 'proj_1', projectName: 'OTA Portal', source: 'planner' },
    invokeConfig: { runId: 'run-1', metadata: { session_id: 'run-1' } },
  });

  assert.equal(trace.metadata.org_id, 'org:acme');
  assert.equal(trace.metadata.project_id, 'proj_1');
  assert.equal(trace.metadata.project_name, 'OTA Portal');
  assert.equal(trace.metadata.agent_name, 'planning');
  assert.equal(trace.metadata.run_id, 'run-1');
  assert.equal(trace.sessionId, 'run-1');
  assert.ok(trace.tags.includes('org:org:acme'), 'analytics.js scopes on exactly this tag');
  assert.ok(trace.tags.includes('project:proj_1'));
  // The pre-existing keys are the contract Analytics and the panels already read.
  assert.equal(trace.metadata.agent_runtime, 'deepagent');
  assert.equal(trace.metadata.harness, 'DeepAgent');
  assert.equal(trace.metadata.workflow_name, 'planning');
});

test('a coder run traces the assignee as userId and the ticket as its task', async () => {
  const trace = await traceOptionsFor({
    workflow: 'coding-workflow',
    attribution: {
      orgId: 'org:acme', projectId: 'proj_1', userId: 'user_9',
      taskId: 'iss_77', taskIdentifier: 'ENG-123', source: 'coder',
    },
    invokeConfig: { runId: 'run-2', metadata: { session_id: 'run-2', 'task-id': 'ENG-123' } },
  });

  assert.equal(trace.userId, 'user_9', 'a coder run without a user cannot be read as anyone spend');
  assert.equal(trace.metadata.user_id, 'user_9');
  assert.equal(trace.metadata.task_id, 'iss_77');
  assert.equal(trace.tags.includes('user:user_9'), true);
  assert.equal(trace.tags.includes('task:iss_77'), true);
});

test('a pipeline stage with no user still names its tenant and its stage', async () => {
  const trace = await traceOptionsFor({
    workflow: 'testing-workflow',
    stage: 'test',
    attribution: {
      orgId: 'org:acme', projectId: 'proj_1',
      taskId: 'iss_77', source: 'tester',
    },
    invokeConfig: { runName: 'pipeline:test:run-9', metadata: { pipeline_run_id: 'run-9' } },
  });

  assert.equal(trace.metadata.org_id, 'org:acme');
  assert.equal(trace.sessionId, 'iss_77', 'no conversation, so the task groups the stage runs');
  assert.equal(trace.userId, null, 'unknown is null, never an empty string pretending to be a user');
});

test('a conversation id becomes the session, and the run id stays separate', async () => {
  const trace = await traceOptionsFor({
    workflow: 'agent-chat',
    conversationId: 'conv_b9e4302e-2ed7-4bc8-a3e9-b3931fe07b57',
    attribution: { orgId: 'org:acme', projectId: 'proj_1' },
    invokeConfig: { runId: 'run-3', metadata: { session_id: 'run-3' } },
  });

  assert.equal(trace.sessionId, 'conv_b9e4302e-2ed7-4bc8-a3e9-b3931fe07b57');
  assert.equal(trace.metadata.run_id, 'run-3', 'one session, many runs — the #1 … #13 grouping');
});

test('an actor-side dispatch carries the attribution the body handed it', async () => {
  // This is the shape agent/substrate-actor.js produces: no settings store, no request
  // context, only what crossed the wire. Before Phase A it traced as nobody's run.
  const trace = await traceOptionsFor(
    {
      workflow: 'planning',
      runContext: {
        userId: 'user_9', orgId: 'org:acme', projectId: 'proj_1', projectName: 'OTA Portal',
        agent: 'planning', harness: 'DeepAgent', runtime: 'deepagent',
        taskId: '', runId: 'run-7', sessionId: 'conv_5',
      },
      invokeConfig: { runId: 'run-7', actorVerified: true },
    },
    'deepagent',
    'DeepAgent',
  );

  assert.equal(trace.userId, 'user_9');
  assert.equal(trace.sessionId, 'conv_5');
  assert.equal(trace.metadata.org_id, 'org:acme');
  assert.equal(trace.metadata.project_name, 'OTA Portal');
  assert.ok(trace.tags.includes('org:org:acme'));
  assert.ok(trace.tags.includes('session:conv_5'));
});

test('a run with no attribution still traces, with no blank dimensions', async () => {
  const trace = await traceOptionsFor({ workflow: 'planning' });

  assert.equal(trace.userId, null);
  assert.equal(trace.sessionId, null);
  assert.equal(Object.values(trace.metadata).includes(''), false, 'a blank metadata value reads as an answer');
  assert.equal(trace.tags.some((tag) => tag.endsWith(':')), false);
});

test('trace === false skips the spine entirely, as it did before', async () => {
  let called = false;
  const executeAgentRuntime = createRuntimeDispatcher(fakeRegistry('deepagent', 'DeepAgent'));
  await executeAgentRuntime({
    runtime: 'deepagent',
    prompt: 'x',
    llm: { provider: 'claude', model: 'm' },
    skillRouterMetrics: { routed: 0 },
    trace: false,
    traceRun: async () => { called = true; return { finalText: 'done', messages: [] }; },
  });

  assert.equal(called, false);
});
