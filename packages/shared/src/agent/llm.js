'use strict';

const crypto = require('crypto');
const { CONFIG, llmGatewayMode } = require('../config');
const logger = require('../logger');
const oauth = require('./oauth');
const { SENTINEL_TOKEN, projectEgressHeaders } = require('../egress');
const { currentWorkspaceContext } = require('../store/workspace-context');
const { ensureFreshCodexTokens, ensureFreshClaudeTokens } = require('./oauth-tokens');
const { runWithRetry, streamWithRetry } = require('./llm-retry');

// Hard cap on the configurable stream-retry count (mirrors settings-patch.js).
const MAX_STREAM_RETRIES = 5;

function proxyProjectHeaders() {
  return CONFIG.EGRESS_PROXY_URL ? projectEgressHeaders(currentWorkspaceContext()) : {};
}

/** Coerce an operator-supplied retry count to a bounded, non-negative integer. */
function clampStreamRetries(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return CONFIG.LLM_STREAM_RETRIES;
  return Math.min(MAX_STREAM_RETRIES, Math.max(0, Math.round(n)));
}

/**
 * Build the `onRetry` callback passed to the retry helpers: logs each retry with
 * the provider and whatever the provider disclosed (HTTP status, error code/type,
 * message) so a recurring transient failure is visible instead of silent.
 */
function streamRetryLogger(provider) {
  return (err, attempt) => {
    const status = err && (err.status ?? err.statusCode);
    const detail = (err && err.error && (err.error.code || err.error.type)) || (err && err.code) || '';
    const message = err && err.message ? ` ${err.message}` : '';
    logger.warn(
      `LLM stream error on ${provider} (status=${status ?? 'none'}${detail ? `, ${detail}` : ''}); retry ${attempt}.${message}`
    );
  };
}

/**
 * Deep-agent LLM provider factory. Five providers are supported:
 *   - 'codex'    — OpenAI via OAuth (ChatOpenAI) with a Bearer access token.
 *   - 'claude'   — Anthropic via OAuth (ChatAnthropic) with a Bearer access token.
 *   - 'huggingface' — hosted HF router (ChatOpenAI) with a Bearer HF token.
 *   - 'antigravity' — Gemini (ChatOpenAI against the OpenAI-compatible endpoint)
 *                     with a Bearer API key.
 *   - 'qoder'    — harness-only (no LangChain chat model; createChatModel rejects).
 *
 * The local-inference providers (ollama / lmstudio / omlx) and the fleet litellm
 * gateway mode were removed; a descriptor naming one throws instead of silently
 * falling back.
 *
 * plan.js is provider-agnostic: it builds a provider `llm` descriptor (via
 * resolveLlm) and asks this factory for a chat model. Tokens never leave the
 * server; the descriptor carries a short-lived access token resolved per run.
 */

/**
 * Output-token reserve used when sizing the Codex prompt budget. The ChatGPT
 * backend rejects `max_output_tokens` (we send `maxTokens:-1`), so this does
 * NOT cap output — it only reserves room for the response when computing how
 * much of the context window the prompt may occupy.
 */
function codexMaxTokens(llm) {
  const want = Number(llm && llm.numTokens) || 4096;
  return Math.max(256, want);
}

/**
 * Prompt-token budget for Codex: the model's context window minus the output
 * reserve and a fixed margin. Returns 0 when no window is known (→ context
 * management disabled), so a long deep-agent run can't overflow even a large
 * hosted window.
 */
function codexPromptBudget(llm) {
  const ctx = Number(llm && llm.contextWindow) || 0;
  if (ctx <= 0) return 0;
  const budget = ctx - codexMaxTokens(llm) - CONFIG.OAUTH.promptMarginTokens;
  return Math.max(0, budget);
}

// Context-window management (trim / summarize) lives in its own module; it is
// provider-agnostic and LLM-client-free (summarization is injected), so it stays
// pure and testable. See lmstudio-context.js.
const {
  prepareMessages,
  trimMessagesForBudget,
  estimateMessageTokens,
  SUMMARY_SYSTEM_PROMPT,
  contentToText,
} = require('./lmstudio-context');

/**
 * The ChatGPT Codex backend rejects `role:"system"` items in `input` (it expects
 * the system prompt as top-level `instructions`, and injects its own). LangChain
 * only auto-maps system→developer on one of its two Responses converter paths, so
 * messages carrying `output_version:"v1"` (e.g. from the deep agent) slip through
 * as `role:"system"` and 400. Normalizing every system message to a generic
 * `developer` ChatMessage makes BOTH converter paths emit `developer` (accepted).
 */
function systemToDeveloper(messages) {
  const { ChatMessage } = require('@langchain/core/messages');
  return messages.map((m) =>
    m && typeof m._getType === 'function' && m._getType() === 'system' ? new ChatMessage({ content: m.content, role: 'developer' }) : m
  );
}

// Lazily built (and cached) so the heavy @langchain/openai import stays off the
// require path until a model is actually constructed. Extends the shared context-managed base (prompt budget + stream
// retry) and additionally rewrites system→developer messages, which the ChatGPT
// Codex backend requires. `_prepareMessages` composes the base's budget step with
// that rewrite; `_buildSummarizer` reuses THIS authenticated Codex model (with the
// budget disabled to avoid recursion) so 'summarize' mode works on the backend.
let CodexChatModelClass = null;
function getCodexChatModelClass() {
  if (CodexChatModelClass) return CodexChatModelClass;
  const Base = getManagedChatOpenAIClass();
  CodexChatModelClass = class CodexChatModel extends Base {
    async _prepareMessages(messages) {
      return systemToDeveloper(await super._prepareMessages(messages));
    }
    _buildSummarizer() {
      // A second Codex model carrying the same auth/headers, with context
      // management + retry disabled so the summarize call never re-enters budgeting.
      return new this.constructor({ ...this.fields, promptBudget: 0, contextMode: 'none', streamRetries: 0 });
    }
  };
  return CodexChatModelClass;
}

/**
 * Build a ChatOpenAI targeting the ChatGPT-plan Codex backend (Responses API).
 *
 * The backend's contract differs from the metered Chat Completions API and is
 * enforced strictly (see server/config.js OAUTH.backend):
 *   - Responses API (`useResponsesApi`), and `stream` MUST be true → `streaming`.
 *   - `store` must be false → `zdrEnabled` (Zero Data Retention flag).
 *   - `max_output_tokens` is rejected → `maxTokens: -1` omits it.
 *   - `temperature` is rejected by gpt-5.5 → not set.
 *   - JSON mode uses `text.format` (Responses), NOT `response_format`.
 *   - `role:"system"` input items are rejected → see getCodexChatModelClass.
 *   - Auth: Bearer access token + a `chatgpt-account-id` header from the id_token.
 */
function createCodexChatgptModel(llm, json) {
  const CodexChatModel = getCodexChatModelClass();
  const opts = {
    model: llm.model,
    apiKey: llm.accessToken,
    useResponsesApi: true,
    streaming: true,
    zdrEnabled: true,
    maxTokens: -1,
    configuration: {
      baseURL: llm.baseUrl,
      defaultHeaders: {
        'chatgpt-account-id': llm.accountId,
        'OpenAI-Beta': 'responses=experimental',
        originator: 'codex_cli_rs',
        session_id: crypto.randomUUID(),
        ...proxyProjectHeaders(),
      },
    },
    // Bound the growing deep-agent history to fit the Codex context window (only
    // acts when it overflows). Same strategy as LM Studio; 'trim' by default so
    // no extra hosted call is made unless the operator selects 'summarize'.
    promptBudget: codexPromptBudget(llm),
    charsPerToken: CONFIG.OAUTH.charsPerToken,
    contextMode: llm.contextMode,
    summaryMaxTokens: CONFIG.OAUTH.summaryMaxTokens,
    // Retry once (by default) on a Codex in-stream error — the failure that
    // surfaces as "An error occurred while processing your request" mid-generation.
    streamRetries: clampStreamRetries(llm.streamRetries),
    retryProvider: 'codex',
  };
  // `ultra` is advertised by the Codex subscription model catalog. It is not a
  // public Responses API effort, so it is accepted only on this ChatGPT path.
  if (llm.reasoningAdapter === 'openai' && ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(llm.reasoningEffort)) {
    opts.reasoning = { effort: llm.reasoningEffort };
  }
  if (json) opts.modelKwargs = { text: { format: { type: 'json_object' } } };
  return new CodexChatModel(opts);
}

/**
 * Prepend the Claude Code identity to the system prompt. Subscription OAuth
 * tokens require the request to present as Claude Code (the first system block),
 * or the API rejects the credential. Merges into an existing leading system
 * message (rather than adding a second) to keep a single `system` block, and is
 * idempotent so retries/loops don't stack the prefix.
 */
function withClaudeIdentity(messages, prefix) {
  if (!prefix) return messages;
  const { SystemMessage } = require('@langchain/core/messages');
  const first = messages[0];
  const isSystem = first && typeof first._getType === 'function' && first._getType() === 'system';
  if (!isSystem) return [new SystemMessage(prefix), ...messages];
  const content = first.content;
  if (typeof content === 'string') {
    if (content.startsWith(prefix)) return messages;
    return [new SystemMessage(`${prefix}\n\n${content}`), ...messages.slice(1)];
  }
  if (Array.isArray(content)) {
    if (content.some((c) => typeof c.text === 'string' && c.text.startsWith(prefix))) return messages;
    return [new SystemMessage({ content: [{ type: 'text', text: prefix }, ...content] }), ...messages.slice(1)];
  }
  return [new SystemMessage(prefix), ...messages];
}

// Lazily built + cached so @langchain/anthropic stays off the other providers'
// paths. Subclasses ChatAnthropic to inject the Claude Code identity system
// block on every request (base Runnable.withConfig wraps `this`, so the override
// survives bindTools — no withConfig override needed, unlike the Codex model).
let ClaudeChatModelClass = null;
function getClaudeChatModelClass() {
  if (ClaudeChatModelClass) return ClaudeChatModelClass;
  const { ChatAnthropic } = require('@langchain/anthropic');
  const prefix = CONFIG.CLAUDE.systemPrefix;
  ClaudeChatModelClass = class ClaudeChatModel extends ChatAnthropic {
    constructor(fields) {
      super(fields);
      this.streamRetries = clampStreamRetries(fields && fields.streamRetries);
    }
    async _generate(messages, options, runManager) {
      const prepared = withClaudeIdentity(messages, prefix);
      return runWithRetry(
        () => super._generate(prepared, options, runManager),
        this.streamRetries,
        streamRetryLogger('claude')
      );
    }
    async *_streamResponseChunks(messages, options, runManager) {
      const prepared = withClaudeIdentity(messages, prefix);
      yield* streamWithRetry(
        () => super._streamResponseChunks(prepared, options, runManager),
        this.streamRetries,
        streamRetryLogger('claude')
      );
    }
    async *_streamChatModelEvents(messages, options, runManager) {
      yield* super._streamChatModelEvents(withClaudeIdentity(messages, prefix), options, runManager);
    }
  };
  return ClaudeChatModelClass;
}

/**
 * Build a ChatAnthropic authenticated with a Claude OAuth (subscription) token.
 *   - Auth: `Authorization: Bearer <token>` + `anthropic-beta: oauth-2025-04-20`
 *     (NOT `x-api-key`). A custom `createClient` supplies this and lets us omit
 *     the API key entirely.
 *   - `temperature` is left unset (Opus 4.8 rejects sampling params).
 *   - JSON mode: Anthropic has no `json_object` format; the enrichment prompts
 *     already say "return ONLY JSON" and plan.js parseJsonLoose tolerates fences,
 *     so `json` is prompt-driven here (no request param).
 */
/**
 * Extra Anthropic client headers per descriptor: the OAuth beta header on the
 * direct/subscription path; NONE for ANY gateway descriptor (LangSmith
 * authenticates with a Bearer gateway key, never Claude OAuth —
 * `oauth-2025-04-20` would be rejected upstream). Gate on `gateway` being set
 * rather than a specific mode so a new gateway can't silently re-add it.
 */
function claudeClientHeaders(llm) {
  if (llm && llm.gateway) return {};
  return { 'anthropic-beta': CONFIG.CLAUDE.betaHeader };
}

function createClaudeModel(llm /* , json */) {
  const ClaudeChatModel = getClaudeChatModelClass();
  const { Anthropic } = require('@anthropic-ai/sdk');
  const baseURL = String(llm.baseUrl || CONFIG.CLAUDE.baseUrl).replace(/\/$/, '');
  // The oauth beta header is a subscription-auth artifact: the LangSmith
  // gateway authenticates with a Bearer workspace key, so a gateway descriptor
  // must not send it (claudeClientHeaders is exported for tests).
  const extraHeaders = claudeClientHeaders(llm);
  const opts = {
    model: wireModelId(llm),
    maxTokens: llm.numTokens,
    streamRetries: clampStreamRetries(llm.streamRetries),
    // Stream responses (settings-configurable, `claudeStreaming`, default on). A
    // large maxTokens (up to 128000) makes a NON-streaming request one the
    // Anthropic SDK rejects outright — "Streaming is required for operations that
    // may take longer than 10 minutes" — because it estimates the request could
    // exceed the 10-minute non-streaming ceiling. Streaming routes through the
    // SDK's .stream() (headers/tokens arrive incrementally), so the guard never
    // fires. LangChain aggregates the chunks, so .invoke() callers (the deep-agent
    // loop) are unaffected. Only an explicit
    // `false` disables it — turning it off re-breaks large max output.
    streaming: llm.streaming !== false,
    // No apiKey — createClient supplies OAuth Bearer auth, so x-api-key is never sent.
    createClient: (options) =>
      new Anthropic({
        ...options,
        apiKey: null,
        authToken: llm.accessToken,
        baseURL,
        defaultHeaders: {
          ...(options.defaultHeaders || {}),
          ...extraHeaders,
          ...proxyProjectHeaders(),
        },
      }),
  };
  // Opus 4.8 supports adaptive thinking only; fixed budget_tokens and sampling
  // parameters are rejected. Effort is the supported depth control.
  if (llm.reasoningAdapter === 'anthropic-adaptive' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(llm.reasoningEffort)) {
    opts.thinking = { type: 'adaptive' };
    opts.outputConfig = { effort: llm.reasoningEffort };
  } else if (llm.reasoningAdapter === 'anthropic-effort' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(llm.reasoningEffort)) {
    // Older effort-capable Claude models may not support adaptive thinking.
    // Effort still controls the response without inventing an unsupported
    // `thinking.type` request field.
    opts.outputConfig = { effort: llm.reasoningEffort };
  }
  return new ClaudeChatModel(opts);
}

// Lazily built + cached so @langchain/openai stays off the Claude path.
// Subclasses ChatOpenAI to (a) bound the (unbounded, re-sent-every-turn) deep-agent
// history to `promptBudget` tokens before each call — via the configured strategy
// (trim | summarize | none) and ONLY when the prompt actually exceeds the budget —
// and (b) retry a transient/in-stream error `streamRetries` times. Shared by the
// Codex, Hugging Face, and Antigravity paths (Codex subclasses it to add its
// system→developer rewrite). Overrides withConfig, which otherwise rebuilds a base
// ChatOpenAI (bindTools wraps `this`) and would drop these behaviors.
let ManagedChatOpenAIClass = null;
function getManagedChatOpenAIClass() {
  if (ManagedChatOpenAIClass) return ManagedChatOpenAIClass;
  const { ChatOpenAI } = require('@langchain/openai');
  ManagedChatOpenAIClass = class ContextManagedChatOpenAI extends ChatOpenAI {
    constructor(fields) {
      super(fields);
      // 0/undefined budget → context management disabled (pass-through).
      this.promptBudget = Number(fields && fields.promptBudget) || 0;
      this.charsPerToken = Number(fields && fields.charsPerToken) || CONFIG.CONTEXT_BUDGET.charsPerToken;
      this.contextMode = (fields && fields.contextMode) || 'trim';
      this.summaryMaxTokens = Number(fields && fields.summaryMaxTokens) || CONFIG.CONTEXT_BUDGET.summaryMaxTokens;
      this.streamRetries = clampStreamRetries(fields && fields.streamRetries);
      this.retryProvider = (fields && fields.retryProvider) || 'openai';
      // Captured for the (separate, tool-free) summarizer sub-model.
      this._summaryCfg = {
        model: fields && fields.model,
        apiKey: fields && fields.apiKey,
        baseURL: fields && fields.configuration && fields.configuration.baseURL,
        defaultHeaders: fields && fields.configuration && fields.configuration.defaultHeaders,
        timeout: fields && fields.timeout,
        maxRetries: fields && fields.maxRetries,
      };
      this._summaryModel = null;
    }
    // A plain ChatOpenAI (no tools, small output) reused for summarization calls, so
    // they never re-enter _prepareMessages and never carry the agent's bound tools.
    // Overridable — the Codex backend needs its own (authenticated) summarizer.
    _buildSummarizer() {
      return new ChatOpenAI({
        model: this._summaryCfg.model,
        apiKey: this._summaryCfg.apiKey || 'local-openai-compatible',
        temperature: 0,
        maxTokens: this.summaryMaxTokens,
        timeout: this._summaryCfg.timeout,
        maxRetries: this._summaryCfg.maxRetries,
        configuration: {
          baseURL: this._summaryCfg.baseURL,
          defaultHeaders: this._summaryCfg.defaultHeaders,
        },
      });
    }
    _summarizer() {
      if (!this._summaryModel) this._summaryModel = this._buildSummarizer();
      return this._summaryModel;
    }
    _summarize(text) {
      const { SystemMessage, HumanMessage } = require('@langchain/core/messages');
      return this._summarizer()
        .invoke([new SystemMessage(SUMMARY_SYSTEM_PROMPT), new HumanMessage(text)])
        .then((res) => contentToText(res && res.content));
    }
    _prepareMessages(messages) {
      return prepareMessages({
        messages,
        mode: this.contextMode,
        budget: this.promptBudget,
        charsPerToken: this.charsPerToken,
        summaryMaxTokens: this.summaryMaxTokens,
        summarize: (text) => this._summarize(text),
      });
    }
    async _generate(messages, options, runManager) {
      const prepared = await this._prepareMessages(messages);
      return runWithRetry(
        () => super._generate(prepared, options, runManager),
        this.streamRetries,
        streamRetryLogger(this.retryProvider)
      );
    }
    async *_streamResponseChunks(messages, options, runManager) {
      const prepared = await this._prepareMessages(messages);
      yield* streamWithRetry(
        () => super._streamResponseChunks(prepared, options, runManager),
        this.streamRetries,
        streamRetryLogger(this.retryProvider)
      );
    }
    async *_streamChatModelEvents(messages, options, runManager) {
      yield* super._streamChatModelEvents(await this._prepareMessages(messages), options, runManager);
    }
    withConfig(config) {
      const next = new this.constructor({
        ...this.fields,
        promptBudget: this.promptBudget,
        charsPerToken: this.charsPerToken,
        contextMode: this.contextMode,
        summaryMaxTokens: this.summaryMaxTokens,
        streamRetries: this.streamRetries,
        retryProvider: this.retryProvider,
      });
      next.defaultOptions = { ...this.defaultOptions, ...config };
      return next;
    }
  };
  return ManagedChatOpenAIClass;
}

/** Build a LangChain chat model for the given provider descriptor. */
function createChatModel(llm, { json = false } = {}) {
  if (llm.provider === 'qoder') {
    // qodercli owns Qoder inference — there is no OpenAI/Anthropic-compatible
    // endpoint for the deep-agent path to target. Runs that want Qoder select the
    // Qoder Agent SDK harness; this keeps a mis-set role failing loudly instead of
    // silently calling a different provider.
    throw new TypeError(
      'The qoder provider is harness-only: select the Qoder Agent SDK runtime (agentRuntime=qoder-sdk) instead of DeepAgent.'
    );
  }
  if (llm.provider === 'claude') {
    return createClaudeModel(llm, json);
  }
  if (llm.provider === 'codex') {
    if (llm.backend === 'chatgpt') return createCodexChatgptModel(llm, json);
    // Metered OpenAI Chat Completions API (requires funded API credits). Routed
    // through the shared managed base so it gets the same prompt budget + stream
    // retry as the ChatGPT backend (the standard API accepts role:"system", so no
    // developer rewrite is needed here).
    const ManagedChatOpenAI = getManagedChatOpenAIClass();
    const opts = {
      model: wireModelId(llm),
      apiKey: llm.accessToken,
      maxTokens: llm.numTokens,
      configuration: { baseURL: llm.baseUrl, defaultHeaders: proxyProjectHeaders() },
      promptBudget: codexPromptBudget(llm),
      charsPerToken: CONFIG.OAUTH.charsPerToken,
      contextMode: llm.contextMode,
      summaryMaxTokens: CONFIG.OAUTH.summaryMaxTokens,
      streamRetries: clampStreamRetries(llm.streamRetries),
      retryProvider: 'codex',
    };
    if (llm.reasoningAdapter === 'openai' && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(llm.reasoningEffort)) {
      opts.reasoning = { effort: llm.reasoningEffort };
    }
    // Current reasoning models reject sampling controls. A custom non-reasoning
    // model can still opt into a numeric temperature by setting effort to none.
    if ((llm.reasoningAdapter !== 'openai' || llm.reasoningEffort === 'none') && typeof llm.temperature === 'number' && Number.isFinite(llm.temperature)) {
      opts.temperature = llm.temperature;
    }
    // Constrained JSON output via the OpenAI-compatible response_format.
    if (json) opts.modelKwargs = { response_format: { type: 'json_object' } };
    return new ManagedChatOpenAI(opts);
  }
  if (llm.provider === 'huggingface') {
    // Hugging Face's router is OpenAI-compatible, so the shared managed base targets
    // it with a Bearer HF token (context budget stays off — no window is declared —
    // but the stream retry applies). Streamed so a large max output never trips the
    // SDK's 10-minute non-streaming ceiling (LangChain re-aggregates for .invoke()).
    const ManagedChatOpenAI = getManagedChatOpenAIClass();
    const opts = {
      model: llm.model,
      apiKey: llm.apiKey,
      maxTokens: llm.numTokens,
      streaming: true,
      configuration: { baseURL: llm.baseUrl, defaultHeaders: proxyProjectHeaders() },
      streamRetries: clampStreamRetries(llm.streamRetries),
      retryProvider: 'huggingface',
    };
    if (llm.reasoningAdapter === 'openai' && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(llm.reasoningEffort)) {
      opts.reasoning = { effort: llm.reasoningEffort };
    }
    if ((llm.reasoningAdapter !== 'openai' || llm.reasoningEffort === 'none') && typeof llm.temperature === 'number' && Number.isFinite(llm.temperature)) {
      opts.temperature = llm.temperature;
    }
    if (json) opts.modelKwargs = { response_format: { type: 'json_object' } };
    return new ManagedChatOpenAI(opts);
  }
  if (llm.provider === 'antigravity') {
    // Antigravity (Gemini) — the harness (runtimes.js executeAntigravity) uses the
    // native @google/genai interactions API. The deep-agent path here maps minimally
    // to Gemini's OpenAI-compatible endpoint via the shared managed base (Bearer
    // API key + stream retry), matching the huggingface path. Streamed so a large
    // max output never trips the SDK's 10-minute non-streaming ceiling.
    const ManagedChatOpenAI = getManagedChatOpenAIClass();
    const opts = {
      model: llm.model,
      apiKey: llm.apiKey,
      maxTokens: llm.numTokens,
      streaming: true,
      configuration: { baseURL: llm.baseUrl, defaultHeaders: proxyProjectHeaders() },
      streamRetries: clampStreamRetries(llm.streamRetries),
      retryProvider: 'antigravity',
    };
    if (typeof llm.temperature === 'number' && Number.isFinite(llm.temperature)) {
      opts.temperature = llm.temperature;
    }
    if (json) opts.modelKwargs = { response_format: { type: 'json_object' } };
    return new ManagedChatOpenAI(opts);
  }
  throw new TypeError(`Unsupported LLM provider: ${llm.provider || 'unknown'}`);
}

// ensureFreshCodexTokens / ensureFreshClaudeTokens are provided by ./oauth-tokens
// (extracted so the egress proxy sidecar shares the same refresh-race-safe logic).
// They are re-exported below for the gateway's OAuth login/status routes.

/**
 * Which provider name backs a given deep-agent role. Two kinds of roles exist:
 *   Deployment slots (legacy, deployment-pinned):
 *     'global' (default) — hosted slot (settings.llmProvider),
 *     'byom'             — BYoM slot (settings.byomProvider); used by
 *                          localization / local-intelligence. Falls back to the
 *                          global slot when unset.
 *   Purpose roles (provider-flexible; see MODEL_ROLES):
 *     'thinking'  — planner model (settings.thinkingLlmProvider),
 *     'execution' — coder model (settings.executionLlmProvider),
 *     'testing'   — verification model (settings.testingLlmProvider),
 *     'deployment' — release model (settings.deploymentLlmProvider).
 * A purpose role falls back to the hosted slot when unset (matching how new
 * roles are seeded from the hosted slot on migration).
 */
const ROLE_PROVIDER_KEYS = Object.freeze({
  global: 'llmProvider',
  byom: 'byomProvider',
  thinking: 'thinkingLlmProvider',
  execution: 'executionLlmProvider',
  testing: 'testingLlmProvider',
  deployment: 'deploymentLlmProvider',
});

function providerForRole(settings, role) {
  const key = ROLE_PROVIDER_KEYS[role] || 'llmProvider';
  return settings[key] || settings.llmProvider || '';
}

/**
 * Per-request LLM gateway opt-in, resolved by the shared mode table
 * (CONFIG.LLM_GATEWAY_MODES in shared-core) — a mode is honoured only when the
 * deployment has THAT gateway provisioned, so an unknown or unconfigured value
 * falls back to direct provider egress. `entry.block` carries the base URLs,
 * `entry.secretKey` the vault key holding the gateway credential.
 */
function gatewayEntry(gateway) {
  return CONFIG.LLM_GATEWAY_MODES[gateway];
}

/**
 * Credential a gateway-routed descriptor sends: the sentinel in egress-proxy
 * mode (the sidecar injects the real gateway key), otherwise the managed
 * gateway key from the store env overlay. Never falls back to provider
 * OAuth — a subscription token is meaningless at the gateway.
 */
function gatewayCredential(settings, gateway) {
  if (CONFIG.EGRESS_PROXY_URL) return SENTINEL_TOKEN;
  const entry = gatewayEntry(gateway);
  const key = String(settings[entry.secretKey] || '').trim();
  if (!key) {
    const err = new Error(`This request opts into the ${gateway} LLM gateway, but no ${entry.keyLabel} is configured.`);
    err.status = 401;
    throw err;
  }
  return key;
}

/**
 * Wire-format model id. The LangSmith gateway routes by `provider/model`, so a
 * LangSmith descriptor prefixes the provider ON THE WIRE only — `llm.model` stays
 * bare for policy enforcement (enforceLlmModel) and admission snapshots.
 * Derived at use time (not stored at resolve time) so a policy model swap can
 * never leave a stale prefixed name behind.
 */
function wireModelId(llm) {
  if (!llm || llm.gateway !== 'langsmith') return llm && llm.model;
  return `${llm.provider === 'claude' ? 'anthropic' : 'openai'}/${llm.model}`;
}

/**
 * Resolve a provider descriptor from settings for the given role ('global' by
 * default, or 'byom'). For 'codex'/'claude' this refreshes the access token if
 * needed (async, may hit the token endpoint). The per-provider config (model,
 * host, tokens) is shared across roles; only WHICH provider differs by role.
 */
async function resolveLlm(settings, role = 'global') {
  const provider = providerForRole(settings, role);
  // Transient/in-stream retry count is a single knob applied to every provider.
  const streamRetries = clampStreamRetries(settings.llmStreamRetries);
  if (provider === 'claude') {
    // Flagged run: route through the opted-in gateway's Anthropic surface. The
    // flag changes ROUTING only — model selection is identical to the direct
    // path, so policy enforcement and admission snapshots are unaffected.
    const gateway = llmGatewayMode(settings.llmGateway);
    if (gateway) {
      return {
        provider: 'claude',
        gateway,
        model: settings.claudeModel || CONFIG.CLAUDE.defaultModel,
        baseUrl: gatewayEntry(gateway).block.claudeBaseUrl,
        accessToken: gatewayCredential(settings, gateway),
        // The Inspector's denominator. Codex/huggingface/qoder already carried a window;
        // Claude did not, so the header percentage for the most-used provider was a guess.
        // 200k is the store's own seed (`shared-core/src/store.js`), and a model-family change
        // rewrites it (`routes/claude.js`), so this fallback only applies to an unset setting.
        contextWindow: Number(settings.claudeContextWindow) || 200_000,
        numTokens: settings.claudeMaxTokens || 65536,
        temperature: settings.claudeTemperature ?? null,
        reasoningEffort: settings.claudeReasoningEffort ?? null,
        reasoningAdapter: settings.claudeReasoningAdapter || 'none',
        streaming: settings.claudeStreaming !== false,
        streamRetries,
      };
    }
    // In egress-proxy mode the agent holds no token: the sidecar injects the
    // real OAuth bearer. Otherwise refresh the token set from the store as usual.
    const accessToken = CONFIG.EGRESS_PROXY_URL
      ? SENTINEL_TOKEN
      : (await ensureFreshClaudeTokens()).accessToken;
    return {
      provider: 'claude',
      model: settings.claudeModel || CONFIG.CLAUDE.defaultModel,
      baseUrl: CONFIG.CLAUDE.baseUrl,
      accessToken,
      contextWindow: Number(settings.claudeContextWindow) || 200_000,
      numTokens: settings.claudeMaxTokens || 65536,
      temperature: settings.claudeTemperature ?? null,
      reasoningEffort: settings.claudeReasoningEffort ?? null,
      reasoningAdapter: settings.claudeReasoningAdapter || 'none',
      streaming: settings.claudeStreaming !== false,
      streamRetries,
    };
  }
  if (provider === 'codex') {
    // Flagged run: route through the opted-in gateway. Neither gateway exposes a
    // chatgpt.com backend surface, so the descriptor is always the `api` shape
    // (codex-sdk /responses, deep-agent /chat/completions) — but the MODEL is
    // whatever the unflagged path would pick: the flag never changes model
    // selection, only routing. No OAuth: the credential is the gateway key
    // (or the sentinel in proxy mode). Note a ChatGPT-subscription-only model
    // must be metered-API-available to work through a gateway.
    const gateway = llmGatewayMode(settings.llmGateway);
    if (gateway) {
      const model = settings.codexModel
        || (CONFIG.OAUTH.backend === 'chatgpt' ? CONFIG.OAUTH.chatgptModel : CONFIG.OAUTH.defaultModel);
      return {
        provider: 'codex',
        backend: 'api',
        gateway,
        model,
        baseUrl: gatewayEntry(gateway).block.openaiBaseUrl,
        accessToken: gatewayCredential(settings, gateway),
        authTokens: null,
        numTokens: settings.codexMaxTokens || 65536,
        contextWindow: Number(settings.codexContextWindow) || 0,
        contextMode: settings.codexContextMode || 'trim',
        temperature: settings.codexTemperature ?? null,
        reasoningEffort: settings.codexReasoningEffort ?? null,
        reasoningAdapter: settings.codexReasoningAdapter || 'none',
        streamRetries,
      };
    }
    // Egress-proxy mode: no token in the agent (sidecar injects the bearer +
    // chatgpt-account-id), so use the sentinel and skip the account-id check.
    const proxied = Boolean(CONFIG.EGRESS_PROXY_URL);
    const tokens = proxied ? null : await ensureFreshCodexTokens();
    if (CONFIG.OAUTH.backend === 'chatgpt') {
      const accountId = proxied ? '' : oauth.accountIdFromIdToken(tokens.idToken);
      if (!proxied && !accountId) {
        const err = new Error('Codex ChatGPT backend needs an account id from your sign-in; sign in with Codex again.');
        err.status = 401;
        throw err;
      }
      return {
        provider: 'codex',
        backend: 'chatgpt',
        model: settings.codexModel || CONFIG.OAUTH.chatgptModel,
        baseUrl: CONFIG.OAUTH.chatgptBaseUrl,
        accessToken: proxied ? SENTINEL_TOKEN : tokens.accessToken,
        // The official Codex SDK consumes ChatGPT-managed credentials from
        // auth.json, not through its `apiKey` option. Keep this internal token
        // bundle on the per-run descriptor so the runtime can materialize an
        // isolated auth cache without re-reading stale store state. Null in proxy
        // mode (the native SDK path requires the deep-agent runtime instead).
        authTokens: proxied ? null : { ...tokens },
        accountId,
        numTokens: settings.codexMaxTokens || 65536,
        contextWindow: Number(settings.codexContextWindow) || 0,
        contextMode: settings.codexContextMode || 'trim',
        temperature: settings.codexTemperature ?? null,
        reasoningEffort: settings.codexReasoningEffort ?? null,
        reasoningAdapter: settings.codexReasoningAdapter || 'none',
        streamRetries,
      };
    }
    return {
      provider: 'codex',
      backend: 'api',
      model: settings.codexModel || CONFIG.OAUTH.defaultModel,
      baseUrl: CONFIG.OAUTH.baseUrl,
      accessToken: proxied ? SENTINEL_TOKEN : tokens.accessToken,
      authTokens: proxied ? null : { ...tokens },
      numTokens: settings.codexMaxTokens || 65536,
      contextWindow: Number(settings.codexContextWindow) || 0,
      contextMode: settings.codexContextMode || 'trim',
      temperature: settings.codexTemperature ?? null,
      reasoningEffort: settings.codexReasoningEffort ?? null,
      reasoningAdapter: settings.codexReasoningAdapter || 'none',
      streamRetries,
    };
  }
  if (provider === 'huggingface') {
    const host = String(CONFIG.EGRESS_PROXY_URL ? CONFIG.HUGGINGFACE.defaultHost : settings.huggingfaceHost || CONFIG.HUGGINGFACE.defaultHost)
      .replace(/\/v1\/?$/i, '')
      .replace(/\/$/, '');
    return {
      provider: 'huggingface',
      host,
      baseUrl: `${host}${CONFIG.HUGGINGFACE.apiPath}`,
      apiKey: CONFIG.EGRESS_PROXY_URL ? SENTINEL_TOKEN : settings.huggingfaceApiKey || '',
      model: settings.huggingfaceModel,
      contextWindow: settings.huggingfaceContextWindow,
      numTokens: settings.huggingfaceMaxTokens || 8192,
      temperature: settings.huggingfaceTemperature ?? null,
      reasoningEffort: settings.huggingfaceReasoningEffort || 'none',
      reasoningAdapter: settings.huggingfaceReasoningAdapter || 'none',
      streamRetries,
    };
  }
  if (provider === 'antigravity') {
    // Gemini API key (mandatory). It is the credential for BOTH the native harness
    // (@google/genai) and the OpenAI-compatible deep-agent path, so it is exposed as
    // `apiKey` (deep-agent) and `accessToken` (harness auth guard) on the descriptor.
    const apiKey = CONFIG.EGRESS_PROXY_URL ? SENTINEL_TOKEN : settings.antigravityApiKey || '';
    return {
      provider: 'antigravity',
      apiKey,
      accessToken: apiKey,
      model: settings.antigravityModel || CONFIG.ANTIGRAVITY.defaultModel,
      // Config-driven target: the Antigravity preview agent id overrides the model
      // for the harness call when set.
      agentId: settings.antigravityAgentId || CONFIG.ANTIGRAVITY.agentId,
      // OpenAI-compatible Gemini endpoint used by the deep-agent (createChatModel) path.
      baseUrl: CONFIG.ANTIGRAVITY.openaiBaseUrl,
      // Same reason as Claude: without a window the header percentage is unreportable rather
      // than wrong. 32768 is the figure `model-presets.js` already falls back to.
      contextWindow: Number(settings.antigravityContextWindow) || 32_768,
      numTokens: settings.antigravityMaxTokens || 8192,
      temperature: settings.antigravityTemperature ?? null,
      reasoningEffort: settings.antigravityReasoningEffort || 'none',
      reasoningAdapter: settings.antigravityReasoningAdapter || 'none',
      streamRetries,
    };
  }
  if (provider === 'qoder') {
    // Qoder Personal Access Token (mandatory), carried as `accessToken` because the
    // ONLY consumer is the SDK harness's auth guard — the LangChain deep-agent path
    // refuses this provider (see createChatModel). The SDK hands the token to a
    // qodercli daemon that discovers its own endpoints, so the egress sidecar cannot
    // inject it: in proxy mode the descriptor is deliberately credential-free and
    // the harness fails closed rather than run on a sentinel it cannot satisfy.
    const accessToken = CONFIG.EGRESS_PROXY_URL ? '' : String(settings.qoderAccessToken || '');
    return {
      provider: 'qoder',
      accessToken,
      // Platform model tier or id ('auto' defers to Qoder's server default).
      model: settings.qoderModel || CONFIG.QODER.defaultModel,
      // Trusted deployment config, never browser- or settings-selected.
      cliPath: CONFIG.QODER.cliPath,
      contextWindow: settings.qoderContextWindow || null,
      numTokens: settings.qoderMaxTokens || 8192,
      streamRetries,
    };
  }
  throw new TypeError(`Unsupported LLM provider: ${provider || 'not-configured'}`);
}

/**
 * Cheap readiness check (no network) for status endpoints and scheduler gating.
 * `role` selects which slot's provider to check (defaults to the hosted/global
 * slot); the planner passes 'thinking'. Provider-specific fields are shared per
 * provider, so the resolved provider name is sufficient.
 */
function llmReady(settings, role = 'global') {
  const provider = providerForRole(settings, role);
  if (provider === 'claude') {
    const t = settings.claudeTokens;
    const hasToken = Boolean(t && (t.accessToken || t.refreshToken));
    const hasModel = Boolean(settings.claudeModel || CONFIG.CLAUDE.defaultModel);
    return hasToken && hasModel;
  }
  if (provider === 'codex') {
    const t = settings.codexTokens;
    const hasToken = Boolean(t && (t.accessToken || t.refreshToken));
    const hasModel = Boolean(settings.codexModel || CONFIG.OAUTH.defaultModel);
    return hasToken && hasModel;
  }
  if (provider === 'huggingface') {
    // The HF access token is mandatory (the router rejects unauthenticated calls).
    return Boolean(settings.huggingfaceApiKey && settings.huggingfaceModel);
  }
  if (provider === 'antigravity') {
    // The Gemini API key is mandatory; the model falls back to the config default.
    return Boolean(settings.antigravityApiKey && (settings.antigravityModel || CONFIG.ANTIGRAVITY.defaultModel));
  }
  if (provider === 'qoder') {
    // The PAT is mandatory (the CLI daemon has no anonymous plane); the model tier
    // falls back to the config default. A proxy-mode deployment can never be ready:
    // the sidecar cannot broker qodercli's own endpoint discovery + login, so the
    // harness fails closed there (see harnesses/qoder.js).
    return Boolean(!CONFIG.EGRESS_PROXY_URL && settings.qoderAccessToken);
  }
  // No supported provider for this role — fail closed (not configured).
  return false;
}

/** Human-readable "not ready" reason for the given role's provider. */
function notReadyReason(settings, role = 'global') {
  const provider = providerForRole(settings, role);
  if (provider === 'claude') {
    return 'Sign in with Claude in Settings → LLM to enable enrichment.';
  }
  if (provider === 'codex') {
    return 'Sign in with Codex (OpenAI) in Settings → LLM to enable enrichment.';
  }
  if (provider === 'huggingface') {
    return 'Add your Hugging Face access token and model in Settings → LLM to enable enrichment.';
  }
  if (provider === 'antigravity') {
    return 'Add your Gemini API key and model in Settings → LLM to enable enrichment.';
  }
  if (provider === 'qoder') {
    return CONFIG.EGRESS_PROXY_URL
      ? 'The Qoder harness needs the qodercli daemon to log in directly, which the egress sidecar cannot broker; run it outside proxy mode.'
      : 'Add your Qoder Personal Access Token in Settings → LLM to enable enrichment.';
  }
  return 'Configure a supported LLM provider (Codex, Claude, Hugging Face, Antigravity, or Qoder) in Settings → LLM to enable enrichment.';
}

module.exports = {
  createChatModel,
  claudeClientHeaders,
  ensureFreshCodexTokens,
  ensureFreshClaudeTokens,
  resolveLlm,
  wireModelId,
  providerForRole,
  llmReady,
  notReadyReason,
  codexMaxTokens,
  codexPromptBudget,
  clampStreamRetries,
  trimMessagesForBudget,
  estimateMessageTokens,
};
