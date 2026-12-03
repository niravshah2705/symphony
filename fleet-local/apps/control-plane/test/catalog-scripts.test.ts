import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  BYO_RUNTIMES,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  selectCatalog,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { buildTenantValues, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

// t26 rebuilds a tenant release from the outside, in bash and jq, from two things the
// control plane owns: selectCatalog() (the per-org restriction) and the values document
// tenant-values.ts renders. Nothing typechecks the mirror, and the drift is silent and
// destructive — a sync that reads FLEET_MODELS alone re-provisions the agents an operator
// declined, and a sync that rebuilds the whole document deletes the byo Harness and the
// egress policy it cannot construct. So the agreement is asserted here, against the real
// renderer.
const HELPERS = join(import.meta.dirname, '../../../scripts/fixes/_catalog.sh');
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const digest = (c: string) => `ghcr.io/niravshah2705/symphony/x@sha256:${c.repeat(64)}`;

const cfg: TenantValuesConfig = {
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  qoderRuntimeImage: digest('a'),
  qoderAdapterCommand: '/usr/local/bin/qoder-runtime',
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  customClaudeImage: digest('b'),
  deepagentRuntimeImage: digest('c'),
  deepagentAdapterCommand: '/usr/local/bin/deepagent-runtime',
  deepagentModelKeyEnv: 'OPENAI_API_KEY',
  deepagentModelBaseUrlEnv: 'OPENAI_BASE_URL',
  deepseekRuntimeImage: digest('d'),
  deepseekAdapterCommand: '/usr/local/bin/deepseek-runtime',
  deepseekModelKeyEnv: 'DEEPSEEK_API_KEY',
  deepseekModelBaseUrlEnv: 'DEEPSEEK_BASE_URL',
};

// The deployment catalog: the five FLEET_MODELS rows plus every BYO entry the BFF appends
// when its image is configured (withByoCatalog). This is what `cm/fleet-bff-config` holds.
const fullCatalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...DEEPSEEK_CATALOG_ENTRY },
];

const naming = resolveNaming({ orgId: UUID, orgSlug: UUID });
const doc = (ids: readonly string[]) =>
  buildTenantValues({
    orgId: UUID,
    naming,
    projectId: 'proj-uuid',
    catalog: selectCatalog(fullCatalog, ids),
    cfg,
  });
const names = (list: unknown) => ((list ?? []) as { name: string }[]).map((e) => e.name).sort();

function bash(fn: string, env: Record<string, string>): string {
  return execFileSync('bash', ['-c', `source '${HELPERS}'; ${fn}`], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  }).trim();
}

test('the catalog helper exists and is sourced, not executed', () => {
  assert.ok(existsSync(HELPERS), `${HELPERS} is missing — t26 and t32 source it`);
});

// Everything else in the helper keys off this list, so a runtime added to the code without
// it would be re-rendered by t26 as an app-harness agent — the failure §_catalog.sh exists
// to avoid.
test('the helper mounts the same byo runtimes as the code', () => {
  assert.deepEqual(JSON.parse(bash('printf %s "$BYO_RUNTIMES"', {})), [...BYO_RUNTIMES]);
});

// The four rules of selectCatalog, each one a way a hand-written filter gets it wrong.
for (const [label, ids] of [
  ['no restriction', ''],
  ['subset in catalog order', 'qoder,claude'],
  ['submission order reversed', 'deepseek,mock'],
  ['unknown id only', 'ghost'],
  ['one known and one unknown', 'ghost,mock,qoder'],
  ['every id', fullCatalog.map((m) => m.id).join(',')],
] as [string, string][]) {
  test(`org_catalog selects what selectCatalog selects: ${label}`, () => {
    const got = bash('org_catalog "$ALL" "$IDS" | jq -c "map(.id)"', { ALL: JSON.stringify(fullCatalog), IDS: ids });
    assert.deepEqual(JSON.parse(got), selectCatalog(fullCatalog, ids ? ids.split(',') : []).map((m) => m.id));
  });
}

test('org_rendered and org_byo split the catalog on the byo runtimes', () => {
  const out = bash('printf "%s|%s\\n" "$(org_rendered "$ORG" | jq -c "map(.id)")" "$(org_byo "$ORG" | jq -c "map(.id)")"', {
    ORG: JSON.stringify(selectCatalog(fullCatalog, ['mock', 'qoder', 'deepagent'])),
  });
  const [rendered, byo] = out.split('|');
  assert.deepEqual(JSON.parse(rendered), ['mock']);
  assert.deepEqual(JSON.parse(byo), ['qoder', 'deepagent']);
});

// The decisive one: a sync run over a release installed from the whole catalog must land on
// exactly what onboarding would render for this org today — the declined rows gone, the byo
// objects this script cannot build still present, and no duplicate entries.
//
// What t26 can build is the non-byo part of the document (scripts/fixes/t26 derives its
// models/templates/agents/harnesses from `org_rendered`, and emits no egress list at all), so
// the renderer's document is filtered the same way before it is handed to the merge.
const scriptDerived = (values: ReturnType<typeof doc>, ids: readonly string[]) => {
  const byo = new Set(
    selectCatalog(fullCatalog, ids)
      .filter((m) => m.runtime && BYO_RUNTIMES.includes(m.runtime as (typeof BYO_RUNTIMES)[number]))
      .map((m) => m.id),
  );
  return {
    ...values,
    models: values.models.filter((m) => !byo.has(m.name)),
    templates: values.templates.filter((t) => !byo.has(t.name.replace(/-coding$/, ''))),
    agents: values.agents.filter((a) => !byo.has(a.name.replace(/-worker$/, ''))),
    harnesses: values.harnesses.filter((h) => !byo.has(h.name)),
    egress: [],
  };
};

for (const ids of [[], ['mock', 'claude', 'qoder'], ['mock', 'claude'], ['qoder', 'deepseek']]) {
  test(`catalog_owned + catalog_merge reproduce the renderer for ${ids.join(',') || 'the whole catalog'}`, () => {
    const installed = doc([]); // the release as onboarding rendered it from the full catalog
    const want = doc(ids);
    const owned = bash('catalog_owned "$ALL" "$ORG"', {
      ALL: JSON.stringify(fullCatalog),
      ORG: JSON.stringify(selectCatalog(fullCatalog, ids)),
    });
    const merged = JSON.parse(
      bash('catalog_merge "$CUR" "$DERIVED" "$OWNED"', {
        DERIVED: JSON.stringify(scriptDerived(want, ids)),
        CUR: JSON.stringify(installed),
        OWNED: owned,
      }),
    ) as ReturnType<typeof doc>;
    for (const list of ['models', 'templates', 'agents', 'harnesses', 'egress', 'mcp'] as const) {
      assert.deepEqual(names(merged[list]), names(want[list]), `${list} diverges from buildTenantValues`);
      assert.equal(new Set(names(merged[list])).size, names(merged[list]).length, `${list} has duplicate names`);
    }
    // The identity fields always come from this run, never from the release.
    assert.deepEqual(merged.commonLabels, want.commonLabels);
    assert.equal(merged.litellm.apiKeySecret, want.litellm.apiKeySecret);
    assert.deepEqual(merged.tenant, want.tenant);
  });
}
