// The expiry leg of an approval prompt: the pure functions whose output crosses the
// wire — which ids a resume must name, what the denial looks like, and what a delivered one does
// to the row — plus the one number the whole pause is measured in.
//
// What this suite is guarding is the direction of the answer. A timeout that approved would
// be unattended execution wearing the shape of a human decision, so every assertion here is
// that a machine never says yes on somebody's behalf.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { HITL_EXTENSION_URI } from '@fleet-local/shared';

// Read before config.ts is imported: opt() resolves FLEET_HITL_TIMEOUT_MIN at module load,
// and the whole point of the countdown sharing the sweep's number is that both come from it.
process.env.FLEET_HITL_TIMEOUT_MIN = '7';

const { pendingApprovalIds, denialResume, deliverySettlement } = await import('../src/hitl/timeout.ts');
const { approvalDeadline } = await import('../src/a2a/facade.ts');
const { config } = await import('../src/config.ts');

const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';

test('the timeout window is one number, read from the environment', () => {
  assert.equal(config.hitlTimeoutMinutes, 7);
  const from = new Date('2026-12-05T12:00:00.000Z');
  assert.equal(approvalDeadline(from), '2026-12-05T12:07:00.000Z');
  // The denial the sweep posts says the same thing the card counted down to.
  assert.match(denialResume('task-1', ['call-1']).parts[0].text, /timed out after 7 minutes/);
});

// A typo or a 0 must not mean "deny instantly": the question would be answered before
// anybody could read it. config.ts is a singleton read at import, so the clamp is proven in
// a child process with its own environment.
test('an unparseable or non-positive window falls back to the default', () => {
  const probe = `const { config } = await import(${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)}); process.stdout.write(String(config.hitlTimeoutMinutes));`;
  const minutes = (raw: string): string =>
    execFileSync(process.execPath, ['--import', new URL('./setup.ts', import.meta.url).pathname, '--input-type=module', '-e', probe], {
      env: { ...process.env, FLEET_HITL_TIMEOUT_MIN: raw },
      encoding: 'utf8',
    });
  for (const raw of ['', '0', '-4', 'ten']) {
    assert.equal(minutes(raw), '15', `FLEET_HITL_TIMEOUT_MIN=${JSON.stringify(raw)} must fall back, not expire instantly`);
  }
  assert.equal(minutes('2.5'), '2.5');
});

test('the ids a resume has to name come from the request being decided', () => {
  const tools = [{ id: 'a' }, { id: 'b' }];
  // A nested request is the child's, and kagent validates the response against exactly that
  // list (go/api/a2a/hitl.go ValidateToolApprovalResponse) — the parent's ids are not it.
  assert.deepEqual(pendingApprovalIds({ type: 'tool_approval_request', tools: [{ id: 'parent' }], nested: { tools } }), ['a', 'b']);
  assert.deepEqual(pendingApprovalIds({ type: 'tool_approval_request', tools }), ['a', 'b']);
  assert.deepEqual(pendingApprovalIds(undefined), []);
  assert.deepEqual(pendingApprovalIds({ type: 'ask_user_request', id: 'q1', questions: [] }), []);
  // An entry with no id cannot be answered, so it is not sent: a resume naming "" is
  // refused outright and the row would never settle.
  assert.deepEqual(pendingApprovalIds({ tools: [{ id: 'a' }, {}, { id: '' }] }), ['a']);
});

test('a delivered denial closes the row that carried the pause', () => {
  // 200 is the case the sweep got wrong against a live actor: SendMessage answers with the task as
  // it stood when the message was accepted — still input-required, since the actor resumes after it
  // replies — so a settlement read from that body re-armed the deadline the sweep had just spent.
  // The transport outcome is the only thing allowed to decide, and a 200 means: settled.
  assert.equal(deliverySettlement(200), 'settled');
  // A task that is gone cannot be answered again, so the row closes rather than outliving it.
  assert.equal(deliverySettlement(404), 'gone');
  // Undelivered is not answered. The pause is still real, so the deadline has to stay real — a
  // row that loses its deadline here is stuck in awaiting_input with no card and no sweep.
  for (const status of [400, 403, 409, 500, 503]) assert.equal(deliverySettlement(status), 'retry', `${status}`);
});

test('the turn nobody answered is denied, on the extension the harness declares', () => {
  const message = denialResume('task-9', ['call-1', 'call-2']);
  assert.equal(message.taskId, 'task-9', 'the denial answers the parked task, not a new turn');
  assert.equal(message.role, 'ROLE_USER');
  assert.deepEqual(message.extensions, [HITL_EXTENSION_URI]);
  const payload = message.metadata[HITL_EXTENSION_URI] as {
    type: string;
    approvals: { id: string; approved: boolean; rejection_reason?: string }[];
  };
  assert.equal(payload.type, 'tool_approval_response');
  assert.deepEqual(
    payload.approvals.map((a) => [a.id, a.approved, a.rejection_reason]),
    [
      ['call-1', false, 'approval timed out'],
      ['call-2', false, 'approval timed out'],
    ],
  );
  assert.equal(
    payload.approvals.every((a) => a.approved === false),
    true,
    'a timeout is never an approval',
  );
  // Each call is its own message: the resume carries a fresh id so a retried sweep cannot be
  // deduped against the attempt that failed.
  assert.notEqual(message.messageId, denialResume(UUID, ['call-1']).messageId);
});
