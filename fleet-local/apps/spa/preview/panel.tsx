/**
 * A dev-only harness for the Context Inspector, at `preview/context.html`.
 *
 * The panel reads one endpoint, and the deployment that endpoint needs is the one this repo cannot
 * assume: a self-hosted Langfuse with real traces. So the fetch is stubbed with the same fixture the
 * unit tests use, and the panel is rendered at the width it is mounted at. That is what makes the
 * layout claims checkable by eye — tile areas, the 12px floor on a tile label, a 360px rail that does
 * not scroll sideways, both themes — and the query flags are the harness's real value: the same page
 * shows the collected case, the thin actor case, and the no-window case that the tables alone cannot
 * prove. The flags are `thin` (a run summed from children), `none` (traced totals, no split), `empty`
 * (nothing attributable in the window), `nocache`, `nokw`, `light`, `ui=<origin>` and `w=<px>`.
 *
 *     npm run dev -w @fleet-local/spa        # then
 *     open http://localhost:5173/preview/context.html
 *     open 'http://localhost:5173/preview/context.html?thin=1&light=1'
 *     open 'http://localhost:5173/preview/context.html?nocache=1&ui=https://langfuse.example.com'
 *
 * It is typechecked (tsconfig.test.json includes `preview`), and it is excluded from `vite build`,
 * which takes its entries from index.html and vite.embed.config.ts.
 */
import { createRoot } from 'react-dom/client';
import { ContextPanel } from '../src/copilot/context/ContextPanel';
import { report as fixture } from '../test/fixtures';
import type { ContextReport } from '../src/types';
import '../src/theme/tokens.css';
import '../src/theme/house.css';
import '../src/styles.css';

const q = new URLSearchParams(location.search);
const flag = (name: string) => q.get(name) === '1';

function variant(): ContextReport {
  const base = fixture();
  const current = base.current!;

  if (flag('thin')) {
    // A substrate actor of an un-upgraded build: the run is known, its split is not.
    return {
      ...base,
      available: true,
      current: { ...current, categories: [], turns: [], contextWindow: null, usagePct: null, cacheHitRate: null, estimated: false, reason: 'derived-from-children', truncated: true, droppedLeadingTurns: 41 },
      bars: [],
      session: { ...base.session, cacheHitRate: null, usagePct: null, contextWindow: null, costUsd: null },
      collected: { window: false, cache: false, categories: false, turns: false, cost: false },
    };
  }
  if (flag('nocache')) {
    return {
      ...base,
      current: { ...current, cacheHitRate: null, turns: current.turns.map((t) => ({ ...t, cacheReadTokens: null, cacheCreationTokens: null })) },
      bars: base.bars.map((b) => ({ ...b, cacheReadTokens: null, cacheCreationTokens: null })),
      session: { ...base.session, cacheHitRate: null },
      collected: { ...base.collected, cache: false },
    };
  }
  if (flag('nokw')) {
    return {
      ...base,
      current: { ...current, contextWindow: null, usagePct: null },
      session: { ...base.session, contextWindow: null, usagePct: null },
      collected: { ...base.collected, window: false },
    };
  }
  if (flag('none')) {
    // kagent/LiteLLM: the trace has a total and no split, and `current` is a real run (the BFF only
    // reaches this reason when there is at least one root).
    const bare = { ...current, categories: [], turns: [], contextWindow: null, usagePct: null, cacheHitRate: null, estimated: false, hasReport: false, reason: 'not-instrumented' as const };
    return { ...base, available: false, reason: 'not-instrumented', current: bare, runs: [bare], bars: [], collected: { ...base.collected, categories: false, turns: false, window: false, cache: false } };
  }
  if (flag('empty')) {
    // Nothing attributable in the window — the case a pre-cutover conversation is in (plan 0f).
    const nothing = { ...base, available: false, reason: 'no-traces' as const, current: null, runs: [], bars: [] };
    return { ...nothing, session: { ...base.session, runs: 0, turns: 0, usedTokens: null, contextWindow: null, usagePct: null, cacheHitRate: null, costUsd: null }, collected: { window: false, cache: false, categories: false, turns: false, cost: false } };
  }
  return base;
}

const payload = variant();
window.fetch = async () =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });

const ui = q.get('ui');
if (ui) (window as unknown as { __FLEET_LANGFUSE_UI__: string }).__FLEET_LANGFUSE_UI__ = ui;

const width = Number(q.get('w') || 360);

createRoot(document.getElementById('root')!).render(
  <div className="min-h-screen bg-surface p-6 flex flex-col items-center gap-3">
    <p className="font-label text-label-sm text-on-surface-variant">
      Context Inspector preview — {q.toString() || 'collected'} at {width}px
    </p>
    <div className="border border-outline-variant" style={{ width, height: 'calc(100vh - 8rem)' }}>
      <ContextPanel orgId="org-1" projectId="proj-1" threadId="conv_1234" started running={false} onClose={() => undefined} />
    </div>
  </div>,
);
