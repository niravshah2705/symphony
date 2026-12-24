// The decision hook, end to end at the two places it can silently break: the values
// document (tenant-values.ts) and the chart that turns it into `spec.tools[].subAgent`
// (deploy/charts/kagent-tenant). Neither half is typechecked against the other — the row's
// `decisionHook` flag, the specialist template it implies, and the binding's templateRef are
// three spellings of one intent, and a mismatch renders an AgentTemplate whose delegation
// points at an object nothing created.
//
// helm is not a node dependency; when the binary is absent the render tests skip and the
// values-document assertions still run, exactly as in chart-hitl.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The catalog is read from the environment when config.ts is imported, so it is set before
// the dynamic import below. Two hook rows (one kagent-engine, one qoder BYO) and one plain
// row: the plain row is the control that proves an unrelated template renders unchanged.
process.env.FLEET_MODELS = JSON.stringify([
  { id: 'mock', label: 'Mock GPT', model: 'mock-gpt', default: true },
  { id: 'decider', label: 'Decision row (kagent engine)', model: 'mock-gpt', decisionHook: true },
  {
    id: 'qoder-decision',
    label: 'Qwen3.8 Flash + Laya decision hook',
    model: 'qwen3.8-flash',
    runtime: 'qoder',
    decisionHook: true,
  },
]);
// A byo row survives the render filter only when its image is pinned; without this the
// qoder-decision row is dropped and the byo-parented half of the hook goes untested.
process.env.QODER_RUNTIME_IMAGE = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'b'.repeat(64)}`;

const { renderTenantValues } = await import('../src/tools/render-tenant-values.ts');
const { DECISION_MCP, DECISION_SUBAGENT_NAME, A2UI_TOOLS_MCP, MARKITDOWN_MCP, WEBFETCH_MCP } = await import(
  '@fleet-local/shared'
);
const { litellmModelList } = await import('../src/onboarding/names.ts');
const { parseModelCatalog } = await import('@fleet-local/shared');

const UUID = '6c1a2b3d-4e5f-4a6b-8c9d-001122334455';
const TOKEN = '6c1a2b3d';
const NAMESPACE = 'tenant-common';
const CHART = join(import.meta.dirname, '../../../deploy/charts/kagent-tenant');

function helmAvailable(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function docsFor(request: Parameters<typeof renderTenantValues>[0]): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-chart-decision-'));
  try {
    const file = join(dir, 'values.json');
    writeFileSync(file, JSON.stringify(renderTenantValues(request)));
    const out = execFileSync('helm', ['template', 'decision-test', CHART, '-n', NAMESPACE, '-f', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const docs = new Map<string, string>();
    for (const doc of out.split('\n---\n')) {
      const name = /^metadata:\n\s+name:\s*(\S+)\s*$/m.exec(doc)?.[1];
      if (name) docs.set(name, doc);
    }
    return docs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// One helm render of an arbitrary values document, so the refusals are asserted too. helm
// reports a template `fail` on stderr and exits non-zero.
function helmError(values: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-chart-decision-err-'));
  try {
    const file = join(dir, 'values.json');
    writeFileSync(file, JSON.stringify(values));
    execFileSync('helm', ['template', 'decision-test', CHART, '-n', NAMESPACE, '-f', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    return `${e.stderr ?? ''}\n${e.message}`;
  }
  throw new Error('the chart rendered a document it was expected to refuse');
}

const base = { orgId: UUID, orgSlug: UUID, projectId: 'proj-1' } as const;
const hasHelm = helmAvailable();
const docs = hasHelm ? docsFor(base) : new Map<string, string>();
const doc = (name: string): string => {
  const rendered = docs.get(name);
  assert.ok(rendered, `no rendered object named ${name}: ${[...docs.keys()].join(', ')}`);
  return rendered;
};

// The `tools:` sequence of an AgentTemplate, up to its next sibling key.
function toolsBlock(text: string): string {
  const head = '  tools:\n';
  const at = text.indexOf(head);
  assert.notEqual(at, -1, `no tools block in:\n${text}`);
  return text.slice(at + head.length).split(/\n(?= {2}\S)/)[0];
}

// ---------------------------------------------------------------- the values document

test('a hook row adds exactly three objects and nothing else', () => {
  const values = renderTenantValues(base) as unknown as {
    mcp: { name: string; url: string }[];
    templates: { name: string; modelConfig?: string; mcp: unknown[]; subAgents?: { name: string; template: string; description?: string }[] }[];
    agents: { name: string; template: string }[];
  };
  // One RemoteMCPServer for the whole tenant, not one per hook row: the server is
  // platform-wide, so the CR count tracks the feature, not the catalog.
  assert.deepEqual(values.mcp.filter((m) => m.name === DECISION_MCP.name), [DECISION_MCP]);
  assert.equal(DECISION_MCP.url, 'http://decision-mcp.kagent.svc.cluster.local:8000/mcp');

  // The delegated template exists once, and is not an Agent — a subAgent binding compiles
  // the template into its PARENT's runtime, so an extra Agent would stand up a second
  // WorkerPool subscription for an agent nobody addresses.
  const specialist = values.templates.filter((t) => t.name === DECISION_SUBAGENT_NAME);
  assert.equal(specialist.length, 1, 'exactly one decision-specialist template');
  assert.equal(specialist[0]!.modelConfig, undefined, 'the subagent owns no ModelConfig');
  assert.deepEqual(specialist[0]!.mcp, [DECISION_MCP.name]);
  assert.equal(
    values.agents.some((a) => a.template === DECISION_SUBAGENT_NAME),
    false,
    'the specialist must not be bound to an Agent of its own',
  );

  // Both hook rows delegate; the plain row does not.
  for (const row of ['decider-coding', 'qoder-decision-coding']) {
    const template = values.templates.find((t) => t.name === row)!;
    assert.equal(template.subAgents?.length, 1, `${row} must delegate once`);
    assert.equal(template.subAgents![0]!.template, DECISION_SUBAGENT_NAME);
    assert.ok(template.subAgents![0]!.description, 'the CRD requires a routing description');
  }
  assert.equal(values.templates.find((t) => t.name === 'mock-coding')!.subAgents, undefined);
});

test('a tenant with no hook row renders none of it', () => {
  // agent_ids is a RESTRICTION, so an org that did not select the row must not gain a
  // delegation, a subagent template, or the decision RemoteMCPServer.
  const values = renderTenantValues({ ...base, agentIds: ['mock'] }) as unknown as {
    mcp: { name: string }[];
    templates: { subAgents?: unknown[]; mcp: unknown[] }[];
  };
  assert.equal(values.mcp.some((m) => m.name === DECISION_MCP.name), false);
  assert.equal(values.templates.some((t) => t.subAgents), false);
  // The always-on-without-a-plugin-override set. The comment this line used to carry
  // ("webfetch + a2ui-tools only — the platform MCP set before the hook existed") is now
  // false twice over: markitdown joins it, and membership in mcp[] no longer implies a
  // template binding — markitdown is registered here and bound nowhere.
  assert.deepEqual(
    values.mcp.map((m) => m.name),
    [WEBFETCH_MCP.name, A2UI_TOOLS_MCP.name, MARKITDOWN_MCP.name],
  );
});

test('the decision alias is granted on the tenant key only when the hook is on', () => {
  // Keeping the model behind LiteLLM is worth nothing if the org's virtual key cannot name
  // it: the caller would dial Laya's in-cluster URL and lose metering, budget and trace.
  const hook = [{ model: 'qwen3.8-flash', decisionHook: true }];
  assert.ok(litellmModelList(hook).includes('laya-decision'));
  // And never for an unrelated tenant, where the proxy has no reason to grant it.
  assert.equal(litellmModelList([{ model: 'qwen3.8-flash' }]).includes('laya-decision'), false);
  // Deduped: the hook row's own model may itself be the alias.
  assert.equal(litellmModelList([{ model: 'laya-decision', decisionHook: true }]).filter((m) => m === 'laya-decision').length, 1);
});

test('a non-boolean decisionHook is refused at catalog parse', () => {
  // The render reads `=== true`, so a stray string would otherwise be a row that claims the
  // hook and silently gets none.
  assert.throws(() => parseModelCatalog(JSON.stringify([{ id: 'a', label: 'A', model: 'm', decisionHook: 'yes' }])), /decisionHook must be a boolean/);
  assert.equal(parseModelCatalog(JSON.stringify([{ id: 'a', label: 'A', model: 'm', decisionHook: true }]))[0]!.decisionHook, true);
});

test('the deployed catalog carries the hook row as parseable JSON', () => {
  // cm/fleet-bff-config spells FLEET_MODELS as a YAML folded scalar, so a '#' comment written
  // inside the value is not a comment — it is text inside the JSON, and the control plane then
  // fails to boot instead of reporting a bad catalog. Reading the shipped file (rather than the
  // env var this test sets above) is what keeps an explanatory comment from landing there.
  const lines = readFileSync(join(import.meta.dirname, '../../../deploy/bff/configmap.yaml'), 'utf8').split('\n');
  const key = lines.findIndex((l) => l.trim() === 'FLEET_MODELS: >-');
  assert.notEqual(key, -1, 'FLEET_MODELS is no longer a folded scalar in the ConfigMap');
  const value: string[] = [];
  for (let i = key + 1; i < lines.length && /^ {4,}\S/.test(lines[i]); i += 1) value.push(lines[i].trim());
  const rows = parseModelCatalog(value.join(' '));
  const hook = rows.find((row) => row.id === 'qoder-decision');
  assert.equal(hook?.decisionHook, true, `qoder-decision row missing or unhooked: ${rows.map((r) => r.id).join(',')}`);
  assert.equal(hook?.runtime, 'qoder');
});

// ---------------------------------------------------------------- the chart render

test('the chart turns the delegation into one spec.tools[].subAgent binding', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  const block = toolsBlock(doc(`template-decider-coding-${TOKEN}`));
  // The binding is a sibling of `mcp` under the same `tools:` list, with exactly the three
  // fields the CRD requires — a key the CRD does not know here is dropped in silence.
  assert.match(
    block,
    new RegExp(
      String.raw`^ {4}- subAgent:\n {8}description: \S[\s\S]*? {8}name: ${DECISION_SUBAGENT_NAME}\n {8}templateRef:\n {10}name: template-${DECISION_SUBAGENT_NAME}-${TOKEN}$`,
      'm',
    ),
    `unexpected subAgent binding:\n${block}`,
  );
  // The subagent's own template exists, is bound to the decision server, and carries no
  // ModelConfig of its own.
  const specialist = doc(`template-${DECISION_SUBAGENT_NAME}-${TOKEN}`);
  assert.match(specialist, /name: mcp-decision-\S+/);
  assert.equal(/^ {2}modelConfig:/m.test(specialist), false);
  assert.equal(specialist.includes('subAgent'), false, 'the specialist must not delegate further');
});

test('the decision RemoteMCPServer resolves to the cluster service', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  const server = doc(`mcp-decision-${TOKEN}`);
  assert.match(server, /kind: RemoteMCPServer/);
  // The FQDN, not the short name: the server runs in ns kagent and this CR is dialed by an
  // actor whose resolver appends no search domain.
  assert.match(server, /url: "http:\/\/decision-mcp\.kagent\.svc\.cluster\.local:8000\/mcp"/);
  assert.match(server, /protocol: STREAMABLE_HTTP/);
});

test('the byo-parented row delegates to the same tenant template', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  // The qoder row is the one the fleet actually runs a decision turn on, and its harness is
  // the byo one — so this proves the binding survives a non-kagent parent.
  const block = toolsBlock(doc(`template-qoder-decision-coding-${TOKEN}`));
  assert.match(block, new RegExp(String.raw`templateRef:\n {10}name: template-${DECISION_SUBAGENT_NAME}-${TOKEN}`));
  // The Agent beside it is named after the ROW, which is what orgs.agent_ids selects and what
  // the harness probe dials.
  assert.ok(docs.has(`agent-qoder-decision-worker-${TOKEN}`));
});

test('an unhooked template renders no subAgent key at all', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  // Byte-identical to the render that predates the feature: the map entry is conditional,
  // and an empty `subAgents: []` would be a visible change in every existing tenant.
  assert.equal(doc(`template-mock-coding-${TOKEN}`).includes('subAgent'), false);
});

test('the chart refuses a delegation that names nothing, itself, or a ring', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  const values = renderTenantValues({ ...base, agentIds: ['decider'] }) as unknown as {
    templates: { name: string; subAgents?: unknown[] }[];
  };
  const withSubAgent = (entry: unknown) => {
    const copy = JSON.parse(JSON.stringify(values)) as typeof values;
    copy.templates.find((t) => t.name === 'decider-coding')!.subAgents = [entry];
    return copy;
  };
  // A typo is the ordinary mistake; the CRD would accept the object and the controller would
  // reconcile an Agent whose tool never appears.
  assert.match(helmError(withSubAgent({ name: 'x', description: 'd', template: 'no-such-row' })), /names no entry in templates/);
  assert.match(helmError(withSubAgent({ name: 'x', description: 'd', template: 'decider-coding' })), /delegates to itself/);
  // A ring is the same bug wearing a disguise: two templates that delegate to each other
  // compile into a tool that calls the tool that calls it, until the turn budget dies.
  assert.match(
    helmError(
      (() => {
        const copy = JSON.parse(JSON.stringify(values)) as typeof values;
        copy.templates.find((t) => t.name === 'decision-specialist')!.subAgents = [{ name: 'x', description: 'd', template: 'decider-coding' }];
        return copy;
      })(),
    ),
    /subAgents chain/,
  );
  // The CRD's own required fields, refused before apply so the message names the parent.
  assert.match(helmError(withSubAgent({ name: 'x', template: 'decision-specialist' })), /no description/);
  assert.match(helmError(withSubAgent({ description: 'd', template: 'decision-specialist' })), /no name/);
  assert.match(helmError(withSubAgent({ name: 'x', description: 'd' })), /no template/);
});
