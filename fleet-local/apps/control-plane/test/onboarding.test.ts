import test from 'node:test';
import assert from 'node:assert/strict';
import { runOnboarding, idempotencyKey, type StepExecutor } from '../src/onboarding/machine.ts';
import { ONBOARDING_STEPS, type ModelCatalogEntry, type OnboardingStepId, type StepState } from '@fleet-local/shared';
import { readyAgentNames } from '../src/onboarding/steps/agent.ts';
import { resolveNaming } from '../src/onboarding/names.ts';
import { chatModels } from '../src/routes/chat.ts';

const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';

const ctx = {
  orgId: 'org-uuid',
  orgSlug: 'demo',
  orgName: 'Demo',
  userId: 'user-uuid',
  userEmail: 'nirav@example.com',
  dedicatedPool: false,
  // Empty = the whole catalog: the restriction only exists when an org was created with
  // some boxes unticked.
  agentIds: [],
};

type States = Partial<Record<OnboardingStepId, StepState>>;

function harness(executors: Record<OnboardingStepId, StepExecutor>, initial: States = {}) {
  const states: States = structuredClone(initial);
  const calls: OnboardingStepId[] = [];
  const events: { step: OnboardingStepId; state: StepState }[] = [];
  const wrapped = Object.fromEntries(
    ONBOARDING_STEPS.map((def) => [
      def.id,
      async (c: Parameters<StepExecutor>[0]) => {
        calls.push(def.id);
        return executors[def.id](c);
      },
    ]),
  ) as Record<OnboardingStepId, StepExecutor>;
  const deps = {
    ctx,
    executors: wrapped,
    loadStates: async () => structuredClone(states),
    saveState: async (_orgId: string, s: StepState) => {
      states[s.step] = structuredClone(s);
    },
    sleep: async () => {},
    onEvent: (e: { step: OnboardingStepId; state: StepState }) => events.push(e),
  };
  return { deps, states, calls, events };
}

const ok: Record<OnboardingStepId, StepExecutor> = Object.fromEntries(
  ONBOARDING_STEPS.map((def) => [def.id, async () => ({ done: def.id })]),
) as Record<OnboardingStepId, StepExecutor>;

test('happy path runs every step once and reports complete', async () => {
  const h = harness(ok);
  const { complete, states } = await runOnboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(h.calls.length, ONBOARDING_STEPS.length);
  for (const def of ONBOARDING_STEPS) {
    assert.equal(states[def.id]?.status, 'done');
    assert.equal(states[def.id]?.idempotencyKey, idempotencyKey(ctx.orgId, def.id));
  }
});

test('dependency results are threaded into later executors', async () => {
  const executors = {
    ...ok,
    project: async () => ({ projectId: 'proj-uuid', slug: 'default' }),
    key: async (c) => ({ projectId: c.results.project?.projectId }),
  } as Record<OnboardingStepId, StepExecutor>;
  const h = harness(executors);
  const { states } = await runOnboarding(h.deps);
  assert.equal(states.key?.result?.projectId, 'proj-uuid');
});

test('re-running with all steps done calls no executors (idempotent resume)', async () => {
  const initial: States = Object.fromEntries(
    ONBOARDING_STEPS.map((def) => [
      def.id,
      { step: def.id, status: 'done', attempt: 1, idempotencyKey: 'k', result: { done: def.id } },
    ]),
  );
  const h = harness(ok, initial);
  const { complete } = await runOnboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(h.calls.length, 0);
});

test('a step that fails twice then succeeds retries to attempt 3', async () => {
  let attempts = 0;
  const executors = {
    ...ok,
    flexprice: async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('transient');
      return { walletId: 'w' };
    },
  } as Record<OnboardingStepId, StepExecutor>;
  const h = harness(executors);
  const { complete, states } = await runOnboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(attempts, 3);
  assert.equal(states.flexprice?.attempt, 3);
  assert.equal(states.flexprice?.status, 'done');
});

test('a permanently failing step blocks its dependents and is not complete', async () => {
  const executors = {
    ...ok,
    org: async () => {
      throw new Error('boom');
    },
  } as Record<OnboardingStepId, StepExecutor>;
  const h = harness(executors);
  const { complete, states } = await runOnboarding(h.deps);
  assert.equal(complete, false);
  assert.equal(states.org?.status, 'failed');
  assert.equal(states.org?.attempt, 3);
  // Nothing downstream of org ran.
  assert.deepEqual(h.calls, ['org', 'org', 'org']);
  assert.equal(states.namespace, undefined);
  assert.equal(states.project, undefined);
});

test('resume re-enters at the first non-done step', async () => {
  const initial: States = {
    org: { step: 'org', status: 'done', attempt: 1, idempotencyKey: 'k', result: { orgId: 'org-uuid' } },
    project: { step: 'project', status: 'done', attempt: 1, idempotencyKey: 'k', result: { projectId: 'proj-uuid' } },
  };
  const h = harness(ok, initial);
  const { complete } = await runOnboarding(h.deps);
  assert.equal(complete, true);
  assert.ok(!h.calls.includes('org'));
  assert.ok(!h.calls.includes('project'));
  assert.ok(h.calls.includes('key'));
  assert.ok(h.calls.includes('limits'));
});

test('resume retries a previously failed step with a fresh attempt budget', async () => {
  const initial: States = {
    org: { step: 'org', status: 'failed', attempt: 3, idempotencyKey: 'k', error: 'boom' },
  };
  const h = harness(ok, initial);
  const { complete, states } = await runOnboarding(h.deps);
  assert.equal(complete, true);
  assert.ok(h.calls.includes('org'));
  assert.equal(states.org?.status, 'done');
  assert.equal(states.org?.attempt, 1);
});

test('an independent step still runs when a sibling fails', async () => {
  const executors = {
    ...ok,
    namespace: async () => {
      throw new Error('ns boom');
    },
  } as Record<OnboardingStepId, StepExecutor>;
  const h = harness(executors);
  const { complete, states } = await runOnboarding(h.deps);
  assert.equal(complete, false);
  assert.equal(states.namespace?.status, 'failed');
  // project/flexprice/key/limits do not depend on namespace and still complete.
  assert.equal(states.project?.status, 'done');
  assert.equal(states.flexprice?.status, 'done');
  assert.equal(states.key?.status, 'done');
  assert.equal(states.limits?.status, 'done');
  // workflow/agent/attach depend on namespace and stay blocked.
  assert.equal(states.workflow, undefined);
  assert.equal(states.agent, undefined);
  assert.equal(states.attach, undefined);
});

// The qoder agent is rendered but unproven, so neither the wait nor the picker
// may touch it: an entry with experimental: true is skipped by the agent step and
// hidden from /models. Both helpers are the pure predicate the step/route loop.
const gatingCatalog: ModelCatalogEntry[] = [
  { id: 'mock', label: 'Mock GPT (offline)', model: 'mock-gpt', default: true },
  { id: 'qoder', label: 'Qoder', model: 'openrouter/qwen/qwen3.8-flash', runtime: 'qoder', experimental: true },
];

test('the agent step waits only for non-experimental agents', () => {
  // A legacy org (slug !== id) keeps the `<slug>-` prefix, which is what the live
  // releases were built with; the names come from naming, never from a template here.
  const legacy = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' });
  assert.deepEqual(readyAgentNames(legacy, gatingCatalog), ['demo-agent-mock-worker']);
  assert.deepEqual(
    readyAgentNames(legacy, gatingCatalog.map((m) => ({ ...m, experimental: false }))),
    ['demo-agent-mock-worker', 'demo-agent-qoder-worker'],
  );
  // The same catalog in the two new modes: shared carries the uuid token, dedicated
  // is bare — and neither may collide with another org's agent in tenant-common.
  const shared = resolveNaming({ orgId: UUID, orgSlug: UUID });
  assert.deepEqual(readyAgentNames(shared, gatingCatalog), ['agent-mock-worker-60c90971']);
  assert.deepEqual(readyAgentNames(resolveNaming({ orgId: UUID, orgSlug: UUID, dedicatedPool: true }), gatingCatalog), [
    'agent-mock-worker',
  ]);
});

test('the chat picker hides experimental models and sends no runtime', () => {
  const rows = chatModels(gatingCatalog);
  assert.deepEqual(rows, [{ id: 'mock', label: 'Mock GPT (offline)', model: 'mock-gpt', default: true }]);
  assert.equal('runtime' in (rows[0] as object), false);
});
// Why runOrgOnboarding resets stale rows before it starts (onboarding/run.ts): a step
// interrupted by a control-plane restart is left as 'running', and the selector will not
// pick a running step up again — so the wizard spins forever and no retry can finish the
// org. 'pending' is the state the reset writes, and it is resumable.
test('a step left as running by a dead process is never resumed, pending is', async () => {
  const done = Object.fromEntries(
    ONBOARDING_STEPS.map((def) => [def.id, { step: def.id, status: 'done', attempt: 1, idempotencyKey: '', result: { ok: def.id } }]),
  ) as States;
  const blocked = { ...done, agent: { step: 'agent', status: 'running', attempt: 1, idempotencyKey: '' } as StepState };

  const stuck = harness(ok, blocked);
  const stuckRun = await runOnboarding(stuck.deps);
  assert.deepEqual(stuck.calls, [], 'a running step must not be re-entered');
  assert.equal(stuckRun.complete, false);
  assert.equal(stuckRun.states.agent?.status, 'running', 'the row is left exactly as found');

  const resumed = harness(ok, { ...blocked, agent: { step: 'agent', status: 'pending', attempt: 1, idempotencyKey: '' } });
  const resumedRun = await runOnboarding(resumed.deps);
  assert.deepEqual(resumed.calls, ['agent']);
  assert.equal(resumedRun.complete, true);
});
