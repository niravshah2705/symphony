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
| `scaffold-experimental` | **Published image** (one pinned `current` version, `StrictVersion` asserted, `verify-runtime-images.sh` resolves the feed) and source compiles + unit-tests offline — but there is still NO controller translator and NO upstream kagent CRD `spec.<runtime>` key, so it never runs as a *native* kagent runtime. All eight are mounted on the generic `byo` Harness door in fleet-local, and each has a catalog row (see the note under §1); `qoder`, `deepagent` and `opencode` settle a tenant turn, `deepseek` is gated on its image pin, and `gemini`, `pi`, `kilo`, `goose` have no ADK config loader yet — those five stay `experimental: true`, so they render but are never waited on and never offered in the picker. | the 6 new dirs (CSV row + build/vet/test green; in-cluster translator absent) |

## Harnesses covered

| Harness | kagent runtime id | Status | Where |
|---|---|---|---|
| Claude Code | `claude` | `native-full` | `go/harness/claude` — **already present, no code change** |
| Codex CLI | `codex` | `native-full` | `go/harness/codex` — **already present, no code change** |
| DeepAgent | `deepagent` | `passthrough-bounded` + `scaffold-experimental` | `go/harness/deepagent` |
| DeepSeek | `deepseek` | `stream-mapped` + `scaffold-experimental` | `go/harness/deepseek` |
| OpenCode | `opencode` | `stream-mapped` + `scaffold-experimental` | `go/harness/opencode` (new) |
| Gemini CLI | `gemini` | `stream-mapped` + `scaffold-experimental` | `go/harness/gemini` (new) |
| Pi | `pi` | `stream-mapped` + `scaffold-experimental` | `go/harness/pi` (new) |
| Qoder | `qoder` | `stream-mapped` + `scaffold-experimental` | `go/harness/qoder` (new) |
| Kilo | `kilo` | `stream-mapped` + `scaffold-experimental` | `go/harness/kilo` (new) |
| Goose | `goose` | `stream-mapped` + `scaffold-experimental` | `go/harness/goose` (new) |

Design-time selectable harness names live in `HARNESS_OPTIONS`
(`packages/shared-core/src/workflow/model.js:13`, mirrored in
`public/js/workflow-designer-model.mjs:34`, pinned by
`public/js/workflow-designer-model.parity.test.mjs`). The SDK/artifact pipeline catalog is a
separate vocabulary in `packages/shared-core/src/agent/harness-catalog.json` (see PR-2 note at the
bottom).

## 1. Capability matrix

`✅` supported · `◑` partial / limited · `⛔` not supported · `❓` the driver maps no event for it,
and the CLI's contract for it is unconfirmed.

| Capability | Claude Code | Codex | DeepAgent | DeepSeek | OpenCode | Gemini CLI | Pi | Qoder | Kilo | Goose |
|---|---|---|---|---|---|---|---|---|---|---|
| Streaming text (deltas) | ✅ | ✅ | ◑ (stdout lines) | ◑ (per message) | ◑ (per part) | ◑ (per message) | ✅ | ✅ | ◑ (per part) | ◑ (per message) |
| Thinking blocks reach the reader (`Thought` part) | ⛔ (token count only) | ⛔ (token count only) | ⛔ | ✅ | ✅ | ⛔ (no usage field mapped) | ⛔ (token count only) | ⛔ (token count only) | ✅ | ✅ |
| Tool-call events | ✅ | ✅ | ⛔ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Tool-result events | ✅ | ✅ | ⛔ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Per-call token usage | ✅ | ✅ | ⛔ | ✅ (no model name) | ✅ (no model name) | ◑ (once per run) | ✅ | ✅ | ✅ (no model name) | ◑ (once per run) |
| HITL approval / subtask pause (`runtime.PendingTurn`) | ✅ | ✅ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ | ◑ (live-ask tier: the turn pauses inside the process, so it is not a `PendingTurn` park; nothing compiles `ask_tools`, and no `byo` row may claim `hitl`, so deployed runs are unattended by design) | ⛔ | ⛔ |
| Session / continuation resume | ✅ | ✅ | ✅ (CLI thread) | ✅ (CLI session) | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ | ⛔ |
| Task cancellation | ✅ | ✅ | ◑ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) | ✅ (proc group) |
| Subagents (child agents) | ◑ shared local only | ◑ shared-agents, no child-approval | ⛔ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| Skills | ✅ (+ plugin skills) | ✅ (plugin-selected) | ⛔ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| Plugins | ✅ | ◑ (no hooks/commands/exec/implicit-MCP) | ⛔ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| MCP — remote servers | ◑ HTTP+SSE whole-server | ◑ Streamable-HTTP + allowed-tools | ⛔ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| MCP — per-tool selection | ⛔ (planned) | ✅ | ⛔ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| MCP — HITL approval | ✅ | ✅ | ⛔ | ❓ | ❓ | ❓ | ❓ | ◑ (ask rules accept `mcp__<server>__*`, but no BYO harness wires an MCP server for one to gate) | ❓ | ❓ |
| Built-in tools | ✅ | ✅ | ◑ | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) | ◑ (CLI defaults) |
| Attached files reach the agent | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) | ✅ (workspace) |
| Runs under egress proxy (no raw key in agent) | ✅ | ✅ | ✅ | ◑ (substitution renders; no published image dials that origin) | ✅ (a tenant turn reached the LiteLLM origin and had its key substituted) | ◑ (substitution renders; the ADK reader landed, no tenant turn observed yet) | ◑ (substitution renders; the ADK reader landed, no tenant turn observed yet) | ⛔ (hosted-only) | ◑ (substitution renders; the ADK reader landed, no tenant turn observed yet) | ◑ (substitution renders; the ADK reader landed, no tenant turn observed yet) |
| In-cluster kagent execution | ✅ | ✅ | ✅ (`byo` Harness) | ◑ (`byo` Harness, no published image routes the tenant LiteLLM) | ✅ (`byo` Harness; the digest now carries `config.FromADK` and a tenant turn completed) | ◑ (`byo` Harness; the ADK reader landed, the pinned digest predates it) | ◑ (`byo` Harness; the ADK reader landed, the pinned digest predates it) | ✅ (`byo` Harness) | ◑ (`byo` Harness; the ADK reader landed, the pinned digest predates it) | ◑ (`byo` Harness; the ADK reader landed, the pinned digest predates it) |
| Cross-session memory — recall (bound claude-mem MCP server) | ✅ (HTTP+SSE whole-server) | ✅ (Streamable-HTTP) | ⛔ (no MCP config) | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ |
| Cross-session memory — capture (lifecycle hooks in the image) | ⛔ (no node/bun runtime) | ⛔ (no node/bun runtime) | ⛔ (python-slim) | ⛔ (no hook file to register) | ⛔ | ⛔ | ⛔ | ◑ (see §6) | ⛔ | ⛔ |

Notes:
- The `stream-mapped` cells come from the pinned-CLI fixtures in
  `go/harness/internal/agentstream`, not from each vendor's docs: every dialect was captured
  from a live run of the image this repo pins, and each parser's test uses those bytes.
  Text is incremental (`◑`) wherever the CLI commits a whole message or part per event rather
  than a token delta — pi and the Claude Code dialects are the only ones that stream deltas.
- `Per-call token usage` is `◑ (once per run)` where the CLI reports totals only in its terminal
  event: those become a usage-only `ModelCall` (counters, no `chat` span and no timing), which is
  what gemini and goose do. opencode/kilo report per `step_finish`, and no opencode/kilo/dsh event
  ever names the model, so the executor labels those calls with the configured model.
- `Thinking blocks reach the reader` is `runtime.EventSink.ReasoningDelta` → an A2A text part
  carrying `kagent.dev/a2a/thought`, which is what the BFF's `isThoughtPart` and the SPA's
  "Thinking…" row read. Four dialects report the block as text the parser can forward: dsh's
  `thinking`, opencode/kilo's `reasoning` part, and goose's `thinking` content block — and
  opencode/kilo need `run --thinking`, which their drivers pass, because the CLI otherwise counts
  reasoning tokens without ever writing the block to its stream. The others
  carry thinking at most as a token count (`ModelCall.ReasoningOutputTokens`), so the answer stays
  clean and the reasoning is invisible to a reader; gemini maps neither. A `⛔` here is not a
  missing feature in the CLI — these tools do emit thinking blocks — it is what our parser carries
  out of the stream today.
- `⛔` on HITL is structural, and it is also the shipped decision: these drivers start a fresh
  process per turn and never hand a tool call back for approval — the CLI runs it unattended inside
  the sandbox. A risk-only gate needs a list of tools to ask about, and the `byo` door has no source
  for one, so an ask port there would be armed by nothing (see the two-shapes note below).
- `⛔` on resume means the same fresh process, and that alone does not decide the cell: what decides
  it is whether the CLI keeps its own session state on disk and will re-open it from an id. DeepAgent
  and DeepSeek are `✅` for exactly that reason — each binds the continuation **from the CLI's own id**
  (deepagent from the `Thread: <uuid>` line on stderr, deepseek from the `session` NDJSON event) and
  replays it on the next turn (`-r <thread>`, `--session-id <id>`) against session files in
  `DurableDir`. The six remaining `⛔`s are the shape these two had before this branch: each
  fabricates a uuid when the runtime supplies no continuation id and hands it only to
  `sink.SessionStarted` — never to the CLI — so replaying it would be a name with no state behind it.
  Verification boundary: the deepagent in-cluster canary settled a single turn, and resume was proven
  locally against the pinned images (a second turn on the bound thread re-opened it, with the
  transcript growing 2→4 and 3→5 events); the in-cluster `sessions` row proves the bind, not the
  replay.
- `Attached files reach the agent` is ONE mechanism, not ten: `attachments.Prepare` writes the upload
  to `<workspace>/.fleet/attachments/<name>` (mode `0600`, browser-supplied name sanitised) and
  appends the workspace-relative path to the prompt, and every driver now runs its turn through it.
  No driver passes a native attachment flag — `codex exec -i`, `opencode run -f` and pi's `@files`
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
- Eight runtimes share the generic in-cluster door: `qoder`, `deepagent`, `deepseek`,
  `opencode`, `gemini`, `pi`, `kilo`, `goose`. The Harness CRD has exactly one key per
  adapter it knows (`kagent|codex|claude|byo`), so none of them needs a `spec.<runtime>`
  key or a controller translator — the tenant renders each as a **`byo`** Harness
  (`workload.image` + `workload.command`) and the image must read the ADK bootstrap
  document itself. See `docs/RUNTIME_IMAGES.md` and
  `fleet-local/apps/control-plane/src/onboarding/tenant-values.ts`. Two halves then decide
  whether a turn is possible:
  - **Decode the bundle.** All eight compile it in `config.FromADK`. Five (`opencode`, `gemini`, `pi`,
    `kilo`, `goose`) share `go/harness/internal/adkconfig` behind `config.Load`; `qoder`, `deepagent`
    and `deepseek` still carry a local projection of the same document. Until the last four of the
    eight gained their reader, a `byo` bundle died at
    `decode config: json: unknown field "runtime"` before the CLI started — so this half is only
    decidable from the image each row pins, not from the source tree.
  - **Boot the image that carries it.** `qoder`, `deepagent` and `opencode` are `✅`: a tenant turn ran
    through each (`opencode`'s digest is the rebuild carrying its loader, and the turn answered on
    the row's own Nemotron id). `deepseek` is `◑` because no published image routes it at the tenant
    LiteLLM — an image gate, not a missing turn.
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
  loses the turn, and the executor refuses the resume ("runtime has no parked turn to continue")
  rather than inventing a decision. Two invariants hold that up: `ask_tools` must name at least one
  rule — projected into `--settings` as `{"permissions":{"ask":[…]}}` inline JSON, because
  `--permission-mode default` on its own produces no asks at all — and in ask mode the prompt is
  positional, since `--permission-prompt-tool stdio` conflicts with `--input-format stream-json`.
  Nothing upstream compiles `ask_tools`, and no `byo` harness materializes `agent.http_tools` into
  its CLI's MCP config, so the risk-only boundary `claude` draws at protected MCP servers has no
  counterpart on the `byo` door yet: there is no server there for a gate to gate. That is the shipped
  choice rather than a backlog item — the `byo` runtimes stay unattended, and a `hitl` claim on such
  a row is refused by `parseModelCatalog` (`HITL_CAPABLE_RUNTIMES`) so the picker cannot promise a
  pause the harness will never raise.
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
| Pi | `byok` / OpenAI-compatible | *(proposed — verify upstream)* |
| Qoder | hosted Qoder only | `requiresProvider: qoder`; org's own Qoder account |
| Kilo | `anthropic`/`openai`-compatible | *(proposed, low confidence — verify before pinning)* |
| Goose | `byok`, OpenAI/Anthropic-compatible | MCP-native; provider via `GOOSE_PROVIDER`/`GOOSE_MODEL` |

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
| LiteLLM gateway | `/litellm` | `apiKey` (bearer) | `litellmApiKey` (per-org vault) |
| LiteLLM (direct/local) | `LITELLM_URL` | bearer | `litellmApiKey` |
| LangSmith LLM GW | `/llmgw` | `llm-gateway` | `langsmithGatewayApiKey` |
| AgentGateway | `/agentgw` | `apiKey` | `fleetGatewayApiKey` |
| OpenRouter / Ollama / LMStudio / oMLX / HF | `/openrouter` `/ollama` `/lmstudio` `/omlx` `/hf` | apiKey/url-secret | provider keys |

- **Qoder cannot be proxied.** The sidecar cannot broker the qodercli endpoint, so a proxied Qoder
  run fails closed with `runtime_unavailable` (503): `packages/shared/src/agent/harnesses/qoder.js`.
- LLM Gateway is a **per-request feature flag** (`X-AI-Fleet-Llm-Gateway: langsmith|litellm`) gated by
  `LLM_GATEWAY_ENABLED` / `LITELLM_GATEWAY_ENABLED`. Mode list is `CONFIG.LLM_GATEWAY_MODES`
  (`packages/shared-core/src/config.js`) — never re-spell `=== 'langsmith'` mid-pipe. The flag changes
  **routing only**, never model selection; LiteLLM matches the **bare** model id verbatim, so its
  catalog entries must equal the bare id (`llm.js` `wireModelId`). See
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
| Pi | `pi` | `PI_OFFLINE` + `PI_SKIP_VERSION_CHECK` — both set. pi's own `--offline` flag is only a writer for these two (`main.js`: `args.includes("--offline") \|\| isTruthyEnvFlag(process.env.PI_OFFLINE)` → sets both), and `tools-manager.js` reads `PI_OFFLINE` alone, so the version-check name on its own would still let the managed-tool downloads through | npm-pinned `@earendil-works/pi-coding-agent`; OpenAI-compatible provider env |
| Qoder | `qodercli` | none: `autoUpdate` is a config-file setting, and none of the 103 env names the bundle registers is update-related | `QODER_PERSONAL_ACCESS_TOKEN` (token), `QODERCLI_PATH` — **fail closed under proxy** |
| Kilo | `kilo` | none: no update-control name exists in `@kilocode/cli`'s bundle | `@kilocode/cli`; Claude/OpenAI-compat provider env *(low confidence)* |
| Goose | `goose` | none: `goose update` is a subcommand the adapter never runs, and no version-check env exists | `GOOSE_PROVIDER`, `GOOSE_MODEL`; overrides `~/.config/goose/config.yaml` |

The column above is *provider env the CLI reads*. What gates a `byo` mount is a different
thing: whether that runtime's `config` package decodes the ADK bundle at all. `qoder`,
`deepagent`, `deepseek` and `opencode` do; `gemini`, `pi`, `kilo` and `goose` do not, so their
rows above describe the native-config path, and a `byo` release renders for them but cannot boot.

Where a CLI has no update-control variable, the guarantee that a turn runs against the audited
build is the image pin plus `Validate`'s `--version` assertion — never an environment variable.
The four names this column previously listed for Gemini, Qoder, Kilo and Goose (`GEMINI_CLI_DISABLE_AUTO_UPGRADE`,
`QODER_DISABLE_AUTO_UPDATE`, `KILO_DISABLE_UPDATE`, `GOOSE_DISABLE_VERSION_CHECK`) were invented and read by
nothing; they were removed from the adapters on 2026-12-03 after grepping each pinned bundle for the
name (a 0-hit count is the proof). `gemini` additionally takes no `--system-prompt` flag and refuses an
untrusted cwd, so its instruction travels as `GEMINI_SYSTEM_MD` and the driver passes `--skip-trust`.
Each `gemini` claim was then re-checked *behaviourally* against `gemini-runtime:0.71.1`, the version
#389 rotated to: `--system-prompt` fails argument parsing (`Unknown arguments: system-prompt, systemPrompt`),
an untrusted directory both prints `Approval mode overridden to "default"` and ends the run, a malformed
`$GEMINI_CLI_HOME/.gemini/settings.json` is reported by that exact path, `GEMINI_SYSTEM_MD` pointing at a
missing file fails the turn with `missing system prompt file`, and a run with all four in place reaches the
`init` event and stops only at the fake API key.
The same pass over the remaining scaffolds turned up two facts worth keeping. `pi` reads an
update-control name the adapter had not been setting: `PI_OFFLINE`, which is what `--offline`
writes and what `tools-manager.js` consults on its own — so `PI_SKIP_VERSION_CHECK` alone silenced
the version lookup and left the managed-tool downloads live. And scanning a bundle for a name is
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
| Pi | npm `@earendil-works/pi-coding-agent` | 1.7.0 |
| Qoder | npm `@qoder-ai/qodercli` (provides the `qodercli` bin) | 1.1.97 |
| Kilo | npm `@kilocode/cli` | 7.8.40 |
| Goose | `aaif-goose/goose` release tarball (per-arch `goose-<arch>-unknown-linux-gnu.tar.gz`) | 1.61.1 |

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

The same `spec.<runtime>: {}` pattern is proposed for `gemini`, `pi`, `qoder`, `kilo`, `goose`.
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
| OpenCode, Gemini CLI, Pi, Kilo, Goose | ⛔ | no hook layer added to these images. |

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

`opencode`, `pi`, `qoder` already appear in the **SDK/artifact catalog**
(`packages/shared-core/src/agent/harness-catalog.json`) as `experimental`/`available`; `gemini-cli`,
`kilo`, `goose` do not. Adding them to that catalog is a separate change that forces lockstep edits
across `registry/schema.js`, `registry/sources.json`, `scripts/harness-registry/artifact-builder.js`,
and `.github/workflows/sync-harness-registry.yml` (exact-key-set + hardcoded-count enforcement). That
ECC build pipeline is orthogonal to the kagent format documented here.
