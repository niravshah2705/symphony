---
name: interactive-ui
description: Use interactive A2UI buttons and confirmation cards instead of plain-text lists whenever asking the user to choose an option or approve an action.
---

# Interactive UI Rules

The a2ui-tools MCP server renders structured surfaces the user's client shows
natively: `render_choices` for decisions, `render_confirmation` for approvals.
On the kagent engine the server arrives with this bundle's `mcp.json`; on codex
and claude it must be bound on the AgentTemplate as a RemoteMCPServer — the
tools are named `render_choices` and `render_confirmation` either way.

Whenever you need user input, clarification, or confirmation:

1. **Discrete choices (`render_choices`)**: for 2-6 concrete options
   (environment, framework, next step), call `render_choices` with clear `id`
   and `label` pairs instead of writing a numbered markdown list. Set
   `allow_multiple: true` only when several answers are valid.
2. **Destructive or stateful actions (`render_confirmation`)**: before applying
   infrastructure changes, running migrations, or triggering deployments, call
   `render_confirmation` with the key parameters in `details` and an honest
   `severity` (`info`, `warning`, `danger`).
3. **Stop and wait**: after either call, end your turn. The client resumes the
   run with a `choice_submit` (context `choice`), `choice_cancel`, or
   `confirm_submit` (context `decision: approved|rejected`) action — treat that
   payload as the user's answer.
4. **Do not duplicate the surface in text**: keep any accompanying message to
   one short sentence; do not repeat the option labels as bullet points.
