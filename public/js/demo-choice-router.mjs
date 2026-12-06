'use strict';

// Deterministic parser for the guest demo's choice-card action messages.
//
// The choice card speaks the same one-click → one-message contract as the
// fleet-local A2UI answerable cards: clicking an option appends exactly one
// user message of the form
//
//   [a2ui-action] tool=render_choices event=choice_submit context={"choice":"<id>"}
//
// and nothing else. This module is the browser-side twin of
// packages/shared-core/src/workflow/demo-choices.js: it validates SHAPE only
// (no id table lives here, so the server's lookup stays the single source of
// truth). Malformed text → null (fall through to normal routing); an unknown
// id parses and resolves to the demo default server-side.

const CHOICE_ACTION_RE = /^\[a2ui-action\]\s+tool=render_choices\s+event=choice_submit\s+context=\{"choice":"([a-z0-9][a-z0-9-]{0,63})"\}$/;

export function formatChoiceAction(choiceId) {
  const id = String(choiceId || '').trim().toLowerCase();
  return `[a2ui-action] tool=render_choices event=choice_submit context={"choice":"${id}"}`;
}

export function parseChoiceAction(text) {
  const match = CHOICE_ACTION_RE.exec(String(text == null ? '' : text).trim());
  return match ? { choiceId: match[1] } : null;
}
