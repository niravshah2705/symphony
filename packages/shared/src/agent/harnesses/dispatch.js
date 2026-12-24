'use strict';

/**
 * Execute one workflow with a normalized result contract and one Langfuse root
 * observation. Executor construction happens inside that observation and its
 * error boundary, so a throwing factory is observed exactly like a throwing SDK
 * invocation.
 */

const registry = require('./registry');
const langfuse = require('../langfuse');
const { buildRunContext, mergeRunContext, runContextMetadata, runContextTags, contextTelemetryEnabled } = require('../run-context');
const { contextTraceFields } = require('../context-trace');
const { measureStaticContext } = require('../context-attribution');
const { usageDetailsOf } = require('../context-keys');
const { CONFIG } = require('../../config');
const {
  AgentRuntimeError,
  normalizeWorkflowPattern,
  applyWorkflowPattern,
  publicExecution,
  applyRubricMiddleware,
  cleanSystemPrompt,
  traceMetadata,
  meterRun,
  wrapExecutionError,
  resolveAndRouteSkills,
} = require('./contract');

/** Build a dispatcher against a registry (the factory keeps tests isolated). */
function createRuntimeDispatcher(runtimeRegistry = registry) {
  return async function executeAgentRuntime(options = {}, deps = {}) {
    const resolution = runtimeRegistry.resolveAgentRuntime(options.runtime, options.llm, {
      strict: true,
      workflow: options.workflow || '',
      stage: options.stage,
      brokered: options.brokered,
      effectivePolicy: (options.ctx && options.ctx.effectivePolicy) || null,
    });
    const { requestedRuntime, runtime, fallbackReason } = resolution;
    const workflowPattern = normalizeWorkflowPattern(options.workflowPattern, { strict: true });
    const prompt = applyWorkflowPattern(options.prompt, workflowPattern);
    const runtimeOptions = { ...options, runtime, workflowPattern };
    const definition = runtimeRegistry.get(runtime);
    if (!definition) {
      throw new AgentRuntimeError(
        `Resolved agent runtime "${runtime}" has no registered definition.`,
        'runtime_unavailable',
        503,
      );
    }
    const reviewEnabled = Boolean(options.rubric || options.rubricMiddleware);

    // Progressive disclosure: route skills dynamically per turn using Laya / CLM / LangChain.
    let routingMetrics = runtimeOptions.skillRouterMetrics || null;
    let routedSkillPaths = runtimeOptions.skillPaths || runtimeOptions.skills || null;
    if (!routingMetrics) {
      try {
        const routingResult = await resolveAndRouteSkills(runtimeOptions, prompt);
        if (routingResult && routingResult.routingMetrics) {
          routingMetrics = routingResult.routingMetrics;
          routedSkillPaths = routingResult.selectedSkillPaths;
          runtimeOptions.skillRouterMetrics = routingMetrics;
          if (routedSkillPaths && routedSkillPaths.length) {
            runtimeOptions.skillPaths = routedSkillPaths;
          }
        }
      } catch (_) {}
    }

    // MemoryMiddleware (claude-mem, harness-agnostic) — opt-in, off by default,
    // and fully isolated so it can never fail a real run. Gate resolution is
    // cheap and never throws; the inject/capture calls are individually guarded.
    let memory = null;
    let memoryOn = false;
    try {
      memory = require('../memory-middleware');
      memoryOn = memory.isEnabled(options);
    } catch (_) {
      memoryOn = false;
    }

    const execute = async () => {
      try {
        // Factories receive trusted construction-time dependencies separately
        // from broad per-run options. Construct only after tracing has begun.
        const executor = definition.createExecutor(deps);
        if (typeof executor !== 'function') {
          throw new AgentRuntimeError(
            `${definition.label} executor factory did not return a function.`,
            'runtime_factory_invalid',
            500,
          );
        }
        const runOnce = (promptText) => executor(runtimeOptions, promptText);
        // SessionStart / UserPromptSubmit equivalent: recall + inject durable memory.
        let runPrompt = prompt;
        if (memoryOn) {
          try {
            runPrompt = await memory.inject(prompt, runtimeOptions);
          } catch (_) {
            runPrompt = prompt;
          }
        }
        const value = await runOnce(runPrompt);
        if (routingMetrics && value && !value.skillRouterMetrics) {
          value.skillRouterMetrics = routingMetrics;
        }
        if (routedSkillPaths && value && !value.skillPaths) {
          value.skillPaths = routedSkillPaths;
        }
        const reviewed = reviewEnabled
          ? await applyRubricMiddleware(options, value, runPrompt, runOnce)
          : value;
        meterRun(options, reviewed);
        // Stop / SessionEnd equivalent: compress + persist. Awaited because Cloud
        // Run has no reliable post-response background window; fully fail-open.
        if (memoryOn) {
          try {
            await memory.capture(reviewed, runtimeOptions);
          } catch (_) {
            /* memory capture is best-effort — never fail a completed run */
          }
        }
        return reviewed;
      } catch (error) {
        const wrapped = wrapExecutionError(definition.label, error);
        if (routingMetrics && wrapped && !wrapped.skillRouterMetrics) {
          wrapped.skillRouterMetrics = routingMetrics;
        }
        meterRun(options, wrapped);
        throw wrapped;
      }
    };

    if (options.trace === false) return execute();
    const invokeConfig = options.invokeConfig || {};
    const harness = runtimeRegistry.harnessLabel(runtime);
    const modelName = (options.llm && options.llm.model) || '';
    // One shape for who this run belongs to, resolved from every source the caller had
    // (see run-context.js). A substrate actor reaches this file with only what the
    // dispatch body carried, so the dimensions have to be built here rather than
    // assumed from the pod that started the run.
    const runContext = mergeRunContext(
      options.runContext,
      buildRunContext({
        attribution: options.attribution,
        invokeConfig,
        ctx: options.ctx,
        body: options.actorBody,
        workflow: options.workflow,
        harness,
        runtime,
        conversationId: options.conversationId,
      }),
    );
    const attribution = options.attribution || runContext;
    const metadata = {
      ...(invokeConfig.metadata || {}),
      ...runContextMetadata(runContext),
      agent_runtime: runtime,
      harness,
      ...(requestedRuntime !== runtime
        ? {
            requested_agent_runtime: requestedRuntime,
            runtime_fallback_reason: fallbackReason || 'runtime_incompatible',
          }
        : {}),
      model_provider: (options.llm && options.llm.provider) || 'unknown',
      model_name: modelName || 'unknown',
      workflow_pattern: workflowPattern,
      workflow_name: options.workflow || 'agent',
    };
    const tags = [
      ...new Set([
        ...(invokeConfig.tags || []),
        ...(options.tags || []),
        ...runContextTags(runContext),
        `runtime:${runtime}`,
        `harness:${harness}`,
        `pattern:${workflowPattern}`,
        ...(modelName ? [`model:${modelName}`] : []),
        // One shared Langfuse project: tenancy is a dimension, not a partition.
        ...(runContext.orgId ? [`org:${runContext.orgId}`] : []),
        ...(runContext.projectId ? [`project:${runContext.projectId}`] : []),
      ]),
    ];
    let traceId = null;
    const traceRun = options.traceRun || langfuse.traceAgentRun;
    // The Context Inspector's writer, and it is gated three ways before it costs anything: the
    // CONTEXT_TELEMETRY flag and org allowlist (`run-context.js`), the harness having per-turn
    // numbers at all (`context-trace.js`), and `maxTurnSpans` on the way out. `framework.js`
    // measured the real tool schemas for the deepagent path; an SDK path gets the half that is
    // still ours to measure — its system prompt and skill list.
    const contextOptions = contextTelemetryEnabled(runContext)
      ? {
        enabled: true,
        staticContext: staticContextFor(options),
        contextWindow: (options.llm && options.llm.contextWindow) || null,
        model: modelName,
        maxTurnSpans: CONFIG.CONTEXT_TELEMETRY.maxTurnSpans,
      }
      : null;
    const describe = contextOptions
      ? (value) => {
        const detail = traceDetail(value);
        try {
          const context = contextTraceFields(value, contextOptions);
          if (!context.metadata) return detail;
          return {
            ...detail,
            metadata: { ...(detail.metadata || {}), ...context.metadata },
            generations: context.generations,
          };
        } catch (_) {
          // A report that will not build is a lost panel, not a failed run.
          return detail;
        }
      }
      : traceDetail;
    const result = await traceRun(
      {
        name: String(invokeConfig.runName || `agent-runtime:${runtime}`).slice(0, 200),
        traceName: options.workflow || `agent-runtime:${runtime}`,
        input: String(prompt).slice(0, 20_000),
        metadata,
        tags,
        userId: runContext.userId || null,
        // The session is the conversation when one exists, else the run the caller
        // grouped by, else the task — in that order, from run-context.js. `runId`
        // rides separately so many runs can be read as one session (turn #1 … #13).
        sessionId: runContext.sessionId || null,
        model: modelName,
        llm: options.llm,
        describe,
        onTraceId: (id) => {
          traceId = id;
        },
      },
      execute
    );
    if (traceId && result && typeof result === 'object') result.traceId = traceId;
    return result;
  };
}

/**
 * What the prompt costs before the run says otherwise.
 *
 * `framework.js` hands this down for the deepagent path, where the real LangChain tools exist to
 * serialize. For an SDK harness the tool list belongs to the SDK (dispatch cannot see it, and
 * `context-trace.js` measures the one the SDK reports on its init message), so what is left is
 * the half that is genuinely ours: the workflow's system prompt, through the same cleaner
 * `claude.js` passes to the SDK, and the skill paths the router selected.
 */
function staticContextFor(options) {
  if (options.staticContext) return options.staticContext;
  try {
    return measureStaticContext({
      systemPrompt: cleanSystemPrompt(options.systemPrompt, options.ctx) || options.systemPrompt,
      skillPaths: options.skillPaths || options.skills || null,
      rootDir: options.rootDir,
      ctx: options.ctx,
    });
  } catch (_) {
    return null;
  }
}

/**
 * Map a normalized execution (or a wrapped failure) onto Langfuse trace fields:
 * the public view of the result as output, the contract's usage/cost metadata for
 * search, and structured usage/cost on the generation child for Langfuse's own
 * cost accounting.
 */
function traceDetail(value) {
  const failed = value instanceof Error;
  const usage = value && value.usage;
  return {
    ...(!failed ? { output: publicExecution(value) } : {}),
    metadata: traceMetadata(value),
    ...(usage ? { usageDetails: usageDetailsOf(usage) } : {}),
    ...(() => {
      const cost = value && value.costUsd;
      return Number.isFinite(cost) && cost >= 0 ? { costDetails: { total: cost } } : {};
    })(),
  };
}

const executeAgentRuntime = createRuntimeDispatcher(registry);

module.exports = { executeAgentRuntime, createRuntimeDispatcher };
