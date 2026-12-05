// The HITL pause payload (interrupt.metadata.hitl) as A2UI v1.0 wire messages.
// The harness declares the decision it wants (questions with choices, tool
// calls awaiting approve/deny); these builders compile that declaration into
// an interactive form surface — ChoicePickers bound to the surface data model,
// submit buttons whose action context resolves from it — so the card the human
// answers is generated on the fly from what the agent asked, not hardcoded.

import { basicCatalog } from '@a2ui/web_core/v1_0';

export const HITL_TYPE_TOOL_APPROVAL_REQUEST = 'tool_approval_request';
export const HITL_TYPE_ASK_USER_REQUEST = 'ask_user_request';

export const EVENT_ASK_USER_SUBMIT = 'askUserSubmit';
export const EVENT_APPROVAL_SUBMIT = 'approvalSubmit';
export const EVENT_APPROVAL_DENY_ALL = 'approvalDenyAll';
export const EVENT_HITL_ABANDON = 'hitlAbandon';

export interface HitlTool {
  id: string;
  call_id: string;
  name: string;
  args?: Record<string, unknown>;
}

export interface HitlToolApprovalRequest {
  type: string;
  hint?: string;
  tools: HitlTool[];
  nested?: { tools: HitlTool[] };
}

export interface HitlQuestion {
  question: string;
  choices: string[];
  multiple: boolean;
}

export interface HitlAskUserRequest {
  type: string;
  id: string;
  questions: HitlQuestion[];
}

/** One A2UI agent-to-renderer message; the shapes below are built to the v1.0 basic-catalog schema. */
export type A2uiWireMessage = Record<string, unknown>;

interface ComponentNode {
  id: string;
  component: string;
  [key: string]: unknown;
}

function createSurface(surfaceId: string, components: ComponentNode[], dataModel: Record<string, unknown>): A2uiWireMessage {
  return {
    version: '1.0',
    createSurface: { surfaceId, catalogId: basicCatalog.id, components, dataModel },
  };
}

function text(id: string, value: string, props: Record<string, unknown> = {}): ComponentNode {
  return { id, component: 'Text', text: value, ...props };
}

function button(id: string, labelId: string, eventName: string, context: Record<string, unknown> = {}, variant?: string): ComponentNode {
  return {
    id,
    component: 'Button',
    child: labelId,
    ...(variant ? { variant } : {}),
    action: { event: { name: eventName, context } },
  };
}

/**
 * Ask-user: one labelled ChoicePicker per question (chips; multi-select when
 * the question allows it), each writing its selection to /answers/qN. The
 * submit action carries the whole /answers map, already resolved by the
 * renderer against the client data model.
 */
export function buildAskUserMessages(request: HitlAskUserRequest, interruptId: string): A2uiWireMessage[] {
  const components: ComponentNode[] = [];
  const children: string[] = [];
  const answers: Record<string, string[]> = {};

  request.questions.forEach((question, index) => {
    const path = `/answers/q${index}`;
    answers[`q${index}`] = [];
    children.push(`q${index}_label`, `q${index}_picker`);
    components.push(
      text(`q${index}_label`, question.question),
      {
        id: `q${index}_picker`,
        component: 'ChoicePicker',
        options: question.choices.map((choice) => ({ label: choice, value: choice })),
        value: { '@path': path },
        variant: question.multiple ? 'multipleSelection' : 'mutuallyExclusive',
        displayStyle: 'chips',
      },
    );
  });

  children.push('actions_row');
  components.push(
    { id: 'root', component: 'Column', children },
    { id: 'actions_row', component: 'Row', children: ['submit_btn', 'abandon_btn'] },
    text('submit_label', 'Send answer'),
    button('submit_btn', 'submit_label', EVENT_ASK_USER_SUBMIT, { answers: { '@path': '/answers' } }, 'primary'),
    text('abandon_label', 'Abandon task'),
    button('abandon_btn', 'abandon_label', EVENT_HITL_ABANDON),
  );

  return [createSurface(`hitl-ask-${interruptId}`, components, { answers })];
}

/**
 * Tool approval: per tool, its name and args plus an Approve/Deny chip picker
 * writing to /decisions/tN. Submit sends the whole decision map; "Deny all"
 * is an event the card handler expands into deny-for-every-tool itself.
 *
 * `singleDecision` compiles the map for one call at a time, which is what the
 * harness executor accepts: a resume carrying more than one approval decision is
 * refused (go/harness/runtime/a2a/executor.go), so a form that collects a set and
 * sends it together looks usable and then fails on the wire. With the flag there is
 * nothing left to deny in bulk, so no "Deny all" button, and the surface is named
 * after the call it presents — a re-render for the next queued call must be a new
 * surface, not a second `createSurface` for an id the processor already holds.
 */
export function buildToolApprovalMessages(
  request: HitlToolApprovalRequest,
  interruptId: string,
  opts: { singleDecision?: boolean } = {},
): A2uiWireMessage[] {
  const tools = request.nested?.tools ?? request.tools ?? [];
  const single = opts.singleDecision === true;
  const components: ComponentNode[] = [];
  const children: string[] = [];
  const decisions: Record<string, string[]> = {};

  if (request.hint) {
    children.push('hint_text');
    components.push(text('hint_text', request.hint));
  } else {
    children.push('hint_text');
    components.push(text('hint_text', `Approve ${tools.length === 1 ? 'this tool call' : `${tools.length} tool calls`}?`));
  }

  tools.forEach((tool, index) => {
    children.push(`t${index}_name`, `t${index}_picker`);
    if (tool.args && Object.keys(tool.args).length > 0) {
      children.push(`t${index}_args`);
    }
    decisions[`t${index}`] = [];
    components.push(
      text(`t${index}_name`, tool.name),
      ...(tool.args && Object.keys(tool.args).length > 0
        ? [text(`t${index}_args`, JSON.stringify(tool.args), { variant: 'caption' })]
        : []),
      {
        id: `t${index}_picker`,
        component: 'ChoicePicker',
        options: [
          { label: 'Approve', value: 'approve' },
          { label: 'Deny', value: 'deny' },
        ],
        value: { '@path': `/decisions/t${index}` },
        variant: 'mutuallyExclusive',
        displayStyle: 'chips',
      },
    );
  });

  children.push('actions_row');
  components.push(
    { id: 'root', component: 'Column', children },
    { id: 'actions_row', component: 'Row', children: single ? ['send_btn', 'abandon_btn'] : ['send_btn', 'denyall_btn', 'abandon_btn'] },
    text('send_label', single ? 'Send decision' : 'Send decisions'),
    button('send_btn', 'send_label', EVENT_APPROVAL_SUBMIT, { decisions: { '@path': '/decisions' } }, 'primary'),
    ...(single
      ? []
      : [text('denyall_label', 'Deny all'), button('denyall_btn', 'denyall_label', EVENT_APPROVAL_DENY_ALL)]),
    text('abandon_label', 'Abandon task'),
    button('abandon_btn', 'abandon_label', EVENT_HITL_ABANDON),
  );

  const surfaceSuffix = single && tools.length > 0 ? `-${tools[0].id}` : '';
  return [createSurface(`hitl-approval-${interruptId}${surfaceSuffix}`, components, { decisions })];
}
