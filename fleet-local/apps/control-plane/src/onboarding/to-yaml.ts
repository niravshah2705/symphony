// A deterministic JSON→YAML emitter for the tenant-values document.
//
// fleet-local has no yaml dependency and Helm ships the values file as JSON anyway
// (clients/k8s.ts writes values.json), so this exists ONLY to render the document
// human-readable in the onboarding preview — display, never the applied bytes. It is
// deterministic (key order = insertion order, two-space indent) so two renders of the
// same document diff clean, and it block-literals multiline strings so a system prompt
// reads as prose instead of one quoted line.
export function toYaml(value: unknown): string {
  const out: string[] = [];
  if (isPlain(value)) {
    out.push(scalar(value));
  } else if (Array.isArray(value)) {
    if (value.length === 0) out.push('[]');
    else emitSeq(value, 0, out);
  } else if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 0) out.push('{}');
    else emitMap(value as Record<string, unknown>, 0, out, true);
  } else {
    out.push('null');
  }
  return `${out.join('\n')}\n`;
}

const IND = '  ';
const indent = (n: number) => IND.repeat(n);

const isPlain = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function needsQuote(s: string): boolean {
  if (s === '') return true;
  if (s !== s.trim()) return true;
  if (/^(true|false|yes|no|on|off|y|n|null|~)$/i.test(s)) return true;
  if (/^[!&*?|>@`'"%#]/.test(s) || s.startsWith('- ') || s === '-' || s.startsWith(':')) return true;
  if (s.includes(': ') || s.includes(' #') || s.endsWith(':')) return true;
  if (/[\n\r\t]/.test(s)) return true;
  // A string that a YAML parser reads back as a number or a date is no longer a string.
  if (/^[-+]?(\d+(\.\d+)?([eE][-+]?\d+)?|0x[0-9a-fA-F]+)$/.test(s)) return true;
  return false;
}

function scalar(s: string | number | boolean | null): string {
  if (s === null) return 'null';
  if (typeof s !== 'string') return String(s);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

// Multiline strings become literal blocks: `|` when the text ends in a newline (clip
// restores exactly one), `|-` when it does not (strip). Appends the header to the
// caller's just-pushed line (`key:` → `key: |`), then the body indented by `ind`.
function block(s: string, ind: number, out: string[]): void {
  const clip = s.endsWith('\n');
  out[out.length - 1] += clip ? ' |' : ' |-';
  for (const line of (clip ? s.slice(0, -1) : s).split('\n')) {
    out.push(line === '' ? '' : `${indent(ind)}${line}`);
  }
}

function keyName(key: string): string {
  return needsQuote(key) ? JSON.stringify(key) : key;
}

function emitMap(obj: Record<string, unknown>, ind: number, out: string[], initial = false): void {
  for (const [key, value] of Object.entries(obj)) {
    if (initial) out.push(`${keyName(key)}:`);
    else out.push(`${indent(ind)}${keyName(key)}:`);
    emitValue(value, ind + 1, out);
  }
}

function emitSeq(arr: readonly unknown[], ind: number, out: string[]): void {
  for (const item of arr) {
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'string' && item.includes('\n')) {
        out.push(`${indent(ind)}-`);
        block(item, ind + 1, out);
      } else {
        out.push(`${indent(ind)}- ${scalar(item as string | number | boolean | null)}`);
      }
      continue;
    }
    if (Array.isArray(item)) {
      if (item.length === 0) out.push(`${indent(ind)}- []`);
      else {
        out.push(`${indent(ind)}-`);
        emitSeq(item, ind + 1, out);
      }
      continue;
    }
    const entries = Object.entries(item);
    if (entries.length === 0) {
      out.push(`${indent(ind)}- {}`);
      continue;
    }
    // The first key rides on the dash line; the rest align under it.
    let first = true;
    for (const [key, value] of entries) {
      out.push(first ? `${indent(ind)}- ${keyName(key)}:` : `${indent(ind + 1)}${keyName(key)}:`);
      first = false;
      // ind+2 clears both the dash column and the aligned keys, which is what a
      // nested map/seq/block needs; plain scalars ignore it.
      emitValue(value, ind + 2, out);
    }
  }
}

function emitValue(value: unknown, ind: number, out: string[]): void {
  if (isPlain(value)) {
    if (typeof value === 'string' && value.includes('\n')) block(value, ind, out);
    else out[out.length - 1] += ` ${scalar(value)}`;
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) out[out.length - 1] += ' []';
    else emitSeq(value, ind, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).length === 0) out[out.length - 1] += ' {}';
  else emitMap(obj, ind, out);
}
