import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAgent } from '../src/a2a/facade.ts';
import type { OrgRow } from '../src/db/orgs.ts';
import type { ProjectRow } from '../src/db/projects.ts';

// The A2A card and every new conversation dial a cluster object by name. Before the uuid
// slug, this computed `org-<slug>` + `<slug>-agent-<model>-worker` inline, so the moment a
// slug became a uuid it described objects that do not exist — and the failure was a 404 from
// kagent on the first turn, not a type error. These tests pin the resolution without a
// cluster: the row the project carries is the truth, and the derivation only fills the gap.
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const TOKEN = '60c90971';
const org = (over: Partial<OrgRow> = {}): OrgRow => ({
  id: UUID,
  slug: UUID,
  name: 'Demo',
  status: 'active',
  dedicated_pool: false,
  // Empty = the whole catalog, which is what every org created before the agent
  // checkboxes stored. The restricted case lives in agent-selection.test.ts.
  agent_ids: [],
  onboard_config: {},
  ...over,
});
const project = (over: Partial<ProjectRow> = {}): ProjectRow => ({
  id: 'proj-uuid',
  org_id: UUID,
  slug: 'default',
  name: 'Default',
  agent_name: null,
  agent_namespace: null,
  ...over,
});

test('a shared-mode org is dialled in tenant-common with its uuid token', () => {
  assert.deepEqual(resolveAgent(org(), project({ agent_namespace: 'tenant-common' }), 'qoder'), {
    namespace: 'tenant-common',
    agent: `agent-qoder-worker-${TOKEN}`,
  });
});

test('a legacy org keeps the slug-named agent its objects were installed under', () => {
  const legacy = org({ slug: 'aaa' });
  assert.deepEqual(resolveAgent(legacy, project({ agent_namespace: 'org-aaa' }), 'qoder'), {
    namespace: 'org-aaa',
    agent: 'aaa-agent-qoder-worker',
  });
});

test('a dedicated-pool org is dialled in its own namespace with clean names', () => {
  assert.deepEqual(
    resolveAgent(org({ dedicated_pool: true }), project({ agent_namespace: `tenant-${UUID}` }), 'qoder'),
    { namespace: `tenant-${UUID}`, agent: 'agent-qoder-worker' },
  );
});

// A project created before onboarding finished has no pointers yet; the card must still
// name the mode this org is being onboarded into rather than falling back to nothing.
test('a project with no agent pointers falls back to the derived namespace', () => {
  const got = resolveAgent(org(), project(), 'mock');
  assert.deepEqual(got, { namespace: 'tenant-common', agent: `agent-mock-worker-${TOKEN}` });
});

// The namespace comes from the row, never from a re-derivation: an org moved between
// namespaces has objects in exactly one place, and the wrong guess is a 404 at the turn.
test('the persisted namespace wins over what the org row would now derive', () => {
  const moved = project({ agent_namespace: 'tenant-moved' });
  assert.equal(resolveAgent(org({ dedicated_pool: true }), moved, 'qoder').namespace, 'tenant-moved');
});
