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

/** `2 Edit · 2 Read · 1 Bash` — per-tool counts in first-seen order. */
export function toolHistogram(calls: ToolCallView[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts.entries()].map(([name, n]) => `${n} ${name}`).join(' · ');
}

export function shortName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
