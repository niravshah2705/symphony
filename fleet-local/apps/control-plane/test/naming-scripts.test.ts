import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveNaming, type OrgNamingInput } from '../src/onboarding/names.ts';

// scripts/fixes/_naming.sh recomputes the same names in bash for the orgs already in the
// cluster. That duplication is only safe while the two agree, and the drift is silent: a
// script that derives a Secret name by hand reads a Secret that is not there, which is the
// defect that made this refactor necessary. So the agreement is asserted, from here.
const HELPER = join(import.meta.dirname, '../../../scripts/fixes/_naming.sh');

const FIELDS = [
  'TENANT_MODE',
  'TENANT_NS',
  'TENANT_POOL',
  'TENANT_SA',
  'TENANT_RELEASE',
  'TENANT_SECRET',
  'TENANT_ID',
  'NAME_PREFIX',
  'NAME_SUFFIX',
];

function bashNames(input: OrgNamingInput): Record<string, string> {
  const args = [input.orgId, input.orgSlug, input.dedicatedPool ? 't' : 'f', input.projectSlug ?? 'default', input.agentNamespace ?? ''].map(
    (v) => `'${String(v)}'`,
  );
  const out = execFileSync(
    'bash',
    [
      '-c',
      `source '${HELPER}'
       resolve_tenant_names ${args.join(' ')}
       for f in ${FIELDS.join(' ')}; do printf '%s=%s\\n' "$f" "\${!f}"; done
       printf 'agent=%s\\n' "$(tenant_agent 'qoder')"
       printf 'model=%s\\n' "$(tenant_model 'nemotron-claude')"
       printf 'template=%s\\n' "$(tenant_template 'nemotron-claude')"
       printf 'harness=%s\\n' "$(tenant_harness 'qoder')"
       printf 'egress=%s\\n' "$(tenant_egress 'qoder')"
       printf 'mcp=%s\\n' "$(tenant_mcp 'webfetch')"
       printf 'snapshot=%s\\n' "$(tenant_snapshot_root 's3://ate-snapshots')"`,
    ],
    { encoding: 'utf8' },
  );
  return Object.fromEntries(out.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

test('the fixes helper exists and is sourced, not executed', () => {
  assert.ok(existsSync(HELPER), `${HELPER} is missing — every t2x/t3x script sources it`);
});

// The fixtures are the three live orgs plus one org per new mode, so a rename that would
// orphan an existing tenant's objects fails here instead of on the cluster.
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const cases: { label: string; input: OrgNamingInput }[] = [
  { label: 'legacy org', input: { orgId: UUID, orgSlug: 'aaa' } },
  { label: 'legacy org read through its project row', input: { orgId: UUID, orgSlug: 'aaa', agentNamespace: 'org-aaa' } },
  { label: 'legacy second project', input: { orgId: UUID, orgSlug: 'aaa', projectSlug: 'billing' } },
  { label: 'shared org', input: { orgId: UUID, orgSlug: UUID } },
  { label: 'dedicated org', input: { orgId: UUID, orgSlug: UUID, dedicatedPool: true } },
];

for (const { label, input } of cases) {
  test(`the bash helper names what names.ts names: ${label}`, () => {
    const n = resolveNaming(input);
    const got = bashNames(input);
    assert.deepEqual(got, {
      TENANT_MODE: n.mode,
      TENANT_NS: n.namespace,
      TENANT_POOL: n.workerPool,
      TENANT_SA: n.serviceAccount,
      TENANT_RELEASE: n.release,
      TENANT_SECRET: n.secret,
      TENANT_ID: n.tenantId,
      NAME_PREFIX: n.namePrefix,
      NAME_SUFFIX: n.nameSuffix,
      agent: n.agent('qoder'),
      model: n.model('nemotron-claude'),
      template: n.template('nemotron-claude'),
      harness: n.harness('qoder'),
      egress: n.egress('qoder'),
      mcp: n.mcp('webfetch'),
      snapshot: n.snapshotRoot('s3://ate-snapshots'),
    });
  });
}

test('the helper reads the same shared namespace the control plane configures', () => {
  const over = UUID.replace(/-/g, '').slice(0, 8);
  const out = execFileSync(
    'bash',
    [
      '-c',
      `source '${HELPER}'
       FLEET_SHARED_NAMESPACE=tenant-alt resolve_tenant_names '${UUID}' '${UUID}' f
       printf '%s %s' "$TENANT_NS" "$TENANT_SECRET"`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(out, `tenant-alt secrets-litellm-${over}`);
});

test('the helper refuses a name it cannot resolve instead of guessing one', () => {
  assert.throws(
    () =>
      execFileSync('bash', ['-c', `source '${HELPER}'; resolve_tenant_names '' '' `, { stdio: 'pipe' }]),
    /needs <orgId> <slug>/,
  );
});
