// Dev-only harness: mounts the A2UI HITL cards over fixture payloads so the
// generated forms can be checked in a browser without a paused kagent task.
// Open /dev/a2ui-preview.html on the vite dev server; submitted actions are
// logged to the page instead of an AG-UI resume.

import { createRoot } from 'react-dom/client';
import { A2uiHitl } from '../assistant-ui/a2ui/A2uiHitl';
import { buildAskUserMessages, buildToolApprovalMessages } from '../assistant-ui/a2ui/hitlSurface';
import { CHOICES_FIXTURE, CONFIRM_FIXTURE } from './a2uiToolFixtures';
import '../assistant-ui/ui/aui-theme.css';
import '../styles.css';

function Preview() {
  const log = (label: string) => (name: string, context: Record<string, unknown>) => {
    console.log(label, name, context);
    const el = document.getElementById('event-log')!;
    el.textContent = `${label} -> ${name} ${JSON.stringify(context)}\n${el.textContent}`;
  };
  return (
    <main style={{ maxWidth: 720, margin: '2rem auto', padding: '0 1rem' }}>
      <h1>A2UI HITL preview</h1>
      <pre id="event-log" style={{ background: '#111', padding: 8, minHeight: 60, whiteSpace: 'pre-wrap' }} />
      <h2>Ask user</h2>
      <A2uiHitl
        messages={buildAskUserMessages(
          {
            type: 'ask_user_request',
            id: 'ask-demo-1',
            questions: [
              { question: 'Which environment should I deploy to?', choices: ['staging', 'production'], multiple: false },
              { question: 'Which checks should run before the release?', choices: ['unit', 'e2e', 'smoke'], multiple: true },
            ],
          },
          'interrupt-ask',
        )}
        onEvent={log('ask_user')}
      />
      <h2>Tool approval</h2>
      <A2uiHitl
        messages={buildToolApprovalMessages(
          {
            type: 'tool_approval_request',
            hint: 'The agent wants to run these commands.',
            tools: [
              { id: 'call_1', call_id: 'c1', name: 'bash', args: { command: 'rm -rf node_modules && npm ci' } },
              { id: 'call_2', call_id: 'c2', name: 'git push', args: { remote: 'origin', branch: 'main' } },
            ],
          },
          'interrupt-approval',
        )}
        onEvent={log('tool_approval')}
      />
      {/* The a2ui-tools MCP server's own payloads (payloads.py fixtures, embedded
          verbatim): what A2uiToolSurface mounts from a fleet.dev/a2ui event. */}
      <h2>Tool surface — render_choices</h2>
      <A2uiHitl messages={CHOICES_FIXTURE} onEvent={log('render_choices')} />
      <h2>Tool surface — render_confirmation</h2>
      <A2uiHitl messages={CONFIRM_FIXTURE} onEvent={log('render_confirmation')} />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Preview />);
