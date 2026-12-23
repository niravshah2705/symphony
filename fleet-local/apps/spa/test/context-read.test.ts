import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { traceRef } from '../src/copilot/context/report.ts';

/**
 * The panel's structural promises, checked against the source.
 *
 * Three of the panel's requirements are properties of how the code is arranged, not of any one
 * computation, and a unit test on a pure function cannot see them: the Added→Cache toggle must not
 * cause a request; a trace figure must not be mixed with the model catalog's window; the deep link
 * into the Langfuse console must not exist while the console is unexposed. The app has no DOM test
 * runner (and `node --test` cannot strip JSX), so these are asserted as source invariants — the same
 * way `token-credit-naming.test.ts` and `langfuse-cloud.test.js` hold their rules elsewhere in the
 * repo. They fail on a refactor that breaks the promise, which is the point; they are not a rewrite
 * of the arithmetic, which lives in `layout.test.ts` and `report.test.ts`.
 */

const contextDir = new URL('../src/copilot/context/', import.meta.url);
const spa = (relative: string) => readFileSync(fileURLToPath(new URL(`../src/${relative}`, import.meta.url)), 'utf8');
const controlPlane = (relative: string) => readFileSync(fileURLToPath(new URL(`../../control-plane/${relative}`, import.meta.url)), 'utf8');

/** Every module in the panel's own directory, source only. */
function contextSources(): { name: string; text: string }[] {
  return readdirSync(contextDir)
    .filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
    .map((f) => ({ name: f, text: readFileSync(fileURLToPath(new URL(f, contextDir)), 'utf8') }));
}

/**
 * The file without its comments.
 *
 * These guards are about what the code does, and the panel's own doc comments are full of the things
 * they forbid elsewhere: `Treemap.tsx` quotes `#1e5eff` to explain a contrast ratio, and `TurnBars.tsx`
 * names `useContextReport` to say it must not reach it. Scanning prose would make the first commit that
 * explains itself red, which is how source guards earn a `// eslint-disable` and then lose their teeth.
 * The stripper is deliberately crude — these files hold no `//` inside a string.
 */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/* -------------------------------------------------- the toggle is arithmetic */

test('the read cannot see a chart mode, so switching one cannot refetch', () => {
  const read = codeOnly(spa('copilot/context/useContextReport.ts'));

  assert.equal(read.includes('layout'), false, 'the module that defines BarMode must stay out of the read');
  assert.equal(read.includes('BarMode'), false);
  assert.match(read, /from '\.\.\/\.\.\/api'/, 'the read is the only place the request is made');
  // The modes' own words, and the state a mode would need, are absent rather than merely unused.
  for (const word of ["'added'", "'total'", "'cache'", 'setMode']) {
    assert.equal(read.includes(word), false, `the read should not know about ${word}`);
  }
});

test('the mode lives in the chart, and the chart holds no request of its own', () => {
  const chart = codeOnly(spa('copilot/context/TurnBars.tsx'));

  assert.match(chart, /useState<BarMode>\(/, 'one component owns the toggle, so a repaint is a re-render');
  assert.match(chart, /barSeries\(/);
  for (const forbidden of ['useContextReport', 'from \'../../api\'', 'fetch(']) {
    assert.equal(chart.includes(forbidden), false, `the chart must not be able to refetch (${forbidden})`);
  }
});

/* ---------------------------------------------------- no second implementation */

test('a session with no per-turn rows gets a sentence, not a blank plot', () => {
  const chart = codeOnly(spa('copilot/context/TurnBars.tsx'));
  const branch = chart.indexOf('series.rows.length === 0');
  const empty = chart.match(/function NoTurns\([\s\S]*?\n\}/)?.[0] ?? '';

  assert.ok(branch > -1, 'the chart has to notice an empty series before it scales one');
  assert.ok(branch < chart.indexOf('<svg'), 'the branch must come before the plot is drawn');
  assert.ok(empty, 'the empty state is its own component, so it cannot inherit the plot by accident');
  assert.equal(empty.includes('<svg'), false, 'a 130px empty box reads as a run that did nothing');
  assert.equal(empty.includes('ModeToggle'), false, 'three modes over no rows are three ways to draw nothing');
  assert.match(empty, /NO_TURNS_SENTENCE/, 'the words come from the module that owns what the panel claims');
});

test('the panel ships no chart library and no colour literals', () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  assert.equal(deps.recharts, undefined, 'recharts is transitive, never declared: the charts are hand-rolled SVG');
  assert.equal(deps.d3, undefined);

  for (const { name, text } of contextSources().map((s) => ({ name: s.name, text: codeOnly(s.text) }))) {
    // A hex literal in the panel's code is a colour that ignores the dark block, and the embedded
    // mount has no host CSS to inherit it from. Every hue goes through a `--color-ctx-*` token.
    const hex = text.match(/#[0-9a-fA-F]{3,8}\b/g);
    assert.equal(hex, null, `${name} hard-codes ${hex?.join(', ')} instead of a token`);
    // `\b` matters: Tailwind's `color-mix(in srgb, …)` is a function name, not a colour literal.
    assert.equal(/\brgb\(/.test(text), false, `${name} should use a token, not an rgb()`);
  }
});

test('the panel has no fixed-position overlay, because it renders in a shadow root', () => {
  for (const { name, text } of contextSources().map((s) => ({ name: s.name, text: codeOnly(s.text) }))) {
    assert.equal(/position:\s*fixed/.test(text), false, `${name} sets position: fixed, which escapes the mount box and covers the host's chrome`);
    assert.equal(/[\s"']fixed[\s"':]/.test(text), false, `${name} uses a fixed utility class for the same reason`);
  }

  const rail = codeOnly(spa('copilot/chat/FleetChat.tsx'));
  assert.match(rail, /absolute inset-y-0 right-0/, 'below lg the inspector overlays the chat box, not the page');
  assert.match(rail, /lg:static/);
  assert.match(rail, /var\(--container-inspector\)/, 'the width comes from the theme, not a literal in the component');
});

/* ----------------------------------------------------- the dark console link */

test('the only anchor in the panel is the trace link, and it is conditional', () => {
  const panel = spa('copilot/context/ContextPanel.tsx');
  const anchors = panel.match(/<a\s/g) ?? [];

  assert.equal(anchors.length, 1, 'a second link would need the same reachability proof');
  assert.match(panel, /\{ref\.href \? \(/, 'rendered only when the console is actually exposed');
  assert.match(panel, /traceRef\(langfuseUi\(\)\)/, 'the decision reads the transport override, not a build-time guess');
  assert.equal(panel.includes('https://cloud.langfuse.com'), false, 'a cloud URL would be a dead link for a self-hosted deployment');
});

test('with no exposed console the trace id is a copy button, not a link', () => {
  const dark = traceRef('');
  assert.equal(dark.href, '');
  assert.match(dark.words, /copy/i, 'the fallback tells the reader what to do instead');
  const lit = traceRef('https://langfuse.example.com/');
  assert.match(lit.href, /^https:\/\/langfuse\.example\.com\/project/, 'a console that exists is linked, with the origin kept');
});

/* ------------------------------------------------ one window, from one place */

test('the panel is handed a thread, never a model or its window', () => {
  const mount = spa('copilot/chat/FleetChat.tsx');
  const element = mount.slice(mount.indexOf('<ContextPanel'), mount.indexOf('/>', mount.indexOf('<ContextPanel')));

  for (const forbidden of ['contextWindow', 'models', 'model=', 'usagePct']) {
    assert.equal(element.includes(forbidden), false, `${forbidden} would mix the catalog's window into a trace figure`);
  }
  assert.match(element, /threadId=\{ws\.threadId\}/);
  assert.match(element, /started=\{ws\.started\}/);

  // The props are the identity of the read, and nothing else: the panel's window comes from the trace.
  const block = spa('copilot/context/ContextPanel.tsx').match(/interface Props \{[\s\S]*?\n\}/)?.[0] ?? '';
  const declared = (block.match(/^\s{2}(\w+):/gm) ?? []).map((line) => line.trim().replace(':', ''));
  assert.deepEqual(declared, ['orgId', 'projectId', 'threadId', 'started', 'running', 'onClose']);
});

test('both workspace branches get the toggle, embedded and standalone', () => {
  const workspace = spa('copilot/Workspace.tsx');

  assert.equal((workspace.match(/onToggleContext=\{ws\.toggleContext\}/g) ?? []).length, 2, 'the embedded branch is a separate tree; a one-branch edit ships a header with no button');
  assert.equal((workspace.match(/contextOpen=\{ws\.contextOpen\}/g) ?? []).length, 2);
  const header = spa('copilot/SubHeader.tsx');
  assert.match(header, /aria-expanded=\{contextOpen\}/, 'the button states what it opens for a screen reader');
  assert.match(header, /data_usage/, 'the glyph is the context icon, not a generic panel');
});

/* ------------------------------------------------------- the wire, both ends */

test('the SPA builds the path the BFF registers', () => {
  const server = controlPlane('src/routes/agui.ts');
  const scope = /const SCOPE = '([^']+)'/.exec(server)?.[1];
  assert.ok(scope, 'the route scope should still be one literal');
  assert.match(server, /url: `\$\{SCOPE\}\/context`/);

  // The SPA has no import of the BFF, so a route that moves is a 404 in production and nothing else
  // failing. Deriving the client's expected string from the server's own scope literal closes that.
  const client = spa('api.ts');
  const expected = scope.replace(':orgId', '${orgId}').replace(':projectId', '${projectId}') + '/context?';
  assert.ok(client.includes('`' + expected), `api.ts must call ${expected}`);
  assert.match(client, /new URLSearchParams\(\{ threadId \}\)/);
  assert.match(server, /query\.threadId/, 'the BFF reads the parameter the SPA writes');

  // One payload type on each side of the wire, mirrored by hand: the SPA has no dependency on the
  // control plane, so a field renamed on one side has to fail somewhere. The read module is the only
  // importer of the type, and the panel never invents a field name.
  const types = spa('types.ts');
  for (const field of ['usedTokens', 'contextWindow', 'usagePct', 'cacheHitRate', 'categories', 'turns', 'truncated', 'charsPerToken']) {
    assert.match(types, new RegExp(`\\b${field}\\b`), `ContextRun.${field} is not mirrored in the SPA's types`);
  }
});
