import { argsSketch, prettyToolJson, tailWords, toolHistogram, type ToolCallView } from './format';

interface Props {
  calls: ToolCallView[];
}

// The design's accordion-group: `Tool calls · N completed` + the per-tool
// histogram + a live tail, then one row per call inside. A call whose result has
// not come back reads `Running · Ns`, which is the only status a streaming run
// can honestly show.
export function ToolCallsAccordion({ calls }: Props) {
  if (calls.length === 0) return null;
  const completed = calls.filter((c) => c.result !== undefined).length;
  const tailTarget = [...calls].reverse().find((c) => c.result !== undefined) ?? calls[calls.length - 1]!;
  const tail = tailWords(tailTarget.result ?? tailTarget.argsText, 7);
  return (
    <details className="group rounded bg-surface-container-low border border-outline-variant overflow-hidden">
      <summary className="flex items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm cursor-pointer list-none hover:bg-surface-container transition-colors duration-state-change">
        <div className="flex items-center gap-gutter-sm min-w-0">
          <span className="material-symbols-outlined text-body-md text-success shrink-0" aria-hidden="true">terminal</span>
          <span className="font-label text-label-lg text-on-surface shrink-0">Tool calls · {completed} completed</span>
          <span className="hidden sm:inline-flex items-center px-gutter-xs py-0.5 rounded bg-surface-container-high font-mono text-mono-sm text-on-surface-variant shrink-0">
            {toolHistogram(calls)}
          </span>
          <span className="text-on-surface-variant" aria-hidden="true">|</span>
          <span className="font-mono text-mono-sm text-on-surface-variant truncate">{tail}</span>
        </div>
        <span
          className="material-symbols-outlined text-body-md text-on-surface-variant group-open:rotate-180 transition-transform duration-state-change shrink-0"
          aria-hidden="true"
        >
          expand_more
        </span>
      </summary>
      <div className="px-gutter-md py-gutter-sm border-t border-outline-variant bg-surface-container-lowest flex flex-col gap-gutter-sm">
        {calls.map((call) => (
          <div key={call.id} className="flex flex-col gap-gutter-xs">
            <div className="flex items-center justify-between gap-gutter-sm">
              <span className="font-mono text-mono-sm text-on-surface truncate">
                {call.name}({argsSketch(call.argsText)})
              </span>
              {call.result === undefined ? (
                <span className="font-mono text-mono-sm text-warning shrink-0">
                  Running{call.elapsedS !== undefined ? ` · ${Math.round(call.elapsedS)}s` : ''}
                </span>
              ) : (
                <span className="font-mono text-mono-sm text-success shrink-0">{resultSketch(call.result)}</span>
              )}
            </div>
            {call.argsText ? (
              <pre className="font-mono text-mono-sm text-on-surface-variant whitespace-pre-wrap rounded bg-surface-container-high p-gutter-sm overflow-x-auto">
                {prettyToolJson(call.argsText)}
              </pre>
            ) : null}
            {call.result !== undefined ? (
              <pre className="font-mono text-mono-sm text-on-surface-variant whitespace-pre-wrap rounded bg-surface-container p-gutter-sm overflow-x-auto">
                {prettyToolJson(call.result)}
              </pre>
            ) : null}
          </div>
        ))}
      </div>
    </details>
  );
}

// The status column keeps the design's shape ("458 lines", "Accepted") where the
// result says so, and falls back to the honest word: a returned call is
// "Returned", whatever the payload was.
function resultSketch(result: string): string {
  const lines = result.split('\n').length;
  if (/^\s*[\[{]/.test(result)) {
    try {
      const parsed = JSON.parse(result) as Record<string, unknown>;
      if (typeof parsed.approved === 'boolean') return parsed.approved ? 'Accepted' : 'Denied';
      if (typeof parsed.approved_or_denied === 'boolean') return parsed.approved_or_denied ? 'Accepted' : 'Denied';
    } catch {
      /* not JSON after all; fall through */
    }
  }
  if (lines > 1) return `${lines} lines`;
  return result.trim() === '' ? 'Returned' : tailWords(result, 4);
}
