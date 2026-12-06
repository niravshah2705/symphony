import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BYO_RUNTIMES, OFFBOARDING_STEPS, type OffboardingStepId, type StepState } from '@fleet-local/shared';
import { idempotencyKey, runOffboarding, type StepExecutor } from '../src/onboarding/machine.ts';
import { TENANT_KINDS, litellmKeysIn, orgLabelSelector } from '../src/offboarding/steps.ts';
import { buildTenantValues } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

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

type States = Partial<Record<OffboardingStepId, StepState<OffboardingStepId>>>;

// Same harness as the onboarding machine test: fake executors over an in-memory
// state map, so what is under test is the DAG and the resume rules — not kubectl.
function harness(executors: Record<OffboardingStepId, StepExecutor<OffboardingStepId>>, initial: States = {}) {
  const states: States = structuredClone(initial);
  const calls: OffboardingStepId[] = [];
  const events: { step: OffboardingStepId; state: StepState<OffboardingStepId> }[] = [];
  const wrapped = Object.fromEntries(
    OFFBOARDING_STEPS.map((def) => [
      def.id,
      async (c: Parameters<StepExecutor<OffboardingStepId>>[0]) => {
        calls.push(def.id);
        return executors[def.id](c);
      },
    ]),
  ) as Record<OffboardingStepId, StepExecutor<OffboardingStepId>>;
  const deps = {
    ctx,
    executors: wrapped,
    loadStates: async () => structuredClone(states),
    saveState: async (_orgId: string, s: StepState<OffboardingStepId>) => {
      states[s.step] = structuredClone(s);
    },
    sleep: async () => {},
    onEvent: (e: { step: OffboardingStepId; state: StepState<OffboardingStepId> }) => events.push(e),
  };
  return { deps, states, calls, events };
}

const ok: Record<OffboardingStepId, StepExecutor<OffboardingStepId>> = Object.fromEntries(
  OFFBOARDING_STEPS.map((def) => [def.id, async () => ({ gone: def.id })]),
) as Record<OffboardingStepId, StepExecutor<OffboardingStepId>>;

const doneSeed = (step: OffboardingStepId): StepState<OffboardingStepId> => ({
  step,
  status: 'done',
  attempt: 1,
  idempotencyKey: idempotencyKey(ctx.orgId, step),
  result: { gone: step },
});

test('the teardown runs every step once and reports complete', async () => {
  const h = harness(ok);
  const { complete, states } = await runOffboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(h.calls.length, OFFBOARDING_STEPS.length);
  for (const def of OFFBOARDING_STEPS) {
    assert.equal(states[def.id]?.status, 'done');
    assert.equal(states[def.id]?.idempotencyKey, idempotencyKey(ctx.orgId, def.id));
  }
  // release first: it is the only step with no dependency, and everything else
  // waits on the tenant's compute actually being gone.
  assert.equal(h.calls[0], 'release');
  assert.equal(h.calls.at(-1), 'access');
});

test('the removal sequence is what the UI promises: release, then detach, then the key', async () => {
  const h = harness(ok);
  await runOffboarding(h.deps);
  const at = (id: OffboardingStepId) => h.calls.indexOf(id);
  assert.ok(at('key') < at('namespace'), 'the virtual key must be deleted while its Secret still exists');
  assert.ok(at('workspace') < at('namespace'), 'the worker pool must drain before the namespace goes');
  assert.ok(at('namespace') < at('flexprice'), 'cancel the subscription only after the compute has stopped');
  assert.ok(at('substrate') < at('access'), 'membership is removed last so an unfinished teardown stays retryable');
});

test('a failing key blocks everything downstream of it and is not complete', async () => {
  const executors = {
    ...ok,
    key: async () => {
      throw new Error('litellm unreachable');
    },
  } as Record<OffboardingStepId, StepExecutor<OffboardingStepId>>;
  const h = harness(executors);
  const { complete, states } = await runOffboarding(h.deps);
  assert.equal(complete, false);
  assert.equal(states.key?.status, 'failed');
  assert.equal(states.key?.attempt, 3);
  assert.equal(states.release?.status, 'done');
  assert.equal(states.detach?.status, 'done');
  assert.equal(states.workspace?.status, 'done');
  // team/namespace/substrate/flexprice/access all sit behind the key.
  for (const id of ['team', 'namespace', 'substrate', 'flexprice', 'access'] as const) {
    assert.equal(states[id], undefined, `${id} must not run without the key step`);
  }
  // The org is therefore still offboarding rather than deleted-with-debt: the
  // route leaves the status alone unless the whole DAG completes.
  assert.ok(!h.calls.includes('access'));
});

test('resume re-enters at the failed step and never repeats a finished deletion', async () => {
  const initial: States = {
    release: doneSeed('release'),
    detach: doneSeed('detach'),
    workspace: doneSeed('workspace'),
    key: { ...doneSeed('key'), status: 'failed', attempt: 3, error: 'litellm unreachable', result: undefined },
  };
  const h = harness(ok, initial);
  const { complete, states } = await runOffboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(states.key?.status, 'done');
  assert.equal(states.key?.attempt, 1, 'a retry gets a fresh attempt budget');
  for (const id of ['release', 'detach', 'workspace'] as const) {
    assert.ok(!h.calls.includes(id), `${id} already reported done — re-running a delete is how a name gets reused`);
  }
  assert.deepEqual(h.calls, ['key', 'team', 'namespace', 'substrate', 'flexprice', 'access']);
});

test('a finished teardown is a no-op', async () => {
  const initial: States = Object.fromEntries(OFFBOARDING_STEPS.map((def) => [def.id, doneSeed(def.id)]));
  const h = harness(ok, initial);
  const { complete } = await runOffboarding(h.deps);
  assert.equal(complete, true);
  assert.equal(h.calls.length, 0);
});

test('a step left running by a dead process parks the DAG until the state is reset', async () => {
  // Documents WHY runOrgOffboarding resets stale 'running' rows before starting:
  // runnableSteps will not hand out a step that looks in flight, so without that
  // reset a crash inside `key` would wedge the teardown forever.
  const initial: States = { release: doneSeed('release'), key: { ...doneSeed('key'), status: 'running' } };
  const h = harness(ok, initial);
  const { complete, states } = await runOffboarding(h.deps);
  assert.equal(states.key?.status, 'running');
  assert.equal(states.access, undefined);
  assert.equal(complete, false);
  assert.deepEqual(h.calls, ['detach', 'workspace']);
});

test('results of an earlier step reach the steps that need them', async () => {
  const executors = {
    ...ok,
    key: async () => ({ key: 'sk-virtual', alias: 'fleet:org-uuid:proj' }),
    team: async (c) => ({ backstoppedBy: c.results.key?.key ?? null }),
    access: async (c) => ({ membersRemoved: 1, via: c.results.team?.backstoppedBy ?? null }),
  } as Record<OffboardingStepId, StepExecutor<OffboardingStepId>>;
  const h = harness(executors);
  const { states } = await runOffboarding(h.deps);
  assert.equal(states.team?.result?.backstoppedBy, 'sk-virtual');
  assert.equal(states.access?.result?.via, 'sk-virtual');
});

// The shared-mode branches in src/offboarding/steps.ts (namespace, workerpool,
// serviceaccount, substrate gate) cannot be driven here without a database: every step
// rebuilds its names through namingFor(), which reads onboarding_runs. Their proof is
// verification 10 on the live cluster — delete the second shared org and show tenant-common,
// pool-common, sa-common and the policy entry survive, org-1's agents stay Ready, and zero
// objects still carry the deleted org's label. What IS checkable without a cluster is that
// the teardown's scope is still correct as a set: the kinds it collects, and the label it
// collects them by.

// H4: with no namespace cascade in shared mode, deleteAll over these kinds is the only
// thing standing between a deleted org and a permanent leak. A new CR kind in the chart
// without an entry here is exactly that leak, so the list is derived from the chart.
test('the teardown collects every object kind the chart renders', () => {
  const plural = (kind: string) =>
    kind.endsWith('y') ? `${kind.slice(0, -1)}ies` : /(s|x|z|ch|sh)$/.test(kind) ? `${kind}es` : `${kind}s`;
  const templates = join(import.meta.dirname, '../../../deploy/charts/kagent-tenant/templates');
  const rendered = readdirSync(templates)
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => readFileSync(join(templates, f), 'utf8'))
    .flatMap((body) => {
      const kind = /^kind:\s*(\S+)\s*$/m.exec(body)?.[1];
      const group = /^apiVersion:\s*(\S+)\/\S+$/m.exec(body)?.[1];
      return kind && group ? [`${plural(kind.toLowerCase())}.${group}`] : [];
    })
    .sort();
  assert.deepEqual(rendered, [...TENANT_KINDS].sort());
});

// The delete selector and the create label are one contract. If onboarding stops stamping
// fleet.local/org-id, the shared-mode teardown silently leaves everything behind.
test('the label the teardown deletes by is the label the release stamps', () => {
  const naming = resolveNaming({ orgId: 'org-uuid', orgSlug: 'demo' });
  const values = buildTenantValues({
    orgId: 'org-uuid',
    naming,
    projectId: 'proj-uuid',
    catalog: [{ id: 'mock', label: 'Mock', model: 'mock-gpt', default: true }],
    cfg: {
      snapshotRoot: 's3://ate-snapshots',
      litellmUrl: 'http://litellm:4000',
      // Nothing is configured: this catalog has no BYO row, and an unconfigured table is
      // what a deployment without any published runtime image renders.
      byo: Object.fromEntries(
        BYO_RUNTIMES.map((runtime) => [runtime, { image: '', command: '', modelKeyEnv: '', modelBaseUrlEnv: '' }]),
      ),
      qoderApiKeyEnv: 'QODER_API_KEY',
      qoderBearerOrigins: [],
      qoderGrantOrigins: [],
      qoderModelBaseUrl: '',
      customClaudeImage: '',
    },
  });
  assert.deepEqual(Object.keys(values.commonLabels), ['fleet.local/org-id', 'fleet.local/project-id']);
  assert.equal(orgLabelSelector('org-uuid'), 'fleet.local/org-id=org-uuid');
  assert.ok('fleet.local/org-id' in values.commonLabels);
});

// The key step hands this list to /key/delete. A per-harness key that is missed here is a
// live spend path on a deleted tenant, so the whole `key` + `key-<runtime>` family must be
// collected — and a name that merely contains "key" (QODER_API_KEY) is not part of it.
test('teardown collects every LiteLLM key from the Secret and no credential neighbour', () => {
  const enc = (v: string) => Buffer.from(v).toString('base64');
  const keys = litellmKeysIn({
    key: enc('sk-bare'),
    'key-kagent': enc('sk-kagent'),
    'key-claude': enc('sk-claude'),
    'key-deepagent': enc('sk-deepagent'),
    QODER_PAT: enc('pat'),
    QODER_API_KEY: enc('minted-job-token'),
    MEMORY_GUARD_TOKEN: enc('mg'),
  });
  assert.deepEqual(keys, ['sk-bare', 'sk-kagent', 'sk-claude', 'sk-deepagent']);
  // An already-deleted Secret is "gone is fine", not a crash: keyStep falls back to the
  // team listing only when this comes back empty.
  assert.deepEqual(litellmKeysIn(undefined), []);
  assert.deepEqual(litellmKeysIn({ QODER_PAT: enc('pat') }), []);
});
