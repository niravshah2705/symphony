// The BFF as an A2A server: a facade over the kagent controller. Any standard
// A2A client (REST bindings) speaks it — the live gate drives it with
// @assistant-ui/react-a2a, and the browser through src/agui, which re-spokes THIS
// facade's turn as AG-UI run events — so nothing about a conversation is a
// private protocol.
//
// Two rules shape everything below.
//
// 1. FORWARD, DON'T RESHAPE. The controller's frames are already valid A2A and
//    the client parses them; we only *read* them (translate.inspectFrame) to keep
//    our own books. The one frame we invent is the reasoning artifact, because
//    part metadata is dropped by the client and an artifact is the only channel
//    that survives with identity.
// 2. EVERY CONVERSATION HANDLE IS OURS. contextId and taskId are resolved
//    against sessions of THIS (org, project) before anything is dialed upstream:
//    task ids are not tenant-scoped at the controller, so this lookup is the
//    cross-tenant check, not a nicety.

import { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { selectCatalog, type ModelCatalogEntry } from '@fleet-local/shared';
import { config } from '../config.ts';
import { findOrgById } from '../db/orgs.ts';
import { findProjectById, type ProjectRow } from '../db/projects.ts';
import {
  beginTurn,
  createSession,
  findSessionByContext,
  findSessionByTask,
  findSessionByThread,
  listContextIds,
  pauseTurn,
  setKagentIds,
  settleTurn,
  type SessionRow,
} from '../db/sessions.ts';
import { agentModel, modelAgent } from '../onboarding/names.ts';
import { tenantAvailability, unavailableModel } from '../onboarding/availability.ts';
import { tenantNaming } from '../tenant-naming.ts';
import type { OrgRow } from '../db/orgs.ts';
import {
  a2aHeaders,
  agentCard,
  cancelTask,
  makeTraceparent,
  rpcEnvelope,
  streamMessage,
  subscribeTask,
  userMessage,
  type A2AMessage,
  type RpcResult,
} from '../kagent/a2a.ts';
import {
  A2ARequestError,
  assertTaskOwnership,
  classifyStreamEnd,
  truncate,
  type Settlement,
} from './contract.ts';
import {
  buildThoughtArtifact,
  inspectFrame,
  rewriteAgentCard,
  turnFromRestBody,
  type RestTurn,
  type WireFrame,
} from './translate.ts';

export interface FacadeContext {
  orgId: string;
  projectId: string;
  userId: string;
  email: string;
  /** The BFF's own session token, minted by the request's auth — never the browser's. */
  bearer: string;
  /** Absolute base of this project's facade, used to rewrite the agent card. */
  facadeBase: string;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}

export interface ProjectAgent {
  namespace: string;
  agent: string;
}

function upstreamError(message: string): A2ARequestError {
  return new A2ARequestError(502, truncate(message), { reason: 'upstream_unavailable' });
}

// Where a conversation is dialed: the namespace this project was provisioned into
// and the worker in it. Both halves come from the project row, because the naming
// rule is not one rule — the wizard installs `org-<slug>` with
// `<slug>-agent-<model>-worker`, the platform provisioner installs
// `agent-<model>-worker[-<project>]` in a `tenant-<uuid>`. Deriving them from the org
// slug dialed a namespace only the wizard ever created, so every other project's card
// 404'd and its turns died with "task not found".
//
// With no model choice the project's own agent is dialed verbatim: it is the one
// onboarding proved exists, and the catalog default need not (a tenant provisioned for
// codex has no mock worker). A choice swaps the model segment and nothing else.
function dialTarget(project: ProjectRow, modelId?: string): ProjectAgent {
  const { agent_name: agent, agent_namespace: namespace } = project;
  if (!agent || !namespace) {
    throw new A2ARequestError(409, 'project onboarding incomplete', { reason: 'onboarding_incomplete' });
  }
  return { namespace, agent: modelId ? modelAgent(agent, modelId) : agent };
}

// The agent a project's NEW conversation dials is the worker onboarding provisioned for
// it, so the card must describe THAT agent — advertising the legacy single `worker`
// would tell the client about skills the chat it starts cannot exercise. taskOwner()
// overrides this per task with the agent its session row actually ran, which is what
// keeps a conversation on the ModelConfig whose checkpoint it owns.
async function projectAgent(ctx: FacadeContext): Promise<ProjectAgent> {
  const project = await findProjectById(ctx.projectId);
  if (!project || project.org_id !== ctx.orgId) throw new A2ARequestError(404, 'project not found');
  if (!(await findOrgById(ctx.orgId))) throw new A2ARequestError(404, 'org not found');
  return dialTarget(project);
}

// A model the tenant was never given. The picker hides these, but a client may
// still send one — and dialing it means a kagent Agent that does not exist, whose
// only symptom is the controller's `task not found` several frames later. Refusing
// here names the real problem and lists what IS installed.
async function assertTenantModel(orgId: string, project: ProjectRow, modelId: string): Promise<void> {
  const tenant = await tenantAvailability(orgId, project).catch(() => undefined);
  const blocked = unavailableModel(modelId, tenant);
  if (!blocked) return;
  throw new A2ARequestError(400, `model "${modelId}" is not available for this project — pick one from /models`, {
    reason: 'model_unavailable',
    metadata: { available: blocked.join(',') },
  });
}

// The catalog as this org sees it: the picker, the turn, and the namespace must agree, or
// a resolved agent name has no object behind it and the failure surfaces as an upstream
// controller error the facade can only relay.
function orgCatalog(org: OrgRow): ModelCatalogEntry[] {
  return selectCatalog(config.modelCatalog, org.agent_ids);
}

// Where a new conversation lands: the org's default row, or — when the org declined the
// catalog's `default` entry at create — the first row it actually has. An org's card and
// its no-modelId turn must both resolve here, so neither can name an Agent that was never
// rendered into the namespace.
export function defaultProjectAgent(org: OrgRow, project: ProjectRow): ProjectAgent {
  return resolveAgent(org, project, defaultEntry(orgCatalog(org)).id);
}

// The project row is the record of what onboarding actually installed, so its namespace
// wins; the agent for a model the session has not used yet is derived from the org row.
// Deriving the namespace instead — as `org-<slug>` used to — points the card and every new
// conversation at objects that do not exist once the slug is a uuid.
export function resolveAgent(org: OrgRow, project: ProjectRow, modelId: string): ProjectAgent {
  const naming = tenantNaming({
    orgId: org.id,
    orgSlug: org.slug,
    dedicatedPool: org.dedicated_pool,
    agentNamespace: project.agent_namespace,
    projectSlug: project.slug,
  });
  return { namespace: project.agent_namespace ?? naming.namespace, agent: naming.agent(modelId) };
}

function defaultEntry(catalog: readonly ModelCatalogEntry[] = config.modelCatalog): ModelCatalogEntry {
  const entry = catalog.find((m) => m.default === true) ?? catalog[0];
  if (!entry) throw new A2ARequestError(500, 'no models configured (FLEET_MODELS is empty)');
  return entry;
}

// When a paused approval stops waiting for a human. Measured from the moment the
// pause is recorded, not from when the harness asked: the wait the platform can
// actually observe starts when its own row says so.
export function approvalDeadline(from: Date = new Date()): string {
  return new Date(from.getTime() + config.hitlTimeoutMinutes * 60_000).toISOString();
}

export function identityHeaders(
  ctx: FacadeContext,
  conversationId?: string,
  harnessId?: string,
): Record<string, string> {
  return a2aHeaders(
    {
      orgId: ctx.orgId,
      projectId: ctx.projectId,
      userId: ctx.userId,
      userEmail: ctx.email,
      conversationId,
      harnessId,
    },
    ctx.bearer,
    makeTraceparent(),
  );
}

// The billing event's `harness`: which agent runtime ran the call, from the model's
// catalog entry. A model id with no row (retired, or a session older than the catalog)
// is the original kagent compile path, which is what `ModelCatalogEntry.runtime`
// defaults to.
export function harnessFor(catalog: readonly ModelCatalogEntry[], modelId?: string): string {
  return catalog.find((m) => m.id === modelId)?.runtime ?? 'kagent';
}

// The agent card is the client's discovery step, and the controller's card
// advertises the in-cluster URL. Only the addresses are rewritten.
export async function facadeAgentCard(ctx: FacadeContext): Promise<Record<string, unknown>> {
  const { namespace, agent } = await projectAgent(ctx);
  let card: unknown;
  try {
    card = await agentCard(namespace, agent, identityHeaders(ctx));
  } catch (err) {
    throw upstreamError(`agent card unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
  return rewriteAgentCard(card, ctx.facadeBase) as Record<string, unknown>;
}

// Resolve (or start) the conversation a client turn belongs to.
export async function openTurn(
  ctx: FacadeContext,
  turn: RestTurn,
): Promise<{ session: SessionRow; message: A2AMessage; agent: ProjectAgent; harness: string }> {
  if (turn.pushConfigRequested) {
    throw new A2ARequestError(501, 'this agent does not deliver updates by webhook — stream the response instead', {
      reason: 'push_notifications_unsupported',
    });
  }
  const project = await findProjectById(ctx.projectId);
  if (!project || project.org_id !== ctx.orgId) throw new A2ARequestError(404, 'project not found');
  const org = await findOrgById(ctx.orgId);
  if (!org) throw new A2ARequestError(404, 'org not found');
  const catalog = orgCatalog(org);

  // The model rides on message.metadata (the A2A Message has no other field for
  // it) and nothing else: there is no header fallback, so a choice cannot arrive
  // by two paths and disagree with itself.
  const requested = turn.modelId;
  let entry: ModelCatalogEntry | undefined;
  if (requested) {
    entry = catalog.find((m) => m.id === requested);
    if (!entry) throw new A2ARequestError(400, `unknown model "${requested}" — pick one from /models`, { reason: 'unknown_model' });
  } else {
    entry = defaultEntry(catalog);
  }

  // A resume carries the task id, which is the tighter handle of the two; fall
  // back to the conversation id for a fresh turn in an existing conversation.
  const found =
    (turn.message.taskId ? await findSessionByTask(ctx.orgId, ctx.projectId, turn.message.taskId) : undefined) ??
    (turn.message.contextId ? await findSessionByContext(ctx.orgId, ctx.projectId, turn.message.contextId) : undefined) ??
    (turn.threadId ? await findSessionByThread(ctx.orgId, ctx.projectId, turn.threadId) : undefined);

  if (found && turn.message.contextId && found.kagent_session_id && found.kagent_session_id !== turn.message.contextId) {
    throw new A2ARequestError(409, 'the task and the conversation id do not belong to the same conversation', {
      reason: 'context_task_mismatch',
    });
  }
  // Not found is not a new conversation: every conversation this facade knows was
  // created here, so an id we have no row for belongs to someone else (or to a
  // database that no longer exists). Starting it silently is how one project ends
  // up appending to another's context on a shared org-level agent. A thread
  // handle is exempt: the AG-UI client mints it, so an unknown one genuinely is a
  // new conversation, and the (org, project) scope of the lookups above is what
  // keeps it from reaching anyone else's row.
  if (!found && (turn.message.contextId || turn.message.taskId)) {
    throw new A2ARequestError(404, 'unknown conversation — start a new one without a context id', { reason: 'unknown_conversation' });
  }

  // P6: a NEW conversation with a model choice dials that model's worker; an
  // EXISTING one stays on the agent it started with, because that checkpointed actor
  // belongs to that ModelConfig.
  if (!found && requested) await assertTenantModel(ctx.orgId, project, requested);
  const agent: ProjectAgent = found
    ? { namespace: found.agent_namespace, agent: found.agent_name }
    : dialTarget(project, requested);
  // A run with no choice is labelled with the model its own agent carries, not the
  // platform default: a tenant provisioned for codex has no mock worker, and writing
  // `mock` on every turn of it misrecords what ran.
  if (!found && !requested) entry = catalog.find((m) => m.id === agentModel(agent.agent)) ?? entry;

  const session =
    found ??
    (await createSession({
      orgId: ctx.orgId,
      projectId: ctx.projectId,
      userId: ctx.userId,
      agentName: agent.agent,
      agentNamespace: agent.namespace,
      model: entry.id,
      threadId: turn.threadId,
    }));

  // Re-arm a settled or paused row so this turn is billable on its own merits.
  if (session.status !== 'running') await beginTurn(session.id);

  // A turn that paused on a human left its task resumable, and the AG-UI client
  // has no task id to send back: it knows only its thread. Naming the paused task
  // here is what makes the next message RESUME it instead of starting a second
  // task whose answer the first one never sees.
  const taskId = turn.message.taskId ?? (found?.status === 'awaiting_input' ? found.kagent_task_id ?? undefined : undefined);

  // Parts pass through as given: text is the turn's words, file is an inline
  // attachment (runinput.ts has already checked its type and size). A fresh
  // text-only turn lands on exactly the wire shape used before attachments.
  const message = userMessage(turn.message.parts, session.kagent_session_id ?? turn.message.contextId, taskId);
  if (turn.message.metadata) message.metadata = turn.message.metadata;
  if (turn.message.extensions) message.extensions = turn.message.extensions;

  // An EXISTING conversation reports the harness its own session row was created with,
  // for the same reason it dials the agent it started with: the checkpointed actor
  // belongs to that runtime, and naming a different one would misrecord what ran.
  return { session, message, agent, harness: harnessFor(catalog, found?.model ?? entry?.id) };
}

export interface Pump {
  upstream: Response;
  /**
   * Relay a frame's bytes verbatim. Absent on the AG-UI leg, which re-emits the
   * turn as AG-UI events through `onFrame` instead of forwarding kagent's wire.
   */
  write?: (chunk: string) => void;
  session: SessionRow;
  /** Inject the synthetic reasoning artifact (only for the browser-facing facade). */
  thoughts: boolean;
  /** Called for every frame the pump could parse, before anything is relayed. */
  onFrame?: (frame: WireFrame) => void;
  aborted?: () => boolean;
  /**
   * Aborts the READER, not just the flag. `aborted` is only consulted between
   * frames, and a thinking agent sends none for a minute at a time, so a client
   * that leaves during that silence would otherwise park this loop forever: the
   * row stays 'running', the seconds it burned are never metered, and the browser
   * shows a conversation that never ended. Handing the same signal to the fetch
   * (see kagent/a2a.streamMessage) also frees the upstream socket at once.
   */
  signal?: AbortSignal;
  /**
   * Cleanup when the browser went away while the task was still live: the pump
   * owns the task handle, so this is where a disconnect becomes a CancelTask.
   * Without it kagent keeps burning compute replying to a reader that is gone.
   * A throw is logged, not surfaced — the run is already over for the client.
   */
  onCancel?: (taskId: string) => Promise<void>;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}

// Read the controller's SSE stream, relay it verbatim, and settle the session row
// when it ends. The metered amount is how long THIS stream was open: agent
// compute happens while we are reading, and a pause on input-required closes the
// stream, so everything after that is the human's time and is never measured.
export async function pumpTurn(pump: Pump): Promise<Settlement> {
  const startedAt = Date.now();
  const { session } = pump;
  let contextId: string | undefined = session.kagent_session_id ?? undefined;
  let taskId: string | undefined = session.kagent_task_id ?? undefined;
  let bound = Boolean(session.kagent_session_id);
  let state: string | undefined;
  let failureMessage: string | undefined;
  let rpcError: string | undefined;
  let framesSeen = 0;
  let answered = false;
  let agentOutput = false;
  let thoughtOpen = false;
  let readError: string | undefined;

  const observe = (data: string): void => {
    const frame = inspectFrame(data);
    if (!frame) return;
    framesSeen += 1;
    if (frame.contextId) contextId = frame.contextId;
    if (frame.taskId) taskId = frame.taskId;
    if (!bound && contextId) {
      bound = true;
      void setKagentIds(session.id, contextId, taskId).catch((err: Error) =>
        pump.log?.(`failed to bind context: ${err.message}`),
      );
    }
    if (frame.state) state = frame.state;
    if (frame.producesOutput) answered = true;
    if (frame.agentOutput) agentOutput = true;
    if (frame.statusMessage) failureMessage = frame.statusMessage;
    if (frame.rpcError) rpcError = truncate(String(frame.rpcError.message ?? 'the agent returned an error'));
    pump.onFrame?.(frame);
    if (pump.thoughts && frame.thought && pump.write) {
      const artifact = buildThoughtArtifact({ text: frame.thought, taskId, contextId, append: thoughtOpen });
      if (artifact) {
        thoughtOpen = true;
        pump.write(`${artifact}\n\n`);
      }
    }
  };

  let buffer = '';
  // The signal destroys the reader, which makes the pending read throw rather
  // than wait; the catch below then settles with aborted=true, so an abort takes
  // exactly the same path as any other end of stream.
  const reader = pump.signal
    ? Readable.fromWeb(pump.upstream.body as never, { signal: pump.signal })
    : Readable.fromWeb(pump.upstream.body as never);
  try {
    for await (const chunk of reader) {
      const text = (chunk as Buffer).toString('utf8');
      pump.write?.(text);
      // Only the unparsed tail is carried, so re-normalising it each round is
      // cheap and survives a CRLF pair split across chunks.
      buffer = `${buffer}${text}`.replace(/\r\n/g, '\n').replace(/^\n+/, '');
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = block
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('');
        if (data) observe(data);
      }
      if (pump.aborted?.()) break;
    }
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err);
  }

  const aborted = Boolean(pump.aborted?.());
  const seconds = (Date.now() - startedAt) / 1000;
  const settlement = classifyStreamEnd({
    state,
    failureMessage,
    aborted,
    readError: aborted ? undefined : readError,
    rpcError,
    framesSeen,
    answered,
    agentOutput,
    elapsedSeconds: seconds,
  });
  // The browser left and the task never reached a terminal state: kagent would
  // otherwise keep streaming into nothing. A cancel the controller refuses (the
  // task settled in the race) is not this turn's problem — log and move on.
  if (settlement.outcome === 'client_abort' && taskId && pump.onCancel) {
    await pump.onCancel(taskId).catch((err: Error) => pump.log?.(`failed to cancel aborted task: ${err.message}`));
  }
  // A failed settle leaves the row 'running', which is not a lost billing:
  // meter_seconds is cumulative, so the next turn's settle bills this compute
  // too. Swallowing the write error therefore keeps the stream intact.
  try {
    if (settlement.outcome === 'awaiting_input') {
      const until = approvalDeadline();
      const paused = await pauseTurn(session.id, seconds, settlement.reason, until);
      // The row is the deadline's source of truth: if the write did not land, there is
      // no expiry to advertise.
      if (paused?.awaiting_until) settlement.expiresAt = new Date(paused.awaiting_until).toISOString();
    } else {
      await settleTurn(session.id, seconds, settlement.outcome, settlement.reason);
    }
  } catch (err) {
    pump.log?.(`failed to settle turn: ${err instanceof Error ? err.message : String(err)}`);
  }
  pump.log?.('a2a turn settled', { outcome: settlement.outcome, seconds, frames: framesSeen, task: taskId });
  return settlement;
}

export function sseHead(reply: FastifyReply): void {
  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
}

export interface AbortWatch {
  /** True from the moment the browser stopped reading. */
  aborted: () => boolean;
  /**
   * Fired at the same instant, for the calls that must actually STOP: the upstream
   * fetch and the pump's reader. A flag alone cannot interrupt a read that is
   * waiting on an agent which has gone quiet.
   */
  signal: AbortSignal;
}

// Registered before the upstream is dialed, because a client that vanishes during
// the connection would otherwise leave nothing watching: 'close' has already
// fired by the time a listener is attached.
export function watchAbort(request: FastifyRequest, reply: FastifyReply): AbortWatch {
  const controller = new AbortController();
  let aborted = false;
  const fire = (): void => {
    aborted = true;
    controller.abort();
  };
  request.raw.once('aborted', fire);
  reply.raw.once('close', () => {
    if (!reply.raw.writableEnded) fire();
  });
  return { aborted: () => aborted, signal: controller.signal };
}

// POST …/message:stream — the chat path.
export async function facadeStream(
  ctx: FacadeContext,
  request: FastifyRequest,
  reply: FastifyReply,
  body: unknown,
): Promise<void> {
  const startedAt = Date.now();
  const { session, message, agent, harness } = await openTurn(ctx, turnFromRestBody(body));
  const watch = watchAbort(request, reply);
  // An abort that lands before the response headers throws instead of returning:
  // the row was created by openTurn, so it must settle here or it is exactly the
  // wedged 'running' row the signal exists to prevent.
  const upstream = await streamMessage(agent.namespace, agent.agent, identityHeaders(ctx, session.kagent_session_id ?? session.id, harness), message, watch.signal).catch(
    async (err: Error) => {
      if (!watch.aborted()) throw err;
      await settleTurn(session.id, (Date.now() - startedAt) / 1000, 'client_abort', 'the browser disconnected before the turn finished').catch(
        (settleErr: Error) => ctx.log?.(`failed to settle aborted turn: ${settleErr.message}`),
      );
      return undefined;
    },
  );
  if (!upstream) return;
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    const settlement = classifyStreamEnd({ httpStatus: upstream.status, upstreamBody: text });
    await settleTurn(session.id, 0, settlement.outcome, settlement.reason);
    ctx.log?.('a2a stream refused', { status: upstream.status, reason: settlement.reason });
    throw new A2ARequestError(502, truncate(settlement.reason ?? 'kagent stream failed'), {
      reason: 'upstream_stream_failed',
      metadata: { http_status: String(upstream.status) },
    });
  }

  sseHead(reply);
  const aborted = watch.aborted;
  const headers = identityHeaders(ctx, session.kagent_session_id ?? session.id, harness);
  try {
    await pumpTurn({
      upstream,
      write: (chunk) => reply.raw.write(chunk),
      session,
      thoughts: true,
      aborted: () => aborted(),
      signal: watch.signal,
      onCancel: (taskId) => cancelTask(session.agent_namespace, session.agent_name, headers, taskId).then(() => undefined),
      log: ctx.log,
    });
  } finally {
    reply.raw.end();
  }
  if (aborted()) await upstream.body.cancel().catch(() => undefined);
}

// POST …/message:send — the blocking variant. Rare for a chat, but a standard
// A2A client must get a real Task back, and the turn still has to settle.
export async function facadeSend(ctx: FacadeContext, body: unknown): Promise<RpcResult> {
  const { session, message, agent, harness } = await openTurn(ctx, turnFromRestBody(body));
  return sendTurn(ctx, session, message, agent, harness);
}

// Dial a resolved turn and write its accounting. The REST leg above is its only caller
// today — the approval-timeout sweep answers a prompt nobody clicked through the task
// directly (see hitl/timeout.ts) — but both legs share this classify + settle, so a turn
// that resumes and then completes reads exactly like one a human answered, including that
// the wait itself is never metered, because `seconds` here is the time this call spent
// open. `harness` is the openTurn answer for the same reason: it names the runtime the
// metered calls belong to.
export async function sendTurn(
  ctx: FacadeContext,
  session: SessionRow,
  message: A2AMessage,
  agent: ProjectAgent,
  harness?: string,
): Promise<RpcResult> {
  const startedAt = Date.now();
  const rpc = await rpcEnvelope(agent.namespace, agent.agent, identityHeaders(ctx, session.kagent_session_id ?? session.id, harness), 'SendMessage', { message }, 120_000);
  const frame = inspectFrame(JSON.stringify(rpc.body));
  const seconds = (Date.now() - startedAt) / 1000;
  const settlement = classifyStreamEnd({
    state: frame?.state,
    failureMessage: frame?.statusMessage,
    rpcError: frame?.rpcError ? truncate(String(frame.rpcError.message ?? 'the agent returned an error')) : undefined,
    httpStatus: rpc.status >= 400 ? rpc.status : undefined,
    upstreamBody: rpc.status >= 400 ? JSON.stringify(rpc.body) : undefined,
    framesSeen: 1,
    answered: frame?.producesOutput === true,
    agentOutput: frame?.agentOutput === true,
    elapsedSeconds: seconds,
  });
  if (settlement.outcome === 'awaiting_input') {
    const paused = await pauseTurn(session.id, seconds, settlement.reason, approvalDeadline());
    if (paused?.awaiting_until) settlement.expiresAt = new Date(paused.awaiting_until).toISOString();
  } else {
    await settleTurn(session.id, seconds, settlement.outcome, settlement.reason);
  }
  ctx.log?.('a2a send settled', { outcome: settlement.outcome, seconds, status: rpc.status });
  return rpc;
}

// The task-level calls all resolve the owning session first: that lookup IS the
// tenant check, and it is also how the facade knows which agent to dial.
async function taskOwner(ctx: FacadeContext, taskId: string): Promise<SessionRow> {
  const session = await findSessionByTask(ctx.orgId, ctx.projectId, taskId);
  if (!session) throw new A2ARequestError(404, 'task not found', { reason: 'task_not_found' });
  return session;
}

export async function facadeGetTask(ctx: FacadeContext, taskId: string): Promise<RpcResult> {
  const session = await taskOwner(ctx, taskId);
  const rpc = await rpcEnvelope(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id), 'GetTask', { id: taskId });
  const result = (rpc.body as { result?: { id?: string; contextId?: string } })?.result;
  const problem = assertTaskOwnership(result, await listContextIds(ctx.orgId, ctx.projectId));
  if (problem) {
    ctx.log?.('a2a gettask ownership refused', { taskId, problem });
    throw new A2ARequestError(404, 'task not found', { reason: 'task_not_found' });
  }
  return rpc;
}

export async function facadeCancel(ctx: FacadeContext, taskId: string): Promise<RpcResult> {
  const session = await taskOwner(ctx, taskId);
  const rpc = await cancelTask(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id), taskId);
  const frame = inspectFrame(JSON.stringify(rpc.body));
  const settlement = classifyStreamEnd({
    state: frame?.state,
    httpStatus: rpc.status >= 400 ? rpc.status : undefined,
    upstreamBody: rpc.status >= 400 ? JSON.stringify(rpc.body) : undefined,
    rpcError: frame?.rpcError ? truncate(String(frame.rpcError.message ?? 'cancel failed')) : undefined,
    framesSeen: 1,
  });
  // Cancelled work already happened, so it bills; a cancel the controller refused
  // does not settle the row, because the task is still running.
  if (settlement.outcome === 'cancelled') await settleTurn(session.id, 0, 'cancelled', settlement.reason);
  else if (settlement.outcome !== 'completed') ctx.log?.('a2a cancel not settled', { taskId, outcome: settlement.outcome, reason: settlement.reason });
  return rpc;
}

// SubscribeToTask is a real method on this controller (verified live), so it is
// relayed rather than answered 501. A late subscriber must not double-meter, so
// this pump does not settle: it only binds identity for the row it re-attaches to.
export async function facadeSubscribe(ctx: FacadeContext, taskId: string, reply: FastifyReply): Promise<void> {
  const session = await taskOwner(ctx, taskId);
  const upstream = await subscribeTask(session.agent_namespace, session.agent_name, identityHeaders(ctx, session.kagent_session_id ?? session.id), taskId);
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    throw new A2ARequestError(502, truncate(`kagent subscribe failed (${upstream.status}): ${text}`), { reason: 'upstream_unavailable' });
  }
  sseHead(reply);
  const write = (chunk: string): void => {
    reply.raw.write(chunk);
  };
  try {
    for await (const chunk of Readable.fromWeb(upstream.body as never)) {
      write((chunk as Buffer).toString('utf8'));
    }
  } finally {
    reply.raw.end();
  }
}
