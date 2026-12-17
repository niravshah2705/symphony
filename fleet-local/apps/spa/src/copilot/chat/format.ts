export interface ToolCallView {
  id: string;
  name: string;
  argsText: string;
  result?: string;
  /** Seconds the call has been (or was) running; absent until measured. */
  elapsedS?: number;
}

/** The live tail of a stream: the last few words, so the row shows progress without dominating the transcript. */
export function tailWords(text: string, count = 6): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  return `${words.length > count ? '… ' : ''}${words.slice(-count).join(' ')}`;
}

/** The opening of a result, cut at a word: the row quotes what came back from
     the start, so a short read never reads as a sentence with its head missing. */
export function headWords(text: string, width = 48): string {
  const one = text.trim().replace(/\s+/g, ' ');
  if (one.length <= width) return one;
  const cut = one.slice(0, width);
  const at = cut.lastIndexOf(' ');
  return `${(at > 24 ? cut.slice(0, at) : cut).replace(/[,.;:]$/, '')}…`;
}

const MAX_TOOL_JSON = 4000;

export function prettyToolJson(value: string): string {
  let text = value;
  try {
    text = JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    /* harnesses may send a plain string; show it verbatim */
  }
  return text.length > MAX_TOOL_JSON ? `${text.slice(0, MAX_TOOL_JSON)}\n… truncated` : text;
}

// One-line argument sketch for the row: the biggest string in the args object,
// which for the coding harnesses is the path or command a human scans for.
export function argsSketch(argsText: string): string {
  try {
    const args = JSON.parse(argsText) as Record<string, unknown>;
    for (const value of Object.values(args)) {
      if (typeof value === 'string' && value !== '') {
        const firstLine = value.split('\n')[0] ?? '';
        return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
      }
    }
  } catch {
    /* fall through to the raw text */
  }
  return argsText.length > 60 ? `${argsText.slice(0, 60)}…` : argsText;
}

/** `2 Edit, 2 Read, 1 Bash` — per-tool counts in first-seen order. The ledger's
 *  caption reads it as a sentence, so the joiner is a comma, not a separator
 *  glyph dressed up as a divider. */
export function toolHistogram(calls: ToolCallView[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts.entries()].map(([name, n]) => `${n} ${name}`).join(', ');
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The a2ui-tools MCP surface calls are plumbing: their card renders in the
// transcript (A2uiSurfaces), so their ledger row, step chip, and result blob
// only duplicate it. Mirrors A2UI_TOOL_NAMES in apps/control-plane/src/agui/
// encode.ts and the bare names encode.ts re-speaks on the fleet.dev/a2ui event.
const A2UI_SURFACE_TOOLS = new Set(['render_choices', 'render_confirmation']);

export function isA2uiToolCall(name: string): boolean {
  if (A2UI_SURFACE_TOOLS.has(name)) return true;
  return name.startsWith('mcp__a2ui-tools__')
    && A2UI_SURFACE_TOOLS.has(name.slice(name.lastIndexOf('__') + 2));
}

/** One step of a turn in the order it happened: a thinking message or a tool call. */
export type TurnStepKind = 'think' | 'tool';

export interface TurnStep {
  kind: TurnStepKind;
  id: string;
}

/** The turn's steps collapsed into runs: three thoughts in a row read as `3 Thinking`, not as
 *  three chips. The ledger's trail shows the order the agent worked in, which the reasoning and
 *  tool-call lists lose by being separate. */
export function stepRuns(steps: readonly TurnStep[]): { kind: TurnStepKind; count: number }[] {
  const runs: { kind: TurnStepKind; count: number }[] = [];
  for (const step of steps) {
    const last = runs[runs.length - 1];
    if (last && last.kind === step.kind) last.count += 1;
    else runs.push({ kind: step.kind, count: 1 });
  }
  return runs;
}

export function shortName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
