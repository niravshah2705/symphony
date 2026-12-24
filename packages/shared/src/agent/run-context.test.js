'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  RUN_CONTEXT_KEYS,
  buildRunContext,
  fromWire,
  toWire,
  knownDimensions,
  runContextMetadata,
  runContextTags,
  mergeRunContext,
  isAttributable,
  contextTelemetryEnabled,
  MAX_DIMENSION_CHARS,
} = require('./run-context');

/** The planner caller shape (agent/plan.js): attribution + an annotated invoke config. */
function plannerSources(extra = {}) {
  return {
    attribution: {
      orgId: 'org:acme',
      projectId: 'proj_1',
      projectName: 'OTA Portal',
      source: 'planner',
      providerSource: 'managed',
    },
    invokeConfig: { runId: 'run-1', metadata: { projectId: 'proj_1', session_id: 'run-1', project: 'OTA Portal' } },
    ctx: { organizationId: 'org:acme' },
    workflow: 'planning',
    harness: 'DeepAgent',
    runtime: 'deepagent',
    ...extra,
  };
}

test('RUN_CONTEXT_KEYS is the approved shape, in order', () => {
  assert.deepStrictEqual([...RUN_CONTEXT_KEYS], [
    'userId', 'orgId', 'projectId', 'projectName', 'agent',
    'harness', 'runtime', 'taskId', 'runId', 'sessionId',
  ]);
});

test('buildRunContext populates every dimension a planner run knows', () => {
  // Arrange
  const sources = plannerSources({ userId: 'user_9' });

  // Act
  const context = buildRunContext(sources);

  // Assert
  assert.deepStrictEqual(knownDimensions(context), {
    userId: 'user_9',
    orgId: 'org:acme',
    projectId: 'proj_1',
    projectName: 'OTA Portal',
    agent: 'planning',
    harness: 'DeepAgent',
    runtime: 'deepagent',
    runId: 'run-1',
    sessionId: 'run-1',
  });
  assert.ok(Object.isFrozen(context), 'a run context is frozen — a harness may not stamp itself into it');
});

test('a conversation wins the session, and the run stays a separate dimension', () => {
  // Arrange — metadata already carries a per-run uuid from trace-annotations.js.
  const sources = plannerSources({ conversationId: 'conv_b9e4302e' });

  // Act
  const context = buildRunContext(sources);

  // Assert — one session, many runs, which is what makes #1 … #13 readable.
  assert.equal(context.sessionId, 'conv_b9e4302e');
  assert.equal(context.runId, 'run-1');
});

test('an unmigrated caller keeps its existing session grouping', () => {
  // Arrange — no conversation, only the annotation this codebase already writes.
  const context = buildRunContext({ invokeConfig: { metadata: { session_id: 'run-abc' } } });

  assert.equal(context.sessionId, 'run-abc');
});

test('a pipeline stage with only a task id groups by the task, as it did before', () => {
  // Arrange — harnesses/dispatch.js used to fall back to attribution.taskId directly.
  const context = buildRunContext({
    attribution: { orgId: 'org:acme', projectId: 'proj_1', taskId: 'iss_77', source: 'tester' },
    invokeConfig: { runName: 'pipeline:test:run-9' },
    workflow: 'testing',
    runtime: 'deepagent',
  });

  assert.equal(context.sessionId, 'iss_77');
  assert.equal(context.taskId, 'iss_77');
  assert.equal(context.agent, 'testing');
});

test('absent dimensions are empty strings, never 0 or null', () => {
  const context = buildRunContext({});

  for (const key of RUN_CONTEXT_KEYS) {
    assert.equal(context[key], '', `${key} absent`);
  }
});

test('metadata and tags omit what is unknown, so an empty value never reads as an answer', () => {
  // Arrange
  const context = buildRunContext(plannerSources());

  // Act
  const metadata = runContextMetadata(context);
  const tags = runContextTags(context);

  // Assert
  assert.deepStrictEqual(metadata, {
    org_id: 'org:acme',
    project_id: 'proj_1',
    project_name: 'OTA Portal',
    agent_name: 'planning',
    harness_name: 'DeepAgent',
    agent_runtime: 'deepagent',
    run_id: 'run-1',
    session_id: 'run-1',
  });
  assert.ok(!Object.values(metadata).includes(''), 'no metadata key may be stamped blank');
  assert.ok(!tags.some((tag) => tag.endsWith(':')), 'no tag may be stamped with an empty value');
});

test('the tenancy tag stays org:<id> — analytics.js scopeFilters queries exactly that', () => {
  const tags = runContextTags(buildRunContext(plannerSources()));

  assert.ok(tags.includes('org:org:acme'), tags.join(','));
  assert.ok(tags.includes('project:proj_1'), 'project is the ID, not the name');
});

test('a project name and a project id coexist rather than clobbering each other', () => {
  // Act — trace-annotations.js tags the name, dispatch tags the id; both must survive.
  const { withAnnotations } = require('./trace-annotations');
  const annotated = withAnnotations({ tags: [] }, { project: 'OTA Portal' });
  const tags = [...new Set([...annotated.tags, ...runContextTags(buildRunContext(plannerSources()))])];

  assert.ok(tags.includes('project:OTA Portal'));
  assert.ok(tags.includes('project:proj_1'));
});

test('toWire/fromWire round-trips a run context across the actor boundary', () => {
  // Arrange
  const original = buildRunContext(plannerSources({ userId: 'user_9' }));

  // Act
  const wire = toWire(original);
  const restored = fromWire(wire);

  // Assert
  assert.deepStrictEqual(restored, original);
  assert.ok(!Object.hasOwn(wire, 'taskId'), 'an unknown dimension is not sent as an empty field');
  assert.ok(JSON.stringify(wire).length < 2_000, 'the attribution block must stay small on a 2mb body');
});

test('fromWire refuses anything the shape does not name', () => {
  // Act — a body is caller-supplied: unknown keys, objects and long values are rejected.
  const context = fromWire({
    orgId: 'org:acme',
    settings: { openrouterApiKey: 'sk-live-nope' },
    prompt: 'the whole prompt must not ride in as a dimension',
    projectId: { nested: true },
    userId: 'x'.repeat(5_000),
  });

  assert.deepStrictEqual(knownDimensions(context), {
    orgId: 'org:acme',
    userId: 'x'.repeat(MAX_DIMENSION_CHARS),
  });
  assert.ok(!Object.values(context).some((value) => String(value).includes('sk-live')), 'a credential shape never enters a trace dimension');
});

test('fromWire tolerates a missing or malformed body field', () => {
  for (const value of [undefined, null, 'nope', 42, []]) {
    assert.deepStrictEqual(knownDimensions(fromWire(value)), {});
  }
});

test('mergeRunContext fills only gaps and never overwrites a known dimension', () => {
  // Arrange — the actor verified the org, the wire carried the rest.
  const wire = fromWire({ orgId: 'org:acme', sessionId: 'conv_1', userId: 'user_9' });
  const local = buildRunContext({ organizationId: 'org:acme', workflow: 'planning' });

  // Act
  const merged = mergeRunContext(wire, local);

  // Assert
  assert.equal(merged.sessionId, 'conv_1');
  assert.equal(merged.userId, 'user_9');
  assert.equal(merged.agent, 'planning');
});

test('isAttributable needs an org, because a session without one cannot be scoped later', () => {
  assert.equal(isAttributable(buildRunContext({ projectId: 'proj_1' })), false);
  assert.equal(isAttributable(buildRunContext({ orgId: 'org:acme' })), true);
});

test('the gate is off by default', () => {
  // The CONTEXT_TELEMETRY section defaults enabled:false, so no deployment gets new
  // ingest because this file landed.
  assert.equal(contextTelemetryEnabled({ orgId: 'org:any' }), false);
});

test('clean bounds a value rather than trusting it', () => {
  // Act — CRLF inside a header-shaped value would break a log line, not a trace.
  const context = buildRunContext({ orgId: '  org:acme\n\r  ', projectId: 17 });

  assert.equal(context.orgId, 'org:acme');
  assert.equal(context.projectId, '17', 'a numeric id is a string dimension, not a number');
});
