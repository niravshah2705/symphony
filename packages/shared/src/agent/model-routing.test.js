'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { providerForRole } = require('./llm');
const { PlanSchema, normalizeTshirtSize } = require('./schema');

/* ----------------------------- providerForRole ------------------------- */

test('providerForRole: global role uses the hosted slot (llmProvider)', () => {
  assert.strictEqual(providerForRole({ llmProvider: 'claude', byomProvider: 'huggingface' }, 'global'), 'claude');
});

test('providerForRole: byom role uses the BYoM slot (byomProvider)', () => {
  assert.strictEqual(providerForRole({ llmProvider: 'claude', byomProvider: 'huggingface' }, 'byom'), 'huggingface');
});

test('providerForRole: the retired "local" role alias resolves the hosted slot', () => {
  // The local providers were removed; "local" is no longer a role key, so it
  // degrades to the hosted slot instead of a silent local default.
  assert.strictEqual(providerForRole({ llmProvider: 'claude', byomProvider: 'huggingface' }, 'local'), 'claude');
});

test('providerForRole: default role is global', () => {
  assert.strictEqual(providerForRole({ llmProvider: 'codex', byomProvider: 'huggingface' }), 'codex');
});

test('providerForRole: byom falls back to global, then fails closed', () => {
  assert.strictEqual(providerForRole({ llmProvider: 'codex' }, 'byom'), 'codex');
  assert.strictEqual(providerForRole({}, 'byom'), '', 'no implicit local default — the not-configured path');
});

test('providerForRole: purpose roles read their own provider slot', () => {
  const settings = {
    llmProvider: 'claude',
    thinkingLlmProvider: 'codex',
    executionLlmProvider: 'huggingface',
    testingLlmProvider: 'qoder',
    deploymentLlmProvider: 'claude',
  };
  assert.strictEqual(providerForRole(settings, 'thinking'), 'codex');
  assert.strictEqual(providerForRole(settings, 'execution'), 'huggingface');
  assert.strictEqual(providerForRole(settings, 'testing'), 'qoder');
  assert.strictEqual(providerForRole(settings, 'deployment'), 'claude');
});

test('providerForRole: purpose roles fall back to the hosted slot, then fail closed', () => {
  assert.strictEqual(providerForRole({ llmProvider: 'claude' }, 'thinking'), 'claude');
  assert.strictEqual(providerForRole({ llmProvider: 'codex' }, 'execution'), 'codex');
  assert.strictEqual(providerForRole({}, 'testing'), '');
  assert.strictEqual(providerForRole({}, 'deployment'), '');
});

/* --------------------------- schema: tshirtSize ------------------------- */

function planWith(issue) {
  return PlanSchema.parse({
    description: 'a valid design overview',
    milestones: [{ name: 'M1', startDate: '2026-01-01', targetDate: '2026-02-01', issues: [issue] }],
  });
}

test('PlanSchema: a missing tshirtSize defaults to M', () => {
  const plan = planWith({ title: 'Build the thing' });
  assert.strictEqual(plan.milestones[0].issues[0].tshirtSize, 'M');
});

test('PlanSchema: keeps a messy tshirtSize (clamped later at write time)', () => {
  const plan = planWith({ title: 'Build the thing', tshirtSize: ' xs ' });
  assert.strictEqual(plan.milestones[0].issues[0].tshirtSize, ' xs ');
});

test('normalizeTshirtSize: trims/uppercases valid sizes and defaults unknown to M', () => {
  assert.strictEqual(normalizeTshirtSize(' xs '), 'XS');
  assert.strictEqual(normalizeTshirtSize('L'), 'L');
  assert.strictEqual(normalizeTshirtSize('HUGE'), 'M');
  assert.strictEqual(normalizeTshirtSize(''), 'M');
  assert.strictEqual(normalizeTshirtSize(undefined), 'M');
});
