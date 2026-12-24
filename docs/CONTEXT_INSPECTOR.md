# Context Inspector — what one conversation put into the model

The panel that answers "why did this run need 61k tokens": fill against the window, the split by
category, the per-turn series, and which of those figures the runtime never reported at all. It is
one component in the fleet SPA (`fleet-local/apps/spa/src/copilot/context/`), and it renders wherever
that SPA renders — Fleet → Chat, and the platform workspace chat at `#/agent/conv_…` once an operator
turns the mount on. There is no second panel on the platform side, and no second read of the numbers.

It reads traces, not a second store. Langfuse is the only spine: the harnesses write, the fleet BFF
reads, and nothing in this feature keeps its own copy of a usage row.

## Where it renders

Both hosts are the same bundle, so both get the same guarantees for free.

| Host | Path | How the thread reaches the panel |
| --- | --- | --- |
| Fleet app | `#/fleet` → Chat | the SPA's own `useWorkspace` thread, persisted in `localStorage` |
| Platform workspace chat | `#/agent/conv_…` | the URL's conversation handle, handed to `mountFleetChat` as the pin |

The platform half is `window.__FLEET_AGENT_CHAT__` — published by the same `config.js` block as
`__FLEET_BFF__` (`.github/workflows/deploy.yml`, `cloudbuild.yaml`, `deploy/gcp/deploy.sh`) and dark
by default, because the two chats are different agents: the omnibox turn POSTs `/api/agent/message`
and paints the intent rails from its `routeResult`, while the fleet chat runs the organisation's
project agent through the control plane. Unsetting the variable is the rollback; nothing moves either
way. Mounting also needs a published control plane, so a flag-on deployment with an empty
`__FLEET_BFF__` stays exactly as it was rather than opening a pane of retry buttons.

What the platform keeps: the thread rail, the toolbar, the pause notices, the workspace SSE feed and
every rail in the details column — the Repository rail in particular is fed by the conversation record
the view still loads. What it gives up: the transcript, the composer and its attachment row. Two
consequences are stated in the pane rather than hidden: a conversation with platform history opens on
the fleet journal only (`fleetChatHistoryNote`), and turns taken inside the mount are journalled
fleet-side, so they do not appear in `/api/agent/conversations`.

The thread handle is the same `conv_…` string on all three sides — the URL, the Langfuse `sessionId`,
and the panel's thread filter — which is what makes the panel readable from either host.

## The chain

| Hop | Lives in | What it does |
| --- | --- | --- |
| Attribution | `packages/shared/src/agent/run-context.js` | one frozen `{userId, orgId, projectId, agent, harness, runtime, taskId, runId, sessionId}` per run; `sessionId` is the `conv_*` conversation, never a fresh uuid |
| Per-turn numbers | `packages/shared/src/agent/context-trace.js` | one Langfuse generation per model call, carrying `usageDetails`/`costDetails` and the turn ordinal |
| The split | `packages/shared/src/agent/context-attribution.js` | measures the static prompt (identity, workflow, tool schemas, skills, memory), segments the leading system message, then apportions so the categories sum to the provider's own input total |
| The key names | `packages/shared/src/agent/context-keys.js` | the single owner of every metadata and usage key on both sides of the wire |
| The read | `fleet-local/apps/control-plane/src/context/{read,payload,keys}.ts` | `GET /api/public/v2/observations` with field groups, cursor paging, org scoping, then the payload the panel renders |
| The panel | `fleet-local/apps/spa/src/copilot/context/*` | header, window bar, treemap, per-turn bars, two tables, Raw and JSON export |

## Turning it on

Capture is off by default and best-effort: a run that cannot emit a context block still runs.

```bash
CONTEXT_TELEMETRY_ENABLED=true          # the gate (contextTelemetryEnabled, run-context.js)
CONTEXT_TELEMETRY_MAX_TURN_SPANS=24     # generations per run before the writer truncates
CONTEXT_TELEMETRY_ORG_ALLOWLIST=org-a,org-b   # empty = every org
```

`packages/shared-core/src/config.js` → `CONTEXT_TELEMETRY` is the frozen section; a truncated series
sets `truncated` and `droppedLeadingTurns` on the payload, and the panel says so under Notes rather
than quietly showing fewer turns.

The read needs no new secret: the BFF uses the same `LANGFUSE_HOST` / `LANGFUSE_PUBLIC_KEY` /
`LANGFUSE_SECRET_KEY` triple as Analytics (`config.ts`), with `LANGFUSE_LOOKBACK_DAYS` (30) as the
window. That is the property that makes one panel honest — kagent/LiteLLM traces and the harness
traces have to land in the same project, or the two halves of the screen describe different
conversations.

## The wire

```
GET /api/agui/orgs/:orgId/projects/:projectId/context?threadId=conv_…[&sessionId=…][&days=][&maxRoots=][&maxBars=]
```

Auth-gated and membership-checked like the transcript routes beside it; a thread that is not this
project's answers 404, never 403. `maxRoots` is capped at 50 and `maxBars` at 200 — one panel open
must not become an unbounded scan of a wide window, which since self-hosting is a disk and CPU cost
rather than an API bill.

`reason` is the payload's own envelope, and the five values are five different operator actions:
`collected`, `no-traces` (predates collection, or aged out of retention), `unattributed` (traces
exist with no readable `org:` tag), `not-instrumented` (traced, but no context block), `unreadable`
(a block that did not parse — usually a metadata field the API truncated).

**`null` is never rendered as `0`.** An absent figure is a dashed "not collected" cell, a bar stub on
the baseline, or a sentence, because "this turn sent nothing" and "this runtime never told us" are
different claims about the model.

## What each runtime gives you

| Runtime | Per-turn series | Cache split | Notes |
| --- | --- | --- | --- |
| deepagent / LangGraph | yes | yes, from the nested `usage_metadata` details | the base-prompt boundary is a heuristic, so those tiles read `estimated` |
| Claude Agent SDK | yes | yes, flat | the richest path |
| Codex SDK | totals per turn | no → `null` | carries `contextWindow`, so the fill is real |
| Qoder | totals | no | carries `contextWindow` |
| Antigravity | no | no | one bar, and the caption says which half is missing |
| Substrate actors | after the actor threads the run context | yes in the Go harness | an un-upgraded actor is the thin case: totals summed from children |
| kagent / LiteLLM | totals per trace | LiteLLM's own attribution | no category split — the honest thin case |

Deliberately empty, until the runtime has a source for them: **`AGENTS.md (global)`** and **MCP
instructions**. Nothing in this repo injects either block today, so the tiles ship as "not
collected"; filling them is feature work, not telemetry work.

Every derived count is estimated at `CONFIG.CONTEXT_BUDGET.charsPerToken` (3 characters per token)
and named as such on the panel. There is exactly one estimator; the header's percentage is never
mixed with the model catalog's `contextWindow`, which is `composer/TelemetryRow.tsx`'s gauge and a
different claim.

## Looking at it without a deployment

The traces this panel needs are the self-hosted instance's, which a laptop does not have. The dev
harness renders the real component against the same fixture the unit tests use:

```bash
npm --prefix fleet-local run dev -w @fleet-local/spa     # then
open 'http://localhost:5173/preview/context.html'
open 'http://localhost:5173/preview/context.html?thin=1&light=1'
open 'http://localhost:5173/preview/context.html?none=1&w=320'
```

`thin` (a run summed from children), `none` (traced totals, no split), `empty` (nothing attributable
in the window), `nocache`, `nokw`, `light`, `ui=<origin>` and `w=<px>`. It is typechecked by
`tsconfig.test.json` and excluded from `vite build`, so it ships nowhere.

With the Langfuse console unexposed — which is the in-cluster deployment's invariant, not a
misconfiguration — the panel renders no "open in Langfuse" link at all. The trace id is copyable
instead, and `deploy/gcp/langfuse-cloud.test.js` keeps the console dark.

## Checks

```bash
npm --prefix fleet-local run test -w @fleet-local/spa   # geometry, payload→words, export, source invariants
npm --prefix fleet-local test                           # control plane (read + mapper + route) alongside
node --test deploy/gcp/fleet-embed-hosting.test.js      # the host contract, both mounts, from source
npx playwright test e2e/agent-fleet-chat.spec.js         # the mount in a browser: gate, pin, teardown, refusal
node --test packages/shared/src/agent/usage-nested.test.js \
             packages/shared/src/agent/context-attribution.test.js \
             packages/shared/src/agent/run-context.test.js
```

`context-read.test.ts` is the guard suite for the three promises a pure function cannot show: the
Added→Total→Cache toggle is arithmetic (the read module never sees a mode, so a click cannot start a
request), the panel is handed a thread rather than a model window, and no anchor to the console
exists while it is unexposed.
