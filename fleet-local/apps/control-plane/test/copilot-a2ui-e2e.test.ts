import test from 'node:test';
import assert from 'node:assert/strict';
import type { Event as AgUiEvent } from '@ag-ui/core';
import { A2UI_CUSTOM_EVENT, HITL_EXTENSION_URI, HITL_TYPE_ASK_USER_REQUEST } from '@fleet-local/shared';
import { pumpTurn, type Pump } from '../src/a2a/facade.ts';
import { createTurnEncoder } from '../src/agui/encode.ts';
import type { WireFrame } from '../src/a2a/translate.ts';
import type { SessionRow } from '../src/db/sessions.ts';

// The tenant-qoder catan turn, end to end on the wire: the agent answers a build request by
// calling the a2ui-tools MCP surface (`mcp__a2ui-tools__render_choices`), then parks on the
// harness's ask_user_request. Everything the CopilotKit workspace chat needs to show a clickable
// card instead of an MCP row is decided in these two files, so this is the seam worth pinning:
// the CUSTOM event the SPA mounts, the bare tool name it keys its builders on, and the HITL
// payload the interrupt must carry for the resume to be accepted.
//
// The database is deliberately uninvolved — the row id below exists nowhere, so the settle write
// matches zero rows and pumpTurn swallows it, which is itself the behaviour under test.
const IDENTITY = { threadId: 'thread-catan', runId: 'run-catan' };
const TASK = { taskId: 'task-catan', contextId: 'ctx-catan' };
// qoder reports the MCP binding, not the bare tool: the name the surface gate used to miss.
const SURFACE_CALL = 'mcp__a2ui-tools__render_choices';
const CALL_ID = 'callq-a2ui-1';

const CATAN_ARGS = {
  prompt: 'How should the Catan board be laid out?',
  options: [
    { id: 'classic', label: 'Classic 19-hex', description: 'Fixed resource ring, textbook start' },
    { id: 'random', label: 'Randomized', description: 'Shuffled hexes each game' },
  ],
  allow_multiple: false,
};

const HITL_ASK = {
  type: HITL_TYPE_ASK_USER_REQUEST,
  id: 'toolu_ask_catan',
  questions: [
    { question: 'How should the Catan board be laid out?', choices: ['Classic 19-hex', 'Randomized'], multiple: false },
    { question: 'Robber and resource cards, or a minimal build?', choices: ['Full deck', 'Minimal'], multiple: false },
  ],
  hint: 'The layout decides the rest of the code, so I stopped before writing it.',
};

function row(): SessionRow {
  return {
    id: '00000000-0000-4000-8000-000000000000',
    kagent_session_id: null,
    kagent_task_id: null,
    status: 'running',
    meter_seconds: null,
  } as unknown as SessionRow;
}

const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

function sseResponse(blocks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const block of blocks) controller.enqueue(new TextEncoder().encode(block));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

// kagent's tool-activity parts: the call carries the args, the response carries only the text
// summary — the live A2A conversion drops the MCP result's `_meta`, which is why the surface has
// to be rebuilt from the call.
const callPart = {
  data: { id: CALL_ID, name: SURFACE_CALL, args: CATAN_ARGS },
  metadata: { 'kagent.dev/a2a/part-type': 'function_call' },
};
const resultPart = {
  data: { id: CALL_ID, name: SURFACE_CALL, response: { output: 'Rendered a choice card for the board layout.' } },
  metadata: { 'kagent.dev/a2a/part-type': 'function_response' },
};

async function run(blocks: string[], over: Partial<SessionRow> = {}) {
  const events: AgUiEvent[] = [];
  const encoder = createTurnEncoder(IDENTITY);
  events.push(...encoder.started());
  let last: { state?: string; taskId?: string; contextId?: string; expiresAt?: string } = {};
  const pump: Pump = {
    upstream: sseResponse(blocks),
    session: { ...row(), ...over },
    thoughts: false,
    onFrame: (parsed: WireFrame): void => {
      if (parsed.state) last.state = parsed.state;
      if (parsed.taskId) last.taskId = parsed.taskId;
      if (parsed.contextId) last.contextId = parsed.contextId;
      events.push(...encoder.frame(parsed));
    },
    log: () => {},
  };
  const settlement = await pumpTurn(pump);
  events.push(...encoder.end({ settlement, ...last }));
  return { events, settlement };
}

const customNamed = (events: AgUiEvent[], name: string) =>
  events.filter((event) => event.type === 'CUSTOM' && (event as { name?: string }).name === name);

const catanTurn = (resultPartWithMeta = resultPart): string[] => [
  frame({ statusUpdate: { ...TASK, status: { state: 'TASK_STATE_WORKING' } } }),
  frame({
    artifactUpdate: {
      ...TASK,
      artifact: { artifactId: 'art-thought', parts: [{ text: 'The layout drives the tiles module — ask before building. ', metadata: { 'kagent.dev/a2a/part-type': 'thought' } }] },
      append: false,
    },
  }),
  frame({ artifactUpdate: { ...TASK, artifact: { artifactId: 'art-tools', parts: [callPart] }, append: false } }),
  frame({ artifactUpdate: { ...TASK, artifact: { artifactId: 'art-tools', parts: [resultPartWithMeta] }, append: true } }),
  frame({
    statusUpdate: {
      ...TASK,
      status: {
        state: 'TASK_STATE_INPUT_REQUIRED',
        message: { role: 'agent', parts: [{ text: HITL_ASK.hint }], metadata: { [HITL_EXTENSION_URI]: HITL_ASK } },
      },
    },
  }),
];

test('a qoder catan turn that renders an a2ui surface and parks produces the card, not the MCP call', async () => {
  const { events, settlement } = await run(catanTurn());
  assert.equal(settlement.outcome, 'awaiting_input', 'the paused task ends the run as a park');

  // (a) The CUSTOM surface event the CopilotKit chat mounts, keyed on the BARE tool name:
  // toolSurface.ts rebuilds the surface from `render_choices`, and a prefixed name matches
  // nothing there — that silent miss was the bug this turn pins.
  const surfaces = customNamed(events, A2UI_CUSTOM_EVENT);
  assert.equal(surfaces.length, 1, 'exactly one surface for the one call');
  const value = (surfaces[0] as { value: Record<string, unknown> }).value;
  assert.equal(value.toolCallId, CALL_ID, 'the card is keyed to the call that produced it');
  assert.equal(value.toolName, 'render_choices', 'the surface is re-spoken under the bare tool name');
  // readSurface's args branch: {toolCallId, toolName, args} with the a2ui-tools argument shape.
  assert.deepEqual(value.args, CATAN_ARGS, 'the call args ride so the SPA can rebuild the surface');
  assert.equal('messages' in value, false, 'no _meta arrived, so no messages block is invented');

  // (b) The interrupt the card answers: reason, question, and the typed HITL payload.
  const finished = events.find((event) => event.type === 'RUN_FINISHED') as {
    outcome?: { type?: string; interrupts?: { id: string; reason: string; message?: string; metadata?: { hitl?: Record<string, unknown> } }[] };
  };
  assert.equal(finished.outcome?.type, 'interrupt');
  const interrupt = finished.outcome?.interrupts?.[0];
  assert.equal(interrupt?.id, 'task-catan', 'the resume names the paused task');
  assert.equal(interrupt?.reason, 'input-required');
  assert.equal((interrupt?.metadata?.hitl as { type?: string } | undefined)?.type, HITL_TYPE_ASK_USER_REQUEST, 'the ask card has a payload to compile');
  assert.deepEqual(
    ((interrupt?.metadata?.hitl as { questions?: { choices?: string[] }[] } | undefined)?.questions ?? []).map((q) => q.choices?.length),
    [2, 2],
    'every question arrives with the choices the card renders',
  );

  // The tool sequence stays well-formed for the client verifier; the SPA is what hides the row.
  const toolStarts = events.filter((event) => event.type === 'TOOL_CALL_START') as { toolCallName?: string }[];
  assert.deepEqual(toolStarts.map((start) => start.toolCallName), [SURFACE_CALL]);
  const ends = events.filter((event) => event.type === 'TOOL_CALL_END');
  assert.equal(ends.length, 1, 'the call is closed before the run ends');
});

// The terminal task frame replays the whole turn, and the store keeps one surface per tool-call
// id. A second CUSTOM for the same call would stack a second card in the transcript.
test('the terminal task replay of the surface call does not stack a second card', async () => {
  const blocks = [
    ...catanTurn().slice(0, 4),
    frame({
      task: {
        id: 'task-catan',
        contextId: 'ctx-catan',
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: { role: 'agent', parts: [{ text: HITL_ASK.hint }], metadata: { [HITL_EXTENSION_URI]: HITL_ASK } },
        },
        artifacts: [{ artifactId: 'art-tools', parts: [callPart, resultPart] }],
      },
    }),
  ];
  const { events } = await run(blocks);
  assert.equal(customNamed(events, A2UI_CUSTOM_EVENT).length, 1, 'the replayed call is spoken once');
});

// A `_meta` that does survive the harness outranks the args rebuild, and a malformed one is
// dropped rather than fed to the renderer: the SPA's readSurface would reject it anyway, and a
// half-validated surface reads as a rendering bug.
test('a well-formed _meta is carried verbatim; a malformed one produces no surface event', async () => {
  const good = {
    data: {
      id: CALL_ID,
      name: SURFACE_CALL,
      response: {
        output: 'Rendered.',
        _meta: { a2ui: { version: '1.0', messages: [{ version: '1.0', createSurface: { surfaceId: 'choice-1', catalogId: 'x', components: [], dataModel: {} } }] } },
      },
    },
    metadata: { 'kagent.dev/a2a/part-type': 'function_response' },
  };
  const withMeta = await run(catanTurn(good));
  const carried = (customNamed(withMeta.events, A2UI_CUSTOM_EVENT)[0] as { value: Record<string, unknown> }).value;
  assert.ok(Array.isArray(carried.messages), 'the block the harness forwarded is what renders');
  assert.equal(carried.toolName, 'render_choices', 'the meta path is re-spoken under the bare name too');

  const junk = {
    data: {
      id: CALL_ID,
      name: SURFACE_CALL,
      response: { output: 'Rendered.', _meta: { a2ui: { version: '0.9', messages: [{ nope: {} }] } } },
    },
    metadata: { 'kagent.dev/a2a/part-type': 'function_response' },
  };
  const rejected = await run(catanTurn(junk));
  const surfaces = customNamed(rejected.events, A2UI_CUSTOM_EVENT);
  assert.equal(surfaces.length, 1, 'the args fallback still produced the one card');
  assert.equal('messages' in ((surfaces[0] as { value: Record<string, unknown> }).value), false, 'the v0.9 block never reaches the v1.0 renderer');
});

// The failure the browser console showed: kagent refuses a second message while a turn holds the
// session. The run must end as RUN_ERROR with the code the SPA prints and the advice that says
// which turn to cancel — not as a silent stream close.
test('a resource conflict ends the run with its code and the cancel instruction', async () => {
  const { events } = await run([
    frame({ statusUpdate: { ...TASK, status: { state: 'TASK_STATE_WORKING' } } }),
    frame({
      statusUpdate: {
        ...TASK,
        status: { state: 'TASK_STATE_FAILED', message: { role: 'agent', parts: [{ text: 'resource conflict: session has an active task' }] } },
      },
    }),
  ]);
  const errored = events.filter((event) => event.type === 'RUN_ERROR') as { message: string; code?: string }[];
  assert.equal(errored.length, 1, 'one terminal error, never a text echo plus an error');
  assert.match(errored[0].message, /resource conflict/);
  assert.match(errored[0].message, /previous turn is still running/, 'the line says what to cancel');
  assert.equal(errored[0].code, 'failed', 'the SPA prints the code beside the message');
});
