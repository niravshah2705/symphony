// The values document is half the contract; the chart is the other half. `hitl` reaches a
// Harness through `spec.tools[].mcp.requireApproval` on the AgentTemplate (the only ask
// mechanism the claude adapter has: go/adk/pkg/mcp/registry.go reads it into
// tool.WithConfirmation), and nothing between the two is typechecked. So render the real
// chart and read what a controller would see.
//
// helm is not a node dependency, and no test here has run it before: the check is skipped
// rather than faked when the binary is absent, exactly as the cluster-only branches of
// offboarding.test.ts are left to in-cluster verification.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Same reason as render-tenant-values.test.ts: config.ts reads its catalog and image pins
// from the environment at import time.
process.env.FLEET_MODELS = JSON.stringify([
  { id: 'mock', label: 'Mock GPT', model: 'mock-gpt', default: true },
  { id: 'claudish', label: 'Claude runtime row', model: 'claude-sonnet', runtime: 'claude' },
  // The approvals row carries both halves of the seam: `hitl` is what turns the MCP binding
  // into a gated one, and `runtime: 'claude'` is what binds the Harness carrying the journal.
  { id: 'claude-hitl', label: 'Claude (approvals on)', model: 'claude-sonnet-4', runtime: 'claude', hitl: 'durable' },
]);
// The literal-credential ban lives on `type: byo` harnesses, so one has to render. Every
// assertion above uses excludeByo and is therefore untouched by this pin.
process.env.DEEPAGENT_RUNTIME_IMAGE = `ghcr.io/niravshah2705/symphony/deepagent-runtime@sha256:${'c'.repeat(64)}`;

const { renderTenantValues } = await import('../src/tools/render-tenant-values.ts');
const { EGRESS_KEY_PLACEHOLDER } = await import('../src/onboarding/tenant-values.ts');

const UUID = '60c90971-1a2b-4c3d-8e7f-001122334455';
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

// One document per rendered object, keyed by its metadata.name — the object names are what
// the tests below care about, and they are the tenant-suffixed ones the helper mints.
function render(): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-chart-hitl-'));
  try {
    const values = join(dir, 'values.json');
    writeFileSync(values, JSON.stringify(renderTenantValues({ orgId: UUID, orgSlug: UUID, projectId: 'proj-1', excludeByo: true })));
    const out = execFileSync('helm', ['template', 't34-test', CHART, '-n', NAMESPACE, '-f', values], {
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

// One helm render of an arbitrary values document, so a test can assert what the chart
// REFUSES, not only what it produces. helm reports a `fail` on stderr and exits non-zero.
function helmRender(values: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-chart-guard-'));
  try {
    const file = join(dir, 'values.json');
    writeFileSync(file, JSON.stringify(values));
    return execFileSync('helm', ['template', 't34-test', CHART, '-n', NAMESPACE, '-f', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const helmError = (values: unknown): string => {
  try {
    helmRender(values);
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    return `${e.stderr ?? ''}\n${e.message}`;
  }
  throw new Error('the chart rendered a document it was expected to refuse');
};

// The `tools:` sequence of an AgentTemplate: every line after it until the next sibling
// key, which is where a `- mcp:` binding lives.
function toolsBlock(doc: string): string {
  const head = '  tools:\n';
  const at = doc.indexOf(head);
  assert.notEqual(at, -1, `no tools block in:\n${doc}`);
  return doc.slice(at + head.length).split(/\n(?= {2}\S)/)[0];
}

const hasHelm = helmAvailable();
const docs = hasHelm ? render() : new Map<string, string>();
const doc = (name: string): string => {
  const rendered = docs.get(name);
  assert.ok(rendered, `no rendered object named ${name}: ${[...docs.keys()].join(', ')}`);
  return rendered;
};

test('the chart renders requireApproval beside the server binding, only for the gated row', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  // The approval row: a sibling of `server`, not a value inside it — a key the CRD does not
  // know under `server` is dropped, and the run would then ask nothing at all.
  assert.match(
    toolsBlock(doc('template-claude-hitl-coding-60c90971')),
    /^ {4}- mcp:\n {8}requireApproval: true\n {8}server:\n {10}kind: RemoteMCPServer\n {10}name: mcp-webfetch-60c90971/m,
  );
  // And the ordinary rows keep the plain binding, so an un-gated tenant renders what it
  // rendered before this row existed.
  for (const name of ['template-mock-coding-60c90971', 'template-claudish-coding-60c90971']) {
    assert.equal(toolsBlock(doc(name)).includes('requireApproval'), false, `${name} must not gate its tools`);
  }
});

// The row implies its Harness from `runtime` rather than naming one, and the chart is what
// proves the name resolves: _helpers.tpl's referential check fails the render when an
// Agent binds a Harness the values do not carry.
test('the approvals Agent binds the release claude harness that carries the journal', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  const agent = doc('agent-claude-hitl-worker-60c90971');
  // Not `harness-custom-claude`: that Harness only exists when an operator pins a
  // claude-runtime image whose CLI equals the kagent controller's `expected_claude_version`.
  assert.match(agent, /harnessRef:\n\s+name: harness-claude-60c90971\b/);
  // The Agent is what carries the harnessRef; the template it points at is where the
  // gating lives. Both halves must name the same tenant objects for the pause to exist.
  assert.match(agent, /template:\n\s+ref:\n\s+name: template-claude-hitl-coding-60c90971\b/);
  assert.ok(docs.has('harness-claude-60c90971'), 'the claude Harness must exist for that ref');
});

// The ban list is the chart's only defence against a credential that outlives the request:
// Harness spec.env has no valueFrom, so a literal value lands in the release itself, where
// `helm get values`, `kubectl get harness -o yaml` and every Actor snapshot of that Harness can
// read it. The inert placeholder is what the renderer legitimately writes, so both halves are
// asserted: a BYOK tenant's key lives in LiteLLM's credential store, and nothing may move it here.
test('a literal vendor key on a byo Harness is refused, the placeholder is not', { skip: hasHelm ? false : 'helm binary not installed' }, () => {
  const withEnv = (value: string) => {
    const values = renderTenantValues({ orgId: UUID, orgSlug: UUID, projectId: 'proj-1' }) as unknown as {
      harnesses: { name: string; type: string; env?: { name: string; value: string }[] }[];
    };
    const deepagent = values.harnesses.find((h) => h.name === 'deepagent')!;
    assert.equal(deepagent.type, 'byo', 'the ban list guards the Harness shape that carries credential env');
    deepagent.env = [...(deepagent.env ?? []), { name: 'OPENROUTER_API_KEY', value }];
    return values;
  };
  assert.ok(helmRender(withEnv(EGRESS_KEY_PLACEHOLDER)).includes('kind: Harness'), 'the placeholder renders');
  const refused = helmError(withEnv('sk-or-v1-a-literal-key-not-a-real-one'));
  assert.match(refused, /OPENROUTER_API_KEY/);
  assert.match(refused, /apiKeySecret/, 'the refusal names the place the key belongs instead');
});
