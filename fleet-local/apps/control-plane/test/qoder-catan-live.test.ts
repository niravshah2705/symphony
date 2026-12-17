import test from 'node:test';
import assert from 'node:assert/strict';
import { aguiRunPath } from '@fleet-local/shared';

// The live half of the catan e2e: the same turn driven against a deployed tenant's qoder worker
// (`agent-qoder-a2ui-worker-1e4d68f4`), where the surface and the park come from the model rather
// than from a fixture. It is skipped unless the operator points it at a stack and hands it a
// session, because nothing in this repository can answer for a live cluster — and a suite that
// quietly passed with no cluster would be worse than one that says it did not run.
//
//   FLEET_LIVE_URL=https://fleet.example.com FLEET_LIVE_TOKEN=<google/firebase id token> \
//   FLEET_LIVE_ORG=<org id> FLEET_LIVE_PROJECT=<project id> \
//   [FLEET_LIVE_MODEL=…] \
//   node --test --import ./test/setup.ts test/qoder-catan-live.test.ts
//
// FLEET_LIVE_TOKEN is the bearer the SPA sends (an identity token; the BFF mints its session from
// it). A long-lived session works too — set FLEET_LIVE_COOKIE=_fleet_sess=<token> instead.
// The worker is the one the project is bound to — the AG-UI run URL names no agent, so point
// FLEET_LIVE_PROJECT at a project whose qoder worker is agent-qoder-a2ui-worker-1e4d68f4.
//
// What it insists on is the contract, not the model's creativity: a surface that arrives must be
// keyed by the bare tool name the SPA builds cards from, and a park must be resumable with the
// typed payload the card compiles.
const LIVE_URL = process.env.FLEET_LIVE_URL?.replace(/\/+$/, '');
const LIVE_TOKEN = process.env.FLEET_LIVE_TOKEN;
const LIVE_ORG = process.env.FLEET_LIVE_ORG;
const LIVE_PROJECT = process.env.FLEET_LIVE_PROJECT;
const LIVE_MODEL = process.env.FLEET_LIVE_MODEL;
const LIVE_COOKIE = process.env.FLEET_LIVE_COOKIE;

const missing = [
  ['FLEET_LIVE_URL', LIVE_URL],
  ['FLEET_LIVE_TOKEN (or FLEET_LIVE_COOKIE)', LIVE_TOKEN ?? LIVE_COOKIE],
  ['FLEET_LIVE_ORG', LIVE_ORG],
  ['FLEET_LIVE_PROJECT', LIVE_PROJECT],
].filter(([, value]) => !value).map(([name]) => name);

const PROMPT = 'Build me a Catan application: a hex board, resource rolls, and the robber. Ask me about the board layout before you write it.';

interface WireEvent {
  type?: string;
  name?: string;
  value?: Record<string, unknown>;
  outcome?: {
    type?: string;
    interrupts?: { id: string; reason?: string; message?: string; metadata?: { hitl?: Record<string, unknown> } }[];
  };
  message?: string;
  code?: string;
}

async function* sse(res: Response): AsyncGenerator<WireEvent> {
  const reader = res.body?.getReader();
  assert.ok(reader, 'the run answers with a stream');
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.indexOf('\n\n');
    while (split >= 0) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      split = buffer.indexOf('\n\n');
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('');
      if (data) yield JSON.parse(data) as WireEvent;
    }
  }
}

function authHeaders(): Record<string, string> {
  return {
    ...(LIVE_TOKEN ? { authorization: `Bearer ${LIVE_TOKEN}` } : {}),
    ...(LIVE_COOKIE ? { cookie: LIVE_COOKIE } : {}),
  };
}

async function run(input: Record<string, unknown>): Promise<WireEvent[]> {
  const res = await fetch(aguiRunPath(LIVE_URL!, LIVE_ORG!, LIVE_PROJECT!), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`run refused with ${res.status}: ${(await res.text()).slice(0, 400)}`);
  const events: WireEvent[] = [];
  for await (const event of sse(res)) events.push(event);
  return events;
}

const surfaces = (events: WireEvent[]) => events.filter((e) => e.type === 'CUSTOM' && e.name === 'fleet.dev/a2ui');

/** The answer a parked turn needs, in the shape InterruptCard compiles: one decision for an
 *  approval, the first offered choice for every question of an ask. A live model chooses the
 *  options, so the test's job is that the payload is accepted, not that it is tasteful. */
function resumePayload(hitl: Record<string, unknown> | undefined, interruptId: string): Record<string, unknown> {
  if (hitl?.type === 'tool_approval_request') {
    const tools: Record<string, unknown>[] = Array.isArray(hitl.tools) ? hitl.tools : [];
    return { type: 'tool_approval_response', approvals: [{ id: String(tools[0]?.id ?? hitl.id ?? interruptId), approved: true }] };
  }
  const questions: Record<string, unknown>[] = hitl && Array.isArray(hitl.questions) ? hitl.questions : [{}];
  const answers = questions.map((question) => {
    const choices: unknown[] = Array.isArray(question.choices) ? question.choices : [];
    return { answer: [String(choices[0] ?? 'the simplest option')] };
  });
  return { type: 'ask_user_response', id: String(hitl?.id ?? interruptId), answers };
}

test('live tenant-qoder catan turn: the a2ui surface is keyed for the card and the park is resumable', {
  skip: missing.length > 0 ? `live stack not configured (missing ${missing.join(', ')})` : false,
  timeout: 300_000,
}, async () => {
  const threadId = crypto.randomUUID();
  const events = await run({
    threadId,
    runId: crypto.randomUUID(),
    ...(LIVE_MODEL ? { forwardedProps: { model: LIVE_MODEL } } : {}),
    messages: [{ id: crypto.randomUUID(), role: 'user', content: PROMPT }],
  });

  // A run that rendered a surface must have re-spoken it under the bare tool name: the SPA builds
  // its card from `render_choices`, and an mcp-prefixed name is the silent miss this whole change
  // exists to close.
  for (const event of surfaces(events)) {
    const toolName = String(event.value?.toolName ?? '');
    assert.ok(toolName !== '', 'every surface names the tool it came from');
    assert.equal(toolName.startsWith('mcp__'), false, `surface spoken under ${toolName} never reaches the card builders`);
  }

  const errored = events.find((e) => e.type === 'RUN_ERROR');
  assert.equal(errored, undefined, `the live run failed: ${errored?.message} (${errored?.code})`);

  const finished = events.find((e) => e.type === 'RUN_FINISHED');
  assert.ok(finished, 'the run ends with a terminal event, never a silent close');
  if (finished?.outcome?.type !== 'interrupt') return; // the worker answered outright; nothing to resume

  const interrupt = finished.outcome.interrupts?.[0];
  assert.ok(interrupt, 'an interrupt outcome carries the interrupt to answer');
  const hitl = interrupt.metadata?.hitl;
  if (hitl) {
    assert.match(String(hitl.type), /^ask_user_request$|^tool_approval_request$/, 'the card compiles from a typed HITL payload');
  } else {
    // The restore path is what a reload depends on, so check it even for a pause that carried no
    // payload over the stream.
    const pending = await fetch(
      `${aguiRunPath(LIVE_URL!, LIVE_ORG!, LIVE_PROJECT!).replace(/\/agent$/, '')}/threads/${threadId}/interrupt`,
      { headers: authHeaders() },
    ).then((res) => res.json() as Promise<{ interrupt?: { metadata?: { hitl?: Record<string, unknown> } } }>);
    assert.ok(pending.interrupt, 'the paused thread is readable after the stream closed');
  }

  // Answer the way InterruptCard does — the typed payload keyed to the request it parked on — and
  // require the resumed run to terminate rather than hang on a refusal.
  const payload = resumePayload(hitl, interrupt.id);
  const resumed = await run({
    threadId,
    runId: crypto.randomUUID(),
    ...(LIVE_MODEL ? { forwardedProps: { model: LIVE_MODEL } } : {}),
    messages: [],
    resume: [{ interruptId: interrupt.id, payload }],
  });
  const terminal = resumed.find((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR');
  assert.ok(terminal, 'the resume reached a terminal event');
  const refused = resumed.find((e) => e.type === 'RUN_ERROR');
  assert.equal(refused, undefined, `the harness refused the resume: ${refused?.message} (${refused?.code})`);
});
