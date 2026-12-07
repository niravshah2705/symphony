import { randomUUID } from 'node:crypto';
import { fleetIdentityHeaders } from '@fleet-local/shared';
import { config } from '../config.ts';
import { fetchJson } from '../clients/http.ts';
import { a2aFetch } from './relay.ts';

// kagent serves A2A over HTTP JSON-RPC at POST /agents/{namespace}/{name} with the
// PascalCase gRPC method names (SendMessage / SendStreamingMessage / GetTask /
// ListTasks) and the mandatory A2A-Version: 1.0 header. contextId is the Session.

export interface FleetIdentity {
  orgId: string;
  projectId: string;
  /** The member UUID — the billing `user_id`. */
  userId?: string;
  /** The login. Kept beside the UUID because a billing event needs a stable key. */
  userEmail: string;
  conversationId?: string;
  /** Which harness ran the call (a ModelCatalogEntry.runtime). */
  harnessId?: string;
}

// The A2A Part in the spelling the controller's Go SDK decodes (a2a-go v2):
// exactly one of `text` / `raw` / `data` / `url` flattened onto the part, with
// `mediaType` and `filename` beside it. A file is therefore `raw` (base64 bytes)
// or `url` (a link the provider fetches itself) — NOT the REST/proto `{file:{…}}`
// object, whose keys the unmarshaller does not look at: it counts text/raw/data/
// url, finds none, and refuses the whole turn with
// "unknown part content type: [file]" (a2a/json.go Part.UnmarshalJSON).
export interface A2APart {
  text?: string;
  raw?: string;
  url?: string;
  mediaType?: string;
  filename?: string;
}

export interface A2AMessage {
  messageId: string;
  role: 'ROLE_USER';
  parts: A2APart[];
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
  // A message answering an extension payload (kagent's HITL approval/ask-user
  // responses) must DECLARE the extension, or the controller never parses the
  // metadata and rejects the resume (go/api/a2a/hitl.go ParseToolApprovalResponse).
  extensions?: string[];
}

export function userMessage(parts: A2APart[], contextId?: string, taskId?: string): A2AMessage {
  const msg: A2AMessage = { messageId: randomUUID(), role: 'ROLE_USER', parts };
  if (contextId) msg.contextId = contextId;
  if (taskId) msg.taskId = taskId;
  return msg;
}

// Stamp the canonical UUIDs into both baggage (survives into the actor when
// OTEL_PROPAGATORS=tracecontext,baggage) and x-fleet-* headers (static fallback).
// The identity part is fleetIdentityHeaders, so this hop and every other producer of a
// billable run stamp the same fields the billing event is validated against.
export function a2aHeaders(id: FleetIdentity, bearer: string, traceparent?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'A2A-Version': '1.0',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${bearer}`,
    ...fleetIdentityHeaders({
      orgId: id.orgId,
      projectId: id.projectId,
      userId: id.userId,
      userEmail: id.userEmail,
      harnessId: id.harnessId,
      // contextId IS the session on this protocol (see the note above), so the A2A
      // conversation id is what the billing event reports as session_id.
      sessionId: id.conversationId,
    }),
  };
  if (traceparent) headers.traceparent = traceparent;
  return headers;
}

export function makeTraceparent(): string {
  const traceId = randomUUID().replace(/-/g, '');
  const spanId = randomUUID().replace(/-/g, '').slice(0, 16);
  return `00-${traceId}-${spanId}-01`;
}

const agentUrl = (namespace: string, name: string) => `${config.kagentControllerUrl}/agents/${namespace}/${name}`;

// Every dial in this file goes through a2aFetch: this process reaches the controller directly
// when it holds cluster access, and the hosted edge hands the request to the provisioner's
// /internal/cluster/a2a relay instead (kagent/relay.ts explains why the policy forces that).

function envelope(method: string, params: Record<string, unknown>) {
  return { jsonrpc: '2.0', id: 1, method, params };
}

// The read side of a Task: what GetTask/ListTasks answer, which the write-side
// A2AMessage/A2APart deliberately do not model. A history message can carry the
// agent's role, and a part can carry structured `data` (the function_call /
// function_response objects) — none of which this facade ever sends.
export interface A2AReadPart extends A2APart {
  data?: unknown;
}

export interface A2AReadMessage {
  messageId?: string;
  /** The proto enum spelling: ROLE_USER / ROLE_AGENT. */
  role?: string;
  parts?: A2AReadPart[];
  metadata?: Record<string, unknown>;
}

export interface A2ATaskUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface A2ATask {
  id: string;
  contextId: string;
  status?: { state?: string; message?: A2AReadMessage };
  artifacts?: { artifactId: string; name?: string; parts?: A2AReadPart[] }[];
  // The journal read: kagent's task store carries every message of the task.
  // Absent on a store that prunes it — history.ts then falls back to artifacts.
  history?: A2AReadMessage[];
  usageMetadata?: A2ATaskUsage;
  metadata?: Record<string, unknown>;
}

export async function sendMessage(namespace: string, name: string, headers: Record<string, string>, message: A2AMessage) {
  const res = await fetchJson<{ result?: { task?: A2ATask }; error?: unknown }>(agentUrl(namespace, name), {
    method: 'POST',
    headers,
    body: envelope('SendMessage', { message }),
    timeoutMs: 120000,
    fetch: a2aFetch,
  });
  if (res.error) throw new Error(`a2a SendMessage error: ${JSON.stringify(res.error)}`);
  return res.result?.task;
}

// Long-running: no client timeout. Returns the raw response so the caller pipes
// the SSE body straight through to the browser. `signal` is the browser's own
// disconnect: without it an abandoned reader leaves this fetch open, and the
// agent keeps producing into a stream nobody is watching.
export function streamMessage(
  namespace: string,
  name: string,
  headers: Record<string, string>,
  message: A2AMessage,
  signal?: AbortSignal,
): Promise<Response> {
  return a2aFetch(agentUrl(namespace, name), {
    method: 'POST',
    headers: { ...headers, Accept: 'text/event-stream' },
    body: JSON.stringify(envelope('SendStreamingMessage', { message })),
    ...(signal ? { signal } : {}),
  });
}

export async function getTask(namespace: string, name: string, headers: Record<string, string>, taskId: string) {
  const res = await fetchJson<{ result?: A2ATask; error?: unknown }>(agentUrl(namespace, name), {
    method: 'POST',
    headers,
    body: envelope('GetTask', { id: taskId }),
    fetch: a2aFetch,
  });
  return res.result;
}

export async function listTasks(namespace: string, name: string, headers: Record<string, string>, contextId?: string) {
  const params: Record<string, unknown> = { pageSize: 50, includeArtifacts: false };
  if (contextId) params.contextId = contextId;
  const res = await fetchJson<{ result?: { tasks?: A2ATask[] }; error?: unknown }>(agentUrl(namespace, name), {
    method: 'POST',
    headers,
    body: envelope('ListTasks', params),
    fetch: a2aFetch,
  });
  return res.result?.tasks ?? [];
}

// The controller guards the card with the SAME auth as the RPC endpoint (a bare
// GET answers 401), so identity headers are not optional here.
export async function agentCard(namespace: string, name: string, headers: Record<string, string> = {}) {
  return fetchJson(`${agentUrl(namespace, name)}/.well-known/agent-card.json`, {
    headers: { 'A2A-Version': '1.0', ...headers },
    fetch: a2aFetch,
  });
}

export interface RpcResult {
  status: number;
  body: unknown;
}

// The A2A facade forwards the controller's JSON-RPC envelope VERBATIM: the
// browser client unwraps {jsonrpc,result} and drops a flat `kind` itself, so
// re-shaping here would only add a way to get it wrong. Note that kagent reports
// an application failure as HTTP 200 with an `error` member (e.g. -32001 "task
// not found"), which is why the status code alone can never be the verdict.
export async function rpcEnvelope(
  namespace: string,
  name: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<RpcResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await a2aFetch(agentUrl(namespace, name), {
      method: 'POST',
      headers: { ...headers, Accept: 'application/json' },
      body: JSON.stringify(envelope(method, params)),
      signal: controller.signal,
    });
    const text = await res.text();
    let body: unknown = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { jsonrpc: '2.0', error: { code: -32603, message: `non-JSON upstream response: ${text.slice(0, 200)}` } };
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// Method names are the proto RPC names (PascalCase), confirmed against the live
// controller: tasks/cancel answers METHOD_NOT_FOUND, CancelTask answers
// TASK_NOT_FOUND. SubscribeToTask is a real streaming method.
export function cancelTask(namespace: string, name: string, headers: Record<string, string>, taskId: string): Promise<RpcResult> {
  return rpcEnvelope(namespace, name, headers, 'CancelTask', { id: taskId });
}

// Long-running like streamMessage: no client timeout, body piped through as SSE.
export function subscribeTask(namespace: string, name: string, headers: Record<string, string>, taskId: string): Promise<Response> {
  return a2aFetch(agentUrl(namespace, name), {
    method: 'POST',
    headers: { ...headers, Accept: 'text/event-stream' },
    body: JSON.stringify(envelope('SubscribeToTask', { id: taskId })),
  });
}