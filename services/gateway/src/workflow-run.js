'use strict';

// Drives one workflow lane against kagent's A2A plane.
//
// The shape of this module is dictated by one fact: the gateway is Cloud Run,
// CPU-idle and scale-to-zero. It is NOT a durable worker. So there is no
// in-memory job table, no interval, and no sweeper — the run ROW is the state
// machine, and every endpoint is a legal re-entry point into it. A `drive()`
// that outlives its request is a fast path, nothing more; if the container dies
// mid-turn, the next poll finds the row, sees an expired lease, and resumes from
// the persisted {contextId, taskId} pairs.
//
// Two invariants that are easy to break from an edit six months from now:
//
//   1. A send is NEVER re-issued on uncertainty. A timeout, a crash after the
//      send, or a concurrent poll all mean "observe first" — kagent may be
//      running that turn right now, and re-sending duplicates an agent's work
//      against someone's key. inspectPrior() exists for this and every path
//      through the loop goes through it.
//   2. {contextId, taskId} are persisted BEFORE the verdict is evaluated.
//      Ordering is the whole restart-safety argument: a drive that dies between
//      the response and the write loses the handle, and the run becomes
//      permanently unrecoverable — which is indistinguishable from a hang.
//
// Store scope: reads and writes here must happen inside a workspace context, or
// they land in the cross-organization legacy root. A drive started inside a
// request inherits that request's AsyncLocalStorage scope, but a re-entry from a
// poll must bind the ROW's scope rather than assume the request agrees, so every
// continuation goes through withinScope().

const core = require('@software-factory/shared-core/store');
const wfStore = require('@software-factory/shared-core/workflow/store');
const model = require('@software-factory/shared-core/workflow/model');
const runs = require('@software-factory/shared-core/workflow/runs');
const { CONFIG } = require('@software-factory/shared-core/config');
const { isAssertedMode } = require('./kagent-a2a');

const TICK_BUDGET_MS = 25000;
// What one predecessor's output contributes to the next stage's prompt. The
// transcript lives in kagent; this is a handoff summary, not an archive.
const MAX_STAGE_OUTPUT_CHARS = 8000;
const MAX_PROMPT_BUDGET_CHARS = 24000;
// A node parked on a human is not stale until it has been parked a long time.
const APPROVAL_STALE_MS = 6 * 60 * 60 * 1000;
const GATE_HOLD_STALE_MS = 24 * 60 * 60 * 1000;

// Node kinds that are lane structure rather than an agent call.
const CONTROL_KINDS = Object.freeze(['start', 'end', 'gate', 'approval']);
// The only backend this runtime dials. `substrate` and `actor` steps are real in
// the shipped default lane and are reported, not silently dropped.
const RUNNABLE_BACKENDS = Object.freeze(['kagent']);

function nowIso(clock) {
  return new Date(clock()).toISOString();
}

/**
 * Runs `fn` bound to the run's own organization/project. The row carries the
 * scope precisely so a driver does not have to trust whoever woke it up.
 */
function withinScope(scope, fn) {
  if (!scope || !scope.organizationId) return fn();
  return core.runWithWorkspaceContext({ organizationId: scope.organizationId, projectId: scope.projectId || null }, fn);
}

// --------------------------------------------------------------- planning

/**
 * Where the lane begins. `start` nodes win outright; with none, the sources are
 * the nodes with no incoming edge. BOTH present is the honest case — a graph
 * drawn before the start kind existed still has bare sources — so rather than
 * running twice, run from `start` and report the ambiguity.
 */
function deriveEntryNodes(nodes, edges) {
  const starts = nodes.filter((node) => node.kind === 'start').map((node) => node.id);
  const targets = new Set(edges.map((edge) => edge.target));
  const sources = nodes.filter((node) => !targets.has(node.id)).map((node) => node.id);
  if (starts.length) {
    const orphans = sources.filter((id) => !starts.includes(id) && !edges.some((edge) => edge.source === id));
    return { entries: starts, warning: orphans.length ? 'multiple_sources' : null, orphans };
  }
  return { entries: sources, warning: sources.length > 1 ? 'multiple_sources' : null, orphans: [] };
}

/** Kahn's algorithm. A cycle is REFUSED, not ranked by array index. */
function topoPlan(nodes, edges) {
  const ids = new Set(nodes.map((node) => node.id));
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  const outgoing = new Map(nodes.map((node) => [node.id, []]));
  for (const edge of edges) {
    if (!ids.has(edge.source) || !ids.has(edge.target) || edge.source === edge.target) continue;
    incoming.get(edge.target).push(edge);
    outgoing.get(edge.source).push(edge);
  }
  const degree = new Map(nodes.map((node) => [node.id, incoming.get(node.id).length]));
  const queue = nodes.filter((node) => degree.get(node.id) === 0).map((node) => node.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const edge of outgoing.get(id)) {
      const next = edge.target;
      degree.set(next, degree.get(next) - 1);
      if (degree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== nodes.length) {
    return { ok: false, reason: 'cyclic_graph', stuck: nodes.map((n) => n.id).filter((id) => !order.includes(id)) };
  }
  return { ok: true, order, incoming, outgoing };
}

/**
 * Decide, up front, what this runtime can actually do.
 *
 * Authorization comes from `nodeAccessFor` — NOT from the chat picker's list,
 * whose `chat: true` filter would refuse the canonical lane. Placement comes
 * from `binding.crs`, because two naming authorities exist in this repo
 * (materialize's prefixed `p<hash>-<graph>-<node>` versus publish's
 * `<graph>-<node>`) and the one that EXISTS is the one to dial. `targetSource`
 * records which authority answered, so a wrong-name incident is diagnosable from
 * the row alone instead of from someone remembering this comment.
 */
function planRun({ workflow, binding, persona, grants, namespace }) {
  const nodes = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const edges = Array.isArray(workflow.edges) ? workflow.edges : [];
  if (!nodes.length) return { ok: false, reason: 'empty_graph' };
  if (nodes.length > runs.MAX_RUN_NODES) return { ok: false, reason: 'too_many_nodes', detail: `${nodes.length} nodes exceeds the ${runs.MAX_RUN_NODES} limit` };

  const topo = topoPlan(nodes, edges);
  if (!topo.ok) return { ok: false, reason: topo.reason, detail: `nodes in the cycle: ${topo.stuck.join(', ')}` };

  const crByName = new Map(((binding && binding.crs) || []).filter((row) => row && row.kind === 'agent' && row.node).map((row) => [row.node, row]));
  const entry = deriveEntryNodes(nodes, edges);
  const warnings = [];
  if (entry.warning) warnings.push({ code: entry.warning, detail: 'the graph has both a start node and unconnected sources; running from the start node' });

  const planned = [];
  const unmet = [];
  for (const node of nodes) {
    const base = {
      nodeId: node.id,
      name: node.name || node.id,
      kind: node.kind,
      backend: node.backend || 'substrate',
      harness: node.harness || '',
      sequence: topo.order.indexOf(node.id),
      status: 'pending',
    };
    if (CONTROL_KINDS.includes(node.kind)) {
      planned.push(base);
      continue;
    }
    if (node.kind !== 'agent') {
      planned.push({ ...base, status: 'skipped', reason: 'unsupported_node_kind', settledAt: null });
      unmet.push({ nodeId: node.id, reason: 'unsupported_node_kind', detail: `a "${node.kind}" step is not runnable on this runtime` });
      continue;
    }
    if (!RUNNABLE_BACKENDS.includes(base.backend)) {
      planned.push({ ...base, status: 'skipped', reason: 'backend_unsupported', settledAt: null });
      unmet.push({ nodeId: node.id, reason: 'backend_unsupported', detail: `the "${base.backend}" backend is not dialled by the A2A runtime` });
      continue;
    }
    const access = wfStore.nodeAccessFor(workflow, node.id, { persona, grants });
    if (!access) {
      planned.push({ ...base, status: 'skipped', reason: 'not_an_agent_node', settledAt: null });
      unmet.push({ nodeId: node.id, reason: 'not_an_agent_node', detail: 'the step is not an agent node' });
      continue;
    }
    if (!access.ok) {
      planned.push({ ...base, status: 'skipped', reason: access.item.reason, detail: access.item.detail, settledAt: null });
      unmet.push({ nodeId: node.id, reason: access.item.reason, detail: access.item.detail });
      continue;
    }
    const bound = crByName.get(node.id);
    if (bound && bound.name) {
      planned.push({ ...base, crdName: bound.name, targetSource: 'binding', namespace });
      continue;
    }
    // Nothing finalised this node. Fall back to the publish spelling, which is
    // what `POST /:id/publish` created if the lane was published rather than
    // materialized. It may well not exist — the dial then reports it.
    planned.push({ ...base, crdName: access.item.crdName, targetSource: 'publish', namespace });
    warnings.push({ code: 'unmaterialized_node', detail: `"${base.name}" has no CR in the binding; dialling the publish-derived name "${access.item.crdName}"`, nodeId: node.id });
  }

  const runnable = planned.filter((node) => node.status === 'pending' && node.kind === 'agent');
  if (!runnable.length) return { ok: false, reason: 'no_runnable_nodes', detail: 'no step in this lane is an authorized kagent-backed agent', unmet, warnings };
  return { ok: true, nodes: planned, order: topo.order, incoming: topo.incoming, outgoing: topo.outgoing, entries: entry.entries, unmet, warnings, namespace };
}

// ------------------------------------------------------------ edge evaluation

const NODE_SETTLED = Object.freeze(['succeeded', 'skipped', 'failed', 'cancelled', 'stale']);
const NODE_PASSED = Object.freeze(['succeeded', 'skipped']);

/**
 * Is the baton still in this edge?
 *
 * A `skipped` predecessor keeps the lane moving: that is the whole point of
 * recording a gap and stating it in the prompt rather than deadlocking the run.
 * An `outcome`-labelled edge — which only exists on an approval's outgoing
 * wiring — is gated on the verdict, so the rejected branch goes dark.
 */
function edgeActive(edge, source) {
  if (!source) return true;
  if (!NODE_SETTLED.includes(source.status)) return false;
  if (source.status === 'failed' || source.status === 'cancelled' || source.status === 'stale') return false;
  if (edge.outcome) return String(edge.outcome) === String(source.verdict || '');
  // Two different skips. `backend_unsupported` is a gap: the lane continues and the
  // prompt says so. `branch_not_taken` is darkness: everything downstream of a
  // declined approval stays unrun, or a rejected sign-off would end the lane green.
  if (source.reason === 'branch_not_taken') return false;
  return NODE_PASSED.includes(source.status);
}

// ----------------------------------------------------------------- the driver

function createRunExecutor(options = {}) {
  const cfg = options.config || CONFIG.KAGENT || {};
  const log = options.log || console;
  const clock = options.clock || (() => Date.now());
  const a2a = options.a2a || null;
  const events = options.events || null;

  const owner = options.owner || `gw-${process.pid}`;

  function publish(run, event) {
    if (!events || !run.conversationId) return;
    try {
      events.publishEvent(run.conversationId, { type: 'workflow_run', runId: run.id, ...event }, { organizationId: run.scope && run.scope.organizationId, projectId: run.scope && run.scope.projectId });
    } catch (err) {
      // Progress is a convenience; a failed publish must not end a lane.
      log.warn(`workflow run ${run.id} event publish failed: ${err && err.message ? err.message : err}`);
    }
  }

  /** Fetch a predecessor's output from kagent. Nothing transcript-shaped is stored. */
  async function readNodeOutput(run, node, namespace) {
    if (!node.contextId && !node.taskId) return '';
    const res = await a2a.calls.getTask({
      // The namespace comes from the binding on every dial, never from the run
      // row: a re-finalise moves the CRs, and a copied name would keep dialling
      // the old place while the UI said the new one.
      namespace: namespace || cfg.namespace,
      name: node.crdName,
      scope: scopeFor(run, node),
      taskId: node.taskId || undefined,
      contextId: node.contextId || undefined,
      includeArtifacts: true,
    });
    if (!res.ok || !res.task) return '';
    return res.text.slice(0, MAX_STAGE_OUTPUT_CHARS);
  }

  function scopeFor(run, node) {
    return {
      organizationId: run.scope && run.scope.organizationId,
      projectId: run.scope && run.scope.projectId,
      userId: run.initiatedBy,
      userEmail: run.userEmail || null,
      harnessId: node && node.harness ? node.harness : null,
      contextId: node && node.contextId ? node.contextId : null,
    };
  }

  /**
   * The stage prompt: the user's request, then each ready predecessor's output,
   * then — explicitly — the steps that did not run.
   *
   * The gap statements are not decoration. A lane where Deploy was skipped
   * because its backend is unsupported will otherwise produce a Plan-stage text
   * that the next agent silently treats as "there was no deploy", and nothing in
   * the row says the prompt lied.
   *
   * `outputs` is fetched by the caller: this function stays synchronous so the
   * budget arithmetic is testable without a transport.
   */
  function composeStageInput(run, node, plan, outputs = new Map()) {
    const parts = [];
    const byId = new Map(run.nodes.map((item) => [item.nodeId, item]));
    const incoming = (plan.incoming.get(node.nodeId) || []).filter((edge) => byId.has(edge.source));
    const base = run.input && run.input.text ? run.input.text : '';
    if (base) parts.push(`Request: ${base}${run.input.truncated ? ' [truncated]' : ''}`);
    parts.push(`You are the "${node.name}" stage of the lane. Complete this stage and hand off.`);
    if (node.requiredRole) parts.push(`(This step is labelled for the "${node.requiredRole}" role. The label is descriptive; the persona grant is what authorized it.)`);

    let budget = MAX_PROMPT_BUDGET_CHARS;
    const dropped = [];
    for (const edge of incoming) {
      const source = byId.get(edge.source);
      if (source.status === 'skipped' && source.reason) {
        parts.push(`The "${source.name}" step did not run on this runtime (${source.reason}). Treat its output as absent.`);
        continue;
      }
      const output = outputs.get(source.nodeId);
      if (!output) continue;
      if (output.length > budget) {
        // Recorded, not swallowed: the row has to say the handoff was lossy.
        dropped.push(source.name);
        continue;
      }
      budget -= output.length;
      parts.push(`${source.name} produced:\n${output}`);
    }
    return { text: parts.join('\n\n').slice(0, MAX_PROMPT_BUDGET_CHARS), droppedInputs: dropped };
  }

  /** Pulls every settled predecessor's artifact text, once, for the next stage. */
  async function gatherOutputs(run, node, plan, namespace) {
    const outputs = new Map();
    const byId = new Map(run.nodes.map((item) => [item.nodeId, item]));
    for (const edge of plan.incoming.get(node.nodeId) || []) {
      const source = byId.get(edge.source);
      if (!source || source.kind !== 'agent' || source.status !== 'succeeded') continue;
      const text = await readNodeOutput(run, source, namespace);
      if (text) outputs.set(source.nodeId, text);
    }
    return outputs;
  }

  /**
   * Did kagent already run this step? Consulted before EVERY send.
   *
   * A run row that says `running` with a taskId means the turn may be live in the
   * cluster even though this gateway process has never seen it — after a restart,
   * that is the normal case. Returning 'live' or 'done' is what keeps a resume
   * from paying for the same agent turn twice.
   */
  async function inspectPrior(run, node, namespace) {
    if (node.taskId) {
      const res = await a2a.calls.getTask({ namespace: namespace || cfg.namespace, name: node.crdName, scope: scopeFor(run, node), taskId: node.taskId });
      if (res.ok && res.task) {
        const state = normalize(modelStateOf(res.task));
        return { found: true, state, terminal: isTerminal(state), awaiting: isAwaiting(state), task: res.task, verdict: res.verdict };
      }
      if (!res.ok && res.verdict === 'timeout') return { found: true, state: 'unknown', terminal: false, inconclusive: true };
    }
    if (node.contextId) {
      const res = await a2a.calls.listTasks({ namespace: namespace || cfg.namespace, name: node.crdName, scope: scopeFor(run, node), contextId: node.contextId });
      const tasks = (res.ok && res.tasks) || [];
      const mine = node.taskId ? tasks.find((task) => (task.id || task.taskId) === node.taskId) : tasks[0];
      if (mine) {
        const state = normalize(modelStateOf(mine));
        return { found: true, state, terminal: isTerminal(state), awaiting: isAwaiting(state), task: mine, verdict: res.verdict };
      }
      return { found: false, state: null, terminal: false, awaiting: false };
    }
    return { found: false, state: null, terminal: false, awaiting: false };
  }

  const modelStateOf = (task) => (task && task.status && task.status.state) || (task && task.state) || 'unknown';
  const normalize = (state) => a2a.normalizeState(state);
  const isTerminal = (state) => a2a.isTerminalState(state);
  // An agent in input-required is BLOCKED ON US, not running: "observe and wait"
  // would deadlock the lane, because it will not move until something answers.
  const isAwaiting = (state) => a2a.isAwaitingState(state);

  /** Maps a task state onto a node status, and reports whether the node settled. */
  function applyTaskState(runId, node, task) {
    const state = a2a.normalizeState(modelStateOf(task));
    const observation = {
      nodeId: node.nodeId,
      taskId: task && (task.id || task.taskId) ? String(task.id || task.taskId) : node.taskId,
      contextId: task && task.contextId ? String(task.contextId) : node.contextId,
      lastObservedAt: nowIso(clock),
    };
    if (state === 'completed') {
      return runs.patchWorkflowRun(runId, { nodes: [{ ...observation, status: 'succeeded', verdict: 'approved', settledAt: nowIso(clock), deadlineAt: null, artifactChars: a2a.taskText(task).length }] });
    }
    if (state === 'failed' || state === 'rejected') {
      return runs.patchWorkflowRun(runId, { nodes: [{ ...observation, status: 'failed', verdict: 'rejected', settledAt: nowIso(clock), reason: `task ${state}`, deadlineAt: null }] });
    }
    if (state === 'canceled') {
      return runs.patchWorkflowRun(runId, { nodes: [{ ...observation, status: 'cancelled', settledAt: nowIso(clock), reason: 'task_canceled', deadlineAt: null }] });
    }
    if (state === 'input_required' || state === 'auth_required') {
      // The agent asked the human something. That is a pause with a resume path,
      // not a failure and not a gate.
      return runs.patchWorkflowRun(runId, {
        status: 'waiting_input',
        nodes: [{ ...observation, status: 'waiting_input', deadlineAt: new Date(clock() + APPROVAL_STALE_MS).toISOString() }],
      });
    }
    return runs.patchWorkflowRun(runId, { nodes: [observation] });
  }

  async function executeNode(run, node, plan, answer = null) {
    const runId = run.id;
    const namespace = plan.namespace || cfg.namespace;
    const prior = await inspectPrior(run, node, namespace);
    if (prior.found && !prior.terminal && !prior.awaiting) {
      // Live upstream. Record the handle and wait for the next tick — do NOT send.
      const liveTaskId = prior.task && (prior.task.id || prior.taskId);
      if (liveTaskId && node.taskId !== String(liveTaskId)) {
        runs.patchWorkflowRun(runId, { nodes: [{ nodeId: node.nodeId, taskId: String(liveTaskId), lastObservedAt: nowIso(clock) }] });
      }
      return { advanced: false, waitingOn: node.nodeId, reason: prior.inconclusive ? 'observation_timeout' : 'task_live' };
    }
    if (prior.awaiting && !answer) {
      // The agent asked a question and nobody has answered it yet. Re-sending the
      // original brief would answer nothing and cost a second agent turn.
      const parked = runs.patchWorkflowRun(runId, {
        status: 'waiting_input',
        nodes: [{ nodeId: node.nodeId, status: 'waiting_input', taskId: prior.task && String(prior.task.id || prior.taskId), contextId: prior.task && prior.task.contextId ? String(prior.task.contextId) : node.contextId, deadlineAt: new Date(clock() + APPROVAL_STALE_MS).toISOString() }],
      });
      publish(parked.run, { action: 'waiting_input', nodeId: node.nodeId });
      return { advanced: false, waitingOn: node.nodeId, reason: 'agent_awaiting_input' };
    }
    if (prior.found && prior.terminal) {
      const settled = applyTaskState(runId, node, prior.task);
      return { advanced: true, status: settled.run.nodes.find((n) => n.nodeId === node.nodeId).status, run: settled.run };
    }

    if (node.status === 'running') {
      // A claim this process cannot observe: nothing came back from kagent, so the
      // row has no handle (or a handle for a task that is no longer listed).
      // Re-sending would gamble a second agent turn against the org's key, so the
      // step is recorded STALE and the lane closes partial with a name attached —
      // which is a smaller lie than either a green run or a duplicate execution.
      if (node.deadlineAt && node.deadlineAt > nowIso(clock)) {
        return { advanced: false, waitingOn: node.nodeId, reason: 'attempt_in_flight' };
      }
      const settled = runs.patchWorkflowRun(runId, {
        nodes: [{
          nodeId: node.nodeId,
          status: 'stale',
          reason: 'claim_expired_unobserved',
          detail: `no task could be read back for "${node.name}" after its attempt deadline, so it was not dialled again`,
          settledAt: nowIso(clock),
          deadlineAt: null,
        }],
      });
      publish(settled.run, { action: 'node', nodeId: node.nodeId, status: 'stale' });
      return { advanced: true, status: 'stale', run: settled.run };
    }

    const claim = runs.beginNodeAttempt(runId, node.nodeId, { owner, deadlineMs: Math.max(cfg.a2aTimeoutMs || 180000, 60000) + 60000 });
    if (!claim.ok) return { advanced: false, waitingOn: node.nodeId, reason: claim.reason };

    const fresh = runs.getWorkflowRun(runId);
    const current = fresh.nodes.find((item) => item.nodeId === node.nodeId);
    const outputs = answer ? new Map() : await gatherOutputs(fresh, current, plan, namespace);
    const composed = composeStageInput(fresh, current, plan, outputs);
    const res = await a2a.calls.send({
      namespace,
      name: node.crdName,
      scope: scopeFor(fresh, current),
      // A resumption of a parked agent answers into the SAME context, which is
      // what makes it one session rather than a second conversation.
      contextId: current.contextId || undefined,
      text: answer
        ? String(answer.text || '').slice(0, runs.MAX_INPUT_CHARS)
        : composed.text || (fresh.input && fresh.input.text) || 'Begin this stage.',
    });

    // Persist the handles the row needs to survive a crash, THEN decide what the
    // answer meant. Reversing these two lines is how a run becomes unrecoverable.
    const task = res.task || null;
    const observed = {
      nodeId: node.nodeId,
      contextId: task && task.contextId ? String(task.contextId) : null,
      taskId: task && (task.id || task.taskId) ? String(task.id || task.taskId) : null,
      lastObservedAt: nowIso(clock),
      ...(composed.droppedInputs.length ? { droppedInputs: composed.droppedInputs } : {}),
    };
    if (observed.contextId || observed.taskId) runs.patchWorkflowRun(runId, { nodes: [observed] });

    if (!res.ok) {
      const settledAt = nowIso(clock);
      const status = res.verdict === 'timeout' ? 'running' : 'failed';
      const patch = {
        nodes: [{
          ...observed,
          status,
          ...(status === 'failed' ? { settledAt, verdict: 'rejected', deadlineAt: null } : {}),
          reason: `${res.verdict}: ${res.reason}`.slice(0, 500),
        }],
      };
      if (status === 'failed') patch.error = `"${node.name}" could not complete (${res.verdict})`;
      const patched = runs.patchWorkflowRun(runId, patch);
      return { advanced: true, status, run: patched.run };
    }

    if (!task) {
      // SendMessage answered cleanly with no task. Plausible for an agent that
      // replies in-stream only; record it and go observe, never re-send.
      const patched = runs.patchWorkflowRun(runId, { nodes: [{ ...observed, status: 'running', deadlineAt: new Date(clock() + 60000).toISOString() }] });
      return { advanced: false, waitingOn: node.nodeId, reason: 'no_task_in_response', run: patched.run };
    }
    const applied = applyTaskState(runId, { ...current, ...observed }, task);
    const after = applied.run.nodes.find((item) => item.nodeId === node.nodeId);
    return { advanced: true, status: after.status, run: applied.run };
  }

  function settleControl(runId, node, patch) {
    return runs.patchWorkflowRun(runId, { nodes: [{ nodeId: node.nodeId, settledAt: nowIso(clock), deadlineAt: null, ...patch }] });
  }

  /** A gate is re-read from the graph each tick: a verdict is not a stored field. */
  function evaluateGate(workflow, run, node) {
    const graphNode = (workflow.nodes || []).find((item) => item.id === node.nodeId);
    const verdict = graphNode && graphNode.gateConfig ? model.gateVerdict(graphNode.gateConfig.cards) : { passed: false, unassessed: 0, total: 0, met: 0 };
    return verdict;
  }

  /**
   * One pass. Returns what it did and whether another pass could make progress.
   * Bounded by `budgetMs` so a caller on a request thread cannot be held open by
   * a lane that will not settle.
   */
  async function drive(runId, { budgetMs = TICK_BUDGET_MS, workflow, plan, persona, grants } = {}) {
    const deadline = clock() + budgetMs;
    let passes = 0;
    let result = { ok: true, run: runs.getWorkflowRun(runId), passes: 0 };
    for (;;) {
      passes += 1;
      const run = runs.getWorkflowRun(runId);
      if (!run) return { ok: false, reason: 'not_found' };
      result = { ok: true, run, passes };
      if (runs.isTerminal(run.status)) return result;
      if (clock() > deadline) return { ...result, truncated: true };

      // Every read that could touch the tenant store is bound to the ROW's scope,
      // not the request's: a re-entry from a poll in another org's request must
      // still find this run's graph, and an unbound read silently lands on the
      // cross-organization legacy root.
      const graph = workflow || withinScope(run.scope, () => wfStore.getEffectiveWorkflow(run.workflowId, {}));
      if (!graph) return { ...result, ok: false, reason: 'workflow_not_found' };
      const binding = withinScope(run.scope, () => wfStore.getWorkflowBinding(run.scope.projectId));
      const lanePlan = plan || planRun({ workflow: graph, binding, persona: persona || 'builder', grants, namespace: (binding && binding.namespace) || cfg.namespace });
      if (!lanePlan.ok) return { ...result, ok: false, reason: lanePlan.reason };

      const lease = runs.claimRunLease(runId, owner, budgetMs + 15000);
      if (!lease.ok) {
        // Another driver owns it, or it closed underneath us. Report the row as it
        // stands; never double-dial.
        return { ...result, deferred: true, deferReason: lease.reason };
      }

      const byId = new Map(run.nodes.map((node) => [node.nodeId, node]));
      // A cancel is a STOP, not a pause. Once one is requested nothing NEW may be
      // dialled and no step may park the lane again — otherwise "cancel" would start
      // an agent turn nobody asked for, or hold the row in `waiting_approval` behind
      // a sign-off that is now moot. Only a step this row already has a task id for
      // is worth acting on, because that is the evidence of whether the upstream
      // actually stopped.
      const cancelling = run.status === 'cancelling';
      if (cancelling) {
        for (const node of run.nodes) {
          if (node.status !== 'running' && !NODE_SETTLED.includes(node.status)) {
            settleControl(runId, node, {
              status: 'cancelled',
              reason: 'lane_cancelled',
              detail: 'the lane was stopped before this step ran',
            });
          }
        }
      }
      const actionable = cancelling
        ? run.nodes.filter((node) => node.status === 'running')
        : lanePlan.order
          .map((id) => byId.get(id))
          // What one pass is allowed to act on:
          //   pending      — the normal case.
          //   running      — MUST be re-observed. After a container restart this is the
          //                  ordinary state: the row says running and this process has
          //                  never seen the request that wrote it. Skipping it is how a
          //                  lane hangs forever with a completed agent upstream.
          //   gate (parked)     — reconsidered, because its verdict lives in the graph.
          //   approval (parked) — only once a decision exists; nothing else can move it,
          //                  and re-asking would spin.
          .filter((node) => node && (node.status === 'pending' || node.status === 'running'
            || (node.status === 'waiting_approval' && (node.kind === 'gate' || (node.kind === 'approval' && node.decision)))));

      let acted = false;
      let waitingOn = null;
      for (const node of actionable) {
        const sources = (lanePlan.incoming.get(node.nodeId) || []).map((edge) => ({ edge, source: byId.get(edge.source) }));
        const notSettled = sources.filter(({ source }) => source && !NODE_SETTLED.includes(source.status));
        if (notSettled.length) continue;
        const activeEdges = sources.filter(({ edge, source }) => edgeActive(edge, source));
        if (sources.length && !activeEdges.length) {
          // Every incoming path went dark. Skipping the node is what lets the
          // lane settle `partial` with a reason rather than hanging forever.
          settleControl(runId, node, { status: 'skipped', reason: 'branch_not_taken' });
          acted = true;
          continue;
        }
        // node.requiredRole is DISPLAY ONLY. Nothing in this repo issues role
        // records this could be checked against — the authorization vocabulary
        // here is persona x category (nodeAccessFor), so comparing a free-text
        // label to it would invent a second, unenforced gate.
        if (node.kind === 'start') {
          settleControl(runId, node, { status: 'succeeded', reason: 'control' });
          acted = true;
          continue;
        }
        if (node.kind === 'end') {
          settleControl(runId, node, { status: 'succeeded', reason: 'control' });
          acted = true;
          continue;
        }
        if (node.kind === 'approval') {
          if (node.decision) {
            settleControl(runId, node, { status: 'succeeded', verdict: node.decision === 'approved' ? 'approved' : 'rejected', reason: `decision:${node.decision}`, decidedBy: node.decidedBy || null });
            acted = true;
            continue;
          }
          const parked = runs.patchWorkflowRun(runId, {
            status: 'waiting_approval',
            nodes: [{ nodeId: node.nodeId, status: 'waiting_approval', deadlineAt: new Date(clock() + APPROVAL_STALE_MS).toISOString() }],
          });
          waitingOn = node.nodeId;
          publish(parked.run, { action: 'waiting_approval', nodeId: node.nodeId });
          acted = true;
          break;
        }
        if (node.kind === 'gate') {
          const verdict = evaluateGate(graph, runs.getWorkflowRun(runId), node);
          if (verdict.passed) {
            settleControl(runId, node, { status: 'succeeded', verdict: 'approved', gateVerdict: verdict });
            acted = true;
            continue;
          }
          // Parking a gate that sits OFF the path to anything still runnable would
          // hold a lane on a side branch forever: reachability is over the graph's
          // own edges, so a side-lane gate is skipped rather than waited on.
          const downstream = lanePlan.order.filter((id) => {
            const other = byId.get(id);
            return other && other.kind === 'agent' && !NODE_SETTLED.includes(other.status) && model.pathExists(graph.edges || [], node.nodeId, id);
          });
          if (!downstream.length) {
            settleControl(runId, node, { status: 'skipped', reason: 'gate_off_path', gateVerdict: verdict });
            acted = true;
            continue;
          }
          if (node.status === 'waiting_approval') {
            // Still failing after a re-read: wait without claiming progress, or
            // the drive loop would spend its whole budget re-parking one gate.
            waitingOn = node.nodeId;
            break;
          }
          const parked = runs.patchWorkflowRun(runId, {
            status: 'waiting_approval',
            nodes: [{ nodeId: node.nodeId, status: 'waiting_approval', deadlineAt: new Date(clock() + GATE_HOLD_STALE_MS).toISOString(), gateVerdict: verdict }],
          });
          waitingOn = node.nodeId;
          publish(parked.run, { action: 'waiting_gate', nodeId: node.nodeId });
          acted = true;
          break;
        }
        // An agent step. One dial per pass: the row is re-read at the top of the
        // loop, so the next node sees this one's settled state instead of a stale
        // snapshot taken before the send.
        const outcome = await executeNode(runs.getWorkflowRun(runId), node, lanePlan);
        const refreshed = runs.getWorkflowRun(runId);
        publish(refreshed, { action: 'node', nodeId: node.nodeId, status: outcome.status || outcome.reason });
        if (outcome.advanced) acted = true;
        if (outcome.waitingOn) waitingOn = outcome.waitingOn;
        break;
      }

      const after = runs.getWorkflowRun(runId);
      if (!acted) {
        const settled = decideOutcome(after, lanePlan);
        const patch = runs.patchWorkflowRun(runId, settled);
        if (patch.ok && runs.isTerminal(patch.run.status)) {
          runs.releaseRunLease(runId);
          publish(patch.run, { action: 'settled', status: patch.run.status });
          return { ok: true, run: patch.run, passes };
        }
        // Nothing to do and not terminal means a human or a live task is the
        // blocker: park without spinning, and let the next poll re-enter.
        runs.releaseRunLease(runId);
        return { ok: true, run: patch.run || after, passes, waitingOn };
      }
      // A node was claimed or a control settled; loop again within the budget.
      workflow = graph;
      plan = lanePlan;
    }
  }

  /**
   * What "finished" means. `succeeded` requires the END node: a lane that stops
   * one step short is `partial`, and a lane that skipped a step because this
   * runtime cannot dial its backend is `partial` too. Only a real failure is
   * `failed`. Never report a green run that did not reach its end.
   */
  function decideOutcome(run, plan) {
    const settledAt = nowIso(clock);
    const anyFailed = run.nodes.some((node) => node.status === 'failed');
    const anyCancelled = run.nodes.some((node) => node.status === 'cancelled');
    const stillWaiting = run.nodes.some((node) => node.status === 'waiting_approval' || node.status === 'waiting_input' || node.status === 'running');
    if (stillWaiting) return { status: run.status === 'cancelling' ? 'cancelling' : run.status };
    if (anyFailed) return { status: 'failed', settledAt, error: run.error || 'one or more steps failed' };
    if (run.status === 'cancelling' || anyCancelled) return { status: 'cancelled', settledAt };
    // A declined sign-off and an unobservable step both close the lane WITHOUT
    // reaching its end, and neither may read as a success. They also need to say
    // which, because `partial` alone does not tell an operator whether to re-run.
    const rejected = run.nodes.some((node) => node.kind === 'approval' && node.verdict === 'rejected');
    if (rejected) return { status: 'partial', settledAt, warning: 'approval_rejected', error: 'a sign-off in this lane was declined, so its approved branch never ran' };
    const stalled = run.nodes.some((node) => node.status === 'stale');
    if (stalled) return { status: 'partial', settledAt, warning: 'unobserved_steps', error: 'one or more steps could not be read back from kagent and were not dialled again' };
    const endReached = run.nodes.some((node) => node.kind === 'end' && node.status === 'succeeded');
    const hadGaps = Boolean(run.unmetNodes && run.unmetNodes.length);
    if (endReached) {
      return hadGaps
        ? { status: 'partial', settledAt, warning: 'unmet_steps', error: `${run.unmetNodes.length} step(s) did not run on this runtime` }
        : { status: 'succeeded', settledAt };
    }
    return { status: 'partial', settledAt, warning: 'end_not_reached', error: 'the lane settled before its end step was reached' };
  }

  // ------------------------------------------------------------- operations

  async function startRun({ workflow, binding, scope, persona, grants, text, conversationId, initiatedBy, userEmail }) {
    const namespace = (binding && binding.namespace) || cfg.namespace;
    const plan = planRun({ workflow, binding, persona, grants, namespace });
    // The refusal carries the plan's own diagnosis: when a lane cannot start there is no
    // row to read it back from, and "no step could run" is not an answer an operator can
    // act on without the per-node reasons.
    if (!plan.ok) {
      return {
        ok: false,
        reason: plan.reason,
        detail: plan.detail,
        ...(plan.unmet ? { unmet: plan.unmet } : {}),
        ...(plan.warnings ? { warnings: plan.warnings } : {}),
      };
    }
    // Recorded on the row because it is a fact about the transcript this run is about
    // to create: under `asserted` the identity kagent files the session under is a name
    // THIS gateway claimed, not one an IdP verified, so the controller-A2A NetworkPolicy
    // is the only thing policing it. An operator reading the run later must be able to
    // see that with no cluster access and no log to correlate.
    const run = withinScope(scope, () => runs.createWorkflowRun({
      workflowId: workflow.id,
      graphRevision: workflow.revision || null,
      conversationId: conversationId || null,
      scope,
      initiatedBy,
      userEmail,
      status: 'running',
      authModeAtStart: cfg.a2aMode,
      principalIsSelfAsserted: isAssertedMode(cfg.a2aMode),
      input: { text: String(text || ''), truncated: String(text || '').length > runs.MAX_INPUT_CHARS },
      unmetNodes: plan.unmet,
      planWarnings: plan.warnings,
      nodes: plan.nodes,
      // A lane with steps this runtime cannot dial is not going to succeed; say
      // so from the first render instead of at the end.
      ...(plan.unmet.length ? { warning: 'unmet_steps' } : {}),
    }));
    // Fire and forget: the response returns 202 immediately, because this
    // container may not exist in ninety seconds. The row is the durable part, and
    // every read endpoint is a re-entry into it — so nothing is lost if this
    // promise is abandoned with the request.
    const driving = withinScope(scope, () => drive(run.id, { workflow, plan, persona, grants }))
      .catch((err) => {
        log.error(`workflow run ${run.id} drive failed: ${err && err.message ? err.message : err}`);
      });
    return { ok: true, run, plan, driving };
  }

  /** Explicit re-entry, and the one a poll uses when it finds a wedged row. */
  async function continueRun(runId, { workflow, plan, persona, grants } = {}) {
    const run = runs.getWorkflowRun(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (runs.isTerminal(run.status)) return { ok: true, run };
    return withinScope(run.scope, () => drive(runId, { workflow, plan, persona, grants }));
  }

  function decideApproval(runId, { decision, actor, nodeId = null } = {}) {
    const run = runs.getWorkflowRun(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (runs.isTerminal(run.status)) return { ok: false, reason: 'run_settled' };
    if (!['approved', 'rejected'].includes(String(decision))) return { ok: false, reason: 'unknown_decision' };
    // A lane can hold more than one sign-off, so a targeted decision is honoured by
    // id; the untargeted form answers the first open one, which is what the UI shows.
    const node = run.nodes.find((item) => item.status === 'waiting_approval' && item.kind === 'approval' && (!nodeId || item.nodeId === nodeId));
    if (!node) return { ok: false, reason: 'not_paused' };
    const patched = runs.patchWorkflowRun(runId, {
      status: 'running',
      nodes: [{ nodeId: node.nodeId, decision, decidedBy: actor || null }],
    });
    return { ok: patched.ok, run: patched.run, nodeId: node.nodeId };
  }

  /**
   * Answers an agent that parked the lane in `input_required`. The answer goes
   * into the SAME contextId the minted response gave us — a second context would
   * start a new session and the agent would lose its own transcript.
   */
  async function answerInput(runId, { text, workflow, plan, persona, grants } = {}) {
    const run = runs.getWorkflowRun(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (runs.isTerminal(run.status)) return { ok: false, reason: 'run_settled', run };
    const answer = String(text || '').trim().slice(0, runs.MAX_INPUT_CHARS);
    if (!answer) return { ok: false, reason: 'empty_answer' };
    const paused = run.nodes.filter((node) => node.status === 'waiting_input');
    if (!paused.length) return { ok: false, reason: 'not_paused', run };
    return withinScope(run.scope, async () => {
      const lease = runs.claimRunLease(runId, owner, TICK_BUDGET_MS + 15000);
      if (!lease.ok) return { ok: true, run: runs.getWorkflowRun(runId), deferred: true, deferReason: lease.reason };
      const graph = workflow || wfStore.getEffectiveWorkflow(run.workflowId, {});
      const binding = wfStore.getWorkflowBinding(run.scope.projectId);
      const lanePlan = plan || (graph && planRun({ workflow: graph, binding, persona: persona || 'builder', grants, namespace: (binding && binding.namespace) || cfg.namespace }));
      if (!lanePlan || !lanePlan.ok) { runs.releaseRunLease(runId); return { ok: false, reason: (lanePlan && lanePlan.reason) || 'workflow_not_found' }; }
      let last = runs.getWorkflowRun(runId);
      const answered = [];
      for (const node of paused) {
        // Only the first parked step can be answered meaningfully: A2A has one
        // conversation per node, and the caller is answering the question on screen.
        const outcome = await executeNode(last, node, lanePlan, { text: answer });
        answered.push({ nodeId: node.nodeId, reason: outcome.reason || outcome.status });
        last = outcome.run || runs.getWorkflowRun(runId);
        break;
      }
      const drove = await drive(runId, { workflow: graph, plan: lanePlan, persona, grants });
      return { ok: true, run: drove.run || last, answered, ...drove };
    });
  }

  /**
   * Records a gate re-assessment. Only parks-unblocking: the driver re-reads the
   * verdict from the graph, so this stores nothing but the resume signal.
   */
  function decideGate(runId, { nodeId, actor }) {
    const run = runs.getWorkflowRun(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    const node = run.nodes.find((item) => item.nodeId === nodeId && item.kind === 'gate');
    if (!node) return { ok: false, reason: 'unknown_node' };
    if (node.status !== 'waiting_approval') return { ok: false, reason: 'not_paused' };
    const patched = runs.patchWorkflowRun(runId, { status: 'running', nodes: [{ nodeId, decision: 'reassessed', decidedBy: actor || null }] });
    return { ok: patched.ok, run: patched.run };
  }

  /**
   * Requests a stop. Cancel is the one operation whose success we cannot
   * establish: kagent may refuse, or be unreachable, and we still stopped our own
   * lane. So the row says `cancelling`, and settles with `cancel_unobserved`
   * rather than claiming the agent stopped.
   */
  async function requestCancel(runId) {
    const run = runs.getWorkflowRun(runId);
    if (!run) return { ok: false, reason: 'not_found' };
    if (runs.isTerminal(run.status)) return { ok: false, reason: 'run_settled', run };
    const started = runs.patchWorkflowRun(runId, { status: 'cancelling', cancelRequestedAt: nowIso(clock) });
    const binding = withinScope(started.run.scope, () => wfStore.getWorkflowBinding(started.run.scope.projectId));
    const namespace = (binding && binding.namespace) || cfg.namespace;
    const running = (started.run.nodes || []).filter((node) => node.status === 'running' && node.taskId);
    const outcomes = [];
    for (const node of running) {
      const res = await a2a.calls.cancelTask({
        namespace,
        name: node.crdName,
        scope: scopeFor(started.run, node),
        taskId: node.taskId,
        contextId: node.contextId || undefined,
      });
      // 'accepted' means kagent took the call and answered with a task; it does
      // NOT mean the agent stopped, which is why the row still has to be observed.
      const outcome = res.ok ? 'accepted' : (res.verdict === 'transport_error' || res.verdict === 'timeout' || res.verdict === 'identity_error' ? 'unobserved' : 'refused');
      outcomes.push({ nodeId: node.nodeId, cancelOutcome: outcome });
    }
    for (const outcome of outcomes) {
      runs.patchWorkflowRun(runId, { nodes: [{ nodeId: outcome.nodeId, cancelOutcome: outcome.cancelOutcome }] });
    }
    const drove = await continueRun(runId);
    const after = runs.getWorkflowRun(runId);
    // Anything still marked running after a cancel is, by definition, unobserved.
    const unresolved = (after.nodes || []).filter((node) => node.status === 'running');
    if (runs.isTerminal(after.status)) return { ok: true, run: after, outcomes };
    const settled = runs.patchWorkflowRun(runId, {
      status: 'cancelled',
      warning: unresolved.length ? 'cancel_unobserved' : null,
      error: unresolved.length ? `${unresolved.length} step(s) were still running upstream when the lane was stopped` : null,
    });
    return { ok: true, run: settled.run || after, outcomes };
  }

  return { withinScope, deriveEntryNodes, topoPlan, planRun, edgeActive, drive, continueRun, startRun, decideApproval, answerInput, decideGate, requestCancel, composeStageInput, inspectPrior, executeNode, decideOutcome, evaluateGate };
}

module.exports = {
  TICK_BUDGET_MS,
  MAX_STAGE_OUTPUT_CHARS,
  MAX_PROMPT_BUDGET_CHARS,
  APPROVAL_STALE_MS,
  CONTROL_KINDS,
  RUNNABLE_BACKENDS,
  NODE_SETTLED,
  withinScope,
  deriveEntryNodes,
  topoPlan,
  planRun,
  edgeActive,
  createRunExecutor,
};
