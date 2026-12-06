import assert from 'node:assert/strict';
import test from 'node:test';

const { formatChoiceAction, parseChoiceAction } = await import('./demo-choice-router.mjs');

const KNOWN_IDS = ['arcade-runner', 'snake-neon', 'puzzle-blocks', 'breakout-classic', 'anything-else'];

test('format → parse round-trips every shaped id', () => {
  for (const id of KNOWN_IDS) {
    const text = formatChoiceAction(id);
    assert.equal(parseChoiceAction(text).choiceId, id);
  }
});

test('the emitted contract is byte-exact (the server-side message twin)', () => {
  assert.equal(
    formatChoiceAction('Snake-Neon '),
    '[a2ui-action] tool=render_choices event=choice_submit context={"choice":"snake-neon"}',
  );
});

test('malformed text parses to null and falls through to normal routing', () => {
  for (const text of [
    '',
    null,
    undefined,
    'hello',
    '[a2ui-action] tool=other event=choice_submit context={"choice":"snake-neon"}',
    '[a2ui-action] tool=render_choices event=other_submit context={"choice":"snake-neon"}',
    '[a2ui-action] tool=render_choices event=choice_submit context={"choice":"snake-neon"} extra',
    '[a2ui-action] tool=render_choices event=choice_submit context={choice:snake-neon}',
    '[a2ui-action] tool=render_choices event=choice_submit context={"choice":"Snake Neon"}',
    '[a2ui-action] tool=render_choices event=choice_submit context={"choice":""}',
    'please [a2ui-action] tool=render_choices event=choice_submit context={"choice":"snake-neon"}',
    '```js\n[a2ui-action] tool=render_choices event=choice_submit context={"choice":"snake-neon"}\n```',
  ]) {
    assert.equal(parseChoiceAction(text), null, `must not parse: ${String(text).slice(0, 50)}`);
  }
});

test('leading/trailing whitespace is tolerated (one deterministic message, not prose)', () => {
  const text = formatChoiceAction('puzzle-blocks');
  assert.equal(parseChoiceAction(`  \n${text}\n  `).choiceId, 'puzzle-blocks');
});
