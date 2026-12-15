# Harness capability & environment matrix

This is the authoritative reference for which agent **harness** CLIs run as **kagent** native
runtimes, what each one **supports vs does not support**, and the **parameters / environment
variables** it reads. A "harness" is the agent-runtime technology that executes a run (the SDK,
loop, and tool surface) — see [`../GLOSSARY.md`](../GLOSSARY.md): *"what runs the agent"*.

> **Honesty first.** "Registered" ≠ "works". This doc states the *verified* status of every
> runtime. Do not read a `scaffold-experimental` row as a runnable production agent.

## Status legend

| Status | Meaning | Verified how |
|---|---|---|
| `native-full` | Real native runtime: controller translator + durable HITL + a machine-readable event protocol (stream-JSON / JSON-RPC). Runs end-to-end. | `go/harness/claude`, `go/harness/codex` (built images, README checklists) |
| `stream-mapped` | Runs a CLI subprocess and maps **that CLI's own JSONL event stream** onto the runtime event model, so a turn produces `execute_tool` spans and token usage and not only text. One-shot per turn: no controller translator and no durable HITL. Resume is per-runtime — see the capability row, since it depends on whether the CLI will re-open its own session from an id. | `go/harness/internal/agentstream` (one parser per dialect, each fixture taken from a pinned live run) |
| `passthrough-bounded` | Runs a CLI subprocess but only maps **stdout lines → TextDelta**; the CLI has no confirmed event protocol, so no tool/subagent/MCP events. | `go/harness/deepagent` (`driver.go` NOTE — `deepagents-code` 0.2.9's `--json` covers subcommands only) |
| `scaffold-experimental` | **Published image** (one pinned `current` version, `StrictVersion` asserted, `verify-runtime-images.sh` resolves the feed) and source compiles + unit-tests offline — but there is still NO controller translator and NO upstream kagent CRD `spec.<runtime>` key, so it never runs as a *native* kagent runtime. All five are mounted on the generic `byo` Harness door in fleet-local, and each has a catalog row (see the note under §1); `qoder`, `deepagent` and `opencode` settle a tenant turn, and `deepseek` (image pin) and `gemini` (GenAI route matching) stay `experimental: true`, so they render but are never waited on and never offered in the picker. `pi`, `kilo` and `goose` were removed 2026-12-05 — each had a measured provider fix and none had a tenant that needed its objects; see [RUNTIME_IMAGES.md](./RUNTIME_IMAGES.md). | the new dirs (CSV row + build/vet/test green; in-cluster translator absent) |

## Harnesses covered

| Harness | kagent runtime id | Status | Where |
|---|---|---|---|
| Claude Code | `claude` | `native-full` | `go/harness/claude` — **already present, no code change** |
| Codex CLI | `codex` | `native-full` | `go/harness/codex` — **already present, no code change** |
| DeepAgent | `deepagent` | `passthrough-bounded` + `scaffold-experimental` | `go/harness/deepagent` |
| DeepSeek | `deepseek` | `stream-mapped` + `scaffold-experimental` | `go/harness/deepseek` |
| DeepSeek Harness (BYO reference) | `deepseek-2` (CSV image key; no CRD runtime id) | `image-only` | `go/harness/deepseek-2` — vendored kagent-dev/byo-ext PR #2 adapter + bootstrap shim, ported to kagent v1.0.0; proven on substrate (golden snapshot + two-turn session), not yet in fleet-local `BYO_RUNTIMES` |
| OpenCode | `opencode` | `stream-mapped` + `scaffold-experimental` | `go/harness/opencode` (new) |
| Gemini CLI | `gemini` | `stream-mapped` + `scaffold-experimental` | `go/harness/gemini` (new) |
| Qoder | `qoder` | `stream-mapped` + `scaffold-experimental` | `go/harness/qoder` (new) |

Design-time selectable harness names live in `HARNESS_OPTIONS`
(`packages/shared-core/src/workflow/model.js:25`, mirrored in
`public/js/workflow-designer-model.mjs:34`, pinned by
`public/js/workflow-designer-model.parity.test.mjs`). The SDK/artifact pipeline catalog is a
separate vocabulary in `packages/shared-core/src/agent/harness-catalog.json` (see PR-2 note at the
bottom).

A stored node's `harness` is not limited to that list: a name the cluster reported from
`GET /api/workflows/kagent/capabilities` is kept when it is a valid Kubernetes name, so a
tenant-authored Harness is bindable without a code change here. What the list *does* decide is
which of the CRD's four engine keys (`kagent|codex|claude|byo`) a designer name renders on —
`HARNESS_ENGINES` in `packages/shared-core/src/workflow/materialize.js` maps `claude-code`,
`codex` and `kagent`, and everything else falls back to the `kagent` engine key. The five
generic runtimes therefore render as an ordinary kagent Harness here even though this table
says their in-cluster door is `byo`: a `byo` Harness is only valid with a pinned
`spec.workload.image`, and `renderRuntimeCrss` deliberately never writes an image tag (§5.1 of
[`WORKFLOWS_APPLICATION_FLOW.md`](./WORKFLOWS_APPLICATION_FLOW.md)). `harnessEngineInfo` answers
`mapped: false` for those rows and `POST /api/workflows/:id/preflight` raises
`harnessEngineUnmapped`, so the mismatch is visible in the designer instead of becoming a
`Ready=False` Agent in a namespace.

## 1. Capability matrix

`✅` supported · `◑` partial / limited · `⛔` not supported · `❓` the driver maps no event for it,
and the CLI's contract for it is unconfirmed.

| Capability | Claude Code | Codex | DeepAgent | DeepSeek | OpenCode | Gemini CLI | Qoder |
|---|---|---|---|---|---|---|---|
| Streaming text (deltas) | ✅ | ✅ | ◑ (stdout lines) | ◑ (per message) | ◑ (per part) | ◑ (per message) | ✅ |
| Thinking blocks reach the reader (`Thought` part) | ◑ (a `thinking_delta`, or a `thinking` block in the assistant envelope, becomes a `Thought`; the CLI writes them only when the model thinks) | ⛔ (token count only) | ⛔ | ✅ | ✅ | ⛔ (no usage field mapped) | ◑ (same shared Claude-dialect reader as column one; `sink.go:26` already turned the event into a `ReasoningDelta`, so the parse was the only missing half) |
| Tool-call events | ✅ | ✅ | ⛔ | ✅ | ✅ | ✅ | ✅ |
| Tool-result events | ✅ | ✅ | ⛔ | ✅ | ✅ | ✅ | ✅ |
| Per-call token usage | ✅ | ✅ | ⛔ | ✅ (no model name) | ✅ (no model name) | ◑ (once per run) | ✅ |
| HITL approval / subtask pause (`runtime.PendingTurn`) | ✅ | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ◑ (live-ask tier: the turn pauses inside the CLI process, so it is not a `PendingTurn` park and no restart survives it. The rules it pauses on are `QODER_ASK_TOOLS`, which the tenant renders with `AskUserQuestion` as its default, so a deployed qoder run does wait for a human) |
| Session / continuation resume | ✅ | ✅ | ✅ (CLI thread) | ✅ (CLI session) | ⛔ | ⛔ | ⛔ |
| Task cancellation | ✅ | ✅ | ◑ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) |
| Subagents (child agents) | ◑ shared local only | ◑ shared-agents, no child-approval | ⛔ | ❓ | ❓ | ❓ | ❓ |
| Skills | ✅ (+ plugin skills) | ✅ (plugin-selected) | ⛔ | ❓ | ❓ | ❓ | ❓ |
| Plugins | ✅ | ◑ (no hooks/commands/exec/implicit-MCP) | ⛔ | ❓ | ❓ | ❓ | ❓ |
| MCP — remote servers | ◑ HTTP+SSE whole-server | ◑ Streamable-HTTP + allowed-tools | ⛔ | ❓ | ❓ | ❓ | ❓ |
| MCP — per-tool selection | ⛔ (planned) | ✅ | ⛔ | ❓ | ❓ | ❓ | ❓ |
| MCP — HITL approval | ✅ | ✅ | ⛔ | ❓ | ❓ | ❓ | ◑ (ask rules accept `mcp__<server>__*`, but no BYO harness wires an MCP server for one to gate) |
| Built-in tools | ✅ | ✅ | ◑ | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) |
| Attached files reach the agent | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) |
| Runs under egress proxy (no raw key in agent) | ✅ | ✅ | ✅ | ◑ (substitution renders; no published image dials that origin) | ✅ (a tenant turn reached the LiteLLM origin and had its key substituted) | ◑ (substitution renders; the ADK reader landed, no tenant turn observed yet) | ⛔ (hosted-only) |
| In-cluster kagent execution | ✅ | ✅ | ✅ (`byo` Harness) | ◑ (`byo` Harness, no published image routes the tenant LiteLLM) | ✅ (`byo` Harness; the digest now carries `config.FromADK` and a tenant turn completed) | ◑ (`byo` Harness; the ADK reader landed, the pinned digest predates it) | ✅ (`byo` Harness) |
| Cross-session memory — recall (bound claude-mem MCP server) | ✅ (HTTP+SSE whole-server) | ✅ (Streamable-HTTP) | ⛔ (no MCP config) | ❓ | ❓ | ❓ | ❓ |
| Cross-session memory — capture (lifecycle hooks in the image) | ⛔ (no node/bun runtime) | ⛔ (no node/bun runtime) | ⛔ (python-slim) | ⛔ (no hook file to register) | ⛔ | ⛔ | ◑ (see §6) |

Notes:
- The `stream-mapped` cells come from the pinned-CLI fixtures in
  `go/harness/internal/agentstream`, not from each vendor's docs: every dialect was captured
  from a live run of the image this repo pins, and each parser's test uses those bytes.
  Text is incremental (`◑`) wherever the CLI commits a whole message or part per event rather
  than a token delta — the Claude Code dialects (`claude`, `qoder`) are the only ones that stream deltas.
- `Per-call token usage` is `◑ (once per run)` where the CLI reports totals only in its terminal
  event: those become a usage-only `ModelCall` (counters, no `chat` span and no timing), which is
  what gemini does. opencode reports per `step_finish`, and no opencode/dsh event
  ever names the model, so the executor labels those calls with the configured model.
- `Thinking blocks reach the reader` is `runtime.EventSink.ReasoningDelta` → an A2A text part
  carrying `kagent.dev/a2a/thought`, which is what the BFF's `isThoughtPart` and the SPA's
  "Thinking…" row read. Two dialects report the block as text the parser can forward: dsh's
  `thinking` and opencode's `reasoning` part — and
  opencode needs `run --thinking`, which its driver passes, because the CLI otherwise counts
  reasoning tokens without ever writing the block to its stream. The others
  carry thinking at most as a token count (`ModelCall.ReasoningOutputTokens`), so the answer stays
  clean and the reasoning is invisible to a reader; gemini maps neither. A `⛔` here is not a
  missing feature in the CLI — these tools do emit thinking blocks — it is what our parser carries
  out of the stream today.
- `⛔` on HITL is structural, and it is also the shipped decision: these drivers start a fresh
  process per turn and never hand a tool call back for approval — the CLI runs it unattended inside
  the sandbox. A risk-only gate needs a list of tools to ask about, and on the `byo` door only
  `qoder` has one (`QODER_ASK_TOOLS`, see the two-shapes note below); the rest of the door has no
  source for a list, so an ask port there would be armed by nothing.
- `⛔` on resume means the same fresh process, and that alone does not decide the cell: what decides
  it is whether the CLI keeps its own session state on disk and will re-open it from an id. DeepAgent
  and DeepSeek are `✅` for exactly that reason — each binds the continuation **from the CLI's own id**
  (deepagent from the `Thread: <uuid>` line on stderr, deepseek from the `session` NDJSON event) and
  replays it on the next turn (`-r <thread>`, `--session-id <id>`) against session files in
  `DurableDir`. The three remaining `⛔`s are the shape these two had before this branch: each
  fabricates a uuid when the runtime supplies no continuation id and hands it only to
  `sink.SessionStarted` — never to the CLI — so replaying it would be a name with no state behind it.
  Verification boundary: the deepagent in-cluster canary settled a single turn, and resume was proven
  locally against the pinned images (a second turn on the bound thread re-opened it, with the
  transcript growing 2→4 and 3→5 events); the in-cluster `sessions` row proves the bind, not the
  replay.
- `Attached files reach the agent` is ONE mechanism, not ten: `attachments.Prepare` writes the upload
  to `<workspace>/.fleet/attachments/<name>` (mode `0600`, browser-supplied name sanitised) and
  appends the workspace-relative path to the prompt, and every driver now runs its turn through it.
  No driver passes a native attachment flag — `codex exec -i` and `opencode run -f`
  exist on the versions installed on a dev laptop, but those drift from the image this repo pins
  (`opencode` 2.1.4 local against 1.19.6 pinned) and an option the pinned CLI rejects ends the turn.
  The row claims only what is proven here: the bytes reach the sandbox. Whether an *image* reaches
  the model is a second question, answered by each CLI's own file tool and unverified per CLI.
  A part that arrived as a URL only is never fetched (an actor's egress is a capability),
  and one turn is capped at 20 MB per file and in total by the executor.
  `go/harness/internal/attachmentstest` is what proves the wiring per driver — a driver that declared
  support without calling `Prepare` would silently drop the upload, because the executor stops
  describing the file the moment support is declared. Claude and Codex are wired through the same
  helper but are untested at driver level: those two `internal/driver` packages have no test harness.
- Claude `✅`/`◑` cells come from the checked lists in `go/harness/claude/README.md:21-31,99-104`
  (streaming over A2A, built-in tools, shared local subagents, standalone+plugin skills, HTTP/SSE
  MCP whole-server, HITL MCP approval; **not yet**: per-tool MCP selection, dedicated/nested subagents).
- Codex cells from `go/harness/codex/README.md:28-45` (Streamable-HTTP MCP with allowed-tools, native
  shared agents, per-server MCP approval, plugin-selected skills; **explicitly not advertised**:
  `tokenPassthrough`, custom TLS, legacy SSE MCP, dedicated agents, checkpoint/fork).
- The `❓` cells for the `stream-mapped` runtimes now mean something narrower than before: the
  driver has a confirmed event protocol, but it maps no subagent/skill/plugin/MCP *configuration*
  from the compiled spec. Those become `✅`/`⛔` per runtime once the harness passes the equivalent
  of what `go/harness/claude/internal/adapter` writes for Claude.
- Five runtimes share the generic in-cluster door: `qoder`, `deepagent`, `deepseek`,
  `opencode`, `gemini`. The Harness CRD has exactly one key per
  adapter it knows (`kagent|codex|claude|byo`), so none of them needs a `spec.<runtime>`
  key or a controller translator — the tenant renders each as a **`byo`** Harness
  (`workload.image` + `workload.command`) and the image must read the ADK bootstrap
  document itself. See `docs/RUNTIME_IMAGES.md` and
  `fleet-local/apps/control-plane/src/onboarding/tenant-values.ts`. Two halves then decide
  whether a turn is possible:
  - **Decode the bundle.** All five compile it in `config.FromADK`. Two (`opencode`, `gemini`)
    share `go/harness/internal/adkconfig` behind `config.Load`; `qoder`, `deepagent`
    and `deepseek` still carry a local projection of the same document. Until the scaffolded
    runtimes gained their reader, a `byo` bundle died at
    `decode config: json: unknown field "runtime"` before the CLI started — so this half is only
    decidable from the image each row pins, not from the source tree.
  - **Boot the image that carries it.** `qoder`, `deepagent` and `opencode` are `✅`: a tenant turn ran
    through each (`opencode`'s digest is the rebuild carrying its loader, and the turn answered on
    the row's own Nemotron id). `deepseek` and `gemini` are `◑`: the first for its image pin, the
    second because its GenAI route only matches a single-segment model group — an image and a
    routing gate, not a missing turn.
  The door is not parity: a `byo` run has no translator, so its model credential arrives by
  EgressPolicy header substitution — for qoder, on Qoder's own bearer origins; for every
  LiteLLM-dialing runtime (`byoDialsTenantLitellm`), the tenant virtual key on the in-cluster
  LiteLLM origin — and the Actor is handed an inert placeholder. Every row that is not `✅`
  stays `experimental` in the fleet-local catalog: rendered, never waited on, absent from the
  chat picker.
- **HITL has two shapes, and only one of them is a park.** `claude` and `codex` return a
  `runtime.PendingTurn`: the turn is paused with state the Actor can restore, so the request survives
  a restart and a resume continues it. `qoder` implements the live tier instead — qodercli's
  `--permission-prompt-tool stdio` writes a `control_request` on stdout and blocks until the driver
  answers on stdin, so the pause lives inside the CLI process. An Actor restart mid-ask therefore
  loses the turn, and `liveTurn.Resume` answers `runtime.ErrSessionAbandoned` once the process is
  gone rather than re-running a model turn the human never saw. Two invariants hold that up: the
  `ask` list must name at least one rule — projected into `--settings` as
  `{"permissions":{"ask":[…]}}` inline JSON, because `--permission-mode default` on its own produces
  no asks at all — and in ask mode the prompt is positional, since `--permission-prompt-tool stdio`
  conflicts with `--input-format stream-json`.
- **Which tools park is `QODER_ASK_TOOLS`.** A comma-separated list of qodercli permission rules,
  read by `qoder/config.ApplyEnvironment` (which outranks the mounted document) and rendered by
  `fleet-local/apps/control-plane/src/onboarding/tenant-values.ts` onto the qoder harness env only —
  as a `value`, never a `valueFrom`: the harness env carries the inert PAT and the endpoint, and the
  ask list is a policy knob, not a credential. `config.ts` defaults it to `AskUserQuestion` so a
  normal render names that rule; naming nothing leaves the entry off the harness, which then applies
  its own `AskUserQuestion` default; naming it empty is the unattended opt-out. The default is `AskUserQuestion` alone, and deliberately not the
  model's whole tool set: that one already returns `isError` when nothing waits, so a run that never
  reaches a human is no worse than today, while a `bash` rule with no one attached to the run
  converts a fast wrong answer into an indefinite hang. Widening the list is an operator choice, to
  be made knowing a run now blocks until someone answers it.
- **`AskUserQuestion` is a model tool call, not a permission decision.** The `can_use_tool` frame
  carries its questions in `input.questions`, so the park is keyed on the tool call id and the answer
  must echo the parked request id with `{"answers":[{"answer":[…]}]}` in question order — which is
  what `interrupt.metadata.hitl` carries to the browser and `structuredResume` turns back into the
  `tool_result`. Free text stays the fallback for any pause whose payload will not parse.
- The qoder `byo` door wires MCP: `config.FromADK` turns the bundle's `agent.http_tools` into a
  `--mcp-config` document (server name = the URL's first DNS label, so it matches the
  `RemoteMCPServer` CR), which is what gives a `mcp__<server>__*` `ask` rule something to gate there.
  The ADK message carries no server name and the CLI config schema has no tool allowlist, so the whole
  bound server is exposed. On a door that wires nothing, `ask` rules of that form have nothing to
  gate, and `templates[].mcp.requireApproval` is marked only
  for a `durable` row: `requireApproval` is read by the `claude` harness alone
  (`go/harness/claude/internal/adapter` `approvalServerNames`), so a `live` row that advertised it was
  a flag no harness would honor. The catalog claim is per mode — `HITL_CAPABLE_RUNTIMES` in
  `fleet-local/packages/shared`, with `parseModelCatalog` refusing a row whose claimed tier its
  runtime cannot serve — so the picker can promise a live pause and nothing stronger.
- The `Subagents` `◑` cells are load-bearing for the pack track, not cosmetic:
  [`egm`](../deploy/kagent/egm) is the first pack whose core workflow *is* a
  fresh-eyes child session (`agents/comprehension.md` etc. mounted at the plugin
  root), so on both Claude and Codex it degrades to the parent role-playing the
  reviewer prompt. That is why its matrix cells are `declared` with a
  `limitations` entry rather than `unsupported` — see
  [PLUGIN_SUPPORT_MATRIX.md](./PLUGIN_SUPPORT_MATRIX.md#a-packs-skills-are-not-always-the-whole-pack).

## 2. Model-family & provider compatibility

Model families are data, not a constant: `agent/registry/model-families.json`
(lists `anthropic`, `openai`, `bedrock`, `vertexai`, `gemini`, `qoder`, `byok`)
loaded by `agent/model-families.js` and served to the designer through
`GET /api/workflows/catalog`.

| Harness | Native model family(s) | Managed-provider notes |
|---|---|---|
| Claude Code | `anthropic`, `bedrock` (bearer) | Anthropic API keys + Bedrock bearer injected by gateway; AWS IAM keys and Vertex SA keys rejected by compiler (`claude/README.md:34-36`) |
| Codex | `openai` (Responses API), `bedrock` bearer | `AWS_BEARER_TOKEN_BEDROCK`; ChatGPT backend for deep-agent path |
| DeepAgent | `openai`-compatible / byok | provider-driven via `requiresProvider` |
| OpenCode | `byok`, `openai`-compatible | providers set in `opencode.json` with `{env:…}` substitution |
| Gemini CLI | `gemini`, `vertexai` | `GOOGLE_GENAI_USE_VERTEXAI` switches API vs Vertex |
| Qoder | hosted Qoder only | `requiresProvider: qoder`; org's own Qoder account |

## 3. Egress / proxy routing

The canonical prefix→upstream map is `EGRESS_ROUTES`
(`packages/shared-core/src/egress.js:71-141`). Deployed agents hold only the
`SENTINEL_TOKEN`; the egress-proxy sidecar strips it and injects the real credential
(`services/proxy/src/credentials.js`). Unset `EGRESS_PROXY_URL` is trusted-local-only.

| Harness / family | Route prefix | Auth kind | Secret key |
|---|---|---|---|
| Anthropic (Claude) | `/anthropic` | `claude` | `anthropicApiKey` |
| OpenAI / Codex Responses | `/openai` | `codex-api` / `codex-chatgpt` | `openaiApiKey` / `codexTokenBundle` |
| Bedrock bearer | (AWS SDK, gateway-injected) | — | — |
| Gemini API | `/gemini`, `/gemini-native` | `apiKey` | `geminiApiKey` |
| LangSmith LLM GW | `/llmgw` | `llm-gateway` | `langsmithGatewayApiKey` |
| AgentGateway | `/agentgw` | `apiKey` | `fleetGatewayApiKey` |
| OpenRouter / HF | `/openrouter` `/hf` | apiKey | `openrouterApiKey` / `huggingfaceApiKey` |

- **Qoder cannot be proxied.** The sidecar cannot broker the qodercli endpoint, so a proxied Qoder
  run fails closed with `runtime_unavailable` (503): `packages/shared/src/agent/harnesses/qoder.js`.
- LLM Gateway is a **per-request feature flag** (`X-AI-Fleet-Llm-Gateway: langsmith`) gated by
  `LLM_GATEWAY_ENABLED`. Mode list is `CONFIG.LLM_GATEWAY_MODES`
  (`packages/shared-core/src/config.js`) — never re-spell `=== 'langsmith'` mid-pipe. The flag changes
  **routing only**, never model selection (`llm.js` `wireModelId`). See
  [`LLM_GATEWAY.md`](./LLM_GATEWAY.md).

## 4. Parameters / environment variables

Two columns: **read today in repo** (cited) vs **proposed for scaffold** (upstream docs —
verify against the pinned CLI before trusting; none are asserted at runtime yet).

### native-full / passthrough runtimes (grounded in repo)

| Harness | Env / params (repo-cited) | Source |
|---|---|---|
| Claude | `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`/`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN`, `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`, `GOOGLE_APPLICATION_CREDENTIALS`, `KAGENT_CLAUDE_GOOGLE_CREDENTIALS_JSON`, `KAGENT_CLAUDE_MCP_CREDENTIAL_*`, `CLAUDE_CONFIG_DIR`, `DISABLE_UPDATES`, `CLAUDE_CODE_MAX_RETRIES`, `IS_SANDBOX`, `CLAUDE_CODE_ENABLE_TELEMETRY` | `go/harness/claude/config/config.go:25-56` (`OwnsEnvironment`) |
| Codex | `CODEX_HOME`, `KAGENT_BOOTSTRAP_JSON`, `AWS_BEARER_TOKEN_BEDROCK`; `CODEX_OPENAI_BASE_URL`→`/openai`, `CODEX_CHATGPT_BASE_URL`→`/codex`, `CODEX_BACKEND`, `CODEX_OPENAI_MODEL`, `CODEX_CLIENT_VERSION` | `go/harness/codex/` + `packages/shared-core/src/config.js:281-324` |
| DeepAgent | `DEEPAGENTS_CODE_AUTO_UPDATE=0`, `DEEPAGENTS_HOME` (durable), `DEEPAGENTS_CODE_OFFLINE=1`, `DEEPAGENTS_CODE_READ_PROJECT_DOTENV=0`, `DEEPAGENTS_CODE_MEMORY_AUTO_SAVE=0`, executable `deepagents-code`; `HOME`/`XDG_*` sandboxed | `go/harness/deepagent/config/config.go:18-45` |
| DeepSeek | executable `dsh`, `DSH_HOME` (durable); dsh reads no update-control variable | `go/harness/deepseek/config/config.go:19-40` |
| Qoder (JS) | `QODER_PERSONAL_ACCESS_TOKEN`, `QODERCLI_PATH`, `QODER_MODEL` | `packages/shared-core/src/config.js:483-493`, `store.js:717` |
| Common agent env | `EGRESS_PROXY_URL`, `STREAM_TOKEN_SERVICE_URL`, `LANGFUSE_*` (basic-pair), `LLM_GATEWAY_FLAG` | `packages/shared/src/config.js`, `egress.js` |

### scaffold-experimental runtimes (image published + CLI pin asserted; provider env still to verify)

| Harness | Executable | Update control (verified against the pinned bundle) | Other env (proposed) |
|---|---|---|---|
| OpenCode | `opencode` | `OPENCODE_DISABLE_AUTOUPDATE` — set by the adapter | **no longer proposed — implemented:** the adapter writes `opencode.json` with provider `fleet` (`npm @ai-sdk/openai-compatible`, baseURL/API key as `{env:OPENAI_BASE_URL}` / `{env:OPENAI_API_KEY}` references), `models` keyed by the full `openrouter/…` alias, and agent `fleet` (`mode: primary`, the bundle instruction verbatim); `OPENCODE_CONFIG` points at it and `OPENCODE_DISABLE_PROJECT_CONFIG=1` keeps a repo `opencode.json` from overriding the tenant's model. Driver passes `--model fleet/<alias>` and `--agent fleet` |
| Gemini CLI | `gemini` | no env: the adapter writes `{"general":{"enableAutoUpdate":false}}` to `$GEMINI_CLI_HOME/.gemini/settings.json` (the CLI treats `GEMINI_CLI_HOME` as the user's home, so a file beside that directory is never read) | `GEMINI_API_KEY`/`GOOGLE_API_KEY`; `GEMINI_SYSTEM_MD` (instruction file the adapter materializes); `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` |
| Qoder | `qodercli` | none: `autoUpdate` is a config-file setting, and none of the 103 env names the bundle registers is update-related | `QODER_PERSONAL_ACCESS_TOKEN` (token), `QODERCLI_PATH` — **fail closed under proxy**. `QODER_ASK_TOOLS` is read by the harness (`qoder/config.ApplyEnvironment`), not by the CLI, and is a policy knob rather than a credential: see the HITL bullet above |

The column above is *provider env the CLI reads*. What gates a `byo` mount is a different
thing: whether that runtime's `config` package decodes the ADK bundle at all. All five remaining
scaffolds do, so `gemini`'s `experimental` row is not a decode gate — its CLI dials the tenant
LiteLLM's GenAI route, which only matches a model group with a single name segment.

Where a CLI has no update-control variable, the guarantee that a turn runs against the audited
build is the image pin plus `Validate`'s `--version` assertion — never an environment variable.
The names this column previously listed for Gemini and Qoder (`GEMINI_CLI_DISABLE_AUTO_UPGRADE`,
`QODER_DISABLE_AUTO_UPDATE`) were invented and read by
nothing; they were removed from the adapters on 2026-12-03 after grepping each pinned bundle for the
name (a 0-hit count is the proof). The Kilo and Goose equivalents were wrong for the same reason and
left with those runtimes. `gemini` additionally takes no `--system-prompt` flag and refuses an
untrusted cwd, so its instruction travels as `GEMINI_SYSTEM_MD` and the driver passes `--skip-trust`.
Each `gemini` claim was then re-checked *behaviourally* against `gemini-runtime:0.71.1`, the version
#389 rotated to: `--system-prompt` fails argument parsing (`Unknown arguments: system-prompt, systemPrompt`),
an untrusted directory both prints `Approval mode overridden to "default"` and ends the run, a malformed
`$GEMINI_CLI_HOME/.gemini/settings.json` is reported by that exact path, `GEMINI_SYSTEM_MD` pointing at a
missing file fails the turn with `missing system prompt file`, and a run with all four in place reaches the
`init` event and stops only at the fake API key.
The same pass over the remaining scaffolds turned up two facts worth keeping (`pi` produced a
third, recorded in git history alongside its row). Scanning a bundle for a name is
only valid at the path the CLI actually ships: `deepagents-code` is a uv tool
(`/usr/local/share/uv/tools/deepagents-code`), not a node module, so a `node_modules` scan reports
that path missing rather than the names absent — all five `DEEPAGENTS_*` names are read, at the uv
root. `dsh` is the inverse case: 500 hits for `DSH_HOME` and none for the `DSH_VERSION` its
Dockerfile sets, which is an image label, not a knob.

Each runtime now has a `go/harness/runtime-images.csv` row (`current: true`, one pinned version), a
`resolve_url` entry in `scripts/verify-runtime-images.sh`, and a `Production()` config that sets
`ExpectedVersion: Pinned<X>Version` with `StrictVersion: true` — so a `--check` or a turn asserts the exact
CLI the image installs. Pinned versions / packages:

| Runtime | Package (feed) | Pinned version |
|---|---|---|
| OpenCode | npm `opencode-ai` | 1.19.6 |
| Gemini CLI | npm `@google/gemini-cli` | 0.71.1 |
| Qoder | npm `@qoder-ai/qodercli` (provides the `qodercli` bin) | 1.1.97 |

What is still **not** asserted: `runtime_telemetry.runtime` stays empty on each scaffold (the weaver
registry has no entry for these runtimes, so a span would emit an unknown runtime string), and the
disable-update / provider env names marked *proposed* above need confirmation against each vendor's docs.
Publishing the image proves the CLI installs and version-checks; it does **not** mean the fleet can
dispatch an in-cluster kagent turn (no CRD `spec.<runtime>` key, no controller translator). See the honesty
guards in `go/harness/README.md`.

## 5. Harness CR appendix (`api.kagent.dev/v1alpha3`)

The platform-managed `Harness` selects the runtime; the `Agent` references it (`harnessRef`) and
defines behavior inline. Only `spec.claude`/`spec.codex` exist today. The blocks below are the
**proposed** shape for the new runtimes and **require upstream kagent CRD support** that is not in
this repo — they are documentation of intent, not deployable manifests. Nothing here is what
fleet-local deploys: its chart renders one `spec.byo` Harness per mounted runtime
(`image` + `command` + inert env), which is why no `spec.<runtime>` key has ever been needed.

```yaml
# REQUIRES upstream kagent CRD support — spec.opencode is not in this repo
apiVersion: api.kagent.dev/v1alpha3
kind: Harness
metadata: { name: opencode, namespace: kagent }
spec:
  opencode: {}
  substrate:
    workerPoolRef: { name: kagent-default }
    snapshotPolicy: { location: s3://ate-snapshots/kagent/ }
```

The same `spec.<runtime>: {}` pattern is proposed for `gemini` and `qoder`.
A runnable, real example (using an already-working runtime) is
[`deploy/gcp/terraform-substrate-gke/examples/kagent-litellm-harness.yaml`](../deploy/gcp/terraform-substrate-gke/examples/kagent-litellm-harness.yaml)
— a tenant-namespaced `Harness`+`Agent` with LiteLLM egress. `renderAgentCrd` renders only the
`Agent` + a `harnessRef` reference (`packages/shared-core/src/agent/kagent.js:107-172`); it does not
emit a `Harness` CR.

## 6. Cross-session memory (claude-mem) per harness

Memory is one shared worker behind a project-pinning guard (`fleet-local/deploy/claude-mem/`), and each
harness reaches it over two independent paths. A harness can have either, both, or neither:

- **Recall** = the bound `RemoteMCPServer` (the guard's MCP path). It needs only whatever MCP support the
  driver already has, so it follows the `MCP — remote servers` cell above and nothing else. Nothing in
  the control plane injects memory text into a turn: the model calls `search`/`session_start_context`
  itself.
- **Capture** = claude-mem's own lifecycle hooks, which must live **inside the runtime image** because
  they run at the harness's session boundaries. That requires a Node or bun runtime in the image and a
  file the CLI reads hooks from, so it is the scarcer of the two.

| Harness | Capture | Why |
|---|---|---|
| Qoder | ◑ | The only image that ships the hook client today: `go/harness/qoder/Dockerfile` clones claude-mem at the tag the memory image clones (`v17.1.1`), copies `hook-service.cjs` + `bun-runner.js` to `/opt/claude-mem/scripts/`, puts bun at `/usr/local/bin/bun`, and registers `/data/.qoder/hooks/hooks.json` (qodercli's home-scope `<configDir>/hooks/hooks.json`; `$HOME=/data`). Marked `◑` because the image behaviour is measured and the in-cluster two-turn recall is not yet. |
| Claude Code, Codex | ⛔ | alpine + musl CLI, no node/bun to run the hook client. Codex additionally needs an interactive hook-trust decision a headless actor cannot make. |
| DeepAgent | ⛔ | python-slim: no JS runtime for the hook client. |
| DeepSeek | ⛔ | `dsh` has hook *events* in its types and a "hooks bridges" plugin in `docs/subsystems/shell.md`, but no documented hooks file and no hook keys in `dsh --profile headless --dump-config-schema`. Ship it once the bridge from a dsh turn to `SessionStart`/`UserPromptSubmit`/… is identified. |
| OpenCode, Gemini CLI | ⛔ | no hook layer added to these images. |

Two properties the platform depends on, both from the pinned client rather than from inference:

- **Capture can never fail or break a turn.** Every registered event exits `0` printing
  `{"continue":true}` with the worker's port closed (measured in `qoder-runtime:memhooks` as uid 65532),
  and delivery runs on a 250 ms budget. A memory outage costs memory, never the turn — which is the
  point: the earlier BFF-side adapter wrote into the user's message and got `TASK_STATE_FAILED`, billing
  runs that executed nothing.
- **Only some events are durable.** `observation`, `file_edit` and `summarize` are *live handoffs* —
  `src/shared/observer-work-policy.ts:6` + `src/cli/live-observer-event.ts:10` ("no disk outbox,
  background child, or delivery retry"), so an unreachable worker drops them. `session_end`,
  `subagent_stop`, `advisor_calls` and `deliverables` go through the spool outbox
  (`src/cli/spool-hook-event.ts:224-234`) and are retried. Hence `SessionEnd` is the load-bearing capture
  event, and the outbox is kept out of the Actor snapshot by `CLAUDE_MEM_DATA_DIR=/tmp/claude-mem`.
- **The observer needs a provider.** With `CLAUDE_MEM_OBSERVER_ENABLED=false` the worker records sessions
  and prompts — a captured prompt is recallable — but an ingested tool event is consumed without writing
  an `observations` row (`docs/remote-worker-capture.md:84-87`: "An acknowledgement proves durable
  capture handoff, not observer success"). Full capture value needs
  `CLAUDE_MEM_PROVIDER=openai-compatible` pointed at in-cluster LiteLLM, which is an operator opt-in.

No credential is in any of these images. The hook reads the inert egress placeholder from the Harness
`spec.env` and sends it as the ingest bearer; kagent's `EgressPolicy` substitutes the tenant's guard
token on that one origin. `PreToolUse` is deliberately unregistered: it would put a network hop inside
the metered stream window on every tool call.

The pack is also a row on the plugin track —
[`PLUGIN_SUPPORT_MATRIX.md`](./PLUGIN_SUPPORT_MATRIX.md) carries `claude-mem` at 17.1.1 with the memory
skills that *do* mount as a bundle, and
`requirements.appliedTo` naming this image layer as the capture path. Read that row for what an agent
gets from an OCI mount; read this section for what a harness can actually capture.

## PR-2 boundary

`opencode` and `qoder` already appear in the **SDK/artifact catalog**
(`packages/shared-core/src/agent/harness-catalog.json`) as `experimental`/`available`; `gemini-cli`
does not. That catalog also carries a `pi` id, which is the third-party plugin-pack harness, not the
`go/harness/pi` row removed on 2026-12-05. Adding an entry to that catalog is a separate change that forces lockstep edits
across `registry/schema.js`, `registry/sources.json`, `scripts/harness-registry/artifact-builder.js`,
and `.github/workflows/sync-harness-registry.yml` (exact-key-set + hardcoded-count enforcement). That
ECC build pipeline is orthogonal to the kagent format documented here.
