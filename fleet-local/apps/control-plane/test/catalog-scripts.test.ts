import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BYO_RUNTIMES,
  byoDialsTenantLitellm,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  QODER_CATALOG_ENTRY,
  selectCatalog,
  type ByoRuntime,
  type ModelCatalogEntry,
} from '@fleet-local/shared';
import { buildTenantValues, type ByoRuntimeSpec, type TenantValuesConfig } from '../src/onboarding/tenant-values.ts';
import { resolveNaming } from '../src/onboarding/names.ts';

// t26 rebuilds a tenant release from the outside, in bash and jq, from two things the
// control plane owns: selectCatalog() (the per-org restriction) and the values document
// tenant-values.ts renders. Nothing typechecks the mirror, and the drift is silent and
// destructive — a sync that reads FLEET_MODELS alone re-provisions the agents an operator
// declined, and a sync that rebuilds the whole document deletes the byo Harness and the
// egress policy it cannot construct. So the agreement is asserted here, against the real
// renderer.
const HELPERS = join(import.meta.dirname, '../../../scripts/fixes/_catalog.sh');
const T26 = join(import.meta.dirname, '../../../scripts/fixes/t26-tenant-model-catalog.sh');
const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
const digest = (c: string) => `ghcr.io/niravshah2705/symphony/x@sha256:${c.repeat(64)}`;

// The BYO table a deployment carries. Only the runtimes with an image are configured; the
// rest are empty, which is the state the renderer drops a row on. deepseek names its own
// env pair, as it does in the live ConfigMap.
const byoConfig = (): Record<ByoRuntime, ByoRuntimeSpec> => {
  const images: Partial<Record<ByoRuntime, string>> = {
    qoder: digest('a'),
    deepagent: digest('c'),
    deepseek: digest('d'),
    opencode: digest('e'),
  };
  return Object.fromEntries(
    BYO_RUNTIMES.map((runtime) => {
      const litellm = byoDialsTenantLitellm(runtime);
      return [
        runtime,
        {
          image: images[runtime] ?? '',
          command: `/usr/local/bin/${runtime}-runtime`,
          modelKeyEnv: litellm ? (runtime === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'OPENAI_API_KEY') : '',
          modelBaseUrlEnv: litellm ? (runtime === 'deepseek' ? 'DEEPSEEK_BASE_URL' : 'OPENAI_BASE_URL') : '',
        },
      ];
    }),
  ) as Record<ByoRuntime, ByoRuntimeSpec>;
};

const cfg: TenantValuesConfig = {
  snapshotRoot: 's3://ate-snapshots',
  litellmUrl: 'http://litellm.litellm.svc.cluster.local:4000',
  byo: byoConfig(),
  qoderApiKeyEnv: 'QODER_API_KEY',
  qoderBearerOrigins: ['https://openapi.qoder.sh'],
  qoderGrantOrigins: ['https://*.qoder.sh'],
  qoderModelBaseUrl: 'https://api.qoder.sh',
  customClaudeImage: digest('b'),
};

// The deployment catalog: the five FLEET_MODELS rows plus every BYO entry the BFF appends
// when its image is configured (withByoCatalog). This is what `cm/fleet-bff-config` holds.
// opencode is the fourth because the grant conditions in catalog_owned must be exercised
// against a runtime the helper was written before — the three originals share an id with
// their runtime, which is what let an id test pass where a runtime test was meant.
const fullCatalog: ModelCatalogEntry[] = [
  ...DEFAULT_MODEL_CATALOG,
  { ...QODER_CATALOG_ENTRY },
  { ...DEEPAGENT_CATALOG_ENTRY },
  { ...DEEPSEEK_CATALOG_ENTRY },
  { ...OPENCODE_CATALOG_ENTRY },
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

// The other half of the egress split: which of those runtimes dial the tenant LiteLLM. The
// helper mirrors it as the exceptions — the runtimes that do not — because that is the set
// that stays empty when a new OpenAI-compatible CLI is added. Deriving the expectation from
// byoDialsTenantLitellm() is the point: a helper whose copy is wrong prunes the litellm
// policy from a tenant that still needs it, and the chart preflight fails at apply.
test('the helper names the same vendor-dialing exceptions as the code predicate', () => {
  const vendor = JSON.parse(bash('printf %s "$BYO_VENDOR_RUNTIMES"', {})) as string[];
  assert.deepEqual(vendor, BYO_RUNTIMES.filter((runtime) => !byoDialsTenantLitellm(runtime)));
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
// objects this script may not restamp still present, and no duplicate entries.
//
// t26 asks the control plane for the document (scripts/fixes/t26-tenant-model-catalog.sh calls
// tools/render-tenant-values.ts in-pod) with excludeByo, so the derived half is the same
// renderer over the byo rows removed — no hand-written filter, no second implementation.
const rendered = (ids: readonly string[]) =>
  buildTenantValues({
    orgId: UUID,
    naming,
    projectId: 'proj-uuid',
    catalog: selectCatalog(fullCatalog, ids).filter(
      (m) => !m.runtime || !BYO_RUNTIMES.includes(m.runtime as (typeof BYO_RUNTIMES)[number]),
    ),
    cfg,
  });

for (const ids of [[], ['mock', 'claude', 'qoder'], ['mock', 'claude'], ['qoder', 'deepseek'], ['opencode']]) {
  test(`catalog_owned + catalog_merge reproduce the renderer for ${ids.join(',') || 'the whole catalog'}`, () => {
    const installed = doc([]); // the release as onboarding rendered it from the full catalog
    const want = doc(ids);
    const owned = bash('catalog_owned "$ALL" "$ORG"', {
      ALL: JSON.stringify(fullCatalog),
      ORG: JSON.stringify(selectCatalog(fullCatalog, ids)),
    });
    const merged = JSON.parse(
      bash('catalog_merge "$CUR" "$DERIVED" "$OWNED"', {
        DERIVED: JSON.stringify(rendered(ids)),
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

// The condition the id literals used to carry, stated as the rule it is meant to be: a
// tenant that selects only a runtime the helper has never heard of still keeps both grants,
// and one that selects only the vendor-dialing runtime keeps `qoder` and loses `litellm`.
// Pruning either from a live tenant is a chart preflight failure at the next apply, and
// pruning litellm from a LiteLLM-dialing agent is a turn that dies on an inert key.
test('a selection of one new litellm-dialing runtime keeps both grants', () => {
  const owned = JSON.parse(
    bash('catalog_owned "$ALL" "$ORG"', {
      ALL: JSON.stringify(fullCatalog),
      ORG: JSON.stringify(selectCatalog(fullCatalog, ['opencode'])),
    }),
  ) as { egress: string[]; harnesses: string[] };
  assert.equal(owned.egress.includes('litellm'), false, 'litellm was pruned from an agent that dials it');
  assert.equal(owned.egress.includes('otel'), false, 'otel was pruned from a byo agent');
  assert.equal(owned.egress.includes('npm'), false, 'npm was pruned from a byo agent that installs packages');
  assert.equal(owned.harnesses.includes('opencode'), false, 'the selected byo harness must not be re-derived');
});

// The grant each condition is really about: declining the vendor-dialing row prunes its
// policy by RUNTIME (qoder is both the harness name and the policy name), while the two
// grants the surviving LiteLLM row still needs are left as the release has them. Pruning
// `litellm` here is a chart preflight failure at the next apply; leaving `qoder` behind is an
// orphaned credential substitution on a vendor origin nobody calls.
test('declining the vendor-dialing row prunes its policy and keeps the LiteLLM grants', () => {
  const owned = JSON.parse(
    bash('catalog_owned "$ALL" "$ORG"', {
      ALL: JSON.stringify(fullCatalog),
      ORG: JSON.stringify(selectCatalog(fullCatalog, ['mock', 'deepagent'])),
    }),
  ) as { egress: string[]; harnesses: string[] };
  assert.ok(owned.egress.includes('qoder'), 'the qoder policy must be owned once no row dials it');
  assert.equal(owned.egress.includes('litellm'), false, 'deepagent still dials the tenant LiteLLM');
  assert.equal(owned.egress.includes('otel'), false, 'a byo row is still selected, so the collector grant stays');
  assert.equal(owned.egress.includes('npm'), false, 'a byo row is still selected, so the npm grant stays');
  assert.ok(owned.harnesses.includes('qoder'), 'the declined qoder harness is pruned');
});

// An operator override row: the id is theirs, the runtime is the catalog's. This is the case
// an id-literal condition gets backwards — it would prune the litellm policy this agent dials
// through, because no selected id is spelled "deepagent".
test('an override row with a custom id keeps its runtime grants', () => {
  const catalog = [
    ...DEFAULT_MODEL_CATALOG,
    { id: 'my-opencode', label: 'My OpenCode', model: OPENCODE_CATALOG_ENTRY.model, runtime: 'opencode' as const },
  ];
  const owned = JSON.parse(
    bash('catalog_owned "$ALL" "$ORG"', { ALL: JSON.stringify(catalog), ORG: JSON.stringify(catalog) }),
  ) as { egress: string[]; harnesses: string[] };
  assert.equal(owned.egress.includes('litellm'), false, 'a runtime the org selected must not be pruned by id');
  assert.equal(owned.egress.includes('otel'), false);
  assert.equal(owned.egress.includes('npm'), false);
  assert.equal(owned.harnesses.includes('opencode'), false);
});

// The same drift this file exists to catch, in the one place it was still hand-spelled: t26 built
// the LiteLLM allow-list with jq over the catalog instead of asking names.ts litellmModelList(). It
// matched while the list was `.model` + the wildcard, and silently stopped matching the moment a row
// gained a grant of its own — a hook tenant would come back from t26 with the Laya alias removed
// from its key, and the decision leg would dial the engine past metering, budget and trace.
// So: the script reads the list from the control plane, and the jq spelling stays gone.
test('t26 reads the LiteLLM allow-list from litellmModelList instead of re-spelling it', () => {
  const script = readFileSync(T26, 'utf8');
  assert.match(script, /LMODELS=\$\(lm_models "\$CATALOG"\)/);
  assert.match(script, /litellmModelList\(JSON\.parse\(catalog\)\)/);
  assert.equal(/^LMODELS=\$\(jq/m.test(script), false, 'LMODELS is spelled in jq again — the alias grant will drift');
});

// The same class of drift, in the database path. `flexprice-postgresql` is the compat psql CLIENT
// SHELL (container `psql`, PGHOST -> the server) that scripts/setup/s03-litellm.sh creates, and it is
// the first thing an operator scales to 0 when the node runs short — it costs 1Gi and stores nothing.
// Nine scripts exec'd it by pod name, so one scale-down broke the whole t* family at once. They now
// source _fleetdb.sh, which resolves the server by container name; this test keeps a new script from
// reaching for the alias again.
test('no fixes script execs the compat psql shell by pod name', () => {
  const dir = join(import.meta.dirname, '../../../scripts/fixes');
  const offenders = readdirSync(dir)
    .filter((f) => f.endsWith('.sh') && f !== '_fleetdb.sh')
    .filter((f) => /exec[^\n]*flexprice-postgresql-0/.test(readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(offenders, [], `${offenders.join(', ')} name the alias pod — source _fleetdb.sh and use "$PGPOD"`);
});

test('_fleetdb.sh resolves the server, not the psql client shell', () => {
  const helper = readFileSync(join(import.meta.dirname, '../../../scripts/fixes/_fleetdb.sh'), 'utf8');
  // The container-name filter is the whole point: both pods carry component=postgres.
  assert.match(helper, /index\("psql"\) \| not/);
  assert.match(helper, /pg_isready -U flexprice/);
  // The password goes to psql through the pod's env, never argv.
  assert.match(helper, /env PGPASSWORD="\$PGPW"/);
});
