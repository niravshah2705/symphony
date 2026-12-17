import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BYO_CATALOG_ENTRIES,
  BYO_RUNTIMES,
  DEFAULT_MODEL_CATALOG,
  DEEPAGENT_CATALOG_ENTRY,
  DEEPSEEK_CATALOG_ENTRY,
  DIGEST_PIN,
  GEMINI_CATALOG_ENTRY,
  OPENCODE_CATALOG_ENTRY,
  CLAUDE_HITL_CATALOG_ENTRY,
  HARNESS_RUNTIMES,
  HITL_MODES,
  HITL_CAPABLE_RUNTIMES,
  QODER_CATALOG_ENTRY,
  byoDialsTenantLitellm,
  isLiteLlmOpenRouterAlias,
  litellmKeyedRuntimes,
  parseModelCatalog,
  withByoCatalog,
  withClaudeHitlCatalog,
} from '../src/index.ts';

const digest = `ghcr.io/niravshah2705/symphony/qoder-runtime@sha256:${'3'.repeat(64)}`;
const images = { qoder: digest };

// The image is what an operator pins, so a digest built for one runtime must not be
// reused as another's in these fixtures: each row gets its own.
function imageFor(runtime: string): string {
  return `ghcr.io/niravshah2705/symphony/${runtime}-runtime@sha256:${'4'.repeat(64)}`;
}
const allImages = Object.fromEntries(BYO_RUNTIMES.map((r) => [r, imageFor(r)])) as Record<string, string>;

test('parseModelCatalog accepts the byo runtimes and keeps experimental', () => {
  const catalog = parseModelCatalog(
    JSON.stringify([
      { id: 'mock', label: 'Mock', model: 'mock-gpt', default: true },
      { id: 'qoder', label: 'Qoder', model: 'openrouter/qwen/qwen3.8-flash', runtime: 'qoder', experimental: true },
      { id: 'deepagent', label: 'DeepAgent', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', runtime: 'deepagent' },
      { id: 'deepseek', label: 'DeepSeek', model: 'openrouter/deepseek/deepseek-chat', runtime: 'deepseek' },
      { id: 'opencode', label: 'OpenCode', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', runtime: 'opencode' },
      { id: 'gemini', label: 'Gemini', model: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', runtime: 'gemini' },
    ]),
  );
  assert.equal(catalog[1]?.runtime, 'qoder');
  assert.equal(catalog[1]?.experimental, true);
  assert.equal(catalog[2]?.runtime, 'deepagent');
  assert.equal(catalog[3]?.runtime, 'deepseek');
  for (const [index, runtime] of (['opencode', 'gemini'] as const).entries()) {
    assert.equal(catalog[4 + index]?.runtime, runtime);
  }
});

test('parseModelCatalog rejects an unknown runtime, naming every one', () => {
  assert.throws(
    () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', runtime: 'not-a-runtime' }])),
    /runtime must be kagent\|claude\|codex\|qoder\|deepagent\|deepseek\|opencode\|gemini/,
  );
});

test('parseModelCatalog rejects a non-boolean experimental flag', () => {
  assert.throws(
    () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', experimental: 'yes' }])),
    /experimental must be a boolean/,
  );
});

// `surfaces` is the only signal that makes an a2ui row render a distinct system prompt; an
// invented value would silently fall through to the generic prompt, so reject it at config
// load. The one legal value is what the renderer branches on.
test('parseModelCatalog keeps surfaces:"a2ui" and rejects anything else', () => {
  assert.equal(
    parseModelCatalog(JSON.stringify([{ id: 'qoder-a2ui', label: 'A2UI', model: 'qwen3.8-flash', runtime: 'qoder', surfaces: 'a2ui' }]))[0]
      ?.surfaces,
    'a2ui',
  );
  for (const bad of ['mcp', 'A2UI', '', 'interactive']) {
    assert.throws(
      () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', surfaces: bad }])),
      /surfaces must be 'a2ui'/,
      `${JSON.stringify(bad)} is not a surfaces value`,
    );
  }
  // Absent is untouched: a plain row carries no surfaces claim.
  assert.equal(parseModelCatalog(JSON.stringify([{ id: 'mock', label: 'Mock', model: 'mock-gpt' }]))[0]?.surfaces, undefined);
});

// `hitl` is the difference between a card that promises the answer survives a reload and
// one that does not, so an invented mode must fail at config load rather than render a
// pause nobody can honour.
test('parseModelCatalog rejects a hitl mode the client cannot render', () => {
  assert.deepEqual([...HITL_MODES], ['durable', 'live']);
  for (const mode of ['always', 'DURABLE', 'true', '']) {
    assert.throws(
      () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', runtime: 'claude', hitl: mode }])),
      /hitl must be durable\|live/,
      `${JSON.stringify(mode)} is not a hitl mode`,
    );
  }
  for (const mode of HITL_MODES) {
    assert.equal(
      parseModelCatalog(
        JSON.stringify([{ id: 'x', label: 'X', model: 'm', runtime: HITL_CAPABLE_RUNTIMES[mode][0], hitl: mode }]),
      )[0]?.hitl,
      mode,
    );
  }
});

// The other half of "a pause nobody can honour": a row may only claim a mode its runtime's
// harness can produce. claude/codex journal a park, qoder holds one in the CLI process, and every
// other byo row runs --auto/yolo with nothing compiled into its bundle as an ask list — so a claim
// there is a picker label with no gate behind it.
test('parseModelCatalog holds hitl to the runtimes that pause that way', () => {
  assert.deepEqual(HITL_CAPABLE_RUNTIMES.durable, ['claude', 'codex']);
  assert.deepEqual(HITL_CAPABLE_RUNTIMES.live, ['qoder']);
  for (const mode of HITL_MODES) {
    const capable = HITL_CAPABLE_RUNTIMES[mode];
    for (const runtime of HARNESS_RUNTIMES) {
      const row = () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', runtime, hitl: mode }]));
      if (capable.includes(runtime)) assert.equal(row()[0]?.hitl, mode, `${runtime} can pause ${mode}, so its row keeps the claim`);
      else assert.throws(row, /cannot pause that way/, `${runtime} must not advertise a ${mode} pause it never makes`);
    }
    // Absent `runtime` is the kagent default, so it is refused the same way.
    assert.throws(
      () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', hitl: mode }])),
      /cannot pause that way/,
      `an unmarked row defaults to kagent and cannot pause ${mode}`,
    );
  }
});

// The harness name is stamped into an Agent's `spec.harnessRef`, and the chart's
// referential check is what catches a mismatch — after onboarding already mutated the
// tenant. Reject the shape here instead.
test('parseModelCatalog holds harness to a kubernetes object name', () => {
  for (const bad of ['Custom-Claude', 'custom_claude', '-claude', 'claude-', 'custom claude']) {
    assert.throws(
      () => parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', harness: bad }])),
      /harness must be a lowercase dashed name/,
      `${JSON.stringify(bad)} is not a harness name`,
    );
  }
  assert.equal(
    parseModelCatalog(JSON.stringify([{ id: 'x', label: 'X', model: 'm', harness: 'custom-claude' }]))[0]?.harness,
    'custom-claude',
  );
});

test('the shipped catalog carries no byo runtime by default', () => {
  for (const runtime of BYO_RUNTIMES) {
    assert.equal(
      DEFAULT_MODEL_CATALOG.some((m) => m.runtime === runtime),
      false,
      `${runtime} must not ship in the default catalog`,
    );
  }
  assert.equal(QODER_CATALOG_ENTRY.runtime, 'qoder');
  // Not experimental: the BYO canary passed, so the row is offered in the chat picker
  // and a new tenant's onboarding waits on its agent like every other runtime.
  assert.equal(QODER_CATALOG_ENTRY.experimental, undefined);
});

// A row loses `experimental` only when a turn settled through it in-cluster. qoder,
// deepagent and opencode have. deepseek has a second gate on the image rather than the
// turn — a build without the profile patch dials the provider route its profile ships
// with, never the tenant LiteLLM. The last four have a third gate: their published image
// predates an ADK config loader, so the harness cannot even boot from the bundle the
// controller hands it.
test('only proven rows are offered in the picker', () => {
  const proven = { qoder: QODER_CATALOG_ENTRY, deepagent: DEEPAGENT_CATALOG_ENTRY, opencode: OPENCODE_CATALOG_ENTRY };
  const gated = {
    deepseek: DEEPSEEK_CATALOG_ENTRY,
    gemini: GEMINI_CATALOG_ENTRY,
  };
  for (const [runtime, entry] of Object.entries(proven)) {
    assert.equal(entry.runtime, runtime);
    assert.equal(entry.experimental, undefined, `${runtime} must be offered once its canary passed`);
  }
  for (const [runtime, entry] of Object.entries(gated)) {
    assert.equal(entry.runtime, runtime);
    assert.equal(entry.experimental, true, `${runtime} must stay gated until a turn settles through it`);
  }
});

// The image, not the runtime, is what decides whether a row appears: a deployment
// without a digest pin must never render a harness nothing can pull.
test('withByoCatalog appends only the runtimes with an image', () => {
  const base = [...DEFAULT_MODEL_CATALOG];
  assert.equal(withByoCatalog(base, {}), base);
  const withQ = withByoCatalog(base, images);
  assert.equal(withQ.length, base.length + 1);
  assert.equal(withQ.at(-1)?.runtime, 'qoder');
  const withSome = withByoCatalog(base, {
    qoder: digest,
    deepagent: imageFor('deepagent'),
    opencode: imageFor('opencode'),
  });
  assert.deepEqual(withSome.slice(base.length).map((m) => m.runtime), ['qoder', 'deepagent', 'opencode']);
  const withAll = withByoCatalog(base, allImages);
  assert.deepEqual(withAll.slice(base.length).map((m) => m.runtime), [...BYO_RUNTIMES]);
  // Appending must not mutate the caller's array or the shared entries.
  assert.equal(base.length, 5);
  withAll.at(-1)!.label = 'mutated';
  assert.notEqual(DEEPAGENT_CATALOG_ENTRY.label, 'mutated');
  assert.notEqual(QODER_CATALOG_ENTRY.label, 'mutated');
});

// The append order is the byte-identical-values contract: two deployments with the
// same images must render the same document.
test('BYO_RUNTIMES and BYO_CATALOG_ENTRIES cover the same set, in order', () => {
  assert.deepEqual(Object.keys(BYO_CATALOG_ENTRIES), [...BYO_RUNTIMES]);
  for (const runtime of BYO_RUNTIMES) {
    assert.equal(BYO_CATALOG_ENTRIES[runtime].runtime, runtime);
  }
});

test('an explicit byo row in FLEET_MODELS wins over the appended one', () => {
  const custom = [{ id: 'qoder', label: 'My Qoder', model: 'openrouter/qwen/other', runtime: 'qoder' as const }];
  assert.deepEqual(withByoCatalog(custom, images), custom);
});

test('DIGEST_PIN accepts a manifest digest and refuses a tag', () => {
  assert.equal(DIGEST_PIN.test(digest), true);
  assert.equal(DIGEST_PIN.test('ghcr.io/niravshah2705/symphony/qoder-runtime:latest'), false);
  assert.equal(DIGEST_PIN.test('qoder-runtime@sha256:abc'), false);
});

// The selection list is Nemotron-byway-of-openrouter for every harness: qoder excepted,
// because that row dials Qoder's own endpoint with a Qoder-native id and its EgressPolicy
// grants no LiteLLM or openrouter.ai hop for an openrouter/* alias to travel over.
const NEMOTRON = 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';

test('every harness but qoder offers a Nemotron row', () => {
  const catalog = withByoCatalog([...DEFAULT_MODEL_CATALOG], allImages);
  for (const runtime of ['kagent', 'claude', 'codex', 'deepagent', 'deepseek', 'opencode', 'gemini'] as const) {
    assert.ok(
      catalog.some((m) => (m.runtime ?? 'kagent') === runtime && m.model === NEMOTRON),
      `no ${NEMOTRON} row for the ${runtime} harness`,
    );
  }
  assert.notEqual(QODER_CATALOG_ENTRY.model, NEMOTRON);
});

// This is what the renderer uses to decide whether a BYO agent needs the litellm
// EgressPolicy at all: an agent whose harness dials a vendor cloud must not be granted a
// in-cluster key, and one that dials LiteLLM must not be left without it.
test('only qoder dials a vendor cloud instead of the tenant LiteLLM', () => {
  assert.equal(byoDialsTenantLitellm('qoder'), false);
  for (const runtime of BYO_RUNTIMES.filter((r) => r !== 'qoder')) {
    assert.equal(byoDialsTenantLitellm(runtime), true, `${runtime} must route through the tenant LiteLLM`);
  }
});

// The claim the qoder row makes about itself: it parks a question for a person, and only for as
// long as the actor holds the CLI process that asked. A durable claim here would promise a resume
// the harness has no journal to answer.
test('the qoder row promises a live pause', () => {
  assert.equal(QODER_CATALOG_ENTRY.hitl, 'live');
  assert.ok(HITL_CAPABLE_RUNTIMES.live.includes(QODER_CATALOG_ENTRY.runtime));
  assert.ok(!HITL_CAPABLE_RUNTIMES.durable.includes('qoder'));
});

// The row that asks and remembers asking. It needs no image gate: `runtime: 'claude'`
// binds the Harness the renderer emits for the row itself, and that harness is the one the
// installed kagent runs — it carries the pending-turn journal, and its Claude CLI equals the
// `expected_claude_version` the controller puts in the bootstrap.
test('withClaudeHitlCatalog appends the approvals row bound to the release claude harness', () => {
  const base = [...DEFAULT_MODEL_CATALOG];

  assert.equal(withClaudeHitlCatalog(base).length, base.length + 1);
  const appended = withClaudeHitlCatalog(base).at(-1)!;
  assert.equal(appended.id, CLAUDE_HITL_CATALOG_ENTRY.id);
  assert.equal(appended.hitl, 'durable');
  assert.equal(appended.runtime, 'claude');
  // No `harness`: naming `custom-claude` would bind a Harness that only exists when an
  // operator pins an image whose CLI matches the cluster's kagent — a stricter requirement
  // than the row has any right to make.
  assert.equal(appended.harness, undefined);
  // Idempotent, and non-mutating in both directions — the caller keeps its array and the
  // shared const keeps its label.
  const twice = withClaudeHitlCatalog(withClaudeHitlCatalog(base));
  assert.equal(twice.filter((m) => m.id === CLAUDE_HITL_CATALOG_ENTRY.id).length, 1);
  assert.equal(base.length, 5);
  twice.at(-1)!.label = 'mutated';
  assert.notEqual(CLAUDE_HITL_CATALOG_ENTRY.label, 'mutated');
  // An explicit FLEET_MODELS row wins, so an operator can relabel it, retire it, or move it
  // onto custom-claude.
  const custom = [{ id: 'claude-hitl', label: 'My approvals row', model: 'claude-opus-4', runtime: 'claude' as const }];
  assert.deepEqual(withClaudeHitlCatalog(custom), custom);
});

test('the openrouter alias test holds on every catalog row', () => {
  assert.equal(isLiteLlmOpenRouterAlias('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free'), true);
  // Not an alias: nothing to prefix, so a BYO render leaves a bare id exactly as it was.
  assert.equal(isLiteLlmOpenRouterAlias('claude-sonnet-4'), false);
  assert.equal(isLiteLlmOpenRouterAlias('mock-gpt'), false);
  assert.equal(isLiteLlmOpenRouterAlias('gpt-4o'), false);
  // The prefix alone routes nothing; naming it an alias would prefix an empty model id.
  assert.equal(isLiteLlmOpenRouterAlias('openrouter/'), false);
  assert.equal(isLiteLlmOpenRouterAlias('openrouter'), false);
});

// The per-runtime LiteLLM key set (steps/key.ts mints one key per element, metadata
// fleet_harness = the element). The contract is what fleet_identity.py resolves as
// `harness`, so the exclusions are load-bearing: qoder never dials LiteLLM, and a row
// with no runtime is the kagent translation — not a second name for the same key.
test('litellmKeyedRuntimes is the catalog runtime set minus qoder, in HARNESS_RUNTIMES order', () => {
  const all = withByoCatalog(DEFAULT_MODEL_CATALOG, {
    qoder: digest,
    deepagent: digest,
    deepseek: digest,
    opencode: digest,
    gemini: digest,
  });
  assert.deepEqual(litellmKeyedRuntimes(all), ['kagent', 'claude', 'codex', 'deepagent', 'deepseek', 'opencode', 'gemini']);
  assert.equal(litellmKeyedRuntimes(all).includes('qoder'), false);
  // Default catalog (no BYO rows): the key family is exactly what those rows translate to.
  assert.deepEqual(litellmKeyedRuntimes(DEFAULT_MODEL_CATALOG), ['kagent', 'claude', 'codex']);
  // Rows sharing a runtime (or omitting it) collapse to one key.
  assert.deepEqual(litellmKeyedRuntimes([{ id: 'a' }, { id: 'b', runtime: 'kagent' }, { id: 'c', runtime: 'opencode' }]), ['kagent', 'opencode']);
  assert.deepEqual(litellmKeyedRuntimes([]), []);
  for (const r of litellmKeyedRuntimes(all)) {
    assert.ok(HARNESS_RUNTIMES.includes(r));
  }
});
