'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const choices = require('./demo-choices.js');
const defaults = require('../workflow-defaults.js');

test('every listed id resolves to itself, with a fixed deterministic prompt', () => {
  for (const choice of choices.GAMES_CHOICES) {
    const resolved = choices.resolveDemoChoice(choice.id);
    assert.equal(resolved.id, choice.id);
    assert.equal(resolved.prompt, choice.prompt);
    assert.equal(choices.resolveDemoChoice(choice.id.toUpperCase()).id, choice.id, 'lookup is case-folded');
    assert.equal(choices.resolveDemoChoice(`  ${choice.id}  `).id, choice.id, 'lookup is trimmed');
  }
});

test('unknown, empty, and non-string ids resolve to the default choice — never a throw', () => {
  for (const value of ['no-such-game', '', '   ', null, undefined, 42, {}, '<script>']) {
    assert.equal(choices.resolveDemoChoice(value).id, choices.DEFAULT_CHOICE_ID);
  }
});

test('the table and GAMES_SYSTEM_PROMPT name the same slugs (the one contract)', () => {
  assert.equal(choices.GAMES_CHOICES.length, 4);
  const ids = choices.GAMES_CHOICES.map((c) => c.id);
  assert.deepEqual(new Set(ids).size, ids.length, 'choice ids must be unique');
  for (const id of ids) {
    assert.ok(defaults.GAMES_SYSTEM_PROMPT.includes(id), `prompt is missing slug ${id}`);
    const choice = choices.GAMES_CHOICES.find((c) => c.id === id);
    assert.ok(choice.prompt.includes(`games/${id}`), `prompt for ${id} must fix its own directory`);
    assert.ok(choice.label && choice.description);
  }
});

test('no prompt or label carries angle brackets or newlines (plainText-safe claims)', () => {
  for (const choice of choices.GAMES_CHOICES) {
    for (const field of [choice.id, choice.label, choice.description, choice.prompt]) {
      assert.equal(/<|>/.test(field), false, `angle brackets in: ${field.slice(0, 40)}`);
      assert.equal(/[\r\n]/.test(field), false);
    }
  }
});

test('the demo attribution constants match the run route contract', () => {
  assert.equal(choices.DEMO_ORG_ID, 'demo');
  assert.equal(choices.DEMO_PROJECT_ID, 'games-demo');
});
