// Static composer templates and limits. The harness has no slash semantics
// (go/harness verified): a /command is a prompt prefix the human inserts, so
// these rows shape the input, never the wire.

export interface FleetCommand {
  command: string;
  blurb: string;
}

export const FLEET_COMMANDS: readonly FleetCommand[] = [
  { command: '/plan', blurb: 'Draft implementation spec' },
  { command: '/build', blurb: 'Execute code & patch' },
  { command: '/test', blurb: 'Run pytest & linters' },
  { command: '/review', blurb: 'Review the diff for risks' },
  { command: '/mcp', blurb: 'Inspect MCP servers' },
];

/** The quick-chip row; the palette carries the full list. */
export const QUICK_COMMANDS = ['/plan', '/build', '/test', '/review'] as const;

// Ported from apps/spa/src/agui/attachments.ts. The picker must not offer what
// runinput.ts refuses: its ALLOWED_ATTACHMENT_MIME list and the 5 MB decoded cap.
export const ATTACHMENT_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/csv';
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

/** The design's input gauge; a soft limit shown, not a hard block. */
export const MAX_INPUT_CHARS = 8000;
