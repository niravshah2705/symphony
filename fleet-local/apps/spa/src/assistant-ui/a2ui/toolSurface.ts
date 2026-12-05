// TypeScript mirror of fleet-local/deploy/a2ui-tools/payloads.py — the surface
// builders for the a2ui-tools MCP server's two tools. kagent's A2A conversion
// drops the MCP result's `_meta`, but the function_call part carries the full
// args, and these payloads are a pure function of them (same construction the
// HITL cards already use in hitlSurface.ts), so the browser rebuilds the exact
// surface from the call. payloads.py --fixture output is embedded verbatim in
// dev/a2uiToolFixtures.ts as the render-parity golden for this file.
//
// Keep the two files in step: change a shape here, change payloads.py too.

import type { A2uiWireMessage } from './hitlSurface';

const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
const EVENT_CHOICE_SUBMIT = 'choice_submit';
const EVENT_CHOICE_CANCEL = 'choice_cancel';
const EVENT_CONFIRM_SUBMIT = 'confirm_submit';

interface WireComponent {
  id: string;
  component: string;
  [key: string]: unknown;
}

const text = (id: string, value: string, props: Record<string, unknown> = {}): WireComponent => ({
  id,
  component: 'Text',
  text: value,
  ...props,
});

const button = (
  id: string,
  labelId: string,
  eventName: string,
  context: Record<string, unknown> = {},
  variant?: string,
): WireComponent => ({
  id,
  component: 'Button',
  child: labelId,
  ...(variant ? { variant } : {}),
  action: { event: { name: eventName, context } },
});

const createSurface = (surfaceId: string, components: WireComponent[], dataModel: Record<string, unknown>): A2uiWireMessage => ({
  version: '1.0',
  createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID, components, dataModel },
});

export interface ChoiceOption {
  id: string;
  label: string;
  description?: string | null;
}

export function buildChoiceMessages(
  prompt: string,
  options: ChoiceOption[],
  allowMultiple = false,
  surfaceId: string,
): A2uiWireMessage[] {
  const picker: WireComponent = {
    id: 'choice_picker',
    component: 'ChoicePicker',
    // v1.0 ChoicePicker options carry exactly {label, value}; a description is
    // folded into the label.
    options: options.map((opt) => ({
      label: opt.label + (opt.description ? ` — ${opt.description}` : ''),
      value: opt.id,
    })),
    value: { '@path': '/choice' },
    variant: allowMultiple ? 'multipleSelection' : 'mutuallyExclusive',
    displayStyle: 'chips',
  };
  const components: WireComponent[] = [
    text('prompt_text', prompt),
    picker,
    { id: 'root', component: 'Column', children: ['prompt_text', 'choice_picker', 'actions_row'] },
    { id: 'actions_row', component: 'Row', children: ['submit_btn', 'cancel_btn'] },
    text('submit_label', 'Send choice'),
    button('submit_btn', 'submit_label', EVENT_CHOICE_SUBMIT, { choice: { '@path': '/choice' } }, 'primary'),
    text('cancel_label', 'Cancel'),
    button('cancel_btn', 'cancel_label', EVENT_CHOICE_CANCEL),
  ];
  return [createSurface(surfaceId, components, { choice: [] })];
}

export function buildConfirmationMessages(
  title: string,
  details: Record<string, string>,
  confirmLabel: string,
  cancelLabel: string,
  severity: string,
  surfaceId: string,
): A2uiWireMessage[] {
  const components: WireComponent[] = [
    text('title_text', title),
    text('severity_text', `Severity: ${severity}`, { variant: 'caption' }),
  ];
  const detailIds: string[] = ['title_text', 'severity_text'];
  let index = 0;
  for (const [key, value] of Object.entries(details)) {
    const rowId = `detail_${index}`;
    index += 1;
    detailIds.push(rowId);
    components.push(text(rowId, `${key}: ${value}`));
  }
  components.push(
    { id: 'actions_row', component: 'Row', children: ['confirm_btn', 'cancel_btn'] },
    text('confirm_label', confirmLabel),
    button('confirm_btn', 'confirm_label', EVENT_CONFIRM_SUBMIT, { decision: 'approved', severity }, 'primary'),
    text('cancel_label_text', cancelLabel),
    button('cancel_btn', 'cancel_label_text', EVENT_CONFIRM_SUBMIT, { decision: 'rejected', severity }),
    { id: 'card_col', component: 'Column', children: [...detailIds, 'actions_row'] },
    { id: 'root', component: 'Card', child: 'card_col' },
  );
  return [createSurface(surfaceId, components, {})];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// Rebuild the surface from the function_call args the harness did forward.
// Returns undefined for anything that is not one of the two tools called with a
// usable shape — the caller then renders nothing, never a partial guess.
export function surfaceMessagesFromArgs(
  toolName: string,
  args: unknown,
  toolCallId: string,
): A2uiWireMessage[] | undefined {
  if (!isRecord(args)) return undefined;
  if (toolName === 'render_choices') {
    if (typeof args.prompt !== 'string' || args.prompt === '') return undefined;
    if (!Array.isArray(args.options) || args.options.length === 0 || args.options.length > 20) return undefined;
    const options: ChoiceOption[] = [];
    for (const option of args.options) {
      if (!isRecord(option) || typeof option.id !== 'string' || typeof option.label !== 'string') return undefined;
      options.push({
        id: option.id,
        label: option.label,
        description: typeof option.description === 'string' ? option.description : undefined,
      });
    }
    return buildChoiceMessages(args.prompt, options, args.allow_multiple === true, `choice-${toolCallId}`);
  }
  if (toolName === 'render_confirmation') {
    if (typeof args.title !== 'string' || args.title === '') return undefined;
    const details: Record<string, string> = {};
    if (args.details !== undefined) {
      if (!isRecord(args.details)) return undefined;
      for (const [key, value] of Object.entries(args.details)) {
        details[key] = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
      }
    }
    const severity = args.severity === 'warning' || args.severity === 'danger' ? args.severity : 'info';
    const confirmLabel = typeof args.confirm_label === 'string' && args.confirm_label ? args.confirm_label : 'Approve';
    const cancelLabel = typeof args.cancel_label === 'string' && args.cancel_label ? args.cancel_label : 'Reject';
    return buildConfirmationMessages(args.title, details, confirmLabel, cancelLabel, severity, `confirm-${toolCallId}`);
  }
  return undefined;
}
